import "./helpers/env";
import { ADMIN_ID } from "./helpers/env";
import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { Collection, GuildMember, PermissionFlagsBits } from "discord.js";
import { bootClient, send, withHandlers } from "./helpers/bot";
import { componentsOf, textOf } from "./helpers/discord";
import { withEnv } from "./helpers/env";
import { inHours, raidWorld, RaidSeed } from "./helpers/raids";
import { RaidModule } from "../modules/RaidModule";
import { FpgClient } from "../components/FpgClient";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const world = (raids: RaidSeed[] = [], users = {}) => withHandlers(raidWorld(raids, users));
const ERROR = "A problem occurred. Error has been logged and reported.";
const DENIED_IN_DISCORD = String(PermissionFlagsBits.Administrator);

// --- loading at boot -------------------------------------------------------------

let client: FpgClient;
before(() => void (client = bootClient()));
after(() => client.destroy());

test("the bot boots with every handler file loaded under its own name", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const files = (dir: string) =>
    fs.readdirSync(path.join(__dirname, "../interactionHandlers", dir)).filter((f) => f.endsWith(".js"));
  for (const [dir, handlers] of [
    ["commands", client.commands],
    ["buttons", client.buttons],
    ["selects", client.selects],
    ["modals", client.modals],
    ["contextmenus", client.contextMenus],
  ] as const) {
    assert.ok(files(dir).length > 0, dir);
    assert.equal(handlers.size, files(dir).length, `${dir}: a file that fails to load is skipped with only a log line`);
  }
});

test("every event file is listening", () => {
  const names = ["channelCreate", "clientReady", "guildMemberAdd", "guildMemberRemove", "guildMemberUpdate",
    "interactionCreate", "inviteCreate", "messageCreate", "presenceUpdate", "voiceStateUpdate"];
  for (const name of names) assert.equal(client.listenerCount(name), 1, name);
});

test("commands are registered under the name the bot answers to, with data Discord accepts", () => {
  const handlers = [...client.commands.values(), ...client.contextMenus.values()];
  for (const handler of handlers) {
    const data = (handler.data as any).toJSON();
    assert.equal(data.name, handler.name);
    for (const o of data.options ?? []) {
      if (o.autocomplete) assert.equal(typeof handler.autocomplete, "function", `${handler.name} ${o.name}`);
    }
    // Discord refuses a required option after an optional one.
    const required = (data.options ?? []).filter((o: any) => o.type > 2).map((o: any) => !!o.required);
    assert.deepEqual(required, [...required].sort((a, b) => Number(b) - Number(a)), handler.name);
  }
});

test("commands that hand out or remove things are for administrators", () => {
  const all = [...client.commands.values(), ...client.contextMenus.values()].map((h) => (h.data as any).toJSON());
  const restricted = all.filter((c) => c.default_member_permissions === DENIED_IN_DISCORD).map((c) => c.name);
  assert.deepEqual(
    ["admin", "event-summary", "give-achievement", "give-event", "info", "island-reload", "raid-resend", "remove"]
      .filter((name) => !restricted.includes(name)),
    []
  );
});

// --- routing ---------------------------------------------------------------------

test("each kind of interaction reaches the handler with its name, ignoring what follows the _", async () => {
  const { client } = world();
  const reached: string[] = [];
  const handler = (label: string) => ({ execute: async () => void reached.push(label), autocomplete: async () => void reached.push(`${label} autocomplete`) });
  for (const key of ["commands", "buttons", "selects", "modals", "contextMenus"]) {
    client[key] = new Collection([["same", handler(key)]]);
  }
  await send("command", { user: "m1", commandName: "same" });
  await send("autocomplete", { user: "m1", commandName: "same" });
  await send("contextMenu", { user: "m1", commandName: "same" });
  await send("messageMenu", { user: "m1", commandName: "same" });
  await send("button", { user: "m1", customId: "same_7_x" });
  await send("select", { user: "m1", customId: "same_7" });
  await send("userSelect", { user: "m1", customId: "same_7" });
  await send("modal", { user: "m1", customId: "same_7" });
  assert.deepEqual(reached, ["commands", "commands autocomplete", "contextMenus", "contextMenus", "buttons", "selects", "selects", "modals"]);
});

test("an id nobody handles doesn't crash or report an error", async () => {
  const w = world();
  for (const kind of ["command", "button", "select", "userSelect", "modal", "autocomplete", "contextMenu", "messageMenu"] as const) {
    const i = await send(kind, { user: "m1", customId: "gone_1", commandName: "gone" });
    assert.deepEqual(i.answers, [], kind);
  }
  assert.deepEqual(w.logs, []);
});

test("a handler that fails tells the member privately, whatever state the interaction is in", async () => {
  const w = world();
  const failing = (first: (i: any) => Promise<unknown>) => ({ execute: async (i: any) => { await first(i); throw new Error("boom"); } });
  const run = async (kind: "command" | "button", first: (i: any) => Promise<unknown>) => {
    w.client[kind === "command" ? "commands" : "buttons"] = new Collection([["x", failing(first)]]);
    return send(kind, { user: "m1", customId: "x", commandName: "x" });
  };

  const fresh = await run("command", async () => {});
  assert.deepEqual([fresh.shown(), fresh.isPrivate()], [ERROR, true]);

  const thinking = await run("command", (i) => i.deferReply());
  assert.equal(thinking.shown(), ERROR);
  assert.equal(thinking.answers[0].ephemeral, undefined, "replaces the 'thinking' message");

  for (const first of [(i: any) => i.reply("done"), (i: any) => i.deferUpdate()]) {
    const button = await run("button", first);
    assert.deepEqual(button.answers.at(-1), { content: ERROR, ephemeral: true }, "leaves the message alone");
  }
  assert.equal(w.logs.length, 4, "each is in the log channel");
  assert.match(w.logs[0], /boom/);
});

test("an interaction that expired while failing doesn't bring the bot down", async () => {
  const w = world();
  w.client.buttons = new Collection([["x", { execute: async () => { throw new Error("boom"); } }]]);
  await send("button", { user: "m1", customId: "x", extra: { reply: async () => { throw new Error("Unknown interaction"); } } });
});

test("a failing autocomplete gets no message, because Discord allows none", async () => {
  const w = world();
  w.client.commands = new Collection([["x", { autocomplete: async () => { throw new Error("boom"); } }]]);
  const i = await send("autocomplete", { user: "m1", commandName: "x" });
  assert.deepEqual(i.answers, []);
});

// --- raids -----------------------------------------------------------------------

test("/create-raid signs the creator up and offers to invite others", async () => {
  const w = world();
  const i = await send("command", { user: "m1", commandName: "create-raid", options: { title: "Vault", minplayers: 3 } });
  const raid = w.db.tables.Raids[0];
  assert.deepEqual([raid.Title, raid.MinPlayers, raid.Creator, raid.Status], ["Vault", 3, "m1", 1]);
  assert.deepEqual(w.players(raid.ID), ["m1"]);
  assert.match(i.shown(), /Successfully created a new raid/);
  assert.equal(componentsOf(i.answers[0])[0].custom_id, `raidInvitePick_${raid.ID}`);
  assert.ok(i.isPrivate());
});

test("/raids lists open raids with a sign-up menu", async () => {
  world([{ id: 1, title: "Open one", players: ["m1"] }, { id: 2, title: "Closed one", status: 4 }]);
  const i = await send("command", { user: "m2", commandName: "raids" });
  assert.match(i.shown(), /Open one/);
  assert.doesNotMatch(i.shown(), /Closed one/);
  const menu = componentsOf(i.answers[0]).find((c) => c.custom_id === "raidsignup");
  assert.deepEqual(menu.options.map((o: any) => o.value), ["1"]);
});

test("the sign-up menu: joined, already in (with a way out), closed", async () => {
  const w = world([{ players: ["m1"] }, { id: 8, status: 4 }]);
  const pick = (user: string, raid: string) => send("select", { user, customId: "raidsignup", values: [raid] });
  assert.match((await pick("m2", "7")).answers[0].content, /successfully enlisted/);
  assert.deepEqual(w.players(), ["m1", "m2"]);
  const again = await pick("m2", "7");
  assert.match(again.shown(), /previously enlisted/);
  assert.equal(componentsOf(again.answers[0])[0].custom_id, "raidunsub_7");
  assert.match((await pick("m2", "8")).shown(), /no longer accepting/);
  assert.match((await pick("m2", "99")).shown(), /no longer accepting/);
});

test("Unsubscribe works once and says so the second time", async () => {
  const w = world([{ players: ["m1", "m2"] }]);
  const press = () => send("button", { user: "m2", customId: "raidunsub_7" });
  assert.match((await press()).shown(), /Successfully unsubscribed/);
  assert.deepEqual(w.players(), ["m1"]);
  assert.match((await press()).shown(), /weren't signed up/);
});

const SCHEDULING: RaidSeed = {
  status: 2,
  min: 3,
  players: ["m1", "m2", "m3"],
  options: [{ id: 1, at: inHours(24), votes: ["m1"] }, { id: 2, at: inHours(48) }],
};

test("the raid list and votes button show who can make it", async () => {
  world([SCHEDULING]);
  const i = await send("button", { user: "m2", customId: "raidVotes_7" });
  assert.match(i.shown(), /Deep Dungeon/);
  assert.match(i.shown(), /<@m1>|Player1/);
  assert.ok(i.isPrivate());
  // Old messages carry the raid only on the menu next to the button.
  const message = { components: [{ components: [{ customId: "raidVote_7" }] }] };
  assert.match((await send("button", { user: "m2", customId: "raidVotes", message })).shown(), /Deep Dungeon/);
  assert.match((await send("button", { user: "m2", customId: "raidVotes", message: {} })).shown(), /couldn't find/);
  assert.match((await send("command", { user: "m2", commandName: "raid-votes", options: { raid: 99 } })).shown(), /Raid 99 not found/);
});

test("'Vote here instead' is only for attendees of a raid that is picking a time", async () => {
  world([SCHEDULING, { id: 8, status: 3, players: ["m1"] }]);
  const press = (user: string, id: string) => send("button", { user, customId: `raidResendMenu_${id}` });
  const ok = await press("m2", "7");
  assert.ok(componentsOf(ok.answers[0]).some((c) => c.custom_id === "raidVote_7"));
  assert.match((await press("m8", "7")).shown(), /not signed up/);
  for (const id of ["8", "99", "abc"]) assert.match((await press("m1", id)).shown(), /isn't picking a time/);
});

test("raid invites: only the invited get in, from the server and from a DM", async () => {
  const w = world([{ players: ["m1"] }, { ...SCHEDULING, id: 8 }, { id: 9, status: 4 }]);
  w.db.add("RaidInvites", { RaidId: 8, MemberId: "m4", InvitedBy: "m1" });
  const press = (user: string, what: string, guildId?: null) => send("button", { user, customId: `raidInvite_${what}`, guildId });

  assert.match((await press("m5", "join_8")).shown(), /isn't for you/);
  const joined = await press("m4", "join_8", null);
  assert.equal(joined.acknowledgedBy(), "deferUpdate", "the DM itself becomes the answer");
  assert.match(textOf(joined.answers[0]), /You're in/);
  assert.ok(componentsOf(joined.answers[0]).some((c) => c.custom_id === "raidVote_8"), "can vote right away");
  assert.ok(w.players(8).includes("m4"));

  const server = await press("m4", "join_8");
  assert.match(server.shown(), /already joined/);
  assert.ok(server.isPrivate(), "one LFG message can hold several people's invites");
  assert.match((await press("m4", "decline_8")).shown(), /already joined/);
  assert.match((await press("m5", "decline_8")).shown(), /isn't for you/);
  assert.match((await press("m4", "join_9")).shown(), /no longer taking players/);
  assert.equal((await press("m4", "join_x")).shown(), ERROR);
});

test("/raid-invite and the picker DM the invited, or say why not", async () => {
  const w = world([{ players: ["m1"] }]);
  const cmd = (user: string) =>
    send("command", { user, commandName: "raid-invite", options: { raid: 7, user: w.client.users.cache.get("m2") } });
  assert.match((await cmd("m5")).shown(), /signed up|in the raid|join/i);
  assert.deepEqual(w.dmsTo("m2"), []);
  assert.match((await cmd("m1")).shown(), /<@m2>/);
  assert.equal(w.dmsTo("m2").length, 1);

  const picker = await send("button", { user: "m1", customId: "raidInvitePick_7" });
  assert.equal(componentsOf(picker.answers[0])[0].custom_id, "raidInviteSend_7");
  await send("userSelect", { user: "m1", customId: "raidInviteSend_7", values: ["m3"] });
  assert.equal(w.dmsTo("m3").length, 1);
});

test("suggesting a time asks for the timezone first, then opens the form", async () => {
  const w = world([SCHEDULING]);
  const press = () => send("button", { user: "m1", customId: "raidSuggestTime_7" });
  const asked = await press();
  assert.match(asked.shown(), /which timezone/);
  assert.equal(componentsOf(asked.answers[0])[0].custom_id, "timezonePick_suggest_7");

  const picked = await send("select", { user: "m1", customId: "timezonePick_suggest_7", values: ["America/New_York"] });
  assert.equal(picked.modal.custom_id, "raidCustomTimeModal_7");
  assert.equal(w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone, "America/New_York");
  assert.equal((await press()).modal.custom_id, "raidCustomTimeModal_7");
});

test("a typed time is read in the member's timezone and added to the vote", async () => {
  const w = world([SCHEDULING]);
  w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone = "America/New_York";
  const submit = (user: string, customTime: string) =>
    send("modal", { user, customId: "raidCustomTimeModal_7", fields: { customTime } });

  assert.match((await submit("m1", "12/06/2026 20:00")).shown(), /Successfully added <t:1781308800:F>/);
  assert.deepEqual(w.options().slice(-1)[0].Timestamp, new Date("2026-06-13T00:00:00Z"));
  assert.deepEqual(w.votes(w.options().slice(-1)[0].ID), ["m1"]);

  assert.match((await submit("m1", "09/06/2026 20:00")).shown(), /in the past/);
  assert.match((await submit("m1", "whenever")).shown(), /Could not parse/);
  assert.doesNotMatch((await submit("m8", "13/06/2026 20:00")).shown(), /Successfully/);
  assert.equal(w.options().length, 3);
});

// --- custom raids ------------------------------------------------------------------

test("/cr-create makes a custom raid that takes people and times by hand, then schedules", async () => {
  const w = world();
  const cmd = (commandName: string, options: any, user = "m1") => send("command", { user, commandName, options });
  await cmd("cr-create", { title: "Private", "min-attendees": 2 });
  const { ID } = w.db.tables.Raids[0];
  assert.equal(w.raid(ID)!.Status, 5);
  const add = (id: string, by = "m1") => cmd("cr-add-attendee", { raid: ID, attendee: w.client.users.cache.get(id) }, by);

  assert.match((await add("m2", "m3")).shown(), /only add people to a custom raid you created/);
  assert.match((await add("m1")).shown(), /Successfully added Player1/);
  assert.match((await cmd("cr-schedule", { raid: ID })).shown(), /at least 2 attendees/);
  await add("m2");
  assert.match((await add("m2")).shown(), /already in raid/);
  assert.match((await cmd("cr-schedule", { raid: ID })).shown(), /at least 1 scheduling option/);

  const time = { raid: ID, month: 7, day: 1, hour: 20, minute: 30, timezone: "Europe/Brussels" };
  await cmd("cr-add-schedule", time);
  assert.deepEqual(w.options(ID).map((o) => o.Timestamp), [new Date("2026-07-01T18:30:00Z")]);
  assert.match((await cmd("cr-add-schedule", { ...time, month: 6, day: 31 })).shown(), /not a valid date/);
  assert.match((await cmd("cr-add-schedule", { ...time, month: 6, day: 1 })).shown(), /in the past/);
  await cmd("cr-add-schedule", { ...time, month: 2 });
  assert.deepEqual(w.options(ID).slice(-1)[0].Timestamp, new Date("2027-02-01T19:30:00Z"), "a month that has passed means next year");

  assert.match((await cmd("cr-schedule", { raid: ID })).shown(), /Successfully started scheduling/);
  assert.equal(w.raid(ID)!.Status, 2);
  assert.equal(w.dmsTo("m1").length, 1);
  assert.equal(w.dmsTo("m2").length, 1);
  assert.match((await cmd("cr-schedule", { raid: ID })).shown(), /not in the correct status/);
  assert.match((await cmd("cr-info", { raid: ID })).shown(), /Private/);
  assert.match((await cmd("cr-info", { raid: 99 })).shown(), /not found/);
});

test("only the creator can change a custom raid", { todo: "cr-add-schedule and cr-schedule take any raid number from anyone" }, async () => {
  const w = world([{ status: 5, min: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(24) }] }]);
  const options = { raid: 7, month: 7, day: 1, hour: 20, minute: 0, timezone: "Europe/Brussels" };
  await send("command", { user: "m8", commandName: "cr-add-schedule", options });
  assert.equal(w.options().length, 1);
  await send("command", { user: "m8", commandName: "cr-schedule", options });
  assert.equal(w.raid()!.Status, 5);
});

test("raid autocomplete offers only raids the member can act on", async () => {
  world([
    { id: 1, title: "Mine", status: 5, players: ["m1"] },
    { id: 2, title: "Theirs", status: 5, players: ["m2"] },
    { id: 3, title: "Joined", players: ["m2", "m1"] },
    { id: 4, title: "Not joined", players: ["m2"] },
  ]);
  const options = async (commandName: string) => (await send("autocomplete", { user: "m1", commandName })).choices.map((c: any) => c.value);
  assert.deepEqual(await options("cr-add-attendee"), [1]);
  assert.deepEqual(await options("raid-invite"), [3]);
});

// --- timezone, points, shop ----------------------------------------------------------

test("/set-timezone saves a real zone and refuses others", async () => {
  const w = world();
  const zone = () => w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone;
  const set = (timezone: string) => send("command", { user: "m1", commandName: "set-timezone", options: { timezone } });
  assert.match((await set("Mars/Base")).shown(), /not a valid/);
  assert.equal(zone() ?? null, null);
  assert.match((await set("Asia/Tokyo")).shown(), /set to \*\*Asia\/Tokyo/);
  assert.equal(zone(), "Asia/Tokyo");
  const found = await send("autocomplete", { user: "m1", commandName: "set-timezone", focused: "BRUSS" });
  assert.deepEqual(found.choices, [{ name: "Europe/Brussels", value: "Europe/Brussels" }]);
});

test("the timezone picker saves the pick, or points at /set-timezone", async () => {
  const w = world();
  const pick = (value: string) => send("select", { user: "m1", customId: "timezonePick_set", values: [value] });
  assert.match((await pick("other")).shown(), /\/set-timezone/);
  assert.match((await pick("Mars/Base")).shown(), /isn't recognised/);
  assert.match((await pick("Europe/Brussels")).shown(), /Europe\/Brussels\*\* \(it's 14:00 there\)/);
  assert.equal(w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone, "Europe/Brussels");
});

test("the timezone question comes once, after a first sign-up", async () => {
  const w = world([{ players: ["m1"] }, { id: 8, players: ["m1"] }]);
  w.db.tables.Members.find((m) => m.ID === "m3")!.Timezone = "Europe/Brussels";
  const join = (user: string, raid: string) => send("select", { user, customId: "raidsignup", values: [raid] });
  assert.match((await join("m2", "7")).shown(), /what's your timezone/);
  assert.equal((await join("m2", "8")).answers.length, 1);
  assert.equal((await join("m3", "7")).answers.length, 1, "already set");
});

test("/timestamp converts in the member's timezone and says which one", async () => {
  const w = world();
  const run = (datetime: string, format?: string) =>
    send("command", { user: "m1", commandName: "timestamp", options: { datetime, format } });
  assert.match((await run("15/07/2026 18:30")).shown(), /UTC.*no timezone set[\s\S]*<t:1784140200:F>/);
  w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone = "Europe/Brussels";
  assert.match((await run("15/07/2026 18:30", "R")).shown(), /<t:1784133000:R>/);
  assert.match((await run("soonish")).shown(), /Could not parse/);
});

test("/points shows the balance and the newest transactions", async () => {
  const w = world();
  const run = () => send("command", { user: "m1", commandName: "points" });
  assert.match((await run()).shown(), /don't have any points/);
  w.db.add("Points", { userid: "m1", TotalPoints: 1234 });
  for (let n = 1; n <= 6; n++) w.db.add("PointHistory", { userid: "m1", points: n, comment: `event ${n}`, TimeStamp: inHours(n - 10) });
  const shown = (await run()).shown();
  assert.match(shown, /1,234/);
  assert.match(shown, /event 6[\s\S]*event 2/);
  assert.doesNotMatch(shown, /event 1\b/);
});

test("/store hides hidden rewards and lists what is sold out", async () => {
  const w = world();
  w.db.add("Reward",
    { RewardID: 1, Title: "Game key", Description: "d", imageurl: "i", Price: 300, visible: true },
    { RewardID: 2, Title: "Secret", Description: "d", imageurl: "i", Price: 5, visible: false },
    { RewardID: 3, Title: "Gone", Description: "d", imageurl: "i", Price: 10, visible: true });
  w.db.add("RewardItem", { RewardID: 1, RedemptionText: "K", RedeemedBy: "" }, { RewardID: 3, RedemptionText: "K", RedeemedBy: "m2" });
  const shown = (await send("command", { user: "m1", commandName: "store" })).shown();
  assert.match(shown, /Game key[\s\S]*300[\s\S]*1 in stock/);
  assert.match(shown, /Sold out\nGone/);
  assert.doesNotMatch(shown, /Secret/);
});

test("achievement messages can be switched off and on again", async () => {
  const w = world();
  w.db.tables.Members.find((m) => m.ID === "m1")!.AchievementNotifications = true;
  const press = () => send("button", { user: "m1", customId: "toggleAchievementNotifications" });
  assert.match((await press()).shown(), /disabled/);
  assert.match((await send("command", { user: "m1", commandName: "toggle-achievement-notifications" })).shown(), /enabled/);
  assert.equal(w.db.tables.Members.find((m) => m.ID === "m1")!.AchievementNotifications, true);
});

// --- administration ------------------------------------------------------------------

test("game server buttons need Manage Messages, checked on every press", async () => {
  world();
  const sent: any[] = [];
  mock.method(axios, "post", async (url: string, body: any) => void sent.push([url, body]));
  const message = { embeds: [{ title: "🟢 Valheim" }] };
  await withEnv({ PELICAN_URL: "https://panel.test/", PELICAN_API_KEY: "k" }, async () => {
    const press = (customId: string, permissions: bigint[] = []) => send("button", { user: "m1", customId, permissions, message });
    const MANAGE = [PermissionFlagsBits.ManageMessages];
    assert.match((await press("pelican_stop_abc")).shown(), /don't have permission/);
    assert.match((await press("pelican_kill_abc", MANAGE)).shown(), /Invalid button action/);
    assert.deepEqual(sent, []);
    assert.equal((await press("pelican_stop_abc", MANAGE)).shown(), "**Valheim** stopped successfully.");
    assert.deepEqual(sent, [["https://panel.test/api/client/servers/abc/power", { signal: "stop" }]]);

    mock.method(axios, "post", async () => { throw Object.assign(new Error("conflict"), { response: { status: 409 } }); });
    assert.match((await press("pelican_start_abc", MANAGE)).shown(), /already in that state/);
  });
  assert.match((await send("button", { user: "m1", customId: "pelican_stop_abc", permissions: [PermissionFlagsBits.ManageMessages] })).shown(), /not configured/);
});

test("/give-achievement gives it in the admin's name", async () => {
  const w = world([], { [ADMIN_ID]: { name: "Boss" } });
  const given: any[] = [];
  w.client.achievementsModule.GiveAchievement = async (...args: any[]) => void given.push(args);
  const run = (achievement: string) =>
    send("command", { user: ADMIN_ID, commandName: "give-achievement", options: { user: w.client.users.cache.get("m2"), achievement, description: "Won" } });
  assert.match((await run("typed text")).shown(), /Pick an achievement/);
  assert.deepEqual(given, []);
  assert.match((await run("12")).shown(), /gave 12 to Player2/);
  assert.deepEqual(given, [["m2", 12, ADMIN_ID, "Won"]]);
});

test("/give-event lists who was in voice at that Brussels hour; only the admin can pick", async () => {
  const w = world([], { [ADMIN_ID]: { name: "Boss" } });
  let range: any[] = [];
  let rows: any[] = [];
  w.db.onRaw(/from VoiceConnected join Members/, (values: any[]) => { range = values; return rows; });
  let collect: any;
  const run = (extra = {}) => send("command", {
    user: ADMIN_ID, commandName: "give-event", options: { achievement: "3", time: 0, daysago: 1 }, extra,
  });
  assert.match((await run()).shown(), /no users found/);
  assert.deepEqual(range.slice(0, 2), [new Date("2026-06-08T22:00:00Z"), new Date("2026-06-08T23:00:00Z")]);

  rows = Array.from({ length: 26 }, (_, n) => ({ ID: `v${n}`, DisplayName: `Voice ${n}` }));
  const answers: any[] = [];
  await run({ reply: async (m: any) => (answers.push(m), { createMessageComponentCollector: () => ({ on: (_: string, f: any) => (collect = f) }) }) });
  assert.match(textOf(answers[0]), /Only the first 25 people/);

  const given: any[][] = [];
  w.client.achievementsModule.GiveAchievement = async (...args: any[]) => void given.push(args);
  const pick = async (id: string) => {
    const replies: any[] = [];
    await collect({ isStringSelectMenu: () => true, user: { id }, values: ["v4"], reply: async (m: any) => void replies.push(m) });
    return replies[0].content;
  };
  assert.match(await pick("m1"), /can't give achievements/);
  assert.equal(given.length, 0);
  assert.match(await pick(ADMIN_ID), /gave achievement to Voice 4/);
  assert.deepEqual(given.map((g) => g.slice(0, 3)), [["v4", 3, ADMIN_ID]]);
});

test("removing a message deletes it, tells the author, and survives closed DMs", async () => {
  const w = world();
  const remove = async (content: string) => {
    let deleted = false;
    const targetMessage = { content, author: w.client.users.cache.get("m2"), channel: { name: "general" }, delete: async () => void (deleted = true) };
    const i = await send("messageMenu", { user: "m1", commandName: "remove", extra: { targetMessage } });
    assert.ok(deleted);
    assert.equal(i.shown(), "Message removed");
  };
  await remove("x".repeat(2000));
  assert.match(w.dmsTo("m2")[0], /Your message was removed by Player1/);
  assert.equal(w.logChannel.sent.length, 1);
  w.closedDms.add("m2");
  await remove("");
});

test("role buttons add and remove the role, and only claim success when it worked", async () => {
  const w = world();
  const role = { id: "55", name: "Sparks" };
  w.guild.roles.fetch = async () => new Collection([["55", role]]);
  const member: any = Object.create(GuildMember.prototype);
  const cache = new Map<string, any>();
  let allowed = true;
  const change = (f: () => void) => async () => { if (!allowed) throw new Error("Missing Permissions"); f(); };
  Object.defineProperty(member, "roles", { value: { cache, add: change(() => cache.set("55", role)), remove: change(() => cache.delete("55")) } });
  const press = (name = "Sparks") => send("button", { user: "m1", member, customId: `subscribe_${name}` });
  assert.equal((await press()).shown(), "Added role Sparks");
  assert.equal((await press()).shown(), "Removed role Sparks");
  assert.equal((await press("Nope")).shown(), ERROR);
  allowed = false;
  assert.equal((await press()).shown(), ERROR);
});

test("a raid list too long for one message still renders", async () => {
  world(Array.from({ length: 30 }, (_, n) => ({ id: n + 1, title: "T".repeat(100), players: ["m1", "m2"] })));
  const message = await RaidModule.getRaidMessage();
  assert.ok(textOf(message).length > 0);
});
