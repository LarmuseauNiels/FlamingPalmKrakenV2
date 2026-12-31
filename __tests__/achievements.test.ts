import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import { AchievementsModule } from "../modules/AchievementsModule";
import { ChannelUpdates } from "../modules/ChannelUpdates";
import { textOf } from "./helpers/discord";
import { settle } from "./helpers/env";
import { inHours, raidWorld } from "./helpers/raids";
import { DISCORD_IDS } from "../utils/config";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const PARTY = 5;
const DAILY = 13;
const XP_ONLY = 6;

function world() {
  const w = raidWorld();
  const achievements = new AchievementsModule();
  // The card itself is covered by profileCard.test.ts.
  achievements.GetProfile = async (id) => ({ name: `card-${id}` }) as any;
  w.client.achievementsModule = achievements;
  w.db.add(
    "Achievements",
    { ID: PARTY, Name: "Party Night", Description: "Showed up", points: 50, XpIncrease: 100, Type: "Manual" },
    { ID: XP_ONLY, Name: "Lurker", XpIncrease: 10, Type: "Manual" },
    { ID: DAILY, Name: "Daily login", XpIncrease: 5, Type: "VoiceLogin", Minimum: 1 }
  );
  const wantsDms = (id: string) => void (w.db.tables.Members.find((m) => m.ID === id)!.AchievementNotifications = true);
  const earned = () => w.db.tables.Achievement_History.map((h) => [h.UserID, h.AchievementID]);
  /** Puts members in a voice channel and returns the server's members. */
  const inVoice = (channelId: string, ...ids: string[]) => {
    for (const id of ids) Object.assign(w.members.get(id), { voice: { channelId, channel: { id: channelId } } });
    return w.members as Collection<string, any>;
  };
  return { ...w, achievements, wantsDms, earned, inVoice };
}

test("points are announced with the member's card, and DMed only to members who asked for it", async () => {
  const w = world();
  w.wantsDms("m1");
  await w.achievements.GiveAchievement("m1", PARTY, "admin", "Friday");
  await w.achievements.GiveAchievement("m2", PARTY, "admin");
  await settle();

  assert.equal(w.updateChannel.sent.length, 2);
  assert.match(textOf(w.updateChannel.sent[0]), /<@m1> earned the achievement \*\*Party Night\*\*!\nFriday/);
  assert.deepEqual(w.updateChannel.sent[0].files, [{ name: "card-m1" }]);
  assert.doesNotMatch(textOf(w.updateChannel.sent[1]), /null|undefined/);

  assert.match(w.dmsTo("m1")[0], /Party Night[^]*Showed up[^]*50[^]*100/);
  assert.deepEqual(w.dmsTo("m2"), []);
});

test("an achievement without points is saved quietly", async () => {
  const w = world();
  await w.achievements.GiveAchievement("m1", XP_ONLY, "admin");
  await settle();
  assert.deepEqual(w.earned(), [["m1", XP_ONLY]]);
  assert.equal(w.db.tables.Members.find((m) => m.ID === "m1")!.XP, 10);
  assert.equal(w.db.tables.Points.length, 0);
  assert.equal(w.updateChannel.sent.length, 0);
});

test("an unknown achievement is an error and saves nothing", async () => {
  const w = world();
  await assert.rejects(w.achievements.GiveAchievement("m1", 999, "admin"), /no achievement with ID 999/);
  assert.deepEqual(w.earned(), []);
});

test("an achievement stays earned when it can't be announced", async () => {
  const w = world();
  w.wantsDms("m1");
  w.closedDms.add("m1");
  w.achievements.GetProfile = async () => {
    throw new Error("no avatar");
  };
  await w.achievements.GiveAchievement("m1", PARTY, "admin");
  await settle();
  assert.deepEqual(w.earned(), [["m1", PARTY]]);
  assert.equal(w.db.tables.Points[0].TotalPoints, 50);
  assert.ok(w.logs.some((l) => /profile message for m1.*no avatar/.test(l)), "the failed card is logged");
  assert.ok(w.logs.some((l) => /achievement DM to m1/.test(l)), "the closed DM is logged");
});

test("a failing notification lookup is logged, not thrown", async () => {
  const w = world();
  w.db.before("members.findFirst", () => {
    throw new Error("connection lost");
  });
  await w.achievements.GiveAchievement("m1", XP_ONLY, "admin");
  await settle();
  assert.deepEqual(w.earned(), [["m1", XP_ONLY]]);
  assert.ok(w.logs.some((l) => /notifications for m1.*connection lost/.test(l)));
});

test("a daily login is earned once per day, and only in the login channel", async () => {
  const w = world();
  w.inVoice("another-channel", "m3");
  const members = w.inVoice(DISCORD_IDS.dailyLoginVoiceChannel, "m1", "m2");
  // Yesterday's login doesn't count for today; the other member already has today's.
  w.db.add(
    "Achievement_History",
    { UserID: "m1", AchievementID: DAILY, TimeStamp: inHours(-24) },
    { UserID: "m2", AchievementID: DAILY, TimeStamp: inHours(-1) }
  );
  await w.achievements.checkAchievements(members);
  await w.achievements.checkAchievements(members);
  assert.deepEqual(w.earned(), [["m1", DAILY], ["m2", DAILY], ["m1", DAILY]]);
  assert.equal(w.db.tables.Achievement_History[2].GrantedBy, DISCORD_IDS.achievementGranter);
});

test("without a daily login achievement in the database nothing is given", async () => {
  const w = world();
  w.db.tables.Achievements = w.db.tables.Achievements.filter((a) => a.ID !== DAILY);
  await w.achievements.checkAchievements(w.inVoice(DISCORD_IDS.dailyLoginVoiceChannel, "m1"));
  assert.deepEqual(w.earned(), []);
  assert.deepEqual(w.logs, []);
});

test("only manual achievements can be handed out", async () => {
  const w = world();
  assert.deepEqual((await w.achievements.GetManualAchievements()).map((a) => a.Name), ["Party Night", "Lurker"]);
});

test("an update channel that refuses messages doesn't fail the action behind it", async () => {
  const w = world();
  w.updateChannel.failing = true;
  await ChannelUpdates.MessageWithProfile("hello", "m1");
  await ChannelUpdates.MessageWithRaid("raid");
  await settle();
  assert.equal(w.updateChannel.sent.length, 0);
});
