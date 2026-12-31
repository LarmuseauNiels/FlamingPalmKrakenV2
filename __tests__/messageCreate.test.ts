import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import messageCreate from "../events/messageCreate";
import { AskContext } from "../components/OllamaAI";
import { textOf } from "./helpers/discord";
import { settle, withEnv } from "./helpers/env";
import { raidWorld } from "./helpers/raids";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

/** A bot whose AI answers with `answer`; `asked` is what it was asked. */
function chat(answer: () => Promise<string> | string = () => "Sure") {
  const w = raidWorld();
  const asked: { question: string; ctx: AskContext }[] = [];
  w.client.ollamaAI.ask = async (question: string, ctx: AskContext) => {
    asked.push({ question, ctx });
    return { response: await answer(), messages: [], pendingActions: [] };
  };
  const replies: string[] = [];
  const reactions: string[] = [];
  const message = (more: object = {}): any => ({
    id: "in-1", author: w.client.users.cache.get("m1"), member: null, content: "hi", channelId: "dm1", channel: {}, guild: null, reference: null,
    mentions: { has: () => false, users: new Collection(), members: null, repliedUser: null },
    react: async (emoji: string) => void reactions.push(emoji),
    reply: async (m: any) => (replies.push(textOf(m)), { id: `out-${replies.length}` }),
    ...more,
  });
  const receive = async (more: object = {}) => {
    await new messageCreate().execute(message(more));
    await settle();
  };
  return { ...w, asked, replies, reactions, receive };
}
/** A server message that mentions Kraken in reply to `referenced`. */
const replyTo = (w: ReturnType<typeof chat>, fetchReference: () => Promise<any>) => ({
  guild: w.guild, content: "<@100000000000000002> what is this?", reference: { messageId: "m-1" }, fetchReference,
  mentions: { has: () => true, users: new Collection(), members: null, repliedUser: null },
});

test("memes get a thumbs up and down, other channels and bots nothing", async () => {
  await withEnv({ MEMES_CHANNEL: "memes" }, async () => {
    const w = chat();
    await w.receive({ channelId: "memes", guild: w.guild });
    assert.deepEqual(w.reactions, ["👍", "👎"]);
    await w.receive({ channelId: "chat", guild: w.guild });
    await w.receive({ channelId: "memes", guild: w.guild, author: { id: "9", bot: true } });
    assert.equal(w.reactions.length, 2);
    assert.deepEqual([w.asked, w.replies], [[], []]);
    // Without permission to react the bot carries on.
    await w.receive({ channelId: "memes", react: async () => { throw new Error("Missing Permissions"); } });
    assert.deepEqual(w.replies, ["Sure"]);
  });
});

test("asked about a message with embeds, Kraken reads their text too, up to a limit", async () => {
  const w = chat();
  const author = w.client.users.cache.get("m2");
  await w.receive(replyTo(w, async () => ({
    author, member: { displayName: "Raid Boss" }, content: "New raid!",
    embeds: [{ title: "Vault", description: "Bring potions", fields: [{ name: "Players", value: "3/4" }] }],
  })));
  assert.match(w.asked[0].question, /message from Raid Boss:\n"""\nNew raid!\nVault\nBring potions\nPlayers: 3\/4\n"""\)\n\nwhat is this\?$/);
  await w.receive(replyTo(w, async () => ({ author, member: null, content: "x".repeat(4000), embeds: [] })));
  assert.match(w.asked[1].question, /\n"""\nx{1500}…\n"""/);
});

test("a replied-to message that is gone doesn't stop the answer", async () => {
  const w = chat();
  await w.receive(replyTo(w, async () => { throw new Error("Unknown Message"); }));
  assert.equal(w.asked[0].question, "what is this?");
  assert.deepEqual(w.replies, ["Sure"]);
});

test("a bare mention still asks something", async () => {
  const w = chat();
  await w.receive({ ...replyTo(w, async () => null), reference: null, content: "<@100000000000000002>" });
  assert.match(w.asked[0].question, /without saying anything else/);
});

test("an empty answer is owned up to", async () => {
  const w = chat(() => "");
  await w.receive();
  assert.match(w.replies[0], /nothing came out/);
  assert.equal(w.db.tables.AiConversation.length, 0);
});

test("an answer whose conversation can't be saved is still sent", async () => {
  const w = chat();
  w.db.before("aiConversation.upsert", () => { throw new Error("db down"); });
  await w.receive();
  assert.deepEqual(w.replies, ["Sure"]);
});

test("Kraken shows as typing until it has answered, also when typing isn't allowed", async () => {
  let finish!: (text: string) => void;
  const w = chat(() => new Promise<string>((resolve) => (finish = resolve)));
  mock.timers.reset();
  mock.timers.enable({ apis: ["setInterval"] });
  let typed = 0;
  const waiting = w.receive({ channel: { sendTyping: async () => { typed++; throw new Error("Missing Permissions"); } } });
  await settle();
  assert.equal(typed, 1);
  mock.timers.tick(16_000);
  assert.equal(typed, 3, "Discord's indicator fades after 10 seconds");
  finish("Done");
  await waiting;
  mock.timers.tick(60_000);
  assert.equal(typed, 3);
  assert.deepEqual(w.replies, ["Done"]);
});
