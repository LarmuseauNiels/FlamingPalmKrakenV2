import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "./load.ts";

// Read before the modules create their date formats.
process.env.TZ = "Europe/Brussels";

const load = await compile(["features/index.ts", "features/music/nowPlaying.ts"]);
const { features } = await load("features/index.ts");
const raids = await load("features/raids.ts");
const store = await load("features/store.ts");
const servers = await load("features/servers.ts");
const parts = await load("features/music/parts.ts");
const { controlReason } = await load("features/music/nowPlaying.ts");
const ui = await load("ui.ts");
const { ApiError } = await load("http.ts");

test("the tabs are raids, music, store and servers, and all can be opened", () => {
  assert.deepEqual(features.map((f: any) => f.id), ["raids", "music", "store", "servers"]);
  for (const f of features) {
    assert.equal(typeof f.mount, "function", f.id);
    assert.ok(f.label && !f.comingSoon, f.id);
  }
});

// --- raids -----------------------------------------------------------------------

const board = (changes = {}) => ({
  id: 7, title: "Deep Dungeon", minPlayers: 4, status: 2, maxOptions: 10, attending: true,
  invitedBy: null, canClose: false, attendees: [{ id: "1" }, { id: "2" }], options: [], ...changes,
});

test("a raid collecting sign-ups says how many it has and needs", () => {
  assert.match(raids.describeBoard(board({ status: 1 })), /\(2\/4\)/);
});

test("a raid picking a time tells players, invited members and onlookers what they can do", () => {
  assert.match(raids.describeBoard(board()), /^Tap every time you can make\. The first time 4 people/);
  assert.match(raids.describeBoard(board({ attending: false, invitedBy: "Coco" })), /^Coco invited you\. Join to vote/);
  assert.match(raids.describeBoard(board({ attending: false })), /not signed up .* watch but not vote/);
  // Once in, who sent the invite no longer matters.
  assert.match(raids.describeBoard(board({ invitedBy: "Coco" })), /^Tap every time/);
});

test("a planned raid shows the chosen time, not another option", () => {
  const options = [
    { id: 1, time: "2026-06-11T18:00:00Z", selected: false, voters: [] },
    { id: 2, time: "2026-06-13T19:30:00Z", selected: true, voters: [] },
  ];
  const text = raids.describeBoard(board({ status: 3, options }));
  assert.match(text, /13/);
  assert.match(text, /(21|9):30/, "in the viewer's timezone");
  assert.match(text, /See you there!$/);
  assert.equal(raids.describeBoard(board({ status: 3 })), "This raid has been scheduled.");
});

test("a cancelled raid says so", () => {
  assert.match(raids.describeBoard(board({ status: 4 })), /cancelled/);
});

test("the time picker value is local, padded, and reads back as the same minute", () => {
  assert.equal(raids.toLocalInputValue(new Date("2026-01-02T03:04:59Z")), "2026-01-02T04:04");
  assert.equal(raids.toLocalInputValue(new Date("2026-12-31T23:30:00Z")), "2027-01-01T00:30");
  const summer = new Date("2026-07-05T21:15:00Z");
  assert.equal(new Date(raids.toLocalInputValue(summer)).getTime(), summer.getTime());
});

test("a deep link opens its raid once; anything else opens the list", async () => {
  const opened = async (customId: string | null) => {
    // The flag is per page load, so each link gets a freshly compiled module.
    const fresh = await (await compile(["features/raids.ts"]))("features/raids.ts");
    const session = { sdk: { customId } };
    return [fresh.deepLinkedRaidId(session), fresh.deepLinkedRaidId(session)];
  };
  assert.deepEqual(await opened("raid-123"), [123, null]);
  assert.deepEqual(await opened(null), [null, null]);
  assert.deepEqual(await opened("raid-12x"), [null, null]);
  assert.deepEqual(await opened("xraid-12"), [null, null]);
});

// --- store -----------------------------------------------------------------------

const items = [
  { id: 1, title: "Steam Key", description: "Any game", price: 500 },
  { id: 2, title: "Sticker", description: null, price: 100 },
  { id: 3, title: "Mug", description: "Holds STEAM and coffee", price: 900 },
];
const ids = (query: string, sort: "asc" | "desc") => store.applyFilters(items, { query, sort }).map((i: any) => i.id);

test("the store sorts by price both ways without reordering what the API sent", () => {
  assert.deepEqual(ids("", "asc"), [2, 1, 3]);
  assert.deepEqual(ids("   ", "desc"), [3, 1, 2]);
  assert.deepEqual(items.map((i) => i.id), [1, 2, 3]);
});

test("the store searches title and description, whatever the case", () => {
  assert.deepEqual(ids(" steam ", "asc"), [1, 3]);
  assert.deepEqual(ids("STICK", "asc"), [2]);
  assert.deepEqual(ids("nothing", "asc"), []);
});

// --- servers ---------------------------------------------------------------------

const MB = 1024 * 1024;

test("server sizes are in MB, and in GB from 1024 MB", () => {
  assert.equal(servers.formatBytes(0), "0 MB");
  assert.equal(servers.formatBytes(512.4 * MB), "512 MB");
  assert.equal(servers.formatBytes(1023 * MB), "1023 MB");
  assert.equal(servers.formatBytes(1024 * MB), "1.0 GB");
  assert.equal(servers.formatBytes(2560 * MB), "2.5 GB");
});

test("uptime shows the two largest units", () => {
  const minute = 60_000;
  assert.equal(servers.formatUptime(59_999), "0m");
  assert.equal(servers.formatUptime(59 * minute), "59m");
  assert.equal(servers.formatUptime(60 * minute), "1h 0m");
  assert.equal(servers.formatUptime(24 * 60 * minute - 1), "23h 59m");
  assert.equal(servers.formatUptime((2 * 24 * 60 + 185) * minute), "2d 3h");
});

test("suspended wins over whatever state the panel reports", () => {
  assert.equal(servers.stateOf({ suspended: true, state: "running" }), "suspended");
  assert.equal(servers.stateOf({ suspended: false, state: "running" }), "running");
});

// --- music -----------------------------------------------------------------------

test("clock shows m:ss, and h:mm:ss from an hour", () => {
  assert.equal(parts.clock(0), "0:00");
  assert.equal(parts.clock(225.9), "3:45");
  assert.equal(parts.clock(3599), "59:59");
  assert.equal(parts.clock(3723), "1:02:03");
  assert.equal(parts.clock(-5), "0:00");
});

test("span rounds to minutes and leaves out zero minutes", () => {
  assert.equal(parts.span(5), "1 min");
  assert.equal(parts.span(48 * 60 + 20), "48 min");
  assert.equal(parts.span(3590), "1 h");
  assert.equal(parts.span(125 * 60), "2 h 5 min");
});

test("a song's length is its clock, Live, or nothing when unknown", () => {
  assert.equal(parts.lengthOf({ isLive: false, duration: 61 }), "1:01");
  assert.equal(parts.lengthOf({ isLive: true, duration: null }), "Live");
  assert.equal(parts.lengthOf({ isLive: false, duration: null }), "");
});

test("artwork of a song still being added comes from the search result it was", () => {
  const path = "/.proxy/api/activity/images/track/";
  assert.equal(parts.artUrl({ id: "t/1" }), `${path}t%2F1`);
  assert.equal(parts.artUrl({ id: "pending-1", artId: "found" }), `${path}found`);
  assert.equal(parts.artUrl({ id: "t1", artId: undefined }), `${path}t1`);
});

test("the player says why its controls can't be used", () => {
  const view = (changes = {}) => ({
    joining: false, channel: { id: "1", name: "Lounge" }, you: { canControl: false, hint: null }, ...changes,
  });
  assert.equal(controlReason(view({ you: { canControl: true, hint: null } })), null);
  assert.equal(controlReason(view()), "Join Lounge to control the music.");
  assert.equal(controlReason(view({ channel: null })), "Join the bot's voice channel to control the music.");
  assert.equal(controlReason(view({ you: { canControl: false, hint: "You're deafened." } })), "You're deafened.");
  assert.equal(controlReason(view({ joining: true, you: { canControl: true, hint: null } })), "Still joining Lounge.");
});

// --- shared text -----------------------------------------------------------------

test("plural picks the word by count", () => {
  assert.equal(ui.plural(1, "player"), "1 player");
  assert.equal(ui.plural(0, "player"), "0 players");
  assert.equal(ui.plural(2, "entry", "entries"), "2 entries");
});

test("initial is the first letter, whole emoji included, or a question mark", () => {
  assert.equal(ui.initial("  niels"), "N");
  assert.equal(ui.initial("🌴palm"), "🌴");
  assert.equal(ui.initial("  "), "?");
});

test("errors are described by their message", () => {
  assert.equal(ui.describe(new ApiError("No items left", 400)), "No items left");
  assert.equal(ui.describe(new Error("boom")), "boom");
  assert.equal(ui.describe("boom"), "Unexpected error");
});
