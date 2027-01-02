import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import { send, withHandlers } from "./helpers/bot";
import { componentsOf, fakeChannel, render, textOf } from "./helpers/discord";
import { settle, withEnv } from "./helpers/env";
import { HOUR, NOW, inHours, raidWorld, RaidSeed } from "./helpers/raids";
import { AskContext, OllamaAI } from "../components/OllamaAI";
import { AiConversationStore } from "../components/AiConversationStore";
import messageCreate from "../events/messageCreate";

const BOT_ID = "100000000000000002";
const PelicanStatusMonitor = require("../modules/PelicanStatusMonitor.js");

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

type Call = [name: string, args: unknown];
type Turn = string | Call[] | Error | (() => Promise<string>);

/** A bot whose model plays back `turns`; `requests` is what the model was sent. */
function assistant(turns: Turn[], raids: RaidSeed[] = [], users = {}) {
  const w = withHandlers(raidWorld(raids, users));
  const ai: any = new OllamaAI();
  const requests: any[] = [];
  const waits: number[] = [];
  ai.wait = async (ms: number) => void waits.push(ms);
  ai.openai = {
    chat: {
      completions: {
        async create(request: any) {
          requests.push(structuredClone(request.messages));
          const turn = turns.length > 1 ? turns.shift()! : turns[0];
          if (turn instanceof Error) throw turn;
          if (typeof turn === "function") return { choices: [{ message: { role: "assistant", content: await turn() } }] };
          const message = typeof turn === "string"
            ? { role: "assistant", content: turn }
            : {
                role: "assistant",
                content: "",
                tool_calls: turn.map(([name, args], i) => ({
                  id: `call-${requests.length}-${i}`,
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                })),
              };
          return { choices: [{ message }] };
        },
      },
    },
  };
  w.client.ollamaAI = ai;
  const ask = (question: string, ctx: Partial<AskContext> = {}) =>
    (ai as OllamaAI).ask(question, { authorId: "m1", authorName: "Player1", isDM: false, channelId: "c1", ...ctx });
  /** What the tools answered in the model's latest request. */
  const toolReplies = () => requests[requests.length - 1].filter((m: any) => m.role === "tool").map((m: any) => m.content);
  return { ...w, ai, ask, requests, waits, toolReplies };
}

const apiError = (status: number) => Object.assign(new Error(`status ${status}`), { status });

/** Every tool call is answered exactly once, right after the message that asked for it. */
function assertToolCallsAnswered(messages: any[]) {
  for (const [i, m] of messages.entries()) {
    if (!m.tool_calls?.length) continue;
    const answers = messages.slice(i + 1, i + 1 + m.tool_calls.length).map((a) => a.tool_call_id);
    assert.deepEqual(answers, m.tool_calls.map((c: any) => c.id));
  }
}

// --- the ask loop ------------------------------------------------------------------

test("the model is told who asks, their local time and where, and the history", async () => {
  const w = assistant(["Hi!"]);
  w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone = "Europe/Brussels";
  const history = [{ role: "user", content: "earlier" }, { role: "assistant", content: "yes" }];
  const result = await w.ask("hello", { history, isDM: true });
  assert.equal(result.response, "Hi!");
  const [system, context, ...conversation] = w.requests[0];
  assert.equal(system.role, "system");
  assert.match(context.content, /10 June 2026, 14:00 in Europe\/Brussels/);
  assert.match(context.content, /Player1 \(Discord ID m1\)/);
  assert.match(context.content, /direct message/);
  assert.deepEqual(conversation, [...history, { role: "user", content: "hello" }]);
  assert.deepEqual(result.messages.map((m) => m.content), ["earlier", "yes", "hello", "Hi!"], "stored without the system prompt");
});

test("without a timezone the model is told times are UTC", async () => {
  const w = assistant(["Hi!"]);
  await w.ask("hello");
  assert.match(w.requests[0][1].content, /12:00 in UTC[\s\S]*not set/);
});

test("tool results go back to the model before it answers", async () => {
  const w = assistant([[["getRaids", {}], ["getRaidDetails", { raidId: 7 }]], [["getMyRaids", {}]], "Deep Dungeon needs you."],
    [{ players: ["m1"] }]);
  const { response, messages } = await w.ask("any raids?");
  assert.equal(response, "Deep Dungeon needs you.");
  assert.match(w.requests[1].slice(-2)[0].content, /Raid: Deep Dungeon - ID: 7 - Status: Open .* - Attendees: 1\/4/);
  assert.match(w.toolReplies()[2], /Open raids still gathering players[\s\S]*Deep Dungeon/);
  assertToolCallsAnswered(messages);
});

test("a tool that doesn't exist or gets bad arguments is an answer, not a crash", async () => {
  const w = assistant([[["fly", {}], ["getRaidDetails", { raidId: "seven" }], ["getRaidDetails", { raidId: 99 }]], "Sorry"]);
  await w.ask("fly");
  assert.deepEqual(w.toolReplies(), ["Tool not found.", "A valid numeric raid ID is required.", "Raid 99 not found."]);
});

test("at most 8 tool calls run per step; the rest are answered as skipped", async () => {
  const w = assistant([Array.from({ length: 10 }, (): Call => ["getRaids", {}]), "ok"]);
  const { messages } = await w.ask("spam");
  const replies = w.toolReplies();
  assert.equal(replies.filter((r: string) => /No open raids/.test(r)).length, 8);
  assert.equal(replies.filter((r: string) => /Skipped: at most 8/.test(r)).length, 2);
  assertToolCallsAnswered(messages);
});

test("a model that keeps calling tools is stopped", async () => {
  const w = assistant([[["getRaids", {}]]]);
  const { response, messages, pendingActions } = await w.ask("loop");
  assert.match(response, /rabbit hole/);
  assert.equal(w.requests.length, 6);
  assert.deepEqual(pendingActions, []);
  assertToolCallsAnswered(messages);
});

test("a busy model is retried once; other errors aren't", async () => {
  for (const status of [429, 503]) {
    const w = assistant([apiError(status), "Back!"]);
    assert.equal((await w.ask("hi")).response, "Back!");
    assert.equal(w.waits.length, 1);
  }
  const down = assistant([apiError(503)]);
  assert.match((await down.ask("hi")).response, /hit a reef/);
  assert.equal(down.requests.length, 2);
  const denied = assistant([apiError(401), "never"]);
  assert.match((await denied.ask("hi")).response, /hit a reef/);
  assert.equal(denied.requests.length, 1);
});

test("an empty answer still says something", async () => {
  assert.match((await assistant([""]).ask("hi")).response, /Try again/);
});

test("a conversation can go on after a tool failed", async () => {
  const w = assistant([[["getRaids", {}], ["getStore", {}]], "Here you go"]);
  w.db.before("raids.findMany", () => { throw new Error("db down"); });
  const failed = await w.ask("raids?");
  assert.match(failed.response, /hit a reef|Here you go/);
  assertToolCallsAnswered(failed.messages);
  const [broken, store] = w.toolReplies();
  assert.match(broken, /getRaids failed/);
  assert.doesNotMatch(broken, /db down/);
  assert.match(store, /store/i);
});

// --- dates typed by members ----------------------------------------------------------

test("loose wording is rewritten as a plain phrase; nonsense and failures become null", async () => {
  const rewrite = async (...turns: Turn[]) => assistant(turns).ai.rewriteDate("zondagavond om acht", "Europe/Brussels");
  assert.equal(await rewrite("sunday 20:00"), "sunday 20:00");
  assert.equal(await rewrite('"sunday 20:00".'), "sunday 20:00");
  assert.equal(await rewrite("INVALID"), null);
  assert.equal(await rewrite(apiError(503), "sunday 20:00"), "sunday 20:00");
  assert.equal(await rewrite(apiError(503)), null);
});

test("a timestamp says which day it is, so a wrong one can be noticed", async () => {
  const w = assistant([[["getTimestamp", { datetime: "sunday 8pm" }]], "Sunday it is"]);
  await w.ask("give me a timestamp for sunday 8pm");
  assert.match(w.toolReplies()[0], /^"sunday 8pm" is Sun 14 Jun 2026 20:00/);
});

test("a timestamp the model made up never reaches the member", async () => {
  const fixed = assistant(["Sunday: <t:1798305600:F>", [["getTimestamp", { datetime: "sunday 8pm" }]], "Sunday: <t:1781467200:F>"]);
  const { response, messages } = await fixed.ask("give me a timestamp for sunday 8pm");
  assert.equal(response, "Sunday: <t:1781467200:F>");
  assert.doesNotMatch(JSON.stringify(messages), /1798305600|no tool gave you/);

  const stubborn = assistant(["Sunday: <t:1798305600:F>", "Sunday: <t:1798305600:F>"]);
  assert.match((await stubborn.ask("timestamp for sunday 8pm")).response, /made up a time/);

  const quoted = assistant(["That is <t:1700000000:R>"]);
  assert.equal((await quoted.ask("what is <t:1700000000:F>?")).response, "That is <t:1700000000:R>");
});

// --- tools that need a Confirm button --------------------------------------------------

test("creating, joining and leaving raids waits for a button", async () => {
  const w = assistant([[["createRaid", { title: "Vault", minPlayers: 3 }], ["joinRaid", { raidId: 7 }], ["leaveRaid", { raidId: 8 }]], "Press them"],
    [{ players: ["m2"] }, { id: 8, players: ["m2", "m1"] }]);
  const { pendingActions } = await w.ask("do it all");
  assert.deepEqual(pendingActions.map((a) => a.label), ['Create raid "Vault" (min 3)', 'Join "Deep Dungeon"', 'Leave "Deep Dungeon"']);
  assert.ok(pendingActions.every((a) => a.userId === "m1"));
  for (const reply of w.toolReplies()) assert.match(reply, /has NOT happened yet/);
  assert.equal(w.db.tables.Raids.length, 2);
  assert.deepEqual([w.players(7), w.players(8)], [["m2"], ["m2", "m1"]]);
});

test("no button for something that can't be done", async () => {
  const w = assistant([[
    ["joinRaid", { raidId: 7 }], ["joinRaid", { raidId: 8 }], ["joinRaid", { raidId: 9 }], ["leaveRaid", { raidId: 9 }],
    ["createRaid", { title: " " }], ["suggestRaidTime", { raidId: 8, datetime: "20:00" }], ["manageGameServer", { serverName: "Valheim", action: "stop" }],
  ], "No"], [{ players: ["m1"] }, { id: 8, status: 2, players: ["m2"] }, { id: 9, status: 4 }]);
  const { pendingActions } = await w.ask("x");
  assert.deepEqual(pendingActions, []);
  const [already, inviteOnly, closed, notIn, noTitle, notAttending, disabled] = w.toolReplies();
  assert.match(already, /already signed up/);
  assert.match(inviteOnly, /only members invited/);
  assert.match(closed, /no longer open/);
  assert.match(notIn, /not signed up/);
  assert.match(noTitle, /title is required/);
  assert.match(notAttending, /Only members signed up/);
  assert.match(disabled, /not enabled/);
});

test("the same action is offered once and at most four at a time", async () => {
  const raid = (n: number): Call => ["createRaid", { title: `Raid ${n}` }];
  const w = assistant([[raid(1), raid(1), raid(2), raid(3), raid(4), raid(5)], "ok"]);
  const { pendingActions } = await w.ask("many");
  assert.equal(pendingActions.length, 4);
  assert.match(w.toolReplies()[1], /already queued/);
  assert.match(w.toolReplies()[5], /Too many/);
  assert.equal(componentsOf({ components: AiConversationStore.buildConfirmRows(pendingActions) }).length, 5, "four plus Cancel fit one row");
});

test("a suggested time is read in the member's timezone; the past is refused", async () => {
  const w = assistant([[["suggestRaidTime", { raidId: 7, datetime: "12/06/2026 20:00" }], ["suggestRaidTime", { raidId: 7, datetime: "09/06/2026 20:00" }]], "ok"],
    [{ status: 2, players: ["m1", "m2"], options: [] }]);
  w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone = "America/New_York";
  const { pendingActions } = await w.ask("friday?");
  assert.deepEqual(pendingActions.map((a) => a.args), [{ raidId: 7, timestamp: "2026-06-13T00:00:00.000Z" }]);
  assert.match(pendingActions[0].label, /Fri 12 Jun 20:00 \(America\/New_York\)/);
  assert.match(w.toolReplies()[1], /in the past/);
});

test("game server power is role-based: starting needs one role, stopping the other", async () => {
  await withEnv({ PELICAN_START_ROLE_ID: "start", PELICAN_MANAGE_ROLE_ID: "manage" }, async () => {
    const ran: string[] = [];
    mock.method(PelicanStatusMonitor, "powerServer", async (name: string, signal: string) => (ran.push(`${signal} ${name}`), "Done"));
    const calls: Call[] = [["startGameServer", { serverName: "Valheim" }], ["manageGameServer", { serverName: "Valheim", action: "stop" }]];
    const w = assistant([calls, "ok"], [], { m1: { roles: [] }, m2: { roles: ["start"] }, m3: { roles: ["manage"] } });
    const as = async (authorId: string) => {
      w.ai.openai.chat.completions.create = assistant([calls, "ok"], [], {}).ai.openai.chat.completions.create;
      (globalThis as any).client = w.client;
      ran.length = 0;
      const { pendingActions } = await w.ask("power", { authorId });
      return { ran: [...ran], offered: pendingActions.map((a) => a.label), pendingActions };
    };
    assert.deepEqual({ ...(await as("m1")), pendingActions: 0 }, { ran: [], offered: [], pendingActions: 0 });
    assert.deepEqual({ ...(await as("m2")), pendingActions: 0 }, { ran: ["start Valheim"], offered: [], pendingActions: 0 });
    const manager = await as("m3");
    assert.deepEqual([manager.ran, manager.offered], [["start Valheim"], ["Stop Valheim"]]);

    // The role is checked again when the button is pressed.
    w.members.get("m3").roles.cache.clear();
    ran.length = 0;
    assert.match(await w.ai.runConfirmedAction(manager.pendingActions[0]), /does not have the role/);
    assert.deepEqual(ran, []);
  });
});

test("voting through the assistant saves the vote and can settle the raid", async () => {
  const seed: RaidSeed = {
    status: 2, min: 2, players: ["m1", "m2"],
    options: [{ id: 1, at: inHours(24) }, { id: 2, at: inHours(48), votes: ["m2", "m1"] }],
  };
  seed.options![1].votes = ["m2"];
  const w = assistant([[
    ["setRaidAvailability", { raidId: 7, available: ["Z"] }],
    ["setRaidAvailability", { raidId: 7, available: ["A"], unavailable: ["A"] }],
    ["setRaidAvailability", { raidId: 7, available: ["b"] }],
  ], "ok"], [seed]);
  await w.ask("B works");
  const [unknown, both, saved] = w.toolReplies();
  assert.match(unknown, /Unknown option letter\(s\): Z/);
  assert.match(both, /both/);
  assert.match(saved, /Vote saved\. Available: B\.[\s\S]*now scheduled/);
  assert.deepEqual(w.votes(2).sort(), ["m1", "m2"]);
  assert.equal(w.raid()!.Status, 3);
});

test("points, store and timezone tools answer for the member asking", async () => {
  const w = assistant([[["getMemberPoints", {}], ["getStore", {}], ["setTimezone", { timezone: "Asia/Tokyo" }], ["setTimezone", { timezone: "Mars" }]], "ok"]);
  w.db.add("Points", { userid: "m1", TotalPoints: 70 }, { userid: "m2", TotalPoints: 9999 });
  w.db.add("Reward", { RewardID: 1, Title: "Key", Description: "d", imageurl: "i", Price: 5, visible: true }, { RewardID: 2, Title: "Secret", Description: "d", imageurl: "i", Price: 5, visible: false });
  await w.ask("me");
  const [points, store, set, bad] = w.toolReplies();
  assert.match(points, /points: 70/);
  assert.match(store, /Key - Out of stock/);
  assert.doesNotMatch(store, /Secret/);
  assert.match(set, /set to Asia\/Tokyo/);
  assert.match(bad, /not a valid IANA/);
  assert.equal(w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone, "Asia/Tokyo");
});

// --- pressing the buttons --------------------------------------------------------------

async function offered(raids: RaidSeed[], calls: Call[]) {
  const w = assistant([calls, "Press"], raids);
  const { pendingActions, messages } = await w.ask("please");
  await AiConversationStore.save(["answer"], "c1", "m1", messages, pendingActions);
  const press = (user: string, what: number | "cancel") => send("button", { user, customId: `aiConfirm_${what}`, message: { id: "answer" } });
  return { ...w, press };
}

test("only the member who asked can confirm, and only once", async () => {
  const w = await offered([{ players: ["m2"] }], [["joinRaid", { raidId: 7 }]]);
  const other = await w.press("m3", 0);
  assert.match(other.shown(), /Only <@m1> can confirm/);
  assert.ok(other.isPrivate());
  assert.deepEqual(w.players(), ["m2"]);

  const mine = await w.press("m1", 0);
  assert.deepEqual(render(mine.answers[0]).components, [], "the button goes away");
  assert.match(mine.shown(), /Join "Deep Dungeon"[\s\S]*Successfully joined/);
  assert.deepEqual(w.players(), ["m2", "m1"]);
  assert.match((await w.press("m1", 0)).shown(), /expired/);
  assert.deepEqual(w.players(), ["m2", "m1"]);
});

test("with two buttons, pressing one leaves the other", async () => {
  const w = await offered([{ players: ["m2"] }], [["createRaid", { title: "Vault" }], ["joinRaid", { raidId: 7 }]]);
  const first = await w.press("m1", 1);
  assert.deepEqual(componentsOf(first.answers[0]).map((c) => c.custom_id), ["aiConfirm_0", "aiConfirm_cancel"]);
  assert.match((await w.press("m1", 1)).shown(), /already been handled/);
  assert.equal(w.db.tables.Raids.length, 1);
  await w.press("m1", 0);
  assert.equal(w.db.tables.Raids[1].Title, "Vault");
  assert.deepEqual(w.players(w.db.tables.Raids[1].ID), ["m1"]);
});

test("Cancel changes nothing and closes every button", async () => {
  const w = await offered([{ players: ["m2"] }], [["createRaid", { title: "Vault" }], ["joinRaid", { raidId: 7 }]]);
  assert.match((await w.press("m1", "cancel")).shown(), /nothing was changed/);
  assert.match((await w.press("m1", 0)).shown(), /expired/);
  assert.equal(w.db.tables.Raids.length, 1);
  assert.deepEqual(w.players(), ["m2"]);
});

test("an action is checked again when confirmed", async () => {
  const w = await offered([{ players: ["m2"] }], [["joinRaid", { raidId: 7 }]]);
  w.raid()!.Status = 4;
  assert.match((await w.press("m1", 0)).shown(), /Cannot join/);
  assert.deepEqual(w.players(), ["m2"]);
});

test("a button older than a day has expired", async () => {
  const w = await offered([{ players: ["m2"] }], [["joinRaid", { raidId: 7 }]]);
  mock.timers.setTime(NOW.getTime() + 25 * HOUR);
  assert.match((await w.press("m1", 0)).shown(), /expired/);
  assert.deepEqual(w.players(), ["m2"]);
});

test("a double click runs the action once", async () => {
  const w = await offered([], [["createRaid", { title: "Vault" }]]);
  const clicks = await Promise.all([w.press("m1", 0), w.press("m1", 0)]);
  assert.equal(w.db.tables.Raids.length, 1);
  assert.equal(clicks.filter((c) => /already been handled/.test(c.shown()) && c.isPrivate()).length, 1);
});

test("two different buttons at once both count, and Cancel stops only what hasn't run", async () => {
  const two: Call[] = [["createRaid", { title: "Vault" }], ["createRaid", { title: "Crypt" }]];
  const both = await offered([], two);
  await Promise.all([both.press("m1", 0), both.press("m1", 1)]);
  assert.deepEqual(both.db.tables.Raids.map((r) => r.Title).sort(), ["Crypt", "Vault"]);

  const w = await offered([], [two[0]]);
  const [confirm, cancel] = await Promise.all([w.press("m1", 0), w.press("m1", "cancel")]);
  const ran = w.db.tables.Raids.length;
  assert.match((ran ? cancel : confirm).shown(), /already been handled/);
  assert.match((ran ? confirm : cancel).shown(), ran ? /Vault/ : /nothing was changed/);
});

// --- stored conversations ----------------------------------------------------------------

test("a reply continues a conversation for 24 hours, a DM for 30 minutes", async () => {
  raidWorld();
  const messages = [{ role: "user", content: "hi" }];
  await AiConversationStore.save(["a", "b"], "dm1", "m1", messages);
  const at = (ms: number) => mock.timers.setTime(NOW.getTime() + ms);
  at(29 * 60_000);
  assert.deepEqual((await AiConversationStore.getRecentDm("dm1", "m1"))?.messages, messages);
  assert.equal(await AiConversationStore.getRecentDm("dm1", "m2"), null);
  assert.equal(await AiConversationStore.getRecentDm("dm2", "m1"), null);
  at(31 * 60_000);
  assert.equal(await AiConversationStore.getRecentDm("dm1", "m1"), null);
  at(23 * HOUR);
  assert.deepEqual((await AiConversationStore.get("a"))?.messages, messages, "any part of a long answer");
  assert.deepEqual((await AiConversationStore.get("b"))?.messages, messages);
  at(25 * HOUR);
  assert.equal(await AiConversationStore.get("a"), null);
});

test("long conversations lose their oldest turns, never half a tool call", async () => {
  raidWorld();
  const turn = (n: number) => [
    { role: "user", content: `q${n}` },
    { role: "assistant", content: "", tool_calls: [{ id: `t${n}` }] },
    { role: "tool", tool_call_id: `t${n}`, content: "r" },
    { role: "assistant", content: `a${n}` },
  ];
  const all = Array.from({ length: 15 }, (_, n) => turn(n)).flat();
  // An odd number of messages, so the limit falls inside a turn.
  await AiConversationStore.save(["x"], "c", "m1", all.concat({ role: "user", content: "last" }));
  const kept = (await AiConversationStore.get("x"))!.messages;
  assert.ok(kept.length <= 40);
  assert.equal(kept[0].role, "user");
  assert.equal(kept[kept.length - 1].content, "last");
  assertToolCallsAnswered(kept);
});

test("an unreadable stored conversation starts fresh instead of failing", async () => {
  const w = raidWorld();
  w.db.add("AiConversation", { MessageId: "x", ChannelId: "c", UserId: "m1", Messages: "{oops", PendingActions: null, UpdatedAt: NOW });
  assert.deepEqual((await AiConversationStore.get("x"))?.messages, []);
});

// --- when to answer ------------------------------------------------------------------------

interface Incoming {
  from?: string;
  content?: string;
  dm?: boolean;
  mentions?: string[];
  everyone?: boolean;
  replyTo?: { id: string; author: string; content?: string };
}

function talk(w: ReturnType<typeof assistant>) {
  const channel: any = fakeChannel("400000000000000001", "chat");
  channel.sendTyping = async () => {};
  const replies: any[] = [];
  let n = 0;
  return {
    replies,
    channel,
    /** Every message Kraken answered with, as text. */
    said: () => [...replies, ...channel.sent].map(textOf),
    async say(o: Incoming) {
      const user = (id: string) => (id === BOT_ID ? w.client.user : w.client.users.cache.get(id));
      const mentions = [...(o.mentions ?? []), ...(o.replyTo ? [o.replyTo.author] : [])];
      const message: any = {
        id: `in-${++n}`,
        author: user(o.from ?? "m1"),
        member: null,
        content: o.content ?? "",
        channelId: channel.id,
        channel,
        guild: o.dm ? null : w.guild,
        reference: o.replyTo ? { messageId: o.replyTo.id } : null,
        mentions: {
          has: (target: any, options: any) => mentions.includes(target.id) || (!!o.everyone && !options?.ignoreEveryone),
          users: new Collection(mentions.map((id) => [id, user(id)])),
          members: null,
          repliedUser: o.replyTo ? user(o.replyTo.author) : null,
        },
        fetchReference: async () => ({ content: o.replyTo?.content ?? "", embeds: [], author: user(o.replyTo!.author), member: null }),
        react: async () => {},
        async reply(m: any) {
          render(m);
          replies.push(m);
          return { id: `out-${replies.length}` };
        },
      };
      await new messageCreate().execute(message);
      await settle();
    },
  };
}

test("Kraken answers a mention or a DM, and stays out of everything else", async () => {
  const w = assistant(["Hello!"], [], { bot9: { bot: true } });
  w.guild.members.me = { roles: { botRole: { id: "77" } } };
  const t = talk(w);
  await t.say({ content: "just chatting" });
  await t.say({ content: "@everyone event!", everyone: true });
  await t.say({ content: "beep", from: "bot9", mentions: [BOT_ID] });
  await t.say({ content: "agreed", replyTo: { id: "m-1", author: "m2" } });
  assert.deepEqual(t.said(), []);
  await t.say({ content: `<@${BOT_ID}> hey <@&77>`, mentions: [BOT_ID] });
  await t.say({ content: "hey", dm: true });
  assert.deepEqual(t.said(), ["Hello!", "Hello!"]);
  assert.equal(w.requests[w.requests.length - 1].slice(-1)[0].content, "hey");
});

test("replying to an answer continues it; a DM continues the last one", async () => {
  const w = assistant(["Answer"]);
  const t = talk(w);
  await t.say({ content: `<@${BOT_ID}> first`, mentions: [BOT_ID] });
  mock.timers.tick(60_000);
  await t.say({ content: "second", replyTo: { id: "out-1", author: BOT_ID } });
  const contents = () => w.requests[w.requests.length - 1].slice(2).map((m: any) => m.content);
  assert.deepEqual(contents(), ["first", "Answer", "second"]);
  await t.say({ content: "third", dm: true });
  assert.deepEqual(contents(), ["first", "Answer", "second", "Answer", "third"]);
});

test("mentioning Kraken in a reply shows it what the message said, with readable names", async () => {
  const w = assistant(["Sure"], [], { "333": { name: "Player3" } });
  await talk(w).say({
    content: `<@${BOT_ID}> what does <@333> mean?`, mentions: [BOT_ID, "333"], replyTo: { id: "m-1", author: "m2", content: "gg wp" },
  });
  const question = w.requests[0].slice(-1)[0].content;
  assert.match(question, /replying to this message from Player2:\n"""\ngg wp/);
  assert.match(question, /what does @Player3 mean\?$/);
});

test("a long answer is split, with the buttons under the last part, and can't ping roles", async () => {
  const w = assistant([[["createRaid", { title: "Vault" }]], "line of text\n".repeat(300)]);
  const t = talk(w);
  await t.say({ content: "make a raid", dm: true });
  const parts = [...t.replies, ...t.channel.sent];
  assert.ok(parts.length >= 2);
  assert.deepEqual(parts.map((p) => componentsOf(p).length > 0), [...parts.slice(1).map(() => false), true]);
  for (const p of parts) assert.deepEqual(p.allowedMentions.parse, ["users"]);
  // The buttons are found again by the message they are under.
  await send("button", { user: "m1", customId: "aiConfirm_0", message: { id: `${t.channel.id}-${t.channel.sent.length}` } });
  assert.equal(w.db.tables.Raids[0].Title, "Vault");
});

test("one answer at a time per member, and the next question works again", async () => {
  let finish!: (text: string) => void;
  const w = assistant([() => new Promise<string>((resolve) => (finish = resolve)), "Second answer"]);
  const t = talk(w);
  const slow = t.say({ content: "one", dm: true });
  await settle();
  await t.say({ content: "two", dm: true });
  assert.match(t.said()[0], /one at a time/);
  assert.equal(w.requests.length, 1);
  await t.say({ content: "from someone else", from: "m2", dm: true });
  assert.equal(w.requests.length, 2);
  finish("First answer");
  await slow;
  await t.say({ content: "three", dm: true });
  assert.equal(t.said().filter((s) => /one at a time/.test(s)).length, 1);
  assert.ok(t.said().includes("First answer"));
});

test("when answering breaks, the member is told and can ask again", async () => {
  const w = assistant(["Fine now"]);
  const t = talk(w);
  const ask = w.ai.ask;
  w.ai.ask = async () => { throw new Error("boom"); };
  await t.say({ content: "hi", dm: true });
  assert.match(t.said()[0], /Something broke/);
  w.ai.ask = ask;
  await t.say({ content: "hi", dm: true });
  assert.equal(t.said()[1], "Fine now");
});
