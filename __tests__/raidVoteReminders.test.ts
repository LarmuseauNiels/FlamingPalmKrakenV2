import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { componentsOf } from "./helpers/discord";
import { NOW, inHours, raidWorld } from "./helpers/raids";
import { RaidRuleError } from "../modules/RaidScheduler";
import { RaidVoteReminders } from "../modules/RaidVoteReminders";

afterEach(() => mock.timers.reset());
const refuses = (work: Promise<unknown>, message: RegExp) =>
  assert.rejects(work, (err: Error) => err instanceof RaidRuleError && message.test(err.message));
const ids = (message: any) => componentsOf(message).map((c) => c.custom_id).filter(Boolean);

test("only those without a vote on an upcoming time get their voting DM", async () => {
  const w = raidWorld([{
    status: 2,
    players: ["m1", "m2", "m3", "m4"],
    options: [{ id: 1, at: inHours(-1), votes: ["m3"] }, { id: 2, at: inHours(5), votes: ["m2"] }],
  }]);
  const result = await RaidVoteReminders.remind(7, "m1");
  assert.deepEqual(result, { sent: ["m3", "m4"], message: "Asked 2 players to vote." });
  assert.deepEqual([w.dmsTo("m1").length, w.dmsTo("m2").length], [0, 0]);
  const [dm] = w.rawDmsTo("m4");
  assert.match(dm.content, /Player1 .*Deep Dungeon/);
  assert.deepEqual(ids(dm).slice(0, 2), ["raidVote_7", "raidSuggestTime_7"]);
  assert.equal(w.lfg.sent.length, 0);
});

test("without any suggested times, the DM still lets them suggest one", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2"] }]);
  await RaidVoteReminders.remind(7, "m1");
  assert.equal(ids(w.rawDmsTo("m2")[0])[0], "raidSuggestTime_7");
});

test("each member is reminded once per 24 hours, whoever asks", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2", "m3"] }]);
  assert.deepEqual((await RaidVoteReminders.remind(7, "m1")).sent, ["m2", "m3"]);
  assert.deepEqual((await RaidVoteReminders.remind(7, "m2")).sent, ["m1"]);
  await refuses(RaidVoteReminders.remind(7, "m3"), /already reminded/);
  mock.timers.setTime(inHours(24).getTime());
  assert.deepEqual((await RaidVoteReminders.remind(7, "m1")).sent, ["m2", "m3"]);
  assert.equal(w.dmsTo("m2").length, 2);
});

test("two players pressing at once send one DM", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2", "m3"] }]);
  await Promise.allSettled([RaidVoteReminders.remind(7, "m1"), RaidVoteReminders.remind(7, "m2")]);
  assert.equal(w.dmsTo("m3").length, 1);
});

test("only players can remind, and only while others still have to vote", async () => {
  raidWorld([
    { status: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(5), votes: ["m2"] }] },
    { id: 8, status: 1, players: ["m1", "m2"] },
  ]);
  await refuses(RaidVoteReminders.remind(7, "m3"), /Only players signed up/);
  await refuses(RaidVoteReminders.remind(7, "m1"), /already voted/);
  await refuses(RaidVoteReminders.remind(8, "m1"), /isn't picking a time/);
  await refuses(RaidVoteReminders.remind(99, "m1"), /not found/);
});

test("closed DMs fall back to one ping in LFG", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2", "m3", "m4"] }]);
  w.closedDms.add("m2").add("m3");
  assert.equal((await RaidVoteReminders.remind(7, "m1")).sent.length, 3);
  assert.equal(w.lfg.sent.length, 1);
  assert.deepEqual([...w.lfg.sent[0].allowedMentions.users].sort(), ["m2", "m3"]);
  assert.deepEqual(ids(w.lfg.sent[0]), ["raidResendMenu_7"]);
});

test("someone who couldn't be reached can be reminded again", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2", "m3"] }]);
  w.closedDms.add("m2");
  w.lfg.failing = true;
  assert.deepEqual(await RaidVoteReminders.remind(7, "m1"), { sent: ["m3"], message: "Asked 1 player to vote. 1 couldn't be reached." });
  await refuses(RaidVoteReminders.remind(7, "m1"), /could be reached/);
  w.closedDms.clear();
  assert.deepEqual((await RaidVoteReminders.remind(7, "m1")).sent, ["m2"]);
  assert.deepEqual(w.db.tables.RaidAttendees.find((a) => a.MemberId === "m2")!.VoteReminderAt, NOW);
});
