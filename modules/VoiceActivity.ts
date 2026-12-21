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
