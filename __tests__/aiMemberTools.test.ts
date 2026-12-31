import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { Collection } from "discord.js";
import { getMemberTimezone } from "../components/ai/toolHelpers";
import { TOOL_HANDLERS } from "../components/ai/toolRegistry";
import { withEnv } from "./helpers/env";
import { inHours, NOW, raidWorld } from "./helpers/raids";

const PelicanStatusMonitor = require("../modules/PelicanStatusMonitor.js");

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const run = (tool: string, args: unknown = {}, authorId = "m1", timezone: string | null = null) =>
  Promise.resolve(TOOL_HANDLERS[tool](args, { authorId, timezone, pendingActions: [] }));
const dbDown = () => { throw new Error("db down"); };

// --- the community ---------------------------------------------------------------------------

test("events come with their time in the member's timezone and a link", async () => {
  const w = raidWorld();
  assert.equal(await run("getEvents"), "No upcoming events found.");
  w.client.events = new Collection([["e1", {
    name: "Movie night", scheduledStartTimestamp: inHours(8).getTime(), description: "Bring snacks", url: "https://discord.com/events/1/2",
  }]]);
  assert.match(await run("getEvents", {}, "m1", "Europe/Brussels"),
    /Movie night - Date: Wed 10 Jun 2026 22:00 Europe\/Brussels .*Bring snacks - Link: https:\/\/discord\.com\/events\/1\/2/);
});

test("the store shows what is in stock, cheapest first, and hides hidden rewards", async () => {
  const w = raidWorld();
  assert.equal(await run("getStore"), "Store is currently empty.");
  const reward = (RewardID: number, Title: string, Price: number, visible = true) => ({ RewardID, Title, Description: "d", imageurl: "i", Price, visible });
  w.db.add("Reward", reward(1, "Game", 50), reward(2, "Sticker", 5), reward(3, "Gone", 1), reward(4, "Secret", 2, false));
  w.db.add("RewardItem", { RewardID: 1, RedemptionText: "a" }, { RewardID: 2, RedemptionText: "b" },
    { RewardID: 3, RedemptionText: "c", RedeemedBy: "m2" }, { RewardID: 4, RedemptionText: "d" });
  assert.deepEqual((await run("getStore")).trim().split(/ *\n/), [
    "Reward: Gone - Out of stock", "Reward: Sticker - Price: 5 palm trees", "Reward: Game - Price: 50 palm trees",
  ]);
});

test("points come with the last transaction and only the member's own latest history", async () => {
  const w = raidWorld();
  assert.match(await run("getMemberPoints"), /Player1\nTotal palm tree points: 0\n\nNo recent point history/);
  w.db.add("Points", { userid: "m1", TotalPoints: 70, lastComment: "Bought a key" });
  for (let i = 1; i <= 12; i++) w.db.add("PointHistory", { userid: "m1", TimeStamp: inHours(-i), points: i % 2 ? i : -i, comment: `change ${i}` });
  w.db.add("PointHistory", { userid: "m2", TimeStamp: NOW, points: 999, comment: "someone else" });
  const text = await run("getMemberPoints");
  assert.match(text, /points: 70\nLast transaction: Bought a key\n\nRecent point history \(last 10\)/);
  assert.match(text, /\+1 — change 1\n.*: -2 — change 2\n/);
  assert.doesNotMatch(text, /change 11|someone else/);
  assert.match(await run("getMemberPoints", {}, ""), /Unable to determine/);
  assert.match(await run("getYearReview", {}, ""), /Unable to determine/);
});

// --- timezones --------------------------------------------------------------------------------

test("the timezone tool shows the zone with its current time, or asks for one", async () => {
  const w = raidWorld();
  const me = w.db.tables.Members.find((m) => m.ID === "m1")!;
  assert.match(await run("getTimezone"), /don't have a timezone configured/);
  assert.match(await run("getTimezone", {}, "unknown"), /don't have a timezone configured/);
  me.Timezone = "Asia/Tokyo";
  assert.match(await run("getTimezone"), /set to Asia\/Tokyo\. The current time there is Wednesday,? 10 June 2026 at 21:00:00/);
  me.Timezone = "Mars/Olympus";
  assert.match(await run("getTimezone"), /"Mars\/Olympus", but this is not a recognised/);
  assert.equal(await getMemberTimezone("m1"), null, "an unknown zone is not used for times");
  assert.match(await run("getTimezone", {}, ""), /Unable to determine/);
});

test("setting a timezone works for a member the bot hasn't saved yet, and reports a failure", async () => {
  const w = raidWorld();
  assert.match(await run("setTimezone", { timezone: "Europe/Brussels" }, "newbie"), /has been set to Europe\/Brussels/);
  assert.equal(w.db.tables.Members.find((m) => m.ID === "newbie")?.Timezone, "Europe/Brussels");
  w.db.before("members.upsert", dbDown);
  assert.match(await run("setTimezone", { timezone: "Asia/Tokyo" }), /Failed to set your timezone/);
  assert.match(await run("setTimezone", {}), /IANA timezone name is required/);
  assert.match(await run("setTimezone", "{broken"), /Invalid arguments/);
  assert.match(await run("setTimezone", { timezone: "Asia/Tokyo" }, ""), /Unable to determine/);
  assert.equal(w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone, null);
});

test("when the database is down timezone lookups fail softly", async () => {
  const w = raidWorld();
  w.db.before("members.findUnique", dbDown);
  assert.match(await run("getTimezone"), /Failed to retrieve your timezone/);
  w.db.before("members.findUnique", dbDown);
  assert.equal(await getMemberTimezone("m1"), null);
  w.db.before("members.findUnique", dbDown);
  assert.match(await run("getTimestamp", { datetime: "12/06/2026 20:00" }), /20:00 UTC .*\(no timezone set\)/);
});

// --- timestamps ----------------------------------------------------------------------------------

test("a timestamp is read in the member's timezone and given in every style", async () => {
  const w = raidWorld();
  w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone = "Europe/Brussels";
  const unix = Date.parse("2026-06-12T18:00:00Z") / 1000;
  const text = await run("getTimestamp", { datetime: "12/06/2026 20:00" });
  assert.match(text, /is Fri 12 Jun 2026 20:00 Europe\/Brussels/);
  assert.doesNotMatch(text, /no timezone set/);
  for (const style of "tTdDfFR") assert.ok(text.includes(`\`<t:${unix}:${style}>\``), style);
});

test("a date that can't be read says which timezone was used", async () => {
  const w = raidWorld();
  assert.match(await run("getTimestamp", { datetime: "purple elephant" }), /Could not parse "purple elephant".*No timezone set \(using UTC\)/);
  w.db.tables.Members.find((m) => m.ID === "m1")!.Timezone = "Asia/Tokyo";
  assert.match(await run("getTimestamp", { datetime: "purple elephant" }), /Timezone: Asia\/Tokyo/);
  assert.match(await run("getTimestamp", {}), /date\/time input is required/);
  assert.match(await run("getTimestamp", "{broken"), /Invalid arguments/);
});

// --- Steam ------------------------------------------------------------------------------------------

test("a Steam lookup searches for the game's name; without one nothing is requested", async () => {
  const searched: string[] = [];
  mock.method(axios, "get", async (_url: string, config: any) => (searched.push(config.params.term), { status: 200, data: { items: [] } }));
  assert.match(await run("getSteamGameInfo", { query: "Valheim" }), /No Steam game found matching "Valheim"/);
  assert.match(await run("getSteamGameInfo", {}), /provide a game name/);
  assert.match(await run("getSteamGameInfo", "{broken"), /Invalid arguments/);
  assert.deepEqual(searched, ["Valheim"]);
});

// --- game servers --------------------------------------------------------------------------------------

test("server status that can't be fetched is an apology, not an error", async () => {
  raidWorld();
  const status = mock.method(PelicanStatusMonitor, "getServerStatuses", async () => "Valheim: running");
  assert.equal(await run("getGameServerStatus"), "Valheim: running");
  status.mock.mockImplementation(async () => { throw new Error("panel key leaked"); });
  assert.match(await run("getGameServerStatus"), /^Failed to fetch game server status\. Please try again later\.$/);
});

test("server power needs a name, a known action, an enabled role and a member who has it", async () => {
  const w = raidWorld([], { m1: { roles: ["manage"] } });
  const power = mock.method(PelicanStatusMonitor, "powerServer", async (name: string, signal: string) => `${name} ${signal} ok`);
  const start = { serverName: "Valheim" };
  const stop = { serverName: "Valheim", action: "stop" };
  await withEnv({ PELICAN_START_ROLE_ID: undefined, PELICAN_MANAGE_ROLE_ID: undefined }, async () => {
    assert.match(await run("startGameServer", start), /not enabled/);
    assert.match(await run("manageGameServer", stop), /not enabled/);
  });
  await withEnv({ PELICAN_START_ROLE_ID: undefined, PELICAN_MANAGE_ROLE_ID: "manage" }, async () => {
    for (const tool of ["startGameServer", "manageGameServer"]) {
      assert.match(await run(tool, "{broken"), /Invalid arguments/);
      assert.match(await run(tool, {}), /provide the name/);
    }
    assert.match(await run("manageGameServer", { ...stop, action: "kill" }), /"restart" or "stop"/);
    assert.match(await run("startGameServer", start, "m2"), /does not have the role/);
    assert.match(await run("manageGameServer", stop, "not-a-member"), /does not have the role/);
    mock.method(w.client.guilds, "fetch", async () => { throw new Error("Discord down"); }, { times: 1 });
    assert.match(await run("manageGameServer", stop), /Couldn't verify the member's permissions/);
    assert.equal(power.mock.callCount(), 0);

    assert.equal(await run("manageGameServer", stop), "Valheim stop ok");
    assert.equal(await run("startGameServer", start), "Valheim start ok", "managers may start too");
  });
});
