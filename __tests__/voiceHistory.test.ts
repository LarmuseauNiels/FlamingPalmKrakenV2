/** What the bot makes of voice and presence history. The SQL itself runs in database.test.ts. */
import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { captureJobs } from "./helpers/cron";
import { createFakePrisma } from "./helpers/fakePrisma";
import { NOW, raidWorld } from "./helpers/raids";
import { runStatsRetention, startStatsRetention, STATS_RETENTION_DAYS } from "../modules/StatsRetention";
import { favouriteVoiceChannels, lastSeenInVoice, voiceSamplesByMonth } from "../modules/VoiceActivity";
import { buildYearReview } from "../modules/YearReview";

afterEach(() => mock.timers.reset());

// --- the daily retention job ------------------------------------------------------------

/** A database with raw voice rows on these days, none rolled up yet. */
function history(...days: string[]) {
  const db = createFakePrisma();
  const waiting = [...days].sort();
  const steps: string[] = [];
  const cutoffs: Date[] = [];
  db.onRaw(/^SELECT DATE\(MIN\(TimeStamp\)\)/, () => [{ day: waiting.length > 0 ? new Date(waiting[0]) : null }]);
  db.onRaw(/^INSERT INTO VoiceDailyActivity/, ([from, until]) => {
    assert.equal(from, until, "one whole day at a time");
    assert.equal(from, waiting.shift());
    steps.push(`roll up ${from}`);
    return 1;
  });
  for (const table of ["VoiceConnected", "Presence"]) {
    db.onRaw(new RegExp(`^DELETE FROM ${table} `), ([cutoff]) => {
      steps.push(`prune ${table}`);
      cutoffs.push(cutoff);
      return 3;
    });
  }
  return { db, steps, cutoffs };
}

test("finished days are rolled up, oldest first, before old rows are deleted", async () => {
  const { db, steps, cutoffs } = history("2026-06-09", "2026-06-07", "2026-06-08");
  await runStatsRetention(db.client, NOW);
  assert.deepEqual(steps, [
    "roll up 2026-06-07", "roll up 2026-06-08", "roll up 2026-06-09",
    "prune VoiceConnected", "prune Presence",
  ]);
  const days = (NOW.getTime() - cutoffs[0].getTime()) / 86_400_000;
  assert.equal(days, STATS_RETENTION_DAYS);
  assert.deepEqual(cutoffs[1], cutoffs[0]);
});

test("nothing is deleted when the rollup fails", async () => {
  const { db, steps } = history("2026-06-07");
  db.onRaw(/^INSERT INTO VoiceDailyActivity/, () => {
    throw new Error("lock wait timeout");
  });
  await assert.rejects(runStatsRetention(db.client, NOW), /lock wait timeout/);
  assert.deepEqual(steps, []);
});

test("the job runs every night, Brussels time", async () => {
  const { db, steps } = history("2026-06-07");
  const [job] = await captureJobs(() => startStatsRetention(db.client));
  assert.deepEqual([job.expression, job.timezone], ["0 40 4 * * *", "Europe/Brussels"]);
  await job.run();
  assert.deepEqual(steps, ["roll up 2026-06-07", "prune VoiceConnected", "prune Presence"]);
});

// --- readers --------------------------------------------------------------------------------

test("the database's big integers become plain numbers, and a nameless channel gets a name", async () => {
  const db = createFakePrisma();
  db.onRaw(/^SELECT month/, () => [{ month: "2026-05", samples: 40n, days: 3n }]);
  db.onRaw(/ChannelName/, () => [{ name: " General ", samples: 8n }, { name: "  ", samples: 2n }, { name: null, samples: 1n }]);
  assert.deepEqual(await voiceSamplesByMonth(db.client, "m1", "2026-01-01", "2027-01-01"), [{ month: "2026-05", samples: 40, days: 3 }]);
  assert.deepEqual(await favouriteVoiceChannels(db.client, "m1", "2026-01-01", "2027-01-01", 5), [
    { name: "General", samples: 8 },
    { name: "Unnamed channel", samples: 2 },
    { name: "Unnamed channel", samples: 1 },
  ]);
});

test("last seen combines recent rows with the rollup", async () => {
  const db = createFakePrisma();
  const [old, recent] = [new Date("2024-01-01"), new Date("2026-06-01")];
  db.onRaw(/FROM VoiceConnected GROUP BY ID/, () => [{ id: "a", seen: recent }]);
  db.onRaw(/FROM VoiceDailyActivity GROUP BY MemberId/, () => [{ id: "a", seen: old }, { id: "b", seen: old }]);
  assert.deepEqual([...(await lastSeenInVoice(db.client))], [["a", recent], ["b", old]]);
});

// --- the year review -------------------------------------------------------------------------

test("the year review sums voice time and lists games and other activities by hours", async () => {
  const w = raidWorld([1, 2, 3, 4, 5, 6, 7].map((id) => ({
    id, status: 3, title: id <= 2 ? "Vault" : `Raid ${id}`, players: ["m1"],
    options: [{ id, at: new Date("2026-05-01T18:00:00Z"), selected: true }],
  })));
  w.db.onRaw(/^SELECT month/, () => [
    { month: "2026-03", samples: 4n, days: 1n },
    { month: "2026-04", samples: 4005n, days: 20n },
    { month: "2026-05", samples: 10n, days: 2n },
  ]);
  w.db.onRaw(/ChannelName/, () => [{ name: "General", samples: 4000n }, { name: "Raids", samples: 6n }]);
  const games = ["Valheim", "Arma", "Factorio", "Portal", "Doom", "Tetris"].map((name, i) => ({ name, type: "0", samples: BigInt(60 - i * 4) }));
  w.db.onRaw(/FROM Presence/, (_values, sql) =>
    /GROUP BY/.test(sql) ? [...games, { name: "Spotify", type: "2", samples: 8n }] : [{ days: 12n, first: "2026-02-03" }]
  );
  const text = await buildYearReview(w.db.client, "m1", null);

  assert.match(text, /Voice chat: 1,004\.8 hours on 23 different days\. Busiest month: April 2026 \(1,001\.3 hours\)\./);
  assert.match(text, /Favourite voice channels: General \(1,000 hours\), Raids \(1\.5 hours\)\./);
  assert.match(text, /^Playing .*: Valheim \(15 hours\), Arma .*, Doom \(11 hours\)\. 6 different in total\.$/m);
  assert.doesNotMatch(text, /Tetris/, "only the top five are listed");
  assert.match(text, /^Listening to .*: Spotify \(2 hours\)\. 1 different/m);
  assert.doesNotMatch(text, /^Watching/m);
  assert.match(text, /from 12 different days, the first on 3 February 2026/);
  assert.match(text, /went ahead: 7\. Vault \(2x\), .*, and 1 more\./);
});
