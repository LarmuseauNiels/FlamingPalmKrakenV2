import "./helpers/env";
import { ADMIN_ID, withEnv } from "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { send, withHandlers } from "./helpers/bot";
import { componentsOf } from "./helpers/discord";
import { inHours, raidWorld, RaidSeed } from "./helpers/raids";
import { MAX_INVITES_PER_SEND } from "../modules/RaidInvites";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const world = (raids: RaidSeed[] = [], users = {}) => withHandlers(raidWorld(raids, users));
const ERROR = "A problem occurred. Error has been logged and reported.";
const down = () => {
  throw new Error("connection lost");
};

// --- profile and website -----------------------------------------------------------

test("/profile shows your own card, or says it failed", async () => {
  const w = world();
  const card = Buffer.from("card");
  const asked: string[] = [];
  w.client.achievementsModule.GetProfile = async (id: string) => (asked.push(id), card);
  const i = await send("command", { user: "m1", commandName: "profile" });
  assert.deepEqual(i.answers, [{ files: [card] }]);
  assert.deepEqual(asked, ["m1"]);
  assert.ok(!i.isPrivate(), "to show off");
  w.client.achievementsModule.GetProfile = async () => down();
  assert.equal((await send("command", { user: "m1", commandName: "profile" })).shown(), "Failed to load profile.");
});

test("the profile menu shows the clicked member's card, privately", async () => {
  const w = world();
  w.client.achievementsModule.GetProfile = async (id: string) => Buffer.from(id);
  const i = await send("contextMenu", { user: "m1", commandName: "profile", extra: { targetId: "m2" } });
  assert.equal(String(i.answers[0].files[0]), "m2");
  assert.ok(i.isPrivate());
  w.client.achievementsModule.GetProfile = async () => down();
  assert.equal((await send("contextMenu", { user: "m1", commandName: "profile", extra: { targetId: "m2" } })).shown(), ERROR);
});

test("/website gives a Discord login link that returns to the site", async () => {
  world();
  await withEnv({ CALLBACK_URL: "https://api.test/callback?a=b" }, async () => {
    const i = await send("command", { user: "m1", commandName: "website" });
    const url = new URL(componentsOf(i.answers[0])[0].url);
    assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
    assert.equal(url.searchParams.get("client_id"), process.env.CLIENT_ID);
    assert.equal(url.searchParams.get("redirect_uri"), "https://api.test/callback?a=b");
    assert.ok(i.isPrivate());
  });
});

test("/referrals lists who joined through you, and only them", async () => {
  const w = world();
  const run = (user: string) => send("command", { user, commandName: "referrals" });
  w.db.add("Refferals",
    { userid: "m2", refferer: "m1", RegularRewarded: inHours(-1) },
    { userid: "m3", refferer: "m1" },
    { userid: "m4", refferer: "m5" });
  const i = await run("m1");
  assert.match(i.shown(), /You referred 2 members/);
  assert.match(i.shown(), /Player2[\s\S]*Regular reward given · ⏳ Member reward pending[\s\S]*Player3/);
  assert.doesNotMatch(i.shown(), /Player4/);
  assert.ok(i.isPrivate());
  assert.match((await run("m2")).shown(), /No referrals yet/);
  w.addUser("new");
  assert.match((await run("new")).shown(), /No referrals yet/, "not in the database yet");
});

// --- store ---------------------------------------------------------------------------

test("the store only offers to open inside Discord when Activities are on", async () => {
  world();
  const buttons = async () => componentsOf((await send("command", { user: "m1", commandName: "store" })).answers[0]).map((c) => c.label);
  assert.deepEqual(await buttons(), ["Redeem on website"]);
  await withEnv({ ACTIVITY_ENABLED: "true" }, async () => {
    assert.deepEqual(await buttons(), ["Open in Discord", "Redeem on website"]);
  });
});

test("the store button launches the Activity, or points at the website when it can't", async () => {
  world();
  let launched = 0;
  const press = (launchActivity: () => Promise<void>, extra = {}) =>
    send("button", { user: "m1", customId: "openStore", extra: { launchActivity, ...extra } });
  assert.deepEqual((await press(async () => void launched++)).answers, []);
  assert.equal(launched, 1);
  const failed = await press(async () => down());
  assert.match(failed.shown(), /use the website link/);
  assert.ok(failed.isPrivate());
  assert.deepEqual((await press(async () => down(), { replied: true })).answers, [], "already answered");
});

// --- settings --------------------------------------------------------------------------

test("the achievement messages button explains itself to someone without a profile", async () => {
  const w = world();
  w.addUser("new");
  const i = await send("button", { user: "new", customId: "toggleAchievementNotifications" });
  assert.match(i.shown(), /don't have a profile yet/);
  assert.ok(!w.db.tables.Members.some((m) => m.ID === "new"));
});

test("/toggle-achievement-notifications also works for a member without a profile", async () => {
    const w = world();
    w.addUser("new");
    const i = await send("command", { user: "new", commandName: "toggle-achievement-notifications" });
    assert.notEqual(i.shown(), ERROR);
  });

test("achievement messages can be turned off with the command", async () => {
  const w = world();
  const member = w.db.tables.Members.find((m) => m.ID === "m1")!;
  member.AchievementNotifications = true;
  const i = await send("command", { user: "m1", commandName: "toggle-achievement-notifications" });
  assert.match(i.shown(), /disabled/);
  assert.equal(member.AchievementNotifications, false);
});

test("a timezone that couldn't be saved isn't reported as set", async () => {
  const w = world();
  w.db.before("members.upsert", down);
  const typed = await send("command", { user: "m1", commandName: "set-timezone", options: { timezone: "Asia/Tokyo" } });
  assert.match(typed.shown(), /Something went wrong/);
  w.db.before("members.upsert", down);
  const picked = await send("select", { user: "m1", customId: "timezonePick_suggest_7", values: ["Asia/Tokyo"] });
  assert.match(picked.shown(), /Couldn't save your timezone/);
  assert.equal(picked.modal, undefined, "the time would be read in the wrong zone");
  assert.equal(w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone, null);
});

test("a suggested time isn't read as UTC when the member's timezone can't be looked up", async () => {
  const w = world([{ status: 2, players: ["m1", "m2"] }]);
  w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone = "Asia/Tokyo";
  const suggest = () =>
    send("modal", { user: "m1", customId: "raidCustomTimeModal_7", fields: { customTime: "13/06/2026 20:00" } });
  w.db.before("members.findUnique", down);
  assert.match((await suggest()).shown(), /couldn't look up your timezone[\s\S]*try again/);
  assert.deepEqual([w.options(), w.dmsTo("m2")], [[], []]);
  assert.match((await suggest()).shown(), /Successfully added/);
  assert.equal(w.options()[0].Timestamp.toISOString(), "2026-06-13T11:00:00.000Z");
});

test("timezone suggestions stay within Discord's 25, and an expired one is let go", async () => {
  const w = world();
  assert.equal((await send("autocomplete", { user: "m1", commandName: "set-timezone", focused: "" })).choices.length, 25);
  await send("autocomplete", { user: "m1", commandName: "set-timezone", extra: { respond: async () => { throw new Error("Unknown interaction"); } } });
  assert.deepEqual(w.logs, []);
});

test("picking another timezone from the time suggestion says how to continue", async () => {
  world();
  const i = await send("select", { user: "m1", customId: "timezonePick_suggest_7", values: ["other"] });
  assert.match(i.shown(), /\/set-timezone[\s\S]*Suggest Custom Time/);
  assert.equal(i.modal, undefined);
});

test("/timestamp falls back to UTC, and says so, when the timezone can't be read", async () => {
  const w = world();
  w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone = "Asia/Tokyo";
  w.db.before("members.findUnique", down);
  const i = await send("command", { user: "m1", commandName: "timestamp", options: { datetime: "15/07/2026 18:30" } });
  assert.match(i.shown(), /\*\*UTC\*\*[\s\S]*<t:1784140200:F>/);
});

// --- raids -----------------------------------------------------------------------------

const VOTING: RaidSeed = { status: 2, players: ["m1", "m2", "m3"], options: [{ id: 1, at: inHours(24), votes: ["m1"] }] };

test("a vote that couldn't be saved says so and keeps the earlier vote", async () => {
  const w = world([VOTING]);
  w.db.before("raidSchedulingOption.findMany", down);
  const i = await send("select", { user: "m1", customId: "raidVote_7", values: [] });
  assert.match(i.shown(), /error occurred while saving your vote/);
  assert.deepEqual(w.votes(1), ["m1"]);
  assert.match((await send("select", { user: "m1", customId: "raidVote_x", values: ["1"] })).shown(), /Invalid raid ID/);
});

test("a suggested time that couldn't be saved says so", async () => {
  const w = world([VOTING]);
  const submit = (id: string) =>
    send("modal", { user: "m1", customId: `raidCustomTimeModal_${id}`, fields: { customTime: "13/06/2026 20:00" } });
  assert.match((await submit("99")).shown(), /not in scheduling/);
  w.client.prisma.raids.findFirst = w.client.prisma.raids.findUnique = async () => down();
  assert.match((await submit("7")).shown(), /error occurred while adding/);
  assert.equal(w.options().length, 1);
});

test("inviting from a DM offers the server's members, likely ones first, without who can't be invited", async () => {
  const w = world([{ players: ["m1", "m2"] }, { id: 8, status: 4, players: ["m1", "m5"] }], { robot: { bot: true } });
  w.db.add("RaidInvites", { RaidId: 7, MemberId: "m3", InvitedBy: "m1" });
  const i = await send("button", { user: "m1", customId: "raidInvitePick_7", guildId: null });
  const menu = componentsOf(i.answers[0])[0];
  assert.equal(menu.custom_id, "raidInviteSend_7");
  const ids = menu.options.map((o: any) => o.value);
  assert.equal(ids[0], "m5");
  assert.equal(menu.options[0].description, "1 raid with you");
  assert.deepEqual([...ids].sort(), ["m4", "m5", "m6", "m7", "m8"]);
  assert.ok(menu.max_values <= MAX_INVITES_PER_SEND);
});

test("inviting from a DM with everyone already asked has no menu", async () => {
  const w = world([{ players: ["m1"] }]);
  for (let n = 2; n <= 8; n++) w.db.add("RaidInvites", { RaidId: 7, MemberId: `m${n}`, InvitedBy: "m1" });
  const i = await send("button", { user: "m1", customId: "raidInvitePick_7", guildId: null });
  assert.match(i.shown(), /nobody left to invite/);
  assert.deepEqual(componentsOf(i.answers[0]), []);
});

test("only players in an open raid can open the invite picker or send from it", async () => {
  const w = world([{ players: ["m1"] }, { id: 8, status: 4, players: ["m1"] }]);
  const pick = (user: string, id: string, guildId?: null) => send("button", { user, customId: `raidInvitePick_${id}`, guildId });
  const invite = (user: string, id: string) => send("userSelect", { user, customId: `raidInviteSend_${id}`, values: ["m3"] });
  for (const guildId of [undefined, null] as const) {
    assert.match((await pick("m2", "7", guildId)).shown(), /Only players signed up/);
    assert.match((await pick("m1", "8", guildId)).shown(), /no longer taking players/);
  }
  const refused = await invite("m2", "7");
  assert.match(refused.shown(), /Only players signed up/);
  assert.deepEqual(refused.answers[0].components, [], "the menu is gone");
  assert.match((await invite("m1", "8")).shown(), /no longer taking players/);
  assert.equal((await pick("m1", "x")).shown(), ERROR);
  assert.equal((await invite("m1", "x")).shown(), ERROR);
  assert.deepEqual(w.dmsTo("m3"), []);
  assert.deepEqual(w.db.tables.RaidInvites, []);
});

test("role buttons do nothing outside the server", async () => {
  world();
  const i = await send("button", { user: "m1", customId: "subscribe_Sparks", member: {}, guildId: null });
  assert.match(i.shown(), /only works inside the server/);
});

// --- info menu ---------------------------------------------------------------------------

test("the info menu shows a member's points, last transaction and voice chart to the admin only", async () => {
  const w = world([], { [ADMIN_ID]: { name: "Boss" } });
  w.db.onRaw(/FROM VoiceDailyActivity/, ([id]) =>
    id === "m2" ? [{ date: "2026-06-09", hours: 2.5 }, { date: "2026-06-07", hours: 1 }] : []);
  w.members.get("m2").joinedAt = new Date("2024-01-01T00:00:00Z");
  const run = async (targetId: string) => send("contextMenu", { user: ADMIN_ID, commandName: "info", extra: { targetId } });

  const blank = await run("m3");
  assert.match(blank.shown(), /Player3[\s\S]*0 🌴[\s\S]*None yet/);

  w.db.add("Points", { userid: "m2", TotalPoints: 1500 });
  w.db.add("PointHistory",
    { userid: "m2", points: 100, comment: "Older", TimeStamp: inHours(-9) },
    { userid: "m2", points: -500, comment: "Bought *key*", TimeStamp: inHours(-1) });
  const i = await run("m2");
  assert.ok(i.isPrivate());
  assert.match(i.shown(), /<@m2>[\s\S]*<t:1704067200:F>[\s\S]*1,500 🌴/);
  assert.match(i.shown(), /\*\*-500 🌴\*\* Bought \\\*key\\\*/);
  assert.doesNotMatch(i.shown(), /Older/);
  const chart = new URL(i.answers[0].embeds[0].toJSON().image.url);
  assert.equal(chart.searchParams.get("labels"), "2026-06-07,2026-06-09", "oldest day first");
  assert.equal(chart.searchParams.get("data1"), "1,2.5");
});

test("the info menu on someone who left reports an error", async () => {
  const w = world([], { gone: { outside: true } });
  w.db.onRaw(/FROM VoiceDailyActivity/, () => []);
  assert.equal((await send("contextMenu", { user: "m1", commandName: "info", extra: { targetId: "gone" } })).shown(), ERROR);
});
