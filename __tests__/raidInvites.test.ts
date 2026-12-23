import { test } from "node:test";
import assert from "node:assert/strict";
import { describeInvites, rankCandidates } from "../modules/RaidInvites";
import { joinOutcome } from "../modules/RaidModule";
import { RaidEmbeds } from "../modules/RaidEmbeds";
import { RaidScheduler } from "../modules/RaidScheduler";
import { buildSuggestedPicker } from "../interactionHandlers/buttons/raidInvitePick";

const member = (id: string, name = id, invited = false) => ({ id, name, avatar: null, invited });

test("anyone joins an open raid, only invited members one that picks a time", () => {
  assert.equal(joinOutcome(1, false, false), "joined");
  assert.equal(joinOutcome(2, false, true), "joined");
  assert.equal(joinOutcome(2, false, false), "inviteOnly");
  assert.equal(joinOutcome(1, true, true), "already");
  for (const status of [3, 4, 5, null]) assert.equal(joinOutcome(status, false, true), "closed");
});

test("candidates: raided together first, then other raiders, then by name", () => {
  const signups = [
    { RaidId: 1, MemberId: "me" }, { RaidId: 1, MemberId: "friend" },
    { RaidId: 2, MemberId: "stranger" }, { RaidId: 3, MemberId: "stranger" },
  ];
  const ranked = rankCandidates([member("z"), member("a"), member("stranger"), member("friend")], signups, "me");
  assert.deepEqual(ranked.map((c) => [c.id, c.raidsTogether]), [["friend", 1], ["stranger", 0], ["a", 0], ["z", 0]]);
});

test("the result names who was invited and groups the rest by reason", () => {
  const text = describeInvites(
    { sent: [member("A")], skipped: [{ member: member("B"), reason: "invited" }, { member: member("C"), reason: "invited" }] },
    (m) => m.name
  );
  assert.equal(text, "Invited A. Already invited: B, C.");
  assert.equal(describeInvites({ sent: [], skipped: [] }, (m) => m.name), "No invites sent.");
});

test("the DM picker stays within Discord's limits and leaves out invited members", () => {
  assert.equal(buildSuggestedPicker(7, [{ ...member("1", "x", true), raidsTogether: 0 }]), null);
  const many = Array.from({ length: 40 }, (_, i) => ({ ...member(String(i), "n".repeat(120)), raidsTogether: i % 2 }));
  const select: any = buildSuggestedPicker(7, many)!.toJSON().components[0];
  assert.equal(select.options.length, 25);
  assert.equal(select.max_values, 10);
  assert.equal(select.custom_id, "raidInviteSend_7");
  const two: any = buildSuggestedPicker(7, many.slice(0, 2))!.toJSON().components[0];
  assert.equal(two.max_values, 2);
});

test("the invite message carries its buttons and survives awkward raids", () => {
  const raid: any = {
    ID: 7, Title: "*_`|~[]<>\\".repeat(10), MinPlayers: 4, Creator: "1", Status: 1,
    RaidAttendees: Array.from({ length: 60 }, () => ({ MemberId: "100000000000000000" })), RaidSchedulingOption: [],
  };
  const inviter = { id: "1", name: "*".repeat(40) };
  for (const over of [
    {},
    { Title: null, RaidAttendees: [] },
    { Status: 2 },
    { Status: 2, RaidSchedulingOption: Array.from({ length: 25 }, (_, i) => ({ Timestamp: new Date(Date.now() + (i + 1) * 3_600_000) })) },
  ]) {
    const message = RaidEmbeds.buildInviteMessage({ ...raid, ...over }, inviter);
    message.embeds[0].toJSON();
    assert.ok(message.content.length <= 1000);
    const ids = message.components[0].toJSON().components.map((c: any) => c.custom_id);
    assert.deepEqual(ids, ["raidInvite_join_7", "raidInvite_decline_7"]);
  }
});

test("votes of someone who left the raid don't count", async () => {
  const original = global.client;
  const option = { ID: 11, RaidId: 7, Option: "A", Timestamp: new Date(), IsSelected: false };
  (global as any).client = {
    prisma: { raidSchedulingOption: { findMany: async () => [{ ...option, RaidAvailability: [{ MemberId: "1" }, { MemberId: "left" }] }] } },
  };
  try {
    const votes = await RaidScheduler.CollectSchedulingVotes({ ID: 7, RaidAttendees: [{ MemberId: "1" }], RaidSchedulingOption: [option] } as any);
    assert.deepEqual([...votes.values()], [["1"]]);
  } finally {
    (global as any).client = original;
  }
});
