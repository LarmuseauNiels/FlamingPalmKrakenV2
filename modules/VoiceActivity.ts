import type { PrismaClient } from "@prisma/client";
import { ROLLED_UP_UNTIL_SQL } from "./StatsRetention";

/**
 * Voice history readers. Raw VoiceConnected rows only live STATS_RETENTION_DAYS
 * (see StatsRetention.ts), so anything that needs older history reads the
 * VoiceDailyActivity rollup plus the raw rows of the days not rolled up yet
 * (from ROLLED_UP_UNTIL_SQL on). The two never overlap, so sums don't double.
 */

/** Hours in voice per day for the member's last `limit` active days, newest first. */
export async function voiceHoursByDay(
  prisma: PrismaClient,
  memberId: string,
  limit: number
): Promise<{ date: string; hours: number }[]> {
  // One 15-minute sample = a quarter hour.
  return prisma.$queryRawUnsafe(
    `SELECT date, Samples / 4 AS hours FROM (
       SELECT DATE_FORMAT(Day, '%Y-%m-%d') AS date, Samples FROM VoiceDailyActivity WHERE MemberId = ?
       UNION ALL
       SELECT DATE_FORMAT(DATE(TimeStamp), '%Y-%m-%d') AS date, COUNT(*) AS Samples FROM VoiceConnected
       WHERE ID = ? AND TimeStamp >= ${ROLLED_UP_UNTIL_SQL}
       -- The selected expression itself: MySQL's ONLY_FULL_GROUP_BY (on by
       -- default) rejects GROUP BY DATE(TimeStamp) for a DATE_FORMAT column.
       GROUP BY DATE_FORMAT(DATE(TimeStamp), '%Y-%m-%d')
     ) AS days
     ORDER BY date DESC
     LIMIT ${Math.trunc(limit)}`,
    memberId,
    memberId
  );
}

/** A member's voice samples and active days per month (YYYY-MM), from day `from` up to but not including `until` (YYYY-MM-DD). */
export async function voiceSamplesByMonth(
  prisma: PrismaClient,
  memberId: string,
  from: string,
  until: string
): Promise<{ month: string; samples: number; days: number }[]> {
  const rows = await prisma.$queryRawUnsafe<{ month: string; samples: bigint; days: bigint }[]>(
    `SELECT month, CAST(SUM(Samples) AS SIGNED) AS samples, COUNT(*) AS days FROM (
       SELECT DATE_FORMAT(Day, '%Y-%m') AS month, Samples FROM VoiceDailyActivity
       WHERE MemberId = ? AND Day >= ? AND Day < ?
       UNION ALL
       SELECT DATE_FORMAT(MIN(TimeStamp), '%Y-%m') AS month, COUNT(*) AS Samples FROM VoiceConnected
       WHERE ID = ? AND TimeStamp >= ? AND TimeStamp < ? AND TimeStamp >= ${ROLLED_UP_UNTIL_SQL}
       GROUP BY DATE(TimeStamp)
     ) AS days
     GROUP BY month
     ORDER BY month`,
    memberId, from, until,
    memberId, from, until
  );
  return rows.map((r) => ({ month: r.month, samples: Number(r.samples), days: Number(r.days) }));
}

/**
 * The voice channels a member spent most time in. The rollup has no channels,
 * so this reads raw rows and only reaches back STATS_RETENTION_DAYS.
 */
export async function favouriteVoiceChannels(
  prisma: PrismaClient,
  memberId: string,
  from: string,
  until: string,
  limit: number
): Promise<{ name: string; samples: number }[]> {
  // Grouped by ID, so a renamed channel counts as one.
  const rows = await prisma.$queryRawUnsafe<{ name: string | null; samples: bigint }[]>(
    `SELECT MAX(ChannelName) AS name, COUNT(*) AS samples FROM VoiceConnected
     WHERE ID = ? AND TimeStamp >= ? AND TimeStamp < ?
     GROUP BY ChannelID
     ORDER BY samples DESC
     LIMIT ${Math.trunc(limit)}`,
    memberId, from, until
  );
  return rows.map((r) => ({ name: r.name?.trim() || "Unnamed channel", samples: Number(r.samples) }));
}

/** Voice samples per day this calendar year, across all members. */
export async function voiceActivityThisYear(prisma: PrismaClient): Promise<{ date: Date; activity: bigint }[]> {
  return prisma.$queryRawUnsafe(
    `SELECT date, CAST(SUM(activity) AS SIGNED) AS activity FROM (
       SELECT Day AS date, Samples AS activity FROM VoiceDailyActivity WHERE YEAR(Day) = YEAR(CURDATE())
       UNION ALL
       SELECT DATE(TimeStamp) AS date, COUNT(*) AS activity FROM VoiceConnected
       WHERE YEAR(TimeStamp) = YEAR(CURDATE()) AND TimeStamp >= ${ROLLED_UP_UNTIL_SQL}
       GROUP BY DATE(TimeStamp)
     ) AS days
     GROUP BY date
     ORDER BY date`
  );
}

/** Latest time each member was seen in voice, over all history. */
export async function lastSeenInVoice(prisma: PrismaClient): Promise<Map<string, Date>> {
  // Two queries, not a UNION: the tables' ID columns may differ in collation.
  // Overlap is harmless for a maximum. Both are served by an (ID, time) key.
  const [raw, rolled] = await Promise.all([
    prisma.$queryRaw<{ id: string; seen: Date }[]>`SELECT ID AS id, MAX(TimeStamp) AS seen FROM VoiceConnected GROUP BY ID`,
    prisma.$queryRaw<{ id: string; seen: Date }[]>`SELECT MemberId AS id, MAX(LastSeen) AS seen FROM VoiceDailyActivity GROUP BY MemberId`,
  ]);
  return latestPerMember([...raw, ...rolled]);
}

/** Keeps the latest `seen` per id. Pure, for tests. */
export function latestPerMember(rows: { id: string; seen: Date | null }[]): Map<string, Date> {
  const latest = new Map<string, Date>();
  for (const { id, seen } of rows) {
    if (!seen) continue;
    const current = latest.get(id);
    if (!current || seen > current) latest.set(id, seen);
  }
  return latest;
}
