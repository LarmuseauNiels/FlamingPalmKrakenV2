import type { PrismaClient } from "@prisma/client";
import { createLogger } from "../utils/logger";
import { envInt } from "../utils/config";
import { scheduleJob } from "../utils/scheduleJob";

const log = createLogger("StatsRetention");

/**
 * Raw Presence and VoiceConnected rows older than this many days are deleted
 * once a day. Default 400: above a year, so /give-event can still look back
 * that far at hour precision. Everything else that reads voice history goes
 * through the VoiceDailyActivity rollup (see VoiceActivity.ts) and keeps all of it.
 * Presence has no rollup: rows past the limit are gone for good. The year review
 * (YearReview.ts) looks back up to 396 days, on January 31.
 */
export const STATS_RETENTION_DAYS = envInt("STATS_RETENTION_DAYS", 400, 30, 36500);

/** Rows per DELETE statement: small enough that each one holds its locks briefly. */
export const DELETE_BATCH_SIZE = 10_000;
/** At most this many batches per table per run (1M rows); a backlog drains over several days. */
export const MAX_DELETE_BATCHES_PER_RUN = 100;
/** Pause between batches so the 15-minute statistics inserts get a turn. */
const PAUSE_BETWEEN_BATCHES_MS = 200;
/**
 * Days rolled up per run. Each day is one small indexed INSERT…SELECT; the
 * first run after deploy backfills existing history, a bit over 3 years' worth
 * of days with voice activity per run.
 */
export const MAX_ROLLUP_DAYS_PER_RUN = 1200;

/** 04:40 Brussels: after the night's quiet hours, away from the :00/:15/:30/:45 statistics ticks. */
const RETENTION_CRON = "0 40 4 * * *";
const RETENTION_TIMEZONE = "Europe/Brussels";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The moment before which raw rows are old enough to delete. */
export function retentionCutoff(now: Date, retentionDays: number): Date {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new Error(`retentionCutoff: retentionDays must be a positive integer, got ${retentionDays}`);
  }
  return new Date(now.getTime() - retentionDays * DAY_MS);
}

export interface BatchedDeleteResult {
  deleted: number;
  batches: number;
  /** False when the run stopped at maxBatches with rows possibly left over. */
  complete: boolean;
}

/**
 * Runs `deleteBatch(batchSize)` until a batch deletes fewer than `batchSize`
 * rows (nothing left) or `maxBatches` batches ran. `deleteBatch` returns the
 * number of rows it deleted.
 */
export async function deleteInBatches(
  deleteBatch: (limit: number) => Promise<number>,
  options: { batchSize: number; maxBatches: number; pauseMs?: number; sleep?: (ms: number) => Promise<void> }
): Promise<BatchedDeleteResult> {
  const { batchSize, maxBatches, pauseMs = 0 } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let deleted = 0;
  for (let batches = 1; batches <= maxBatches; batches++) {
    const count = await deleteBatch(batchSize);
    deleted += count;
    if (count < batchSize) return { deleted, batches, complete: true };
    if (batches < maxBatches && pauseMs > 0) await sleep(pauseMs);
  }
  return { deleted, batches: maxBatches, complete: false };
}

/**
 * Rolls up days, oldest first, until `rollUpNextDay` reports there is no
 * complete day left (returns false) or `maxDays` days were rolled up.
 */
export async function rollUpDays(rollUpNextDay: () => Promise<boolean>, maxDays: number): Promise<number> {
  let days = 0;
  while (days < maxDays && (await rollUpNextDay())) days++;
  return days;
}

/**
 * SQL for "the first day not in the rollup yet": every raw VoiceConnected row
 * before this moment is in VoiceDailyActivity. NULL-safe: with an empty rollup
 * it is the epoch, so nothing counts as rolled up.
 * Readers use it to add the not-yet-rolled-up raw rows; see VoiceActivity.ts.
 */
export const ROLLED_UP_UNTIL_SQL = "(SELECT COALESCE(MAX(Day) + INTERVAL 1 DAY, '1970-01-02') FROM VoiceDailyActivity)";

/**
 * Rolls the oldest complete day of raw VoiceConnected rows that isn't in the
 * rollup yet into VoiceDailyActivity. Days are taken in order and only once
 * they are over (before CURDATE()), which keeps "every day up to MAX(Day) is
 * rolled up" true. Idempotent: rerunning a day (an overlapping instance during
 * a deploy) rewrites the same numbers. Returns false when no day is left.
 */
async function rollUpNextVoiceDay(prisma: PrismaClient): Promise<boolean> {
  const next = await prisma.$queryRawUnsafe<{ day: Date | null }[]>(
    `SELECT DATE(MIN(TimeStamp)) AS day FROM VoiceConnected
     WHERE TimeStamp >= ${ROLLED_UP_UNTIL_SQL} AND TimeStamp < CURDATE()`
  );
  const day = next[0]?.day;
  if (!day) return false;
  // A DATE comes back as UTC midnight; pass it back as a plain 'YYYY-MM-DD'
  // literal so MySQL reads it in the same session time zone as DATE(TimeStamp).
  const dayLiteral = day.toISOString().slice(0, 10);
  await prisma.$executeRaw`
    INSERT INTO VoiceDailyActivity (MemberId, Day, Samples, LastSeen)
    SELECT ID, DATE(TimeStamp), COUNT(*), MAX(TimeStamp) FROM VoiceConnected
    WHERE TimeStamp >= ${dayLiteral} AND TimeStamp < ${dayLiteral} + INTERVAL 1 DAY
    GROUP BY ID, DATE(TimeStamp)
    ON DUPLICATE KEY UPDATE Samples = VALUES(Samples), LastSeen = VALUES(LastSeen)`;
  return true;
}

/**
 * One retention run: roll up finished voice days, then delete old raw rows of
 * both tables in bounded batches. Raw voice rows are only deleted once their
 * day is in the rollup (the second condition), so a run that rolled up less
 * than expected never loses history.
 */
export async function runStatsRetention(prisma: PrismaClient, now = new Date()): Promise<void> {
  const rolled = await rollUpDays(() => rollUpNextVoiceDay(prisma), MAX_ROLLUP_DAYS_PER_RUN);
  if (rolled > 0) log.info(`Rolled up ${rolled} day(s) of voice activity`);

  // Hours off from the database session time zone don't matter at day scale.
  const cutoff = retentionCutoff(now, STATS_RETENTION_DAYS);
  const batchOptions = { batchSize: DELETE_BATCH_SIZE, maxBatches: MAX_DELETE_BATCHES_PER_RUN, pauseMs: PAUSE_BETWEEN_BATCHES_MS };

  const voice = await deleteInBatches(
    (limit) =>
      prisma.$executeRawUnsafe(
        `DELETE FROM VoiceConnected WHERE TimeStamp < ? AND TimeStamp < ${ROLLED_UP_UNTIL_SQL} ORDER BY TimeStamp LIMIT ${limit}`,
        cutoff
      ),
    batchOptions
  );
  const presence = await deleteInBatches(
    (limit) => prisma.$executeRawUnsafe(`DELETE FROM Presence WHERE TimeStamp < ? ORDER BY TimeStamp LIMIT ${limit}`, cutoff),
    batchOptions
  );

  const summary = (r: BatchedDeleteResult) => `${r.deleted}${r.complete ? "" : " (more left for the next run)"}`;
  log.info(
    `Deleted raw stats older than ${STATS_RETENTION_DAYS} days: VoiceConnected ${summary(voice)}, Presence ${summary(presence)}`
  );
}

/** Starts the daily retention job. Called from the statistics module. */
export function startStatsRetention(prisma: PrismaClient): void {
  log.info(`Loading stats retention (raw rows kept ${STATS_RETENTION_DAYS} days, daily ${RETENTION_CRON} ${RETENTION_TIMEZONE})`);
  scheduleJob("Stats retention", RETENTION_CRON, () => runStatsRetention(prisma), { timezone: RETENTION_TIMEZONE });
}
