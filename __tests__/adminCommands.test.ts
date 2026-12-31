import "./helpers/env";
import { ADMIN_ID } from "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import dns from "dns";
import { Collection, ForumChannel } from "discord.js";
import { send, withHandlers } from "./helpers/bot";
import { componentsOf, fakeChannel, textOf } from "./helpers/discord";
import { NOW, raidWorld, RaidSeed } from "./helpers/raids";

const realFetch = globalThis.fetch;
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  globalThis.fetch = realFetch;
});

const world = (raids: RaidSeed[] = []) => withHandlers(raidWorld(raids, { [ADMIN_ID]: { name: "Boss" } }));
const ERROR = "A problem occurred. Error has been logged and reported.";
const linksOf = (message: any) => componentsOf(message).map((c) => c.url);

// --- /admin ----------------------------------------------------------------------

test("/admin 'generate info' posts the welcome text in the channel, with its links", async () => {
  const w = world();
  const i = await send("command", { user: ADMIN_ID, commandName: "admin", options: { command: "generate info" } });
  assert.equal(w.lfg.sent.length, 2);
  assert.match(textOf(w.lfg.sent[0]), /Welcome to the Flaming Palm[\s\S]*Rules/);
  assert.deepEqual(linksOf(w.lfg.sent[0]), ["https://flamingpalm.com/calendar"]);
  assert.match(textOf(w.lfg.sent[1]), /Points & Achievements/);
  assert.deepEqual(linksOf(w.lfg.sent[1]), ["https://flamingpalm.com/members/store", "https://flamingpalm.com/members/info"]);
  assert.equal(i.shown(), "done");
  assert.ok(i.isPrivate());
});

test("/admin with any other text posts nothing", async () => {
  const w = world();
  await send("command", { user: ADMIN_ID, commandName: "admin", options: { command: "drop tables" } });
  assert.deepEqual(w.lfg.sent, []);
});

test("/admin tells the admin when posting failed", async () => {
  const w = world();
  w.lfg.failing = true;
  const i = await send("command", { user: ADMIN_ID, commandName: "admin", options: { command: "generate info" } });
  assert.equal(i.answers.length, 1);
  assert.notEqual(i.shown(), "done");
});

// --- /event-summary --------------------------------------------------------------

const event = (n: number, at: string | null) => ({
  url: `https://discord.com/events/100000000000000001/${1000000000000000000n + BigInt(n)}`,
  scheduledStartTimestamp: at && Date.parse(at),
});

function summaryWorld(events: ReturnType<typeof event>[]) {
  const w = world([{ id: 1, title: "Open raid", players: ["m1"] }]);
  const channel = fakeChannel("400", "events");
  w.guild.channels.cache.set("400", channel);
  w.guild.channels.cache.set("401", { id: "401", isTextBased: () => false });
  w.guild.scheduledEvents.fetch = async () => new Collection(events.map((e) => [e.url, e]));
  const run = (id: string, guild?: null) =>
    send("command", { user: ADMIN_ID, commandName: "event-summary", options: { channel: { id } }, ...(guild === null && { extra: { guild } }) });
  return { w, channel, run };
}

test("/event-summary posts the events soonest first, together with the open raids", async () => {
  const [late, soon, undated] = [event(1, "2026-06-20T18:00:00Z"), event(2, "2026-06-12T18:00:00Z"), event(3, null)];
  const { channel, run } = summaryWorld([late, soon, undated]);
  const i = await run("400");
  assert.match(i.shown(), /Event summary sent/);
  assert.ok(i.isPrivate());
  assert.equal(channel.sent.length, 1);
  const lines = channel.sent[0].content.trim().split("\n");
  assert.deepEqual(lines, ["Upcoming events!", undated.url, soon.url, late.url]);
  assert.match(textOf(channel.sent[0]), /Open raid/);
});

test("/event-summary refuses a voice or unknown channel, and use outside the server", async () => {
  const { channel, run } = summaryWorld([]);
  assert.match((await run("401")).shown(), /Invalid channel/);
  assert.match((await run("999")).shown(), /Invalid channel/);
  assert.match((await run("400", null)).shown(), /only works in the server/);
  assert.deepEqual(channel.sent, []);
});

test("/event-summary fits in a message with many events", async () => {
  const { channel, run } = summaryWorld(Array.from({ length: 40 }, (_, n) => event(n, "2026-06-20T18:00:00Z")));
  await run("400");
  assert.equal(channel.sent.length, 1);
});

// --- achievements ----------------------------------------------------------------

test("/give-event refuses typed text instead of a picked achievement", async () => {
  world();
  const i = await send("command", { user: ADMIN_ID, commandName: "give-event", options: { achievement: "typed", time: 20, daysago: 0 } });
  assert.match(i.shown(), /Pick an achievement from the list/);
  assert.ok(i.isPrivate());
});

test("achievement suggestions match on part of the name, and never exceed Discord's 25", async () => {
  const w = world();
  w.db.add("Achievements",
    { ID: 1, Type: "Manual", Name: " Raid Leader " },
    { ID: 2, Type: "Manual", Name: null },
    { ID: 3, Type: "VoiceLogin", Name: "Raid of the day" });
  w.client.achievementsModule.GetManualAchievements = () => w.client.prisma.achievements.findMany({ where: { Type: "Manual" } });
  const suggest = async (commandName: string, focused: string) =>
    (await send("autocomplete", { user: ADMIN_ID, commandName, focused })).choices;
  for (const command of ["give-achievement", "give-event"]) {
    assert.deepEqual(await suggest(command, "RAID"), [{ name: "Raid Leader", value: "1" }], command);
    assert.deepEqual(await suggest(command, "achievement 2"), [{ name: "Achievement 2", value: "2" }], "nameless ones stay pickable");
    assert.deepEqual(await suggest(command, "nothing"), []);
  }
  for (let ID = 10; ID < 50; ID++) w.db.add("Achievements", { ID, Type: "Manual", Name: `Event ${ID}` });
  assert.equal((await suggest("give-event", "event")).length, 25);
});

// --- /create-spark ---------------------------------------------------------------

const PAGE = "https://store.steampowered.com/app/1/";
const IMAGE = "https://cdn.test/banner.jpg";
const og = (property: string, content: string) => `<meta property="og:${property}" content="${content}">`;

async function createSpark(html: string, { now = NOW, forum = true, eventFails = false, guild = true } = {}) {
  const w = world();
  mock.timers.setTime(now.getTime());
  mock.method(dns.promises, "lookup", async () => [{ address: "93.184.215.14", family: 4 }] as any);
  globalThis.fetch = (async (url: URL) => new Response(url.href === IMAGE ? "jpg" : html)) as any;
  const posts: any[] = [];
  const channel = { threads: { create: async (post: any) => (posts.push(post), { id: "post" }) } };
  w.guild.channels.fetch = async () => (forum ? Object.assign(Object.create(ForumChannel.prototype), channel) : channel);
  w.guild.scheduledEvents.create = async (e: any) => {
    if (eventFails) throw new Error("Missing Permissions");
    w.scheduledEvents.push(e);
    return e;
  };
  let removed = 0;
  const i = await send("command", {
    user: ADMIN_ID, commandName: "create-spark", options: { steamurl: PAGE },
    extra: { deleteReply: async () => void removed++, ...(!guild && { guild: null }) },
  });
  return { i, posts, events: w.scheduledEvents, removed };
}

test("a Spark is planned for the coming Saturday 20:00 in Brussels, summer and winter", async () => {
  const html = og("title", "Valheim on Steam") + og("image", IMAGE);
  const cases: [string, string, string][] = [
    ["2026-06-10T12:00:00Z", "2026-06-13T18:00:00Z", "W24"],
    ["2026-06-13T17:59:00Z", "2026-06-13T18:00:00Z", "W24"], // that same evening
    ["2026-06-13T18:00:00Z", "2026-06-20T18:00:00Z", "W25"], // already started
    ["2026-10-24T19:00:00Z", "2026-10-31T19:00:00Z", "W44"], // the clock changes in between
    ["2026-12-30T12:00:00Z", "2027-01-02T19:00:00Z", "W53"], // still the old year's last week
    ["2027-01-05T12:00:00Z", "2027-01-09T19:00:00Z", "W1"],
  ];
  for (const [now, start, week] of cases) {
    const { posts, events } = await createSpark(html, { now: new Date(now) });
    assert.deepEqual(events[0].scheduledStartTime, new Date(start), now);
    assert.equal(events[0].scheduledEndTime.getTime() - Date.parse(start), 2 * 3_600_000);
    assert.equal(posts[0].name, `${week} Valheim`, now);
    assert.equal(posts[0].message.content, PAGE);
    assert.match(events[0].description, /\/post$/, "links to the forum post");
  }
});

test("a Spark that can't be made says why, privately, and creates no event", async () => {
  const good = og("title", "Valheim on Steam") + og("image", IMAGE);
  const cases: [string, object, RegExp, number][] = [
    [og("title", "Valheim"), {}, /banner image/, 0],
    [og("image", IMAGE), {}, /game name/, 0],
    [good, { forum: false }, /not a forum channel/, 0],
    [good, { eventFails: true }, /An error occurred/, 1],
  ];
  for (const [html, options, why, postCount] of cases) {
    const { i, posts, events, removed } = await createSpark(html, options);
    assert.match(i.shown(), why);
    assert.equal(i.answers.at(-1).ephemeral, true);
    assert.equal(removed, 1, "the public 'thinking' message goes away");
    assert.deepEqual([posts.length, events.length], [postCount, 0], String(why));
  }
  assert.match((await createSpark(good, { guild: false })).i.shown(), /only be used in a guild/);
});

test("a Spark for a game with & in its name reads normally", async () => {
  const { events } = await createSpark(og("title", "Tom &amp; Jerry on Steam") + og("image", IMAGE));
  assert.equal(events[0].name, "Spark: Tom & Jerry");
});

test("/raid-votes shows the votes of a raid, only to who asked", async () => {
  world([{ status: 2, players: ["m1", "m2"], options: [{ id: 1, at: new Date("2026-06-12T18:00:00Z"), votes: ["m2"] }] }]);
  const i = await send("command", { user: "m1", commandName: "raid-votes", options: { raid: 7 } });
  assert.notEqual(i.shown(), ERROR);
  assert.match(i.shown(), /Deep Dungeon[\s\S]*<@m2>/);
  assert.ok(i.isPrivate());
});
