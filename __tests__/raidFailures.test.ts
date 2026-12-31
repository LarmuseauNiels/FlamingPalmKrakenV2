import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { settle } from "./helpers/env";
import { inHours, raidWorld } from "./helpers/raids";
import { RaidModule } from "../modules/RaidModule";
import { RaidScheduler } from "../modules/RaidScheduler";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const DEAL = { status: 2, min: 2, players: ["m1", "m2", "m3", "m4"] };
const down = () => { throw new Error("database down"); };

/** m1 deleted their account and m2 takes no DMs; both are still signed up. */
function unreachable(w: ReturnType<typeof raidWorld>) {
  w.client.users.cache.delete("m1");
  w.closedDms.add("m2");
  return w;
}

test("players who can't be reached don't keep the others from hearing a raid is booked", async () => {
  const w = unreachable(raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1", "m2"] }] }]));
  w.lfg.failing = true;
  await RaidScheduler.checkSchedules();
  await settle();
  assert.equal(w.raid()!.Status, 3);
  for (const id of ["m3", "m4"]) assert.equal(w.dmsTo(id).length, 1);
});

test("nor from hearing it is cancelled", async () => {
  const w = unreachable(raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(-1) }] }]));
  await RaidScheduler.checkSchedules();
  await settle();
  assert.equal(w.raid()!.Status, 4);
  for (const id of ["m3", "m4"]) assert.match(w.dmsTo(id)[0], /No time found[\s\S]*Deep Dungeon/);
});

test("nor from getting the voting message when a raid starts picking a time", async () => {
  const w = unreachable(raidWorld([{ ...DEAL, status: 1 }]));
  await RaidScheduler.SchedulingCreationCheck(7);
  await settle();
  assert.equal(w.raid()!.Status, 2);
  for (const id of ["m3", "m4"]) assert.equal(w.dmsTo(id).length, 1);
});

test("a raid that isn't open doesn't start picking a time again", async () => {
  const w = raidWorld([{ id: 1, ...DEAL }, { id: 2, ...DEAL, status: 3 }, { id: 3, ...DEAL, status: 4 }]);
  for (const id of [1, 2, 3, 99]) await RaidScheduler.SchedulingCreationCheck(id);
  await settle();
  assert.deepEqual([1, 2, 3].map((id) => w.raid(id)!.Status), [2, 3, 4]);
  assert.deepEqual([w.dmsTo("m3").length, w.lfg.sent.length], [0, 0]);
});

test("a booking that fails halfway leaves the raid picking a time", async () => {
  const w = raidWorld([{ ...DEAL, options: [{ id: 1, at: inHours(5), votes: ["m1", "m2"] }] }]);
  w.db.before("raidSchedulingOption.update", down);
  await assert.rejects(RaidScheduler.checkSchedules(), /database down/);
  assert.equal(w.raid()!.Status, 2);
  await RaidScheduler.checkSchedules();
  await settle();
  assert.deepEqual([w.raid()!.Status, w.options()[0].IsSelected], [3, true]);
  assert.equal(w.dmsTo("m1").length, 1);
});

test("a raid whose creator couldn't be signed up is still created and posted", async () => {
  const w = raidWorld();
  w.db.before("raidAttendees.create", down);
  const raid = await RaidModule.CreateRaid("Deep Dungeon", 1, "m1");
  await settle();
  assert.deepEqual([w.raid(raid.ID)!.Status, w.players(raid.ID)], [1, []]);
  assert.equal(w.updateChannel.sent.length, 1);
  assert.equal((await RaidModule.joinRaid(raid.ID, "m1")).outcome, "joined", "they can still join by hand");
});

test("leaving works when the activity time can't be saved", async () => {
  const w = raidWorld([{ ...DEAL }]);
  w.db.before("raids.updateMany", down);
  assert.equal(await RaidModule.leaveRaid(7, "m1"), true);
  assert.deepEqual(w.players(), ["m2", "m3", "m4"]);
});

test("the votes of an unknown raid are null", async () => {
  raidWorld();
  assert.equal(await RaidModule.showVotes(99), null);
});
