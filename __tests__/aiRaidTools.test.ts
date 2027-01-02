import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { requestConfirmation } from "../components/ai/confirmation";
import { TOOL_HANDLERS } from "../components/ai/toolRegistry";
import { ToolContext } from "../components/ai/types";
import { textOf } from "./helpers/discord";
import { settle } from "./helpers/env";
import { inHours, raidWorld } from "./helpers/raids";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const context = (authorId = "m1", timezone: string | null = null): ToolContext => ({ authorId, timezone, pendingActions: [] });
/** What the model gets back when it (or a Confirm button) runs a tool. */
const run = async (tool: string, args: unknown = {}, ctx = context()) => {
  const answer = await TOOL_HANDLERS[tool](args, ctx);
  await settle();
  return answer;
};
const dbDown = () => { throw new Error("db down"); };

// --- raid list ---------------------------------------------------------------------------

test("the raid list has every current raid with its status, and no past or cancelled ones", async () => {
  raidWorld([
    { id: 1, title: "Open One", status: 1, players: ["m2"] },
    { id: 2, title: "New Year's Party 🎉", status: 2, min: 3, players: ["m1", "m2"], options: [{ id: 1, at: inHours(24) }] },
    { id: 3, title: "Booked", status: 3, options: [{ id: 2, at: inHours(48), selected: true }, { id: 3, at: inHours(72) }] },
    { id: 4, title: "Played", status: 3, options: [{ id: 4, at: inHours(-48), selected: true }, { id: 5, at: inHours(24) }] },
    { id: 5, title: "Cancelled", status: 4 },
  ]);
  const lines = (await run("getRaids", {}, context("m1", "Europe/Brussels"))).split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /Open One - ID: 1 - Status: Open .* - Attendees: 1\/4$/);
  assert.match(lines[1], /New Year's Party 🎉 - ID: 2 - Status: Scheduling .* - Attendees: 2\/3 - the member is signed up$/);
  assert.match(lines[2], /Booked - ID: 3 - Status: Scheduled for Fri 12 Jun 2026 14:00 Europe\/Brussels/);
});

// --- raid details ------------------------------------------------------------------------

test("raid details list who is in, and each time with its votes in the member's timezone", async () => {
  raidWorld([{
    status: 2, min: 3, players: ["m1", "m2"],
    options: [{ id: 2, at: inHours(48), votes: ["m2"] }, { id: 1, at: inHours(24), votes: ["m1", "m2"] }],
  }]);
  const text = await run("getRaidDetails", { raidId: 7 }, context("m1", "Europe/Brussels"));
  assert.match(text, /Status: Scheduling \(voting on times\)/);
  assert.match(text, /Creator: Player1\nMin Players: 3/);
  assert.match(text, /Attendees \(2\):\n  - Player1\n  - Player2/);
  const times = text.split("\n").filter((line) => line.includes("vote(s)"));
  assert.match(times[0], /B — Thu 11 Jun 2026 14:00 Europe\/Brussels .*\[you voted for this\] — 2 vote\(s\): Player1, Player2/, "soonest first");
  assert.match(times[1], /A — Fri 12 Jun 2026 14:00 .* — 1 vote\(s\): Player2/);
  assert.doesNotMatch(times[1], /you voted/);
});

test("raid details say when nobody signed up, no time is suggested yet, or a time is booked", async () => {
  raidWorld([{ status: 2 }, { id: 8, status: 3, players: ["m1"], options: [{ id: 1, at: inHours(5), selected: true }] }]);
  const empty = await run("getRaidDetails", { raidId: 7 });
  assert.match(empty, /No one has signed up yet/);
  assert.match(empty, /No times suggested yet/);
  const booked = await run("getRaidDetails", { raidId: 8 });
  assert.match(booked, /Status: Scheduled \(confirmed\)/);
  assert.match(booked, /17:00 UTC .*\[SELECTED\]/);
});

// --- lists -------------------------------------------------------------------------------

test("upcoming raids are the booked ones still to come, soonest first", async () => {
  raidWorld([
    { id: 1, title: "Later", status: 3, players: ["m1"], options: [{ id: 1, at: inHours(50), selected: true }] },
    { id: 2, title: "Sooner", status: 3, players: ["m1", "m2"], options: [{ id: 2, at: inHours(2), selected: true }, { id: 3, at: inHours(1) }] },
    { id: 3, title: "Played", status: 3, options: [{ id: 4, at: inHours(-2), selected: true }] },
    { id: 4, title: "Voting", status: 2, options: [{ id: 5, at: inHours(2) }] },
  ]);
  const lines = (await run("getUpcomingRaids")).trim().split("\n");
  assert.deepEqual(lines.map((l) => /Raid: (\w+)/.exec(l)![1]), ["Sooner", "Later"]);
  assert.match(lines[0], /When: Wed 10 Jun 2026 14:00 UTC .*Attendees: 2\/4/);
});

test("without booked raids there are no upcoming ones", async () => {
  raidWorld([{ status: 1 }]);
  assert.match(await run("getUpcomingRaids"), /No upcoming/);
});

test("my raids groups the member's own raids and points out a missing vote", async () => {
  raidWorld([
    { id: 1, title: "Booked", status: 3, players: ["m1"], options: [{ id: 1, at: inHours(5), selected: true }] },
    { id: 2, title: "Voted", status: 2, players: ["m1", "m2"], options: [{ id: 2, at: inHours(30), votes: ["m1"] }, { id: 3, at: inHours(20) }] },
    { id: 3, title: "Unvoted", status: 2, players: ["m1", "m2"], options: [{ id: 4, at: inHours(30), votes: ["m2"] }] },
    { id: 4, title: "Gathering", status: 1, players: ["m1"] },
    { id: 5, title: "NotMine", status: 1, players: ["m2"] },
    { id: 6, title: "Expired", status: 4, players: ["m1"] },
  ]);
  const text = await run("getMyRaids");
  assert.match(text, /Upcoming scheduled raids:\n  Booked \(ID 1\) — Wed 10 Jun 2026 17:00/);
  assert.match(text, /  Voted \(ID 2\)\n    B — Thu 11 Jun 2026 08:00.*0\/2 available\n    A — .*1\/2 available \[member is available\]/);
  assert.match(text, /Unvoted \(ID 3\) — THE MEMBER HAS NOT VOTED YET/);
  assert.match(text, /gathering players:\n  Gathering \(ID 4\) — 1\/4 players/);
  assert.doesNotMatch(text, /NotMine|Expired/);
  assert.match(await run("getMyRaids", {}, context("m5")), /not signed up for any/);
});

// --- creating, joining, leaving -------------------------------------------------------------

test("a created raid is saved with its creator in it and announced", async () => {
  const w = raidWorld();
  assert.match(await run("createRaid", { title: "Vault", minPlayers: 3 }), /Successfully created raid "Vault" .*minimum of 3/);
  const [raid] = w.db.tables.Raids;
  assert.deepEqual([raid.Title, raid.MinPlayers, raid.Creator, raid.Status], ["Vault", 3, "m1", 1]);
  assert.deepEqual(w.players(raid.ID), ["m1"]);
  assert.match(textOf(w.updateChannel.sent[0]), /New raid created: \*\*Vault\*\*/);
});

test("a raid that couldn't be saved is not reported as created", async () => {
  const w = raidWorld();
  w.db.before("raids.create", dbDown);
  const answer = await run("createRaid", { title: "Vault" });
  assert.match(answer, /Failed to create the raid/);
  assert.doesNotMatch(answer, /db down/);
  assert.equal(w.updateChannel.sent.length, 0);
  assert.match(await run("createRaid", {}), /title is required/);
});

test("a raid created through Kraken can't ping a role with its title", async () => {
  const w = raidWorld();
  await run("createRaid", { title: "Vault <@&123456789012345678>" });
  assert.doesNotMatch(w.updateChannel.sent[0].content, /<@&\d+>/);
});

test("joining says how full the raid is; twice or a closed raid is refused", async () => {
  const w = raidWorld([{ players: ["m2"] }, { id: 8, status: 3, players: ["m2"] }]);
  assert.match(await run("joinRaid", { raidId: 7 }), /Successfully joined .*attendee 2 of 4/);
  assert.match(await run("joinRaid", { raidId: 7 }), /already signed up/);
  assert.match(await run("joinRaid", { raidId: 8 }), /not open for joining/);
  assert.match(await run("joinRaid", { raidId: 99 }), /not found/);
  assert.deepEqual([w.players(7), w.players(8)], [["m2", "m1"], ["m2"]]);
});

test("while a raid picks a time only invited members can join, and are told to vote", async () => {
  const w = raidWorld([{ status: 2, players: ["m2"] }]);
  assert.match(await run("joinRaid", { raidId: 7 }), /only members invited/);
  w.db.add("RaidInvites", { RaidId: 7, MemberId: "m1", InvitedBy: "m2", Status: 1 });
  assert.match(await run("joinRaid", { raidId: 7 }), /Successfully joined.*already picking a time/);
  assert.deepEqual(w.players(), ["m2", "m1"]);
});

test("leaving removes the sign-up with its votes and tells the raid channel", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(24), votes: ["m1", "m2"] }] }]);
  assert.match(await run("leaveRaid", { raidId: 7 }), /Successfully left .*now 1 attendee/);
  assert.deepEqual([w.players(), w.votes(1)], [["m2"], ["m2"]]);
  assert.match(textOf(w.updateChannel.sent[0]), /<@m1> has left the raid: \*\*Deep Dungeon\*\*/);
  assert.match(await run("leaveRaid", { raidId: 7 }), /not signed up/);
  assert.match(await run("leaveRaid", { raidId: 99 }), /not found/);
});

test("a failed join or leave says so and changes nothing", async () => {
  const w = raidWorld([{ players: ["m2"] }]);
  w.db.before("raidAttendees.create", dbDown);
  assert.match(await run("joinRaid", { raidId: 7 }), /Failed to join/);
  w.db.before("raidAttendees.deleteMany", dbDown);
  assert.match(await run("leaveRaid", { raidId: 7 }, context("m2")), /Failed to leave/);
  assert.deepEqual(w.players(), ["m2"]);
  assert.equal(w.updateChannel.sent.length, 0);
});

test("unusable arguments are answered with what is missing", async () => {
  raidWorld();
  for (const tool of ["getRaidDetails", "createRaid", "joinRaid", "leaveRaid", "setRaidAvailability", "suggestRaidTime"]) {
    assert.match(await run(tool, "{broken"), new RegExp(`Invalid arguments for ${tool}`), tool);
  }
  for (const tool of ["getRaidDetails", "joinRaid", "leaveRaid", "setRaidAvailability"]) {
    assert.match(await run(tool, { raidId: "7" }), /valid numeric raid ID/, tool);
  }
});

test("nothing is done for an unknown member", async () => {
  const w = raidWorld([{ players: ["m2"] }]);
  const nobody = context("");
  for (const tool of ["joinRaid", "leaveRaid"]) assert.match(await run(tool, { raidId: 7 }, nobody), /Unable to determine/, tool);
  assert.match(await run("getMyRaids", {}, nobody), /Unable to determine/);
  assert.match(await run("setRaidAvailability", { raidId: 7, available: ["A"] }, nobody), /Unable to determine/);
  assert.match(await requestConfirmation("joinRaid", { raidId: 7 }, nobody), /Unable to determine/);
  assert.deepEqual(w.players(), ["m2"]);
});

// --- voting and suggesting --------------------------------------------------------------------

test("a member can take back a vote without touching the others'", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(24), votes: ["m1", "m2"] }] }]);
  assert.equal(await run("setRaidAvailability", { raidId: 7, unavailable: [" a "] }), "Vote saved. Not available: A.");
  assert.deepEqual(w.votes(1), ["m2"]);
});

test("a vote needs a letter, a raid in scheduling and a sign-up", async () => {
  const w = raidWorld([{ status: 2, players: ["m2"], options: [{ id: 1, at: inHours(24) }] }, { id: 8, players: ["m1"] }]);
  assert.match(await run("setRaidAvailability", { raidId: 7 }), /at least one option letter/);
  assert.match(await run("setRaidAvailability", { raidId: 7, available: ["A"] }), /Only members signed up/);
  assert.match(await run("setRaidAvailability", { raidId: 8, available: ["A"] }), /not in scheduling/);
  assert.match(await run("setRaidAvailability", { raidId: 99, available: ["A"] }), /not found/);
  assert.deepEqual(w.votes(1), []);
});

test("a vote that couldn't be saved is not reported as saved", async () => {
  const w = raidWorld([{ status: 2, players: ["m1"], options: [{ id: 1, at: inHours(24) }] }]);
  w.db.before("raidAvailability.*", dbDown);
  assert.match(await run("setRaidAvailability", { raidId: 7, available: ["A"] }), /Failed to save the vote/);
  // Removed from the raid between the check and the save.
  w.db.before("raidSchedulingOption.findMany", () => void w.db.tables.RaidAttendees.splice(0));
  assert.match(await run("setRaidAvailability", { raidId: 7, available: ["A"] }), /was not saved/);
  assert.deepEqual(w.votes(1), []);
});

test("a confirmed time suggestion becomes an option with the member's own vote", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(24) }] }]);
  const answer = await run("suggestRaidTime", { raidId: 7, timestamp: inHours(30).toISOString() }, context("m1", "Europe/Brussels"));
  assert.match(answer, /Suggested Thu 11 Jun 2026 20:00 Europe\/Brussels .*as option B/);
  const added = w.options().find((o) => o.ID !== 1)!;
  assert.deepEqual([added.Timestamp, w.votes(added.ID)], [inHours(30), ["m1"]]);
  assert.ok(w.dmsTo("m2").length > 0, "the others hear about it");
});

test("a suggestion that went stale before it was confirmed is refused with the reason", async () => {
  const w = raidWorld([{ status: 2, players: ["m1"], options: [] }]);
  assert.match(await run("suggestRaidTime", { raidId: 7, timestamp: inHours(-1).toISOString() }), /in the past/);
  assert.match(await run("suggestRaidTime", { raidId: 7, timestamp: "whenever" }), /Invalid arguments/);
  assert.match(await run("suggestRaidTime", { raidId: 7, timestamp: inHours(2).toISOString() }, context("m3")), /Only members signed up/);
  w.db.before("raidSchedulingOption.*", dbDown);
  assert.match(await run("suggestRaidTime", { raidId: 7, timestamp: inHours(2).toISOString() }), /Failed to suggest/);
  assert.equal(w.options().length, 0);
});

// --- Confirm buttons ----------------------------------------------------------------------------

test("no button when the check itself fails, the arguments are broken or the time is unreadable", async () => {
  const w = raidWorld([{ status: 2, players: ["m1"] }]);
  const ctx = context();
  assert.match(await requestConfirmation("joinRaid", "{broken", ctx), /Invalid arguments/);
  assert.match(await requestConfirmation("joinRaid", { raidId: 99 }, ctx), /Raid 99 not found/);
  assert.match(await requestConfirmation("suggestRaidTime", { raidId: 7 }, ctx), /date\/time to suggest is required/);
  assert.match(await requestConfirmation("suggestRaidTime", { raidId: 7, datetime: "purple elephant" }, ctx), /Could not understand "purple elephant".*UTC/);
  w.db.before("raids.findFirst", dbDown);
  assert.match(await requestConfirmation("leaveRaid", { raidId: 7 }, ctx), /Something went wrong preparing/);
  assert.deepEqual(ctx.pendingActions, []);
});

test("no button for a raid whose title can't be saved", async () => {
  raidWorld();
  const ctx = context();
  await requestConfirmation("createRaid", { title: "x".repeat(101) }, ctx);
  for (const action of ctx.pendingActions) assert.match(await run(action.tool, action.args), /Successfully created/);
});
