import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deleteInBatches,
  retentionCutoff,
  rollUpDays,
  STATS_RETENTION_DAYS,
} from "../modules/StatsRetention";
import { latestPerMember } from "../modules/VoiceActivity";

test("the cutoff is exactly the retention period before now", () => {
  const now = new Date("2026-12-21T04:40:00Z");
  assert.equal(retentionCutoff(now, 400).toISOString(), "2025-11-16T04:40:00.000Z");
  assert.equal(retentionCutoff(now, 1).toISOString(), "2026-12-20T04:40:00.000Z");
  assert.throws(() => retentionCutoff(now, 0), /positive integer/);
  assert.throws(() => retentionCutoff(now, 1.5), /positive integer/);
});

test("the default retention covers a whole calendar year", () => {
  // /give-event reads raw rows by hour; a year back must still be there.
  assert.ok(STATS_RETENTION_DAYS >= 366);
});

/** A fake table of `rows` rows; each batch deletes up to `limit` of them. */
function fakeTable(rows: number) {
  const batches: number[] = [];
  return {
    batches,
    deleteBatch: async (limit: number) => {
      const n = Math.min(limit, rows);
      rows -= n;
      batches.push(n);
      return n;
    },
    left: () => rows,
  };
}

test("batches run until one comes back short", async () => {
  const table = fakeTable(25);
  const result = await deleteInBatches(table.deleteBatch, { batchSize: 10, maxBatches: 100 });
  assert.deepEqual(table.batches, [10, 10, 5]);
  assert.deepEqual(result, { deleted: 25, batches: 3, complete: true });
});

test("an exact multiple needs one empty batch to know it's done", async () => {
  const table = fakeTable(20);
  const result = await deleteInBatches(table.deleteBatch, { batchSize: 10, maxBatches: 100 });
  assert.deepEqual(table.batches, [10, 10, 0]);
  assert.equal(result.complete, true);
});

test("a run stops at the batch cap and leaves the rest for the next day", async () => {
  const table = fakeTable(1000);
  const result = await deleteInBatches(table.deleteBatch, { batchSize: 10, maxBatches: 3 });
  assert.deepEqual(result, { deleted: 30, batches: 3, complete: false });
  assert.equal(table.left(), 970);
});

test("batches pause in between, not after the last one", async () => {
  const pauses: number[] = [];
  const table = fakeTable(25);
  await deleteInBatches(table.deleteBatch, {
    batchSize: 10,
    maxBatches: 100,
    pauseMs: 200,
    sleep: async (ms) => void pauses.push(ms),
  });
  assert.deepEqual(pauses, [200, 200]);
});

test("an empty table takes a single batch", async () => {
  const table = fakeTable(0);
  assert.deepEqual(await deleteInBatches(table.deleteBatch, { batchSize: 10, maxBatches: 5 }), {
    deleted: 0,
    batches: 1,
    complete: true,
  });
});

test("rollup stops when no day is left or at the cap", async () => {
  let left = 5;
  assert.equal(await rollUpDays(async () => left-- > 0, 100), 5);
  let calls = 0;
  assert.equal(await rollUpDays(async () => (calls++, true), 3), 3);
  assert.equal(calls, 3);
});

test("last seen keeps the latest time per member across raw and rollup rows", () => {
  const latest = latestPerMember([
    { id: "a", seen: new Date("2026-01-01") },
    { id: "a", seen: new Date("2026-03-01") },
    { id: "b", seen: new Date("2024-05-05") },
    { id: "a", seen: new Date("2026-02-01") },
    { id: "c", seen: null },
  ]);
  assert.equal(latest.get("a")?.toISOString(), "2026-03-01T00:00:00.000Z");
  assert.equal(latest.get("b")?.toISOString(), "2024-05-05T00:00:00.000Z");
  assert.equal(latest.has("c"), false);
});
