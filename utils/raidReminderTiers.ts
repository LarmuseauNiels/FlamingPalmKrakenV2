import { envInt } from "./config";

export type ReminderFlag = "DayReminderSent" | "HoursReminderSent" | "ReminderSent";

export interface ReminderTier {
  /** Raids column that records this reminder as sent. */
  flag: ReminderFlag;
  /** How long before the start it goes out. */
  minutes: number;
  /** A heads-up well ahead of the raid, rather than the final "starts soon" DM. */
  early: boolean;
}

/** The reminders every booked raid gets. */
export const REMINDER_TIERS: readonly ReminderTier[] = [
  { flag: "DayReminderSent", minutes: 24 * 60, early: true },
  { flag: "HoursReminderSent", minutes: 2 * 60, early: true },
  { flag: "ReminderSent", minutes: envInt("RAID_REMINDER_MINUTES", 30, 1, 24 * 60), early: false },
];

const isDue = (tier: ReminderTier, start: Date, now: Date) =>
  start.getTime() - now.getTime() <= tier.minutes * 60_000;

/** The due reminder closest to the start, or null when none is due yet. */
export function currentTier(start: Date, now: Date): ReminderTier | null {
  const due = REMINDER_TIERS.filter((tier) => isDue(tier, start, now));
  return due.length > 0 ? due.reduce((a, b) => (b.minutes < a.minutes ? b : a)) : null;
}

/** Flags to set when sending `tier`: its own, and any earlier reminder it makes pointless. */
export function flagsCoveredBy(tier: ReminderTier): Partial<Record<ReminderFlag, true>> {
  return Object.fromEntries(REMINDER_TIERS.filter((t) => t.minutes >= tier.minutes).map((t) => [t.flag, true]));
}

/**
 * Early reminders whose moment has already passed when a raid is booked. The
 * booking DM just told everyone the time, so these are marked as sent.
 */
export function flagsPassedAtBooking(start: Date, now: Date): Partial<Record<ReminderFlag, true>> {
  return Object.fromEntries(REMINDER_TIERS.filter((t) => t.early && isDue(t, start, now)).map((t) => [t.flag, true]));
}
