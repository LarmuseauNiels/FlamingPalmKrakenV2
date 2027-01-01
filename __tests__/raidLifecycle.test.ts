import "./helpers/env";
import { settle, withEnv } from "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { componentsOf, textOf } from "./helpers/discord";
import { captureJobs } from "./helpers/cron";
import { HOUR, NOW, inHours, raidWorld } from "./helpers/raids";
import { RaidModule } from "../modules/RaidModule";
import { MAX_SCHEDULING_OPTIONS, RAID_EXPIRY_DAYS, RaidRuleError, RaidScheduler } from "../modules/RaidScheduler";

afterEach(() => mock.timers.reset());
const DAY = 24 * HOUR;
const unix = (d: Date) => Math.floor(d.getTime() / 1000);
const refuses = (work: Promise<unknown>, message: RegExp) =>
  assert.rejects(work, (err: Error) => err instanceof RaidRuleError && message.test(err.message));

// --- creating, joining, leaving ---------------------------------------------

test("creating a raid signs up its creator and posts it in the raid channel", async () => {
  const w = raidWorld();
  const raid = await RaidModule.CreateRaid("Moon *Base*", 3, "m1");
  await settle();
  assert.deepEqual(w.players(raid.ID), ["m1"]);
  assert.equal(w.raid(raid.ID)!.Status, 1);
  assert.equal(w.updateChannel.sent.length, 1);
  assert.match(w.updateChannel.sent[0].content, /New raid created: \*\*Moon \\\*Base\\\*\*\*/);
  assert.match(textOf(w.updateChannel.sent[0]), /2 more players needed/);
});

test("a one-player raid goes straight to picking a time", async () => {
  const w = raidWorld();
  const raid = await RaidModule.CreateRaid("Solo", 1, "m1");
  await settle();
  assert.equal(w.raid(raid.ID)!.Status, 2);
  assert.equal(w.dmsTo("m1").length, 1);
});

test("joining an open raid signs you up and tells the raid channel", async () => {
  const w = raidWorld([{ players: ["m1"] }]);
  const { outcome } = await RaidModule.joinRaid(7, "m2");
  await settle();
  assert.equal(outcome, "joined");
  assert.deepEqual(w.players(), ["m1", "m2"]);
  assert.match(w.updateChannel.sent[0].content, /<@m2> has joined the raid: \*\*Deep Dungeon\*\*/);
});

test("joining is refused twice, when closed, and for an unknown raid", async () => {
  const w = raidWorld([
    { id: 1, players: ["m1"] },
    { id: 2, status: 2, players: ["m1"] },
    { id: 3, status: 3, players: ["m1"] },
    { id: 4, status: 4, players: ["m1"] },
    { id: 5, status: 5, players: ["m1"] },
  ]);
  const outcome = async (id: number, who: string) => (await RaidModule.joinRaid(id, who)).outcome;
  assert.equal(await outcome(1, "m1"), "already");
  assert.equal(await outcome(2, "m2"), "inviteOnly");
  for (const id of [3, 4, 5]) assert.equal(await outcome(id, "m2"), "closed");
  assert.equal(await outcome(99, "m2"), "notFound");
  assert.equal(w.db.tables.RaidAttendees.length, 5, "nobody was added");
});

test("two clicks at once sign you up once, and the second hears 'already'", async () => {
  const w = raidWorld([{ players: ["m1"] }]);
  w.db.before("raidAttendees.create", () => w.db.add("RaidAttendees", { RaidId: 7, MemberId: "m2" }));
  assert.equal((await RaidModule.joinRaid(7, "m2")).outcome, "already");
  assert.deepEqual(w.players(), ["m1", "m2"]);
});

test("an invited member can still join while a time is being picked, which marks the invite as joined", async () => {
  const w = raidWorld([{ status: 2, players: ["m1"], options: [{ id: 1, at: inHours(5) }] }]);
  w.db.add("RaidInvites", { RaidId: 7, MemberId: "m2", InvitedBy: "m1" });
  assert.equal((await RaidModule.joinRaid(7, "m2")).outcome, "joined");
  await settle();
  assert.equal(w.db.tables.RaidInvites[0].Status, 2);
  assert.match(w.lfg.sent[0].content, /<@m2> joined \*\*Deep Dungeon\*\*, which is picking a time/);
  assert.deepEqual(w.lfg.sent[0].allowedMentions, { parse: [] }, "no ping");
});

test("leaving takes your votes on that raid with you, and nobody else's", async () => {
  const w = raidWorld([
    { status: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(5), votes: ["m1", "m2"] }, { id: 2, at: inHours(6), votes: ["m2"] }], idleSince: inHours(-100) },
    { id: 8, status: 2, players: ["m2"], options: [{ id: 3, at: inHours(5), votes: ["m2"] }] },
  ]);
  assert.equal(await RaidModule.leaveRaid(7, "m2"), true);
  assert.deepEqual([w.players(), w.votes(1), w.votes(2)], [["m1"], ["m1"], []]);
  assert.deepEqual([w.players(8), w.votes(3)], [["m2"], ["m2"]], "the other raid is untouched");
  assert.deepEqual(w.raid()!.LastActivity, NOW);
  assert.equal(await RaidModule.leaveRaid(7, "m2"), false, "not signed up any more");
});

test("a leave that fails halfway keeps both the sign-up and the votes", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(5), votes: ["m2"] }] }]);
  w.db.before("raidAvailability.deleteMany", () => { throw new Error("deadlock"); });
  await assert.rejects(RaidModule.leaveRaid(7, "m2"), /deadlock/);
  assert.deepEqual([w.players(), w.votes(1)], [["m1", "m2"], ["m2"]]);
});

test("the raid list only offers open raids", async () => {
  raidWorld([{ id: 1, title: "Open one", players: ["m1"] }, { id: 2, title: "Busy one", status: 2, players: ["m1"] }]);
  const text = textOf(await RaidModule.getRaidMessage());
  assert.match(text, /Open one/);
  assert.doesNotMatch(text, /Busy one/);
});

// --- when scheduling opens ---------------------------------------------------

test("scheduling opens at the last needed sign-up: every player gets a DM, LFG one post", async () => {
  const w = raidWorld([{ min: 3, players: ["m1", "m2"] }]);
  await RaidModule.joinRaid(7, "m3");
  await settle();
  assert.equal(w.raid()!.Status, 2);
  for (const id of ["m1", "m2", "m3"]) {
    assert.equal(w.dmsTo(id).length, 1);
    assert.match(w.dmsTo(id)[0], /Pick a time: Deep Dungeon[\s\S]*Suggest Custom Time/);
  }
  assert.equal(w.lfg.sent.length, 1);
});

test("one sign-up short, or without a minimum below the default of 4, scheduling stays closed", async () => {
  const w = raidWorld([{ id: 1, min: 3, players: ["m1"] }, { id: 2, min: null, players: ["m1", "m2"] }]);
  await RaidModule.joinRaid(1, "m2");
  await RaidModule.joinRaid(2, "m3");
  assert.deepEqual([w.raid(1)!.Status, w.raid(2)!.Status], [1, 1]);
  await RaidModule.joinRaid(2, "m4");
  assert.equal(w.raid(2)!.Status, 2);
});

test("two sign-ups completing the group at once open scheduling once", async () => {
  const w = raidWorld([{ min: 2, players: ["m1", "m2"] }]);
  await Promise.all([RaidScheduler.SchedulingCreationCheck(7), RaidScheduler.SchedulingCreationCheck(7)]);
  await settle();
  assert.equal(w.dmsTo("m1").length, 1);
  assert.equal(w.lfg.sent.length, 1);
});

test("a player with closed DMs is pinged in LFG with what to do", async () => {
  const w = raidWorld([{ min: 2, players: ["m1"] }]);
  w.closedDms.add("m1");
  await RaidModule.joinRaid(7, "m2");
  await settle();
  const ping = w.lfg.sent.map((m: any) => m.content ?? "").find((c: string) => c.includes("couldn't DM you"));
  assert.match(ping, /<@m1>.*\/raid-resend raid:7/);
  assert.equal(w.dmsTo("m2").length, 1, "the others still get theirs");
});

// --- suggesting times --------------------------------------------------------

const scheduling = (extra = {}) => ({ status: 2, players: ["m1", "m2", "m3", "m4"], ...extra });

test("a suggested time counts its suggester in and reaches everyone with their own votes kept", async () => {
  const w = raidWorld([scheduling({ options: [{ id: 1, at: inHours(5), votes: ["m2"] }], idleSince: inHours(-100) })]);
  const option = await RaidScheduler.suggestTime(7, "m1", inHours(8));
  await settle();
  assert.deepEqual(w.votes(option.ID), ["m1"]);
  assert.equal(option.Option, "B");
  assert.deepEqual(w.raid()!.LastActivity, NOW);
  const menu = componentsOf(w.rawDmsTo("m2")[0]).find((c) => c.options);
  assert.deepEqual(menu.options.map((o: any) => [o.value, !!o.default]), [["1", true], [String(option.ID), false]]);
  assert.match(w.lfg.sent[0].content, new RegExp(`<@m1> suggested a new time .*<t:${unix(inHours(8))}:F>`));
});

test("suggesting a time that is already there votes for it without a second entry or new DMs", async () => {
  const w = raidWorld([scheduling({ options: [{ id: 1, at: inHours(5) }] })]);
  await RaidScheduler.suggestTime(7, "m1", inHours(5));
  await RaidScheduler.suggestTime(7, "m1", inHours(5));
  await settle();
  assert.equal(w.options().length, 1);
  assert.deepEqual(w.votes(1), ["m1"]);
  assert.equal(w.dmsTo("m2").length + w.lfg.sent.length, 0);
});

test("two members adding the same time at once share one entry", async () => {
  const w = raidWorld([scheduling()]);
  w.db.before("raidSchedulingOption.create", () => w.db.add("RaidSchedulingOption", { ID: 50, RaidId: 7, Timestamp: inHours(5), Option: "A" }));
  const option = await RaidScheduler.suggestTime(7, "m1", inHours(5));
  assert.equal(option.ID, 50);
  assert.equal(w.options().length, 1);
});

test("suggestions are refused: past times, outsiders, a full list, a raid not picking a time", async () => {
  const full = Array.from({ length: MAX_SCHEDULING_OPTIONS }, (_, i) => ({ id: i + 1, at: inHours(i + 1) }));
  const w = raidWorld([scheduling(), { id: 8, status: 2, players: ["m1"], options: full }, { id: 9, status: 1, players: ["m1"] }]);
  await refuses(RaidScheduler.suggestTime(7, "m1", inHours(-1)), /in the past/);
  await refuses(RaidScheduler.suggestTime(7, "m1", NOW), /in the past/);
  await refuses(RaidScheduler.suggestTime(7, "m5", inHours(5)), /not signed up/);
  await refuses(RaidScheduler.suggestTime(8, "m1", inHours(99)), /already has 25 times/);
  await refuses(RaidScheduler.suggestTime(9, "m1", inHours(5)), /not in scheduling/);
  await refuses(RaidScheduler.suggestTime(99, "m1", inHours(5)), /not in scheduling/);
  assert.equal(w.options(7).length, 0);
  // A time already on the full list can still be voted for this way.
  await RaidScheduler.suggestTime(8, "m1", inHours(3));
  assert.deepEqual(w.votes(3), ["m1"]);
});

test("with the raid board on, the others get a short notice and the suggester none", async () => {
  const w = raidWorld([scheduling()]);
  await withEnv({ ACTIVITY_ENABLED: "true" }, async () => {
    await RaidScheduler.suggestTime(7, "m1", inHours(5));
    await settle();
  });
  assert.equal(w.dmsTo("m1").length, 0);
  assert.equal(w.dmsTo("m2").length, 1);
  assert.ok(componentsOf(w.rawDmsTo("m2")[0]).every((c) => !c.options), "no voting menu");
  assert.equal(componentsOf(w.rawDmsTo("m2")[0])[0].custom_id, `raidVoteYes_7_${w.options(7)[0].ID}`);
});

// --- consensus ---------------------------------------------------------------

const DEAL = { status: 2, min: 2, players: ["m1", "m2", "m3"] };

test("the last vote needed books the raid: DMs, LFG and a Discord event of two hours", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1"] }, { id: 2, at: inHours(9) }] }]);
  await RaidScheduler.setAvailability(7, "m2", 1, true);
  await settle();
  assert.equal(w.raid()!.Status, 3);
  assert.deepEqual(w.options().map((o) => o.IsSelected), [true, false]);
  for (const id of ["m1", "m2", "m3"]) assert.match(w.dmsTo(id)[0], new RegExp(`Deep Dungeon[\\s\\S]*<t:${unix(inHours(5))}`));
  assert.equal(w.lfg.sent.length, 1);
  assert.equal(w.scheduledEvents.length, 1);
  assert.equal(w.scheduledEvents[0].name, "Deep Dungeon");
  assert.match(w.scheduledEvents[0].description, /^Raid scheduled via FlamingPalm\./, "keeps it out of the announcements");
  assert.deepEqual([w.scheduledEvents[0].scheduledStartTime, w.scheduledEvents[0].scheduledEndTime], [inHours(5), inHours(7)]);
});

test("withdrawing a vote does not book, and too few votes change nothing", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1"] }] }]);
  await RaidScheduler.setAvailability(7, "m1", 1, false);
  assert.deepEqual(w.votes(1), []);
  await RaidScheduler.setAvailability(7, "m1", 1, true);
  await RaidScheduler.setAvailability(7, "m1", 1, true);
  assert.deepEqual([w.votes(1), w.raid()!.Status], [["m1"], 2]);
});

test("a slot that has passed is never booked, however many votes it has", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(-1), votes: ["m1", "m2", "m3"] }, { id: 2, at: inHours(5), votes: ["m1"] }] }]);
  await RaidScheduler.checkSchedules();
  assert.equal(w.raid()!.Status, 2);
  await RaidScheduler.setAvailability(7, "m2", 2, true);
  assert.deepEqual(w.options().map((o) => o.IsSelected), [false, true]);
});

test("a slot another raid already has is skipped for the next one that works", async () => {
  const w = raidWorld([
    { id: 1, status: 3, players: ["m8"], options: [{ id: 10, at: inHours(5), selected: true }] },
    { ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1", "m2"] }, { id: 2, at: inHours(9), votes: ["m1", "m2"] }] },
  ]);
  await RaidScheduler.checkSchedules();
  assert.deepEqual(w.options(7).map((o) => o.IsSelected), [false, true]);
});

test("a closed raid's old booking doesn't block its time for others", async () => {
  const w = raidWorld([
    { id: 1, status: 4, players: ["m8"], options: [{ id: 10, at: inHours(5), selected: true }] },
    { ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1", "m2"] }] },
  ]);
  await RaidScheduler.checkSchedules();
  assert.equal(w.raid()!.Status, 3);
});

test("two checks reaching consensus at once announce the raid once", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1", "m2"] }] }]);
  await Promise.all([RaidScheduler.checkSchedules(), RaidScheduler.recheckRaid(7)]);
  await settle();
  assert.equal(w.dmsTo("m1").length, 1);
  assert.equal(w.lfg.sent.length, 1);
  assert.equal(w.scheduledEvents.length, 1);
});

test("a failing Discord event doesn't stop the confirmations", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1", "m2"] }] }]);
  w.guild.scheduledEvents.create = async () => { throw new Error("Missing Permissions"); };
  await RaidScheduler.checkSchedules();
  await settle();
  assert.equal(w.raid()!.Status, 3);
  assert.equal(w.dmsTo("m1").length, 1);
});

test("a raid is cancelled only once every suggested time has passed", async () => {
  const w = raidWorld([
    { id: 1, ...DEAL, options: [{ id: 1, at: inHours(-5) }, { id: 2, at: inHours(1) }] },
    { id: 2, ...DEAL, options: [{ id: 3, at: inHours(-5) }, { id: 4, at: inHours(-1) }] },
    { id: 3, ...DEAL, options: [] },
  ]);
  await RaidScheduler.checkSchedules();
  await settle();
  assert.deepEqual([1, 2, 3].map((id) => w.raid(id)!.Status), [2, 4, 2]);
  assert.equal(w.dmsTo("m1").length, 1);
  assert.match(w.dmsTo("m1")[0], /No time found/);
});

test("two checks cancelling a raid at once tell its players once", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(-1) }] }]);
  await Promise.all([RaidScheduler.checkSchedules(), RaidScheduler.recheckRaid(7), RaidScheduler.recheckRaid(7)]);
  await settle();
  assert.equal(w.raid()!.Status, 4);
  for (const id of DEAL.players) assert.equal(w.dmsTo(id).length, 1, id);
});

test("a raid booked in the meantime isn't cancelled", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(-1) }] }]);
  w.db.before("raids.updateMany", () => void (w.raid()!.Status = 3));
  await RaidScheduler.recheckRaid(7);
  await settle();
  assert.equal(w.raid()!.Status, 3);
  assert.equal(w.dmsTo("m1").length, 0);
});

test("someone who left meanwhile can't vote or be counted in on a time they suggest", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1"] }] }]);
  assert.equal(await RaidScheduler.setAvailability(7, "m4", 1, true), false);
  assert.deepEqual([w.votes(1), w.raid()!.Status], [["m1"], 2]);
  w.db.before("raidSchedulingOption.create", () => void w.db.tables.RaidAttendees.splice(1, 1));
  await refuses(RaidScheduler.suggestTime(7, "m2", inHours(9)), /not signed up/);
  assert.equal(w.db.tables.RaidAvailability.length, 1);
});

// --- expiry, closing, resending -----------------------------------------------

test("raids idle for the expiry time close and tell their players; active ones stay", async () => {
  const old = new Date(NOW.getTime() - RAID_EXPIRY_DAYS * DAY - 1000);
  const w = raidWorld([
    { id: 1, players: ["m1"], idleSince: old },
    { id: 2, status: 2, players: ["m2"], idleSince: old },
    { id: 3, status: 3, players: ["m3"], idleSince: old },
    { id: 4, players: ["m4"], idleSince: new Date(old.getTime() + 2000) },
  ]);
  await RaidScheduler.expireStaleRaids();
  await settle();
  assert.deepEqual([1, 2, 3, 4].map((id) => w.raid(id)!.Status), [4, 4, 3, 1]);
  assert.match(w.dmsTo("m1")[0], /Raid expired[\s\S]*sign-ups/);
  assert.match(w.dmsTo("m2")[0], /time picking/);
  assert.equal(w.dmsTo("m3").length + w.dmsTo("m4").length, 0);
  assert.equal(w.updateChannel.sent.length, 1, "a fresh sign-up list");
});

test("a vote landing during the expiry run keeps the raid alive", async () => {
  const w = raidWorld([{ status: 2, players: ["m1"], idleSince: new Date(NOW.getTime() - 90 * DAY) }]);
  w.db.before("raids.updateMany", () => void (w.raid()!.LastActivity = NOW));
  await RaidScheduler.expireStaleRaids();
  await settle();
  assert.equal(w.raid()!.Status, 2);
  assert.equal(w.dmsTo("m1").length, 0);
});

test("an admin closes a raid once; everyone signed up hears it", async () => {
  const w = raidWorld([{ players: ["m1", "m2"] }]);
  const results = await Promise.allSettled([RaidScheduler.closeRaid(7, "m8"), RaidScheduler.closeRaid(7, "m8")]);
  await settle();
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(w.raid()!.Status, 4);
  assert.equal(w.dmsTo("m1").length, 1);
  assert.match(w.dmsTo("m1")[0], /An admin has closed this raid/);
  await refuses(RaidScheduler.closeRaid(99, "m8"), /not found/);
});

test("a booked raid can't be closed from the board", async () => {
  const w = raidWorld([{ status: 3, players: ["m1"] }]);
  await refuses(RaidScheduler.closeRaid(7, "m8"), /no longer open/);
  assert.equal(w.raid()!.Status, 3);
});

test("resending gives the member their voting message again", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1"] }] }]);
  assert.equal(await RaidScheduler.resendRaid(7, w.client.users.cache.get("m1")), "success");
  await settle();
  const menu = componentsOf(w.rawDmsTo("m1")[0]).find((c) => c.options);
  assert.equal(menu.options[0].default, true, "their earlier vote is still ticked");
  assert.equal(await RaidScheduler.resendRaid(99, w.client.users.cache.get("m1")), "Raid not found");
});

test("resending to someone with closed DMs doesn't claim success", async () => {
  const w = raidWorld([{ ...DEAL }]);
  w.closedDms.add("m1");
  assert.notEqual(await RaidScheduler.resendRaid(7, w.client.users.cache.get("m1")), "success");
});

// --- "starts soon" reminders ----------------------------------------------------

async function reminders() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const [job] = await captureJobs(() => require("../modules/RaidReminders")((globalThis as any).client));
  return job;
}

test("a raid starting within half an hour is reminded once", async () => {
  const booked = (id: number, minutes: number, extra = {}) => ({
    id, status: 3, players: ["m1", "m2"], options: [{ id: id * 10, at: new Date(NOW.getTime() + minutes * 60_000), selected: true }], ...extra,
  });
  const w = raidWorld([
    booked(1, 30),
    booked(2, 31),
    booked(3, -1),
    booked(4, 10, { status: 4 }),
    { ...booked(5, 10), options: [{ id: 50, at: inHours(0.1) }, { id: 51, at: inHours(5), selected: true }] },
  ]);
  const job = await reminders();
  await job.run();
  await job.run();
  // Raids 2 and 5 get an early reminder instead.
  const startsSoon = w.rawDmsTo("m1").filter((dm) => dm.content.startsWith("⏰"));
  assert.equal(startsSoon.length, 1);
  assert.match(startsSoon[0].content, /Deep Dungeon/);
  assert.deepEqual([1, 2, 3, 4, 5].map((id) => w.raid(id)!.ReminderSent), [true, false, false, false, false]);
});

test("players who can't be DMed are pinged in LFG together", async () => {
  const w = raidWorld([{ status: 3, players: ["m1", "m2", "m3"], options: [{ id: 1, at: inHours(0.2), selected: true }] }]);
  w.closedDms.add("m2").add("m3");
  await (await reminders()).run();
  assert.equal(w.dmsTo("m1").length, 1);
  assert.equal(w.lfg.sent.length, 1);
  assert.match(w.lfg.sent[0].content, /^<@m2> <@m3> — \*\*Deep Dungeon\*\* starts/);
});

test("a raid is reminded a day and half an hour ahead, and no more", async () => {
  const start = inHours(30);
  const w = raidWorld([{ status: 3, players: ["m1"], options: [{ id: 1, at: start, selected: true }] }]);
  const job = await reminders();
  const seen: string[] = [];
  for (const minutesAhead of [24 * 60 + 1, 24 * 60, 23 * 60, 121, 120, 60, 31, 30, 10]) {
    mock.timers.setTime(start.getTime() - minutesAhead * 60_000);
    const before = w.rawDmsTo("m1").length;
    await job.run();
    for (const dm of w.rawDmsTo("m1").slice(before)) seen.push(`${minutesAhead}: ${dm.content}`);
  }
  assert.deepEqual(seen, [
    "1440: 📅 **Deep Dungeon** starts in 1 day!",
    "30: ⏰ **Deep Dungeon** starts in 30 minutes!",
  ]);
});

test("reminders missed while the bot was down are caught up with one DM", async () => {
  const w = raidWorld([{ status: 3, players: ["m1"], options: [{ id: 1, at: inHours(0.25), selected: true }] }]);
  const job = await reminders();
  await job.run();
  await job.run();
  assert.equal(w.dmsTo("m1").length, 1);
});

test("booking a raid skips the day-ahead reminder when its moment already passed", async () => {
  for (const [hours, day] of [[48, false], [5, true], [1, true]] as const) {
    const w = raidWorld([{ status: 2, min: 1, players: ["m1"], options: [{ id: 1, at: inHours(hours), votes: ["m1"] }] }]);
    const raid = await w.client.prisma.raids.findFirst({ where: { ID: 7 }, include: { RaidAttendees: true, RaidSchedulingOption: true } });
    await RaidScheduler.CreateRaid(raid.RaidSchedulingOption[0], raid);
    await settle();
    const row = w.raid()!;
    assert.deepEqual([row.Status, row.DayReminderSent, row.ReminderSent], [3, day, false]);
  }
});
