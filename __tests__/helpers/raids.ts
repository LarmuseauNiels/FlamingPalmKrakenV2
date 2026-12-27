import { mock } from "node:test";
import { createFakePrisma } from "./fakePrisma";
import { createFakeClient, FakeUserOptions, install } from "./discord";

/** Everything raid-related runs at this moment (a Wednesday). */
export const NOW = new Date("2026-06-10T12:00:00Z");
export const HOUR = 3_600_000;
export const inHours = (h: number) => new Date(NOW.getTime() + h * HOUR);

export interface RaidSeed {
  id?: number;
  status?: number;
  min?: number | null;
  title?: string | null;
  /** Signed up; the first one created the raid. */
  players?: string[];
  options?: { id: number; at: Date | null; votes?: string[]; selected?: boolean; letter?: string }[];
  idleSince?: Date;
  reminded?: boolean;
}

/** Members m1–m8 with DMs, at NOW, and the given raids. Call mock.timers.reset() afterwards. */
export function raidWorld(raids: RaidSeed[] = [], users: Record<string, FakeUserOptions> = {}) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: NOW });
  const db = createFakePrisma();
  const everyone: Record<string, FakeUserOptions> = { ...users };
  for (let i = 1; i <= 8; i++) everyone[`m${i}`] ??= { name: `Player${i}` };
  for (const [ID, u] of Object.entries(everyone)) db.add("Members", { ID, DisplayName: u.name ?? ID });
  for (const r of raids) {
    const ID = r.id ?? 7;
    const players = r.players ?? [];
    db.add("Raids", {
      ID,
      Title: r.title === undefined ? "Deep Dungeon" : r.title,
      MinPlayers: r.min === undefined ? 4 : r.min,
      Creator: players[0] ?? "m1",
      Status: r.status ?? 1,
      LastActivity: r.idleSince ?? NOW,
      DayReminderSent: false,
      HoursReminderSent: false,
      ReminderSent: r.reminded ?? false,
    });
    for (const MemberId of players) db.add("RaidAttendees", { RaidId: ID, MemberId });
    for (const [i, o] of (r.options ?? []).entries()) {
      db.add("RaidSchedulingOption", {
        ID: o.id,
        RaidId: ID,
        Timestamp: o.at,
        Option: o.letter ?? String.fromCharCode(65 + i),
        IsSelected: o.selected ?? false,
      });
      for (const MemberId of o.votes ?? []) db.add("RaidAvailability", { SchedulingOptionId: o.id, MemberId });
    }
  }
  const discord = install(createFakeClient(everyone, db));
  const t = db.tables;
  return {
    ...discord,
    raid: (id = 7) => t.Raids.find((r) => r.ID === id),
    players: (id = 7) => t.RaidAttendees.filter((a) => a.RaidId === id).map((a) => a.MemberId),
    votes: (optionId: number) => t.RaidAvailability.filter((v) => v.SchedulingOptionId === optionId).map((v) => v.MemberId),
    options: (id = 7) => t.RaidSchedulingOption.filter((o) => o.RaidId === id),
  };
}
export type RaidWorld = ReturnType<typeof raidWorld>;
