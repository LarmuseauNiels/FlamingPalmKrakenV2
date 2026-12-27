import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { NOW, inHours, raidWorld } from "./helpers/raids";
import { buildYearReview, reviewPeriod } from "../modules/YearReview";
import { TOOL_HANDLERS } from "../components/ai/toolRegistry";

afterEach(() => mock.timers.reset());

const days = (n: number) => inHours(n * 24);

function world() {
  const w = raidWorld([
    { id: 1, status: 3, title: "Vault", players: ["m1", "m2"], options: [{ id: 1, at: days(-30), selected: true }] },
    { id: 2, status: 3, title: "Too old", players: ["m1"], options: [{ id: 2, at: days(-500), selected: true }] },
    { id: 3, status: 3, title: "Still to come", players: ["m1"], options: [{ id: 3, at: days(3), selected: true }] },
    { id: 4, status: 4, title: "Cancelled", players: ["m1"], options: [{ id: 4, at: days(-5), selected: true }] },
  ]);
  w.db.onRaw(/VoiceDailyActivity/, () => []);
  w.db.onRaw(/ChannelName/, () => []);
  w.db.onRaw(/FROM Presence/, (_values, sql) => (/GROUP BY/.test(sql) ? [] : [{ days: 0n, first: null }]));
  w.db.add("Achievements", { ID: 1, Name: "Saturday Spark", points: 50, XpIncrease: 100 }, { ID: 2, Name: "Daily login", points: 0, XpIncrease: 5 });
  return w;
}
const review = (w: ReturnType<typeof world>, id = "m1") => buildYearReview(w.db.client as any, id, null);

test("the review covers the last 12 months, and in January the year that just ended", () => {
  const range = (iso: string, zone: string | null = null) => {
    const { from, until } = reviewPeriod(new Date(iso), zone);
    return [from, until];
  };
  assert.deepEqual(range("2026-12-27T12:00:00Z"), ["2025-12-27", "2026-12-28"]);
  assert.deepEqual(range("2027-01-01T00:00:00Z"), ["2026-01-01", "2027-01-01"]);
  assert.deepEqual(range("2027-01-31T23:59:00Z"), ["2026-01-01", "2027-01-01"]);
  assert.deepEqual(range("2027-02-01T00:00:00Z"), ["2026-02-01", "2027-02-02"]);
  assert.deepEqual(range("2028-02-29T12:00:00Z"), ["2027-02-28", "2028-03-01"]);
  // Already the new year for the member.
  assert.deepEqual(range("2026-12-31T23:30:00Z", "Europe/Brussels"), ["2026-01-01", "2027-01-01"]);
  assert.match(reviewPeriod(new Date("2027-01-10T12:00:00Z"), null).label, /the year 2026/);
});

test("achievements, purchases and raids inside the period are counted, for this member only", async () => {
  const w = world();
  w.db.add("Achievement_History",
    { AchievementID: 1, UserID: "m1", TimeStamp: days(-10) }, { AchievementID: 1, UserID: "m1", TimeStamp: days(-20) },
    { AchievementID: 2, UserID: "m1", TimeStamp: days(-10) }, { AchievementID: 1, UserID: "m1", TimeStamp: days(-400) },
    { AchievementID: 1, UserID: "m2", TimeStamp: days(-10) });
  w.db.add("Points", { userid: "m1", TotalPoints: 70 });
  w.db.add("Reward", { RewardID: 1, Title: "Steam key", Description: "", Price: 30, imageurl: "" });
  w.db.add("RewardItem",
    { RewardID: 1, RedemptionText: "SECRET-KEY", RedeemedBy: "m1", RedemptionTimeStamp: days(-3) },
    { RewardID: 1, RedemptionText: "SECRET-KEY", RedeemedBy: "m2", RedemptionTimeStamp: days(-3) });
  const text = await review(w);
  assert.match(text, /Achievements: 3 earned, worth about 205 XP\. Saturday Spark \(2x\), Daily login\./);
  assert.match(text, /about 100 earned from achievements, about 30 spent/);
  assert.match(text, /balance: 70/);
  assert.match(text, /redeemed: 1\. Steam key\./);
  assert.match(text, /went ahead: 1\. Vault\./);
  assert.doesNotMatch(text, /SECRET-KEY|Too old|Still to come|Cancelled/);
});

test("a complete point history is used instead of the estimate; a partial one isn't", async () => {
  const w = world();
  w.db.add("Achievement_History", { AchievementID: 1, UserID: "m1", TimeStamp: days(-10) }, { AchievementID: 1, UserID: "m1", TimeStamp: days(-9) });
  w.db.add("PointHistory", { userid: "m1", points: 60, comment: "", TimeStamp: days(-10) });
  assert.match(await review(w), /about 100 earned from achievements/);
  w.db.add("PointHistory", { userid: "m1", points: -25, comment: "", TimeStamp: days(-9) }, { userid: "m1", points: 999, comment: "", TimeStamp: days(-400) });
  assert.match(await review(w), /points: 60 earned, 25 spent/);
});

test("a member without any data gets a review that says so", async () => {
  const text = await review(world(), "m5");
  for (const part of [/Achievements: none/, /Voice chat: no time/, /activities: nothing recorded/, /went ahead: none/]) assert.match(text, part);
});

test("the AI tool ignores another member named by the model", async () => {
  const w = world();
  w.db.add("Points", { userid: "m1", TotalPoints: 11 }, { userid: "m2", TotalPoints: 22 });
  const text = await TOOL_HANDLERS.getYearReview({ userId: "m2" }, { authorId: "m1", timezone: null, pendingActions: [] });
  assert.match(text, /balance: 11/);
  assert.match(text, new RegExp(`to ${NOW.getUTCDate()} June 2026`));
});
