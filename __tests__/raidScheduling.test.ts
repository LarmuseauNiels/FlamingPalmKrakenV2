import { test } from "node:test";
import assert from "node:assert/strict";
import type { RaidAttendees, Raids, RaidSchedulingOption } from "@prisma/client";
import { RaidScheduler } from "../modules/RaidScheduler";

type SchedulingRaid = Raids & { RaidAttendees: RaidAttendees[]; RaidSchedulingOption: RaidSchedulingOption[] };

function raid(options: RaidSchedulingOption[]): SchedulingRaid {
  return {
    ID: 7,
    Title: "Deep Rock",
    MinPlayers: 3,
    Creator: "1",
    CreationTime: new Date(),
    Status: 2,
    LastActivity: new Date(),
    ReminderSent: false,
    RaidAttendees: [{ RaidId: 7, MemberId: "1", CreationTime: new Date() }],
    RaidSchedulingOption: options,
  } as unknown as SchedulingRaid;
}

/** Serialises every component the way discord.js does before sending. */
function componentTypes(dm: Awaited<ReturnType<typeof RaidScheduler.buildSchedulingDM>>): number[] {
  return (dm.components ?? []).flatMap((row: any) => row.toJSON().components.map((c: any) => c.type));
}

test("a raid with no suggested times gets buttons but no empty vote menu", async () => {
  // No options means no database lookup for the member's votes.
  const dm = await RaidScheduler.buildSchedulingDM(raid([]), "1");

  const embed = (dm.embeds![0] as any).toJSON();
  assert.match(embed.description, /No times suggested yet/);
  assert.equal(embed.footer.text, "FlamingPalm Raids · Raid #7");
  assert.equal(embed.timestamp, undefined);
  // 2 = button, 3 = string select. Discord rejects a select with no options.
  assert.ok(componentTypes(dm).length > 0);
  assert.ok(componentTypes(dm).every((type) => type === 2));
});

test("once a time is suggested the vote menu is back", async () => {
  const option = { ID: 11, RaidId: 7, Timestamp: new Date(Date.now() + 86_400_000), Option: "A", IsSelected: false };
  const original = global.client;
  // The member's existing votes are read to pre-select them.
  (global as any).client = { prisma: { raidAvailability: { findMany: async () => [] } } };
  try {
    const dm = await RaidScheduler.buildSchedulingDM(raid([option as RaidSchedulingOption]), "1");
    assert.ok(componentTypes(dm).includes(3));
    assert.equal((dm.embeds![0] as any).toJSON().footer.text, "FlamingPalm Raids · Raid #7 · Voting closes");
  } finally {
    (global as any).client = original;
  }
});
