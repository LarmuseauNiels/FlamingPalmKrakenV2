import OpenAI from "openai";
import moment from "moment-timezone";
import { requiredEnv } from "../utils/config";
import { createLogger } from "../utils/logger";
import { PendingAction } from "./AiConversationStore";
import { ToolContext } from "./ai/types";
import { SYSTEM_PROMPT, TOOL_DEFINITIONS } from "./ai/toolDefinitions";
import { TOOL_HANDLERS } from "./ai/toolRegistry";
import { CONFIRMED_TOOLS, requestConfirmation } from "./ai/confirmation";
import { getMemberTimezone } from "./ai/toolHelpers";
import { buildRewriteMessages } from "./ai/timePrompt";

const log = createLogger("OllamaAI");

/**
 * Per-request timeout. The SDK default is 10 minutes, far past the point where
 * a member waiting on "Kraken is typing…" has given up.
 */
const OLLAMA_REQUEST_TIMEOUT_MS = 60_000;
/**
 * Most tool calls the model may make in one round. Each runs a DB query or an
 * API call, so a model looping on calls must not fan out without limit.
 */
const MAX_TOOL_CALLS_PER_ROUND = 8;

const TIMESTAMP_TAG = /<t:(\d+)(?::[a-zA-Z])?>/g;

/** Timestamp tags in a reply that no tool, member or earlier message gave: the model made up the time. */
function inventedTags(reply: string, messages: any[]): string[] {
  const known = JSON.stringify(messages);
  return [...reply.matchAll(TIMESTAMP_TAG)].filter(([, unix]) => !known.includes(`<t:${unix}`)).map(([tag]) => tag);
}

/** Who is asking and what conversation they are continuing. */
export interface AskContext {
  authorId: string;
  authorName: string;
  isDM: boolean;
  /** Channel the message was sent in (DM or server channel). */
  channelId?: string;
  /** Stored conversation being continued (no system prompt), if any. */
  history?: any[];
}

export interface AskResult {
  response: string;
  /** The conversation to store for the next turn (no system prompt). */
  messages: any[];
  /** Actions waiting for the member to press a Confirm button. */
  pendingActions: PendingAction[];
}

export class OllamaAI {
  private openai: OpenAI;
  private readonly model = process.env.OLLAMA_MODEL || "gemma4:cloud";

  constructor() {
    this.openai = new OpenAI({
      baseURL: process.env.OLLAMA_BASE_URL || "https://ollama.com/v1",
      apiKey: requiredEnv("OLLAMA_AI_KEY"),
      timeout: OLLAMA_REQUEST_TIMEOUT_MS,
      // ask() and rewriteDate() run their own backoff; SDK retries on top of
      // those multiplied the attempts (and the wait) up to 3x.
      maxRetries: 0,
    });
  }

  /**
   * Rewrites a loosely worded date/time as a plain phrase ("sunday 20:00") for
   * TimeParser, which works out the date. Null when it isn't a date/time.
   */
  public async rewriteDate(input: string, timezone: string): Promise<string | null> {
    const messages = buildRewriteMessages(input, timezone);
    const maxRetries = 2;

    let retries = 0;
    while (retries <= maxRetries) {
      try {
        const result = await this.openai.chat.completions.create({
          model: this.model,
          messages,
          temperature: 0,
          // Room for a model that thinks first; the answer itself is a few words.
          max_tokens: 1024,
        });
        const text = result.choices[0]?.message?.content?.trim() || "INVALID";
        log.debug(`Ollama rewrote the date "${input}" as:`, text);
        return text.includes("INVALID") ? null : text.replace(/^["'`]+|["'`.]+$/g, "");
      } catch (error: any) {
        const isRetryable = error.status === 503 || error.status === 429 || error.status >= 500 || error.message?.includes("503");

        if (isRetryable && retries < maxRetries) {
          retries++;
          const delay = Math.pow(2, retries) * 1000;
          log.warn(`Ollama date parsing failed, retrying in ${delay}ms... (Attempt ${retries}/${maxRetries}): ${error.message}`);
          await this.wait(delay);
          continue;
        }

        log.error("Error in Ollama date parsing:", error);
        return null;
      }
    }
    return null;
  }

  private async wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Builds the per-turn context the model can't know by itself: now, who's asking, their timezone. */
  private buildContextPrompt(ctx: AskContext, timezone: string | null): string {
    const zone = timezone ?? "UTC";
    const now = moment.tz(zone);
    let text = "Current context:\n";
    text += `- Now: ${now.format("dddd D MMMM YYYY, HH:mm")} in ${zone} (${now.toISOString()})\n`;
    text += `- Member talking to you: ${ctx.authorName} (Discord ID ${ctx.authorId})\n`;
    text += timezone
      ? `- Their timezone: ${timezone}. Interpret times they mention in this timezone.\n`
      : "- Their timezone: not set, so times are shown in UTC. If they talk about times, suggest setting their timezone (you can do it with setTimezone).\n";
    text += ctx.isDM ? "- Channel: direct message with you\n" : "- Channel: a server channel, visible to other members\n";
    return text;
  }

  /**
   * Answers a member's message. `ctx.history` is the stored conversation being
   * continued (without system prompt). The returned `messages` are what to store
   * for the next turn; `pendingActions` need a Confirm button under the reply.
   */
  public async ask(question: string, ctx: AskContext): Promise<AskResult> {
    const timezone = await getMemberTimezone(ctx.authorId);
    const history = ctx.history ?? [];
    const messages: any[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "system", content: this.buildContextPrompt(ctx, timezone) },
      ...history,
      { role: "user", content: question },
    ];
    // Everything after the two system messages is the conversation to store.
    const conversation = () => messages.slice(2);
    const toolCtx: ToolContext = {
      authorId: ctx.authorId,
      timezone,
      pendingActions: [],
      channelId: ctx.channelId,
      isDM: ctx.isDM,
    };

    let retries = 0;
    const maxRetries = 1;
    const maxToolRounds = 5;
    let correction: { role: "system"; content: string } | null = null;

    for (let round = 0; round <= maxToolRounds; round++) {
      try {
        log.debug(`Sending question to Ollama (round ${round}): ${question}`);

        let result = await this.openai.chat.completions.create({
          model: this.model,
          messages: correction ? [...messages, correction] : messages,
          tools: TOOL_DEFINITIONS,
        });

        let responseMessage = result.choices[0].message;
        const invented = responseMessage.tool_calls?.length ? [] : inventedTags(responseMessage.content ?? "", messages);
        if (invented.length > 0) {
          log.warn(`Model made up timestamps: ${invented.join(" ")}`);
          if (!correction && round < maxToolRounds) {
            // Not stored: the conversation goes on as if the wrong reply never happened.
            correction = { role: "system", content: "Your reply had a <t:...> tag that no tool gave you, so its time is probably wrong. Call getTimestamp with the member's own words, then answer again." };
            continue;
          }
          responseMessage = { ...responseMessage, content: "I nearly made up a time there, and that never ends well. Give me the day and time again, or use /timestamp." };
        }
        messages.push(responseMessage);

        if (!responseMessage.tool_calls || responseMessage.tool_calls.length === 0) {
          // No more tool calls — return the final text response
          return {
            response: responseMessage.content || "I had an answer, I swear, but it came out as pure sea gibberish. Try again?",
            messages: conversation(),
            pendingActions: toolCtx.pendingActions,
          };
        }

        log.debug("Ollama requested tool calls:", responseMessage.tool_calls);

        for (const [index, call] of responseMessage.tool_calls.entries()) {
          // Every tool_call_id needs a reply or the next request is invalid.
          let content: string;
          if (index >= MAX_TOOL_CALLS_PER_ROUND) {
            content = `Skipped: at most ${MAX_TOOL_CALLS_PER_ROUND} tool calls per step.`;
          } else if (call.type === "function") {
            content = await this.handleFunctionCall(call.function, toolCtx);
          } else {
            content = "Tool not found.";
          }
          messages.push({
            tool_call_id: call.id,
            role: "tool",
            name: call.type === "function" ? call.function.name : "unknown",
            content,
          });
        }
        // Loop back to send tool outputs and get next response
      } catch (error: any) {
        const isRetryable = error.status === 429 || error.status >= 500;

        if (isRetryable && retries < maxRetries) {
          retries++;
          const delay = Math.pow(2, retries) * 1000;
          log.warn(`Ollama error ${error.status}. Retrying in ${delay}ms... (Attempt ${retries}/${maxRetries})`);
          await this.wait(delay);
          round--; // retry the same round
          continue;
        }

        log.error("Error in Ollama ask method:", error);
        return {
          response: "My brain just hit a reef. Give it a moment and try again.",
          messages: conversation(),
          pendingActions: [],
        };
      }
    }

    return {
      response: "I went down a rabbit hole of lookups and never came back out with an answer. Try asking that a different way?",
      messages: conversation(),
      pendingActions: [],
    };
  }

  /** Runs a tool the model called. Never throws: a failure is an answer the model can work with. */
  private async handleFunctionCall(call: any, ctx: ToolContext): Promise<string> {
    try {
      if (CONFIRMED_TOOLS.has(call.name)) {
        return await requestConfirmation(call.name, call.arguments, ctx);
      }
      return await this.runTool(call.name, call.arguments, ctx);
    } catch (error) {
      log.error(`AI tool ${call.name} failed:`, error);
      return `Error: ${call.name} failed. Tell the member it didn't work and to try again later.`;
    }
  }

  /** Runs an action the member confirmed with its button. Returns a message for the member. */
  public async runConfirmedAction(action: PendingAction): Promise<string> {
    const timezone = await getMemberTimezone(action.userId);
    return await this.runTool(action.tool, action.args, { authorId: action.userId, timezone, pendingActions: [] });
  }

  private async runTool(name: string, args: any, ctx: ToolContext): Promise<string> {
    const handler = TOOL_HANDLERS[name];
    if (!handler) {
      log.warn(`Model called unknown tool "${name}"`);
      return "Tool not found.";
    }
    return await handler(args, ctx);
  }
}
