/** A member's year in numbers, for Kraken AI to turn into a "review my year" answer. */
import type { PrismaClient } from "@prisma/client";
import moment from "moment-timezone";
import { favouriteVoiceChannels, voiceSamplesByMonth } from "./VoiceActivity";

/** Most entries listed per category: enough to pick highlights from, small enough for the model. */
const TOP = 5;
const TOP_ACHIEVEMENTS = 10;
const TOP_REWARDS = 10;

export interface ReviewPeriod {
  /** First day, YYYY-MM-DD. */
  from: string;
  /** The day after the last one, YYYY-MM-DD. */
  until: string;
  label: string;
}

/**
 * The year to review: the last 12 months, but in January the calendar year that
 * just ended. January 31 looks back 395 or 396 days, which the default
 * STATS_RETENTION_DAYS (400) still covers; keep it above that.
 */
export function reviewPeriod(now: Date, timezone: string | null): ReviewPeriod {
  const today = moment.tz(now, timezone ?? "UTC").startOf("day");
  if (today.month() === 0) {
    const year = today.year() - 1;
    return { from: `${year}-01-01`, until: `${year + 1}-01-01`, label: `the year ${year} (1 January to 31 December ${year})` };
  }
  const from = today.clone().subtract(1, "year");
  return {
    from: from.format("YYYY-MM-DD"),
    until: today.clone().add(1, "day").format("YYYY-MM-DD"),
    label: `the last 12 months (${from.format("D MMMM YYYY")} to ${today.format("D MMMM YYYY")})`,
  };
}

/** Discord's ActivityType, as saved in Presence.type. */
const ACTIVITY_VERBS: Record<string, string> = { "0": "Playing", "1": "Streaming", "2": "Listening to", "3": "Watching", "5": "Competing in" };

/** One statistics sample is taken every 15 minutes. */
const hours = (samples: number) => `${(samples / 4).toLocaleString("en-US", { maximumFractionDigits: 1 })} hours`;

/** Adds up `amount` per name, highest first. */
function tally<T>(rows: T[], name: (row: T) => string, amount: (row: T) => number = () => 1): [string, number][] {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(name(row), (totals.get(name(row)) ?? 0) + amount(row));
  return [...totals].sort((a, b) => b[1] - a[1]);
}

/** The first `max` entries, and how many were left out. */
function listTop(entries: string[], max: number): string {
  const rest = entries.length - max;
  return entries.slice(0, max).join(", ") + (rest > 0 ? `, and ${rest} more` : "");
}

/** The review data as text. Covers only `memberId`, and never includes redeemed keys. */
export async function buildYearReview(
  prisma: PrismaClient,
  memberId: string,
  timezone: string | null,
  now = new Date()
): Promise<string> {
  const period = reviewPeriod(now, timezone);
  const zone = timezone ?? "UTC";
  const from = moment.tz(period.from, zone).toDate();
  const until = moment.tz(period.until, zone).toDate();
  const during = { gte: from, lt: until };

  const [achievements, purchases, ledger, balance, raids, raidsCreated, voiceMonths, channels, activities, activityDays] =
    await Promise.all([
      prisma.achievement_History.findMany({
        where: { UserID: memberId, TimeStamp: during },
        include: { Achievements: true },
      }),
      prisma.rewardItem.findMany({
        where: { RedeemedBy: memberId, RedemptionTimeStamp: during },
        select: { Reward: { select: { Title: true, Price: true } } },
      }),
      prisma.pointHistory.findMany({ where: { userid: memberId, TimeStamp: during }, select: { points: true } }),
      prisma.points.findUnique({ where: { userid: memberId } }),
      // Status 3 is a raid that got a time; it stays that way after it was played.
      prisma.raids.findMany({
        where: {
          Status: 3,
          RaidAttendees: { some: { MemberId: memberId } },
          RaidSchedulingOption: { some: { IsSelected: true, Timestamp: { gte: from, lt: until < now ? until : now } } },
        },
        select: { Title: true },
      }),
      prisma.raids.count({ where: { Creator: memberId, CreationTime: during } }),
      voiceSamplesByMonth(prisma, memberId, period.from, period.until),
      favouriteVoiceChannels(prisma, memberId, period.from, period.until, TOP),
      // Two devices can show the same game at once: count each moment once.
      prisma.$queryRaw<{ name: string; type: string | null; samples: bigint }[]>`
        SELECT name, type, COUNT(DISTINCT TimeStamp) AS samples FROM Presence
        WHERE userID = ${memberId} AND TimeStamp >= ${period.from} AND TimeStamp < ${period.until} AND name <> ''
        GROUP BY name, type ORDER BY samples DESC`,
      prisma.$queryRaw<{ days: bigint; first: string | null }[]>`
        SELECT COUNT(DISTINCT DATE(TimeStamp)) AS days, DATE_FORMAT(MIN(TimeStamp), '%Y-%m-%d') AS first FROM Presence
        WHERE userID = ${memberId} AND TimeStamp >= ${period.from} AND TimeStamp < ${period.until} AND name <> ''`,
    ]);

  const lines = [`Year review data for the member who asked, covering ${period.label}.`];

  // --- achievements
  if (achievements.length > 0) {
    const xp = achievements.reduce((sum, a) => sum + (a.Achievements.XpIncrease ?? 0), 0);
    const names = tally(achievements, (a) => a.Achievements.Name ?? "Unnamed").map(([name, n]) => (n > 1 ? `${name} (${n}x)` : name));
    lines.push(`Achievements: ${achievements.length} earned, worth about ${xp} XP. ${listTop(names, TOP_ACHIEVEMENTS)}.`);
  } else {
    lines.push("Achievements: none earned.");
  }

  // --- points
  const paidAchievements = achievements.filter((a) => (a.Achievements.points ?? 0) > 0);
  const sum = (values: number[]) => values.reduce((total, v) => total + v, 0);
  // The bot writes no PointHistory itself, so only trust it when it has at
  // least a row for every award and purchase known from the other tables.
  if (ledger.length > 0 && ledger.length >= paidAchievements.length + purchases.length) {
    const earned = sum(ledger.map((h) => Math.max(h.points, 0)));
    const spent = sum(ledger.map((h) => Math.max(-h.points, 0)));
    lines.push(`Palm tree points: ${earned} earned, ${spent} spent or deducted.`);
  } else {
    const earned = sum(paidAchievements.map((a) => a.Achievements.points ?? 0));
    const spent = sum(purchases.map((p) => p.Reward.Price));
    lines.push(
      `Palm tree points: about ${earned} earned from achievements, about ${spent} spent in the store ` +
        "(estimates from today's achievement values and store prices; say \"about\")."
    );
  }
  lines.push(`Current points balance: ${balance?.TotalPoints ?? 0}.`);
  if (purchases.length > 0) {
    const titles = tally(purchases, (p) => p.Reward.Title).map(([title, n]) => (n > 1 ? `${title} (${n}x)` : title));
    lines.push(`Store rewards redeemed: ${purchases.length}. ${listTop(titles, TOP_REWARDS)}.`);
  } else {
    lines.push("Store rewards redeemed: none.");
  }

  // --- voice
  if (voiceMonths.length > 0) {
    const busiest = voiceMonths.reduce((best, m) => (m.samples > best.samples ? m : best));
    lines.push(
      `Voice chat: ${hours(sum(voiceMonths.map((m) => m.samples)))} on ${sum(voiceMonths.map((m) => m.days))} different days. ` +
        `Busiest month: ${moment.utc(busiest.month, "YYYY-MM").format("MMMM YYYY")} (${hours(busiest.samples)}).`
    );
    if (channels.length > 0) {
      lines.push(`Favourite voice channels: ${channels.map((c) => `${c.name} (${hours(c.samples)})`).join(", ")}.`);
    }
  } else {
    lines.push("Voice chat: no time recorded.");
  }

  // --- games and other activities shown on their Discord status
  if (activities.length > 0) {
    const describe = (rows: typeof activities) => rows.slice(0, TOP).map((a) => `${a.name} (${hours(Number(a.samples))})`).join(", ");
    for (const [type, verb] of Object.entries(ACTIVITY_VERBS)) {
      const rows = activities.filter((a) => a.type === type);
      if (rows.length > 0) lines.push(`${verb} (from their Discord status), most first: ${describe(rows)}. ${rows.length} different in total.`);
    }
    const { days, first } = activityDays[0];
    lines.push(
      `Those status hours come from ${Number(days)} different days, the first on ${moment.utc(first, "YYYY-MM-DD").format("D MMMM YYYY")}. ` +
        "Kraken did not record statuses all the time, so call them \"at least\" hours, not the whole year."
    );
  } else {
    lines.push("Games and other activities: nothing recorded. Kraken only sees what a member shows on their Discord status, and did not record it all the time.");
  }

  // --- raids
  if (raids.length > 0) {
    const titles = tally(raids, (r) => r.Title ?? "Untitled raid").map(([title, n]) => (n > 1 ? `${title} (${n}x)` : title));
    lines.push(`Raids signed up for that went ahead: ${raids.length}. ${listTop(titles, TOP)}.`);
  } else {
    lines.push("Raids signed up for that went ahead: none.");
  }
  lines.push(`Raids they created: ${raidsCreated}.`);

  return lines.join("\n");
}
