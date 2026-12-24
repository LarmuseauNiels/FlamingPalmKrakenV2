/**
 * Compares Ollama cloud models and prompting strategies at reading dates and
 * times, on the scenarios in __tests__/helpers/timeScenarios.ts. It talks to
 * the real API and costs tokens, so it is run by hand and is not part of
 * `npm test`.
 *
 *   npx tsc
 *   OLLAMA_AI_KEY=... node bin/scripts/benchmarkTimeParsing.js --only-ai --limit 5   # cheap first try
 *   OLLAMA_AI_KEY=... node bin/scripts/benchmarkTimeParsing.js --repeat 3 --out /tmp/bench.json
 *   node bin/scripts/benchmarkTimeParsing.js --list-models                           # needs no key
 *
 * Options: --models a,b  --strategies x,y  --only-ai  --limit N  --repeat N  --concurrency N  --out file.json
 * Env: OLLAMA_AI_KEY, OLLAMA_BASE_URL (default https://ollama.com/v1)
 *
 * A model may carry a thinking effort: `mimo-v2.6-flash@none`. Without one it
 * gets the model's own default, as the bot does, which for many is slow.
 *
 * Every scenario ends as one of:
 *   correct    the expected moment (same minute), or a refusal where one was expected
 *   wrong      a confident wrong date, or a date for something that isn't one: the worst case
 *   rejected   refused a valid date
 *   no answer  cut off by the token limit, an empty reply, or still calling tools after the last round
 *   error      the API failed even after retries; left out of correct %
 * Latency covers the successful requests of a scenario, without failed attempts and backoff.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import moment from "moment-timezone";
import OpenAI from "openai";
import { TIME_SCENARIOS } from "../__tests__/helpers/timeScenarios";
import { buildRewriteMessages } from "../components/ai/timePrompt";
import { SYSTEM_PROMPT, TOOL_DEFINITIONS } from "../components/ai/toolDefinitions";
import { TimeParser } from "../utils/TimeParser";

/** Small or fast models that can call tools. gemma4:cloud is the bot's default (the same model as gemma4:31b). */
const DEFAULT_MODELS = [
  "gemma4:cloud",
  "gpt-oss:20b@low",
  "gpt-oss:120b@low",
  "nemotron-3.5-super@none",
  "mimo-v2.6-flash@none",
  "glm-5.3-flash@low",
  "minimax-m3.1-flash@none",
  "deepseek-v4.1-flash@none",
];
/** Same as the bot: slower than this and a member gets no answer. */
const REQUEST_TIMEOUT_MS = 60_000;
/** Thinking counts towards this, so the 30 the bot used would cut off every thinking model. */
const MAX_TOKENS = 4096;
const MAX_TOOL_ROUNDS = 3;
const MAX_RETRIES = 4;

type Scenario = (typeof TIME_SCENARIOS)[number];
type Outcome = "correct" | "wrong" | "rejected" | "no answer" | "error";

/** What a strategy made of one scenario. */
interface Answer {
  got: moment.Moment | null;
  /** What the model said or passed to the tool, to explain a wrong answer. */
  said: string;
  /** chat only: the tool argument was not the member's own wording. */
  altered?: boolean;
}

interface Result {
  model: string;
  strategy: string;
  group: string;
  input: string;
  zone: string;
  now: string;
  expected: string | null;
  got: string | null;
  outcome: Outcome;
  said: string;
  altered?: boolean;
  latencyMs: number;
  tokensIn: number;
  tokensOut: number;
}

/** The model produced nothing to judge; not the same as saying INVALID. */
class NoAnswer extends Error {}

/** The conversation with one model about one scenario: sends requests and adds up what they cost. */
class Session {
  latencyMs = 0;
  tokensIn = 0;
  tokensOut = 0;
  private readonly model: string;
  private readonly effort?: string;

  constructor(private readonly openai: OpenAI, model: string) {
    [this.model, this.effort] = model.split("@");
  }

  async send(messages: any[], options: object = { temperature: 0, max_tokens: MAX_TOKENS }): Promise<any> {
    const body: any = { model: this.model, messages, ...options };
    if (this.effort) body.reasoning_effort = this.effort;

    for (let attempt = 0; ; attempt++) {
      const started = performance.now();
      try {
        const result = await this.openai.chat.completions.create(body);
        this.latencyMs += performance.now() - started;
        this.tokensIn += result.usage?.prompt_tokens ?? 0;
        this.tokensOut += result.usage?.completion_tokens ?? 0;

        const choice = result.choices?.[0];
        if (choice?.finish_reason === "length") throw new NoAnswer("cut off by the token limit");
        const message: any = choice?.message;
        // Some models put their thinking in the text instead of a separate field.
        const text = (message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        if (!text && !message?.tool_calls?.length) throw new NoAnswer("empty reply");
        return { ...message, text };
      } catch (error: any) {
        const dropped = error instanceof OpenAI.APIConnectionError && !(error instanceof OpenAI.APIConnectionTimeoutError);
        const retryable = error.status === 429 || error.status >= 500 || dropped;
        if (!retryable || attempt >= MAX_RETRIES) throw error;
        const retryAfterMs = Number(error.headers?.get?.("retry-after")) * 1000 || 0;
        const backoffMs = 1000 * 2 ** attempt * (1 + Math.random() / 2);
        await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(retryAfterMs, backoffMs), 60_000)));
      }
    }
  }
}

const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/;

/** Reads a reply that should be an ISO date or INVALID, like the bot's old parseDate did. */
function readIso(text: string, zone: string): Answer {
  const iso = text.includes("INVALID") ? undefined : text.match(ISO_RE)?.[0];
  const got = iso ? moment.tz(iso, zone) : null;
  return { got: got?.isValid() ? got : null, said: text };
}

/** The prompt parseDate in components/OllamaAI.ts used before the rewrite, with the scenario's `now`. */
function isoMessages({ input, zone, now }: Scenario, extraContext = ""): any[] {
  const system =
    `You are a precise date/time parser. Your sole task is to convert natural-language date/time expressions into ISO 8601 strings.\n\n` +
    `Output rules:\n` +
    `- Return ONLY a single ISO 8601 string in this exact format: YYYY-MM-DDTHH:mm:ss±HH:MM\n` +
    `- Include the UTC offset that corresponds to the user's timezone, accounting for DST\n` +
    `- Return exactly the word INVALID if the input cannot reasonably be interpreted as a date or time\n` +
    `- Output nothing else — no explanation, no markdown, no surrounding text\n\n` +
    `Parsing rules:\n` +
    `- Time-only input (e.g. "18:30", "6pm") → use today's date in the user's timezone\n` +
    `- Date without year → use the current year; if that date has already passed, use next year\n` +
    `- Relative expressions ("tomorrow", "next Monday", "in 2 hours") → resolve against the current date/time\n` +
    `- When a date/time is ambiguous, prefer the nearest future occurrence`;
  const user =
    `Current UTC date/time: ${new Date(now).toISOString()}\n` +
    `User timezone: ${zone}\n` +
    `Current date/time there: ${moment.tz(now, zone).format("dddd YYYY-MM-DDTHH:mm:ssZ")}\n\n` +
    extraContext +
    `Examples (illustrative — "now" = 2026-05-25T20:00:00Z, timezone Europe/Brussels = UTC+2 in summer):\n` +
    `  "18:30"           → 2026-05-25T18:30:00+02:00\n` +
    `  "tomorrow 9am"    → 2026-05-26T09:00:00+02:00\n` +
    `  "15/03 18:30"     → 2026-03-15T18:30:00+01:00\n` +
    `  "next Friday 3pm" → 2026-05-29T15:00:00+02:00\n` +
    `  "in 2 hours"      → 2026-05-25T22:00:00+02:00\n` +
    `  "dog"             → INVALID\n\n` +
    `Parse this input: "${input}"`;
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/** Today and the 13 days after it, with weekdays, so the model needn't count them. */
function calendar({ zone, now }: Scenario): string {
  const days = Array.from({ length: 14 }, (_, i) => moment.tz(now, zone).add(i, "days").format("dddd YYYY-MM-DD (Z)"));
  days[0] += " = today";
  days[1] += " = tomorrow";
  return `The next 14 days there:\n${days.map((day) => `  ${day}\n`).join("")}\n`;
}

const RESOLVE_DATE_TOOL = {
  type: "function",
  function: {
    name: "resolve_date",
    description: "Works out the exact date for a plain date/time phrase in the user's timezone. It knows the current date, so never calculate a date yourself.",
    parameters: {
      type: "object",
      properties: {
        phrase: {
          type: "string",
          description: "A plain English phrase, e.g. 'sunday 20:00', 'tomorrow 9am', '15/03 18:30', 'in 2 hours'",
        },
      },
      required: ["phrase"],
    },
  },
};

/** Arguments of a tool call; models sometimes send broken JSON. */
function toolArgs(call: any): any {
  try {
    return JSON.parse(call.function.arguments) ?? {};
  } catch {
    return {};
  }
}

function parseLocal(text: string, { zone, now }: Scenario): moment.Moment | null {
  const parsed = TimeParser.parseLocal(text, zone, new Date(now));
  // Invalid means understood but impossible: a refusal, like null.
  return parsed?.isValid() ? parsed : null;
}

const STRATEGIES: Record<string, (scenario: Scenario, session: Session) => Promise<Answer>> = {
  iso: async (scenario, session) => readIso((await session.send(isoMessages(scenario))).text, scenario.zone),

  "iso-calendar": async (scenario, session) =>
    readIso((await session.send(isoMessages(scenario, calendar(scenario)))).text, scenario.zone),

  // Same settings, clean-up and check as OllamaAI.rewriteDate and TimeParser.parse.
  rewrite: async (scenario, session) => {
    const { input, zone, now } = scenario;
    const { text } = await session.send(buildRewriteMessages(input, zone, new Date(now)), { temperature: 0, max_tokens: 1024 });
    if (text.includes("INVALID")) return { got: null, said: text };
    const phrase = text.replace(/^["'`]+|["'`.]+$/g, "");
    const parsed = parseLocal(phrase, scenario);
    return { got: parsed && TimeParser.isFaithful(input, phrase, parsed, new Date(now)) ? parsed : null, said: phrase };
  },

  tool: async (scenario, session) => {
    const { zone, now, input } = scenario;
    const messages: any[] = [
      {
        role: "system",
        content:
          "You turn what a member wrote into a date and time. Rewrite it as a plain phrase and call resolve_date with it. " +
          "If the tool can't read the phrase, try once more with a simpler one. " +
          "Then reply with ONLY the ISO 8601 string the tool returned, unchanged, or the word INVALID if the text is not a date or time.",
      },
      { role: "user", content: `Now: ${moment.tz(now, zone).format("dddd YYYY-MM-DDTHH:mm:ssZ")} (${zone})\nText: "${input}"` },
    ];
    const phrases: string[] = [];
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const message = await session.send(messages, { temperature: 0, max_tokens: MAX_TOKENS, tools: [RESOLVE_DATE_TOOL] });
      if (!message.tool_calls?.length) {
        const said = phrases.length ? `resolve_date(${phrases.join("; ")}) then ${message.text}` : `no tool call: ${message.text}`;
        return { ...readIso(message.text, zone), said };
      }
      messages.push({ role: "assistant", content: message.content ?? "", tool_calls: message.tool_calls });
      for (const call of message.tool_calls) {
        const phrase = String(toolArgs(call).phrase ?? "");
        phrases.push(phrase);
        const resolved = parseLocal(phrase, scenario);
        const content = resolved ? resolved.format("YYYY-MM-DDTHH:mm:ssZ (dddd)") : "Could not read that phrase.";
        messages.push({ role: "tool", tool_call_id: call.id, content });
      }
    }
    throw new NoAnswer(`still calling tools after ${MAX_TOOL_ROUNDS} rounds: ${phrases.join("; ")}`);
  },

  chat: async (scenario, session) => {
    const { zone, now, input } = scenario;
    const local = moment.tz(now, zone);
    // Same as OllamaAI.buildContextPrompt, which is private and uses the real clock.
    const context =
      "Current context:\n" +
      `- Now: ${local.format("dddd D MMMM YYYY, HH:mm")} in ${zone} (${local.toISOString()})\n` +
      "- Member talking to you: Tester (Discord ID 100000000000000000)\n" +
      `- Their timezone: ${zone}. Interpret times they mention in this timezone.\n` +
      "- Channel: direct message with you\n";
    const messages: any[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "system", content: context },
      { role: "user", content: `give me a timestamp for ${input}` },
    ];
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      // Like the bot: no temperature and no token limit.
      const message = await session.send(messages, { tools: TOOL_DEFINITIONS });
      const call = message.tool_calls?.find((c: any) => c.function?.name === "getTimestamp");
      if (call) {
        const said = String(toolArgs(call).datetime ?? "");
        const plain = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
        return { got: parseLocal(said, scenario), said: `getTimestamp(${said})`, altered: plain(said) !== plain(input) };
      }
      if (!message.tool_calls?.length) {
        // A model that writes the tag itself still shows the member a date.
        const tag = message.text.match(/<t:(\d+)(?::\w)?>/);
        return { got: tag ? moment.unix(Number(tag[1])).tz(zone) : null, said: `no getTimestamp call: ${message.text}` };
      }
      messages.push({ role: "assistant", content: message.content ?? "", tool_calls: message.tool_calls });
      for (const other of message.tool_calls) {
        const content = other.function?.name === "getTimezone" ? `Their timezone is ${zone}.` : "Not available right now.";
        messages.push({ role: "tool", tool_call_id: other.id, content });
      }
    }
    throw new NoAnswer(`no getTimestamp call within ${MAX_TOOL_ROUNDS} rounds`);
  },
};

function judge(expected: string | null, got: moment.Moment | null): Outcome {
  if (!got) return expected ? "rejected" : "correct";
  return expected && moment(expected).isSame(got, "minute") ? "correct" : "wrong";
}

async function runOne(openai: OpenAI, model: string, strategy: string, scenario: Scenario): Promise<Result> {
  const session = new Session(openai, model);
  let answer: Answer = { got: null, said: "" };
  let outcome: Outcome;
  try {
    answer = await STRATEGIES[strategy](scenario, session);
    outcome = judge(scenario.expected, answer.got);
  } catch (error: any) {
    // A bad key fails every request the same way: stop instead of reporting it as results.
    if (error.status === 401) throw new Error("The API refused OLLAMA_AI_KEY (401).");
    // Anything else that isn't the API's doing is a bug here and must not pass for a result.
    if (!(error instanceof NoAnswer || error instanceof OpenAI.APIError)) throw error;
    outcome = error instanceof NoAnswer ? "no answer" : "error";
    answer.said = error.message.split(process.env.OLLAMA_AI_KEY!.trim()).join("[key]");
  }
  const { group, input, zone, now, expected } = scenario;
  return {
    model, strategy, group, input, zone, now, expected, outcome,
    got: answer.got?.toISOString() ?? null,
    said: answer.said,
    altered: answer.altered,
    latencyMs: Math.round(session.latencyMs),
    tokensIn: session.tokensIn,
    tokensOut: session.tokensOut,
  };
}

/** Runs the jobs `concurrency` at a time, results in job order. */
async function runPool<T>(jobs: (() => Promise<T>)[], concurrency: number): Promise<T[]> {
  const results: T[] = new Array(jobs.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await jobs[index]();
      if (++done % 25 === 0 || done === jobs.length) console.error(`${done}/${jobs.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  return results;
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

/** Nearest-rank percentile. */
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
const withWeekday = (iso: string | null, zone: string) => (iso ? moment.tz(iso, zone).format("ddd YYYY-MM-DD HH:mm") : "not a date");

function printSummary(results: Result[]): void {
  const rows = [...groupBy(results, (r) => `${r.model} ${r.strategy}`).values()].map((group) => {
    const count = (outcome: Outcome) => group.filter((r) => r.outcome === outcome).length;
    const reached = group.filter((r) => r.outcome !== "error");
    const latencies = reached.map((r) => r.latencyMs);
    const average = (key: "tokensIn" | "tokensOut") =>
      reached.length ? Math.round(reached.reduce((sum, r) => sum + r[key], 0) / reached.length) : "-";
    const calls = group.filter((r) => r.altered !== undefined);
    return {
      model: group[0].model,
      strategy: group[0].strategy,
      runs: group.length,
      "correct %": reached.length ? ((100 * count("correct")) / reached.length).toFixed(1) : "-",
      wrong: count("wrong"),
      rejected: count("rejected"),
      "no answer": count("no answer"),
      errors: count("error"),
      median: reached.length ? seconds(percentile(latencies, 0.5)) : "-",
      p95: reached.length ? seconds(percentile(latencies, 0.95)) : "-",
      "tokens in": average("tokensIn"),
      "tokens out": average("tokensOut"),
      altered: calls.length ? `${calls.filter((r) => r.altered).length}/${calls.length}` : "",
    };
  });
  console.table(rows);
  console.log("correct % leaves out API errors. Tokens are averages per scenario. altered: chat runs where the model reworded the input.");
}

/** Lists the runs with this outcome, repeats of the same one folded together. */
function printDetails(title: string, results: Result[], describe: (r: Result) => string): void {
  if (!results.length) return;
  console.log(`\n${title} (${results.length})`);
  for (const [key, group] of groupBy(results, (r) => `${r.model} ${r.strategy}`)) {
    console.log(`  ${key}`);
    for (const [line, same] of groupBy(group, describe)) console.log(`    ${same.length > 1 ? `${same.length}x ` : ""}${line}`);
  }
}

/** What the rules manage without a model: an AI strategy has to beat this. */
function printRulesOnly(scenarios: Scenario[]): void {
  const outcomes = scenarios.map((s) => judge(s.expected, parseLocal(s.input, s)));
  const count = (outcome: Outcome) => outcomes.filter((o) => o === outcome).length;
  console.log(`Rules only, no model: ${count("correct")}/${scenarios.length} correct, ${count("wrong")} wrong, ${count("rejected")} rejected.`);
}

async function listModels(baseURL: string): Promise<void> {
  const get = async (url: string) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return (await response.json()) as any;
  };
  const { data } = await get(`${baseURL}/models`);
  // What a model can do is only in Ollama's own API; do without on other servers.
  const tags = await get(`${baseURL.replace(/\/v1$/, "")}/api/tags`).catch(() => ({ models: [] }));
  const capabilities = new Map<string, string[]>(tags.models.map((m: any) => [m.name, m.capabilities ?? []]));
  for (const id of data.map((m: any) => m.id).sort()) console.log(`${id.padEnd(30)} ${capabilities.get(id)?.join(", ") ?? ""}`);
}

function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`--${name} must be a whole number above 0, got "${value}"`);
  return Number(value);
}

const list = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      models: { type: "string", default: DEFAULT_MODELS.join(",") },
      strategies: { type: "string", default: Object.keys(STRATEGIES).join(",") },
      "only-ai": { type: "boolean", default: false },
      limit: { type: "string" },
      repeat: { type: "string" },
      concurrency: { type: "string" },
      out: { type: "string" },
      "list-models": { type: "boolean", default: false },
    },
  });
  const baseURL = (process.env.OLLAMA_BASE_URL || "https://ollama.com/v1").replace(/\/+$/, "");
  if (args["list-models"]) return listModels(baseURL);

  const models = list(args.models);
  const strategies = list(args.strategies);
  const unknown = strategies.filter((name) => !Object.keys(STRATEGIES).includes(name));
  if (unknown.length) throw new Error(`Unknown strategy: ${unknown.join(", ")}. Choose from ${Object.keys(STRATEGIES).join(", ")}.`);
  const repeat = positiveInt("repeat", args.repeat, 1);
  // Ollama's Pro plan runs 3 requests at once and queues the rest, which would count as latency.
  const concurrency = positiveInt("concurrency", args.concurrency, 2);
  const scenarios = TIME_SCENARIOS.filter((s) => !args["only-ai"] || s.needsAi).slice(0, positiveInt("limit", args.limit, Infinity));

  const apiKey = process.env.OLLAMA_AI_KEY?.trim();
  if (!apiKey) throw new Error("Set OLLAMA_AI_KEY to run the benchmark (only --list-models works without it).");
  if (!models.length || !strategies.length || !scenarios.length) throw new Error("Nothing to run: no models, strategies or scenarios left.");
  // Fail now rather than after a long paid run.
  if (args.out) writeFileSync(args.out, "[]\n");

  const openai = new OpenAI({ baseURL, apiKey, timeout: REQUEST_TIMEOUT_MS, maxRetries: 0 });
  const jobs = models.flatMap((model) =>
    strategies.flatMap((strategy) =>
      Array.from({ length: repeat }, () => scenarios.map((scenario) => () => runOne(openai, model, strategy, scenario))).flat()
    )
  );
  console.log(`${scenarios.length} scenarios x ${repeat}, ${models.length} models, ${strategies.length} strategies: ${jobs.length} runs on ${baseURL}`);
  printRulesOnly(scenarios);

  const results = await runPool(jobs, concurrency);
  if (args.out) writeFileSync(args.out, JSON.stringify(results, null, 2) + "\n");

  printSummary(results);
  const withOutcome = (outcome: Outcome) => results.filter((r) => r.outcome === outcome);
  const oneLine = (text: string) => JSON.stringify(text.length > 120 ? `${text.slice(0, 120)}…` : text);
  printDetails("Wrong answers", withOutcome("wrong"), (r) =>
    `"${r.input}" [${r.group}, ${r.zone}, now ${withWeekday(r.now, r.zone)}] expected ${withWeekday(r.expected, r.zone)}, ` +
    `got ${withWeekday(r.got, r.zone)}; model said ${oneLine(r.said)}`);
  printDetails("No answer", withOutcome("no answer"), (r) => r.said);
  printDetails("API errors", withOutcome("error"), (r) => r.said);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
