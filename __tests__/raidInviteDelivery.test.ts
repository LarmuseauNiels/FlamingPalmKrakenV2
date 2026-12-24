import "./helpers/env";
import { settle } from "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { componentsOf } from "./helpers/discord";
import { NOW, inHours, raidWorld } from "./helpers/raids";
import { InviteStatus } from "../modules/RaidModule";
import { MAX_INVITES_PER_DAY, MAX_INVITES_PER_SEND, RaidInvites } from "../modules/RaidInvites";
import { RaidRuleError } from "../modules/RaidScheduler";

afterEach(() => mock.timers.reset());
const refuses = (work: Promise<unknown>, message: RegExp) =>
  assert.rejects(work, (err: Error) => err instanceof RaidRuleError && message.test(err.message));
const names = (r: { sent: { id: string }[] }) => r.sent.map((m) => m.id);
const skipped = (r: { skipped: { member: { id: string }; reason: string }[] }) =>
  Object.fromEntries(r.skipped.map((s) => [s.member.id, s.reason]));

test("an invite is saved and arrives as a DM with join and decline buttons", async () => {
  const w = raidWorld([{ players: ["m1"] }]);
  const result = await RaidInvites.invite(7, "m1", ["m2"]);
  assert.deepEqual(names(result), ["m2"]);
  assert.match(w.dmsTo("m2")[0], /Deep Dungeon/);
  assert.deepEqual(componentsOf(w.rawDmsTo("m2")[0]).map((c) => c.custom_id), ["raidInvite_join_7", "raidInvite_decline_7"]);
  const { RaidId, MemberId, InvitedBy, Status } = w.db.tables.RaidInvites[0];
  assert.deepEqual([RaidId, MemberId, InvitedBy, Status], [7, "m2", "m1", InviteStatus.Pending]);
});

test("everyone who can't be invited is reported with the reason", async () => {
  const w = raidWorld([{ players: ["m1", "m2"] }], { bot: { bot: true }, gone: { outside: true } });
  w.db.add("RaidInvites", { RaidId: 7, MemberId: "m3", InvitedBy: "m2", Status: InviteStatus.Declined });
  const result = await RaidInvites.invite(7, "m1", ["m1", "bot", "gone", "m2", "m3", "m4", "m4"]);
  assert.deepEqual(skipped(result), { m1: "self", bot: "bot", gone: "notMember", m2: "attending", m3: "invited" });
  assert.deepEqual(names(result), ["m4"]);
  assert.equal(w.dmsTo("m4").length, 1);
});

test("only players in a raid that still takes players can invite", async () => {
  raidWorld([{ players: ["m1"] }, { id: 8, status: 3, players: ["m1"] }]);
  await refuses(RaidInvites.invite(7, "m2", ["m3"]), /Only players signed up/);
  await refuses(RaidInvites.invite(8, "m1", ["m3"]), /no longer taking players/);
  await refuses(RaidInvites.invite(99, "m1", ["m3"]), /not found/);
});

test("invites are limited per send and per 24 hours", async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `p${i}`);
  const w = raidWorld([{ players: ["m1"] }, { id: 8, players: ["m1"] }], Object.fromEntries(ids.map((id) => [id, {}])));
  assert.equal(names(await RaidInvites.invite(7, "m1", ids)).length, MAX_INVITES_PER_SEND);
  await RaidInvites.invite(8, "m1", ids.slice(10));
  const third = await RaidInvites.invite(7, "m1", ids.slice(20));
  assert.equal(names(third).length, MAX_INVITES_PER_DAY - 20, "the limit counts across raids");
  assert.equal(third.skipped.filter((s) => s.reason === "limit").length, 5);
  assert.equal(w.db.tables.RaidInvites.length, MAX_INVITES_PER_DAY);

  mock.timers.setTime(inHours(24).getTime() + 1000);
  assert.equal(await RaidInvites.remainingToday("m1"), MAX_INVITES_PER_DAY);
});

test("sending twice at the same moment is refused, and works again afterwards", async () => {
  const w = raidWorld([{ players: ["m1"] }]);
  const first = RaidInvites.invite(7, "m1", ["m2"]);
  await refuses(RaidInvites.invite(7, "m1", ["m3"]), /still being sent/);
  await first;
  assert.deepEqual(names(await RaidInvites.invite(7, "m1", ["m3"])), ["m3"]);
  assert.equal(w.db.tables.RaidInvites.length, 2);
});

test("two players inviting the same person at once send one invite", async () => {
  const w = raidWorld([{ players: ["m1", "m2"] }]);
  const results = await Promise.all([RaidInvites.invite(7, "m1", ["m3"]), RaidInvites.invite(7, "m2", ["m3"])]);
  assert.equal(results.flatMap(names).length, 1);
  assert.equal(results.flatMap((r) => r.skipped)[0].reason, "invited");
  assert.equal(w.dmsTo("m3").length, 1);
});

test("closed DMs fall back to one ping in LFG with the same buttons", async () => {
  const w = raidWorld([{ players: ["m1"] }]);
  w.closedDms.add("m2").add("m3");
  const result = await RaidInvites.invite(7, "m1", ["m2", "m3", "m4"]);
  assert.deepEqual(names(result).sort(), ["m2", "m3", "m4"]);
  assert.equal(w.lfg.sent.length, 1);
  assert.deepEqual([...w.lfg.sent[0].allowedMentions.users].sort(), ["m2", "m3"]);
  assert.equal(componentsOf(w.lfg.sent[0]).length, 2);
});

test("someone who couldn't be reached at all can be invited again", async () => {
  const w = raidWorld([{ players: ["m1"] }]);
  w.closedDms.add("m2");
  w.lfg.failing = true;
  const result = await RaidInvites.invite(7, "m1", ["m2", "m3"]);
  assert.deepEqual([names(result), skipped(result)], [["m3"], { m2: "unreachable" }]);
  w.closedDms.clear();
  assert.deepEqual(names(await RaidInvites.invite(7, "m1", ["m2"])), ["m2"]);
});

test("a member the bot hasn't recorded yet can be invited", async () => {
  const w = raidWorld([{ players: ["m1"] }]);
  w.addUser("new", { name: "Newbie" });
  assert.deepEqual(names(await RaidInvites.invite(7, "m1", ["new"])), ["new"]);
  assert.equal(w.db.tables.Members.find((m) => m.ID === "new")!.DisplayName, "Newbie");
});

test("declining tells only the inviter, once", async () => {
  const w = raidWorld([{ players: ["m1"] }]);
  w.db.add("RaidInvites", { RaidId: 7, MemberId: "m2", InvitedBy: "m1" });
  assert.equal((await RaidInvites.decline(7, "m2")).outcome, "declined");
  assert.equal((await RaidInvites.decline(7, "m2")).outcome, "declined");
  await settle();
  assert.equal(w.db.tables.RaidInvites[0].Status, InviteStatus.Declined);
  assert.deepEqual(w.dmsTo("m1"), ["<@m2> can't make it to **Deep Dungeon**."]);
  assert.equal(w.lfg.sent.length + w.updateChannel.sent.length, 0);
});

test("declining without an invite, or when already signed up, changes nothing", async () => {
  const w = raidWorld([{ players: ["m1", "m3"] }]);
  w.db.add("RaidInvites", { RaidId: 7, MemberId: "m3", InvitedBy: "m1", Status: InviteStatus.Joined });
  assert.equal((await RaidInvites.decline(7, "m2")).outcome, "notInvited");
  assert.equal((await RaidInvites.decline(7, "m3")).outcome, "attending");
  await settle();
  assert.equal(w.db.tables.RaidInvites[0].Status, InviteStatus.Joined);
  assert.equal(w.dmsTo("m1").length, 0);
});

test("the list of people to invite leaves out bots and players, and marks who was invited", async () => {
  const w = raidWorld([{ players: ["m1", "m2"] }, { id: 6, status: 4, players: ["m1", "m5"] }], { bot: { bot: true } });
  w.db.add("RaidInvites", { RaidId: 7, MemberId: "m3", InvitedBy: "m1", CreationTime: NOW });
  const { candidates, remaining } = await RaidInvites.candidates(7, "m1");
  assert.equal(candidates[0].id, "m5", "raided together before");
  assert.deepEqual(candidates.map((c) => c.id).sort(), ["m3", "m4", "m5", "m6", "m7", "m8"]);
  assert.deepEqual(candidates.filter((c) => c.invited).map((c) => c.id), ["m3"]);
  assert.equal(remaining, MAX_INVITES_PER_DAY - 1);
});
