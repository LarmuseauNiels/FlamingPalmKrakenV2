import "./helpers/env";
import { ADMIN_ID } from "./helpers/env";
import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Api, startApi, tokenFor } from "./helpers/api";
import { HOUR, NOW, inHours, raidWorld } from "./helpers/raids";
import { AchievementsModule } from "../modules/AchievementsModule";
import { DISCORD_IDS } from "../utils/config";
import { buildReferralsEmbed } from "../interactionHandlers/commands/referrals";

let api: Api;
before(async () => void (api = await startApi()));
after(() => api.close());
afterEach(() => mock.timers.reset());
const admin = () => tokenFor(ADMIN_ID);

// --- referral rewards ----------------------------------------------------------

function referral(extra = {}) {
  const w = raidWorld();
  w.db.add("Refferals", { userid: "m2", refferer: "m1", CreatedTimestamp: inHours(-48), ...extra });
  const act = async (what: string, path = "m2/m1") => {
    const { status, text, json } = await api.post(`/admin/referrals/${path}/${what}`, admin());
    return status === 200 ? json : `${status} ${text}`;
  };
  return { w, act, points: () => w.db.tables.Points.map((p) => [p.userid, p.TotalPoints, p.lastComment]) };
}

test("a referral pays nothing before it is validated", async () => {
  const { act, points } = referral();
  assert.equal(await act("reward-regular"), "400 Referral has not been validated yet");
  assert.equal(await act("reward-member"), "400 Referral has not been validated yet");
  assert.deepEqual(points(), []);
});

test("a validated referral pays 50 and 100 points to the referrer, each once", async () => {
  const { w, act, points } = referral();
  assert.deepEqual(await act("validate"), { success: true });
  assert.deepEqual(w.db.tables.Refferals[0].IsValid, NOW);
  assert.deepEqual(await act("reward-regular"), { success: true, pointsAwarded: 50 });
  assert.equal(await act("reward-regular"), "400 Regular reward already given");
  assert.deepEqual(points(), [["m1", 50, "Referral regular reward"]]);
  assert.deepEqual(await act("reward-member"), { success: true, pointsAwarded: 100 });
  assert.equal(await act("reward-member"), "400 Member reward already given");
  assert.deepEqual(points(), [["m1", 150, "Referral member reward"]], "the new member gets nothing, as documented");
  assert.deepEqual([w.db.tables.Refferals[0].RegularRewarded, w.db.tables.Refferals[0].MemberRewarded], [NOW, NOW]);
});

test("a reward that fails halfway can be given again", async () => {
  const { w, act, points } = referral({ IsValid: NOW });
  w.db.before("points.upsert", () => { throw new Error("db down"); });
  assert.equal(await act("reward-regular"), "500 Failed to give regular reward");
  assert.equal(w.db.tables.Refferals[0].RegularRewarded, null);
  assert.deepEqual(await act("reward-regular"), { success: true, pointsAwarded: 50 });
  assert.equal(points()[0][1], 50);
});

test("two admins rewarding at once pay once", async () => {
  for (const [kind, column, amount] of [["reward-regular", "RegularRewarded", 50], ["reward-member", "MemberRewarded", 100]] as const) {
    const { w, act, points } = referral({ IsValid: NOW });
    // The other admin's reward lands right after this request checked that there was none.
    w.db.before("refferals.findUnique", () =>
      w.db.before("refferals.*", () => {
        w.db.tables.Refferals[0][column] = NOW;
        w.db.add("Points", { userid: "m1", TotalPoints: amount });
      })
    );
    assert.match(String(await act(kind)), /already given/);
    assert.equal(points()[0][1], amount);
  }
});

test("an unknown referral is a 404 for every action", async () => {
  const { act } = referral();
  for (const what of ["validate", "reward-regular", "reward-member"]) assert.equal(await act(what, "m1/m2"), "404 Referral not found");
});

test("the referral list shows both members, the level and the rewards", async () => {
  const { w } = referral({ IsValid: NOW });
  w.db.tables.Members.find((m) => m.ID === "m2")!.XP = 2500;
  w.db.tables.Members.find((m) => m.ID === "m1")!.DisplayName = null;
  assert.deepEqual((await api.get("/admin/referrals", admin())).json, [{
    userId: "m2", userDisplayName: "Player2", userAvatar: null, userLevel: 10,
    referrerId: "m1", referrerDisplayName: "m1", referrerAvatar: null,
    createdTimestamp: inHours(-48).toISOString(), isValid: NOW.toISOString(), regularRewarded: null, memberRewarded: null,
  }]);
});

test("/referrals tells pending from given rewards", () => {
  const text = JSON.stringify(buildReferralsEmbed([
    { userid: "m2", CreatedTimestamp: NOW, RegularRewarded: NOW, MemberRewarded: null, Members_MembersToRefferals_userid: { DisplayName: "Ava" } },
  ]).toJSON());
  assert.match(text, /✅ Regular reward given · ⏳ Member reward pending/);
});

// --- shop ------------------------------------------------------------------------

const GAME = { title: "Game", description: "d", price: 100, image: "https://img" };

test("creating, editing, stocking and deleting a shop item", async () => {
  const w = raidWorld();
  const created = await api.post("/admin/shopItems", admin(), GAME);
  assert.equal(created.status, 201);
  assert.deepEqual(created.json, { id: 1, title: "Game", description: "d", price: 100, image: "https://img", stock: 0, nonSalePrice: null, visible: true });

  const edited = await api.put("/admin/shopItems/1", admin(), { price: 80, nonSalePrice: 100, visible: false });
  assert.deepEqual([edited.json.price, edited.json.nonSalePrice, edited.json.visible, edited.json.title], [80, 100, false, "Game"]);

  const stocked = await api.post("/admin/shopItems/1/stock", admin(), { redemptionText: "KEY" });
  assert.deepEqual([stocked.status, stocked.json.stock], [201, 1]);
  assert.equal(w.db.tables.RewardItem[0].RedemptionText, "KEY");
  assert.equal((await api.get("/admin/shopItems", admin())).json.length, 1, "hidden items are listed for admins");

  assert.equal((await api.delete("/admin/shopItems/1", admin())).status, 204);
  assert.deepEqual([w.db.tables.Reward.length, w.db.tables.RewardItem.length], [0, 0]);
});

test("free items are allowed, incomplete ones aren't, and unknown ones are a 404", async () => {
  const w = raidWorld();
  assert.equal((await api.post("/admin/shopItems", admin(), { ...GAME, price: 0 })).status, 201);
  for (const field of Object.keys(GAME)) {
    assert.equal((await api.post("/admin/shopItems", admin(), { ...GAME, [field]: undefined })).status, 400, field);
  }
  assert.equal((await api.post("/admin/shopItems/1/stock", admin(), {})).status, 400);
  assert.equal((await api.post("/admin/shopItems/9/stock", admin(), { redemptionText: "K" })).status, 404);
  assert.equal((await api.put("/admin/shopItems/9", admin(), { price: 1 })).status, 404);
  assert.equal((await api.delete("/admin/shopItems/9", admin())).status, 404);
  assert.equal(w.db.tables.Reward.length, 1);
});

test("a member can't reach the shop administration", async () => {
  const w = raidWorld();
  assert.equal((await api.post("/admin/shopItems", tokenFor("m1"), GAME)).status, 403);
  assert.equal((await api.post("/admin/referrals/m2/m1/validate", tokenFor("m1"))).status, 403);
  assert.equal(w.db.tables.Reward.length, 0);
});

// --- raids -------------------------------------------------------------------------

test("admins list, create and edit raids", async () => {
  const w = raidWorld([{ id: 1, title: "Old", players: ["m1", "m2"], idleSince: inHours(-90) }]);
  w.raid(1)!.CreationTime = inHours(-90);
  w.db.add("Members", { ID: ADMIN_ID, DisplayName: "Boss" });
  const created = await api.post("/admin/raids", admin(), { title: "New", minPlayers: "5" });
  assert.equal(created.status, 201);
  assert.deepEqual([created.json.title, created.json.minPlayers, created.json.status, created.json.creatorName, created.json.attending], ["New", 5, 1, "Boss", 0]);
  const list = (await api.get("/admin/raids", admin())).json;
  assert.deepEqual(list.map((r: any) => [r.title, r.attending]), [["New", 0], ["Old", 2]]);
  assert.deepEqual(Object.keys(list[0]).sort(), ["attending", "creationTime", "creatorId", "creatorName", "id", "lastActivity", "minPlayers", "status", "title"]);

  const edited = await api.put("/admin/raids/1", admin(), { title: "Renamed", status: 4 });
  assert.deepEqual([edited.json.title, edited.json.status, edited.json.minPlayers], ["Renamed", 4, 4]);
  assert.equal(edited.json.lastActivity, NOW.toISOString(), "a reopened raid gets a fresh expiry");
  assert.equal((await api.put("/admin/raids/99", admin(), { title: "x" })).status, 404);
  assert.equal((await api.post("/admin/raids", admin(), { title: "x" })).status, 400);
});

test("a bad player count or an overlong title is the caller's mistake (400)", async () => {
  const w = raidWorld([{ id: 1, players: ["m1"] }]);
  w.db.add("Members", { ID: ADMIN_ID });
  assert.equal((await api.post("/admin/raids", admin(), { title: "x", minPlayers: "many" })).status, 400);
  assert.equal((await api.post("/admin/raids", admin(), { title: "x".repeat(101), minPlayers: 4 })).status, 400);
  assert.equal((await api.put("/admin/raids/1", admin(), { minPlayers: "many" })).status, 400);
  for (const body of [{ title: "x".repeat(101) }, { title: " " }, { minPlayers: 0 }, { minPlayers: 101 }, { status: "open" }, { status: 300 }]) {
    assert.equal((await api.put("/admin/raids/1", admin(), body)).status, 400, JSON.stringify(body));
  }
  assert.equal(w.db.tables.Raids.length, 1);
  assert.equal((await api.put("/admin/raids/1", admin(), { title: "x".repeat(100), minPlayers: 100, status: 0 })).status, 200, "what the admin page sends");
});

test("deleting a raid removes its players, times, votes and invites, and nothing else", async () => {
  const w = raidWorld([
    { status: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(5), votes: ["m1"] }] },
    { id: 8, status: 2, players: ["m1"], options: [{ id: 2, at: inHours(5), votes: ["m1"] }] },
  ]);
  w.db.add("RaidInvites", { RaidId: 7, MemberId: "m3", InvitedBy: "m1" });
  assert.equal((await api.delete("/admin/raids/7", admin())).status, 204);
  assert.deepEqual([w.raid(7), w.players(7), w.options(7), w.votes(1), w.db.tables.RaidInvites], [undefined, [], [], [], []]);
  assert.deepEqual([w.raid(8)!.Status, w.players(8), w.votes(2)], [2, ["m1"], ["m1"]]);
  assert.equal((await api.delete("/admin/raids/99", admin())).status, 404);
});

test("a raid delete that fails removes nothing", async () => {
  const w = raidWorld([{ status: 2, players: ["m1"], options: [{ id: 1, at: inHours(5), votes: ["m1"] }] }]);
  w.db.before("raids.delete", () => { throw new Error("lock wait timeout"); });
  assert.equal((await api.delete("/admin/raids/7", admin())).status, 500);
  assert.deepEqual([w.players(7), w.votes(1)], [["m1"], ["m1"]]);
});

// --- stats and members ------------------------------------------------------------

test("stats count members, awarded points, buyable items and redemptions", async () => {
  const w = raidWorld();
  w.db.add("PointHistory", { userid: "m1", points: 30, comment: "" }, { userid: "m1", points: -10, comment: "" }, { userid: "m2", points: 5, comment: "" });
  for (const [RewardID, visible] of [[1, true], [2, false], [3, true]] as const) {
    w.db.add("Reward", { RewardID, Title: "t", Description: "d", Price: 1, imageurl: "i", visible });
  }
  w.db.add("RewardItem", { RewardID: 1, RedemptionText: "" }, { RewardID: 2, RedemptionText: "" }, { RewardID: 3, RedemptionText: "", RedeemedBy: "m1" });
  assert.deepEqual((await api.get("/admin/stats", admin())).json, { totalMembers: 8, totalPointsAwarded: 35, activeShopItems: 1, totalRedemptions: 1 });
});

test("the member list has balance, first points entry and last time in voice", async () => {
  const w = raidWorld();
  w.db.add("Points", { userid: "m1", TotalPoints: 70 });
  w.db.add("PointHistory", { userid: "m1", points: 1, comment: "", TimeStamp: inHours(-3) }, { userid: "m1", points: 1, comment: "", TimeStamp: inHours(-9) });
  w.db.onRaw(/FROM VoiceConnected GROUP BY ID/, () => [{ id: "m1", seen: inHours(-1) }]);
  w.db.onRaw(/FROM VoiceDailyActivity GROUP BY MemberId/, () => [{ id: "m1", seen: inHours(-50) }, { id: "m2", seen: inHours(-60) }]);
  const list = (await api.get("/admin/members", admin())).json;
  assert.deepEqual(list.find((m: any) => m.userid === "m1"), {
    userid: "m1", username: "Player1", avatar: "", points: 70, lastSeen: inHours(-1).toISOString(), joinDate: inHours(-9).toISOString(),
  });
  const m2 = list.find((m: any) => m.userid === "m2");
  assert.deepEqual([m2.points, m2.lastSeen, m2.joinDate], [0, inHours(-60).toISOString(), null]);
});

// --- levels, badges, daily login ------------------------------------------------------

test("levels follow 0.2 × √XP, rounded down", () => {
  const a = new AchievementsModule();
  assert.deepEqual([0, 24, 25, 99, 100, 2499, 2500].map((xp) => a.getLevel(xp)), [0, 0, 1, 1, 2, 9, 10]);
});

test("each badge needs more than five grants of its own achievement", () => {
  const a = new AchievementsModule();
  const grants = (AchievementID: number, n: number, Name = "x") => Array(n).fill({ AchievementID, Achievements: { Name } });
  for (const [id, badge] of [[1, "party5"], [16, "arma5"], [18, "raid5"], [11, "refReg1"]] as const) {
    assert.deepEqual(a.getBadgeUnlocks(grants(id, 5)), []);
    assert.deepEqual(a.getBadgeUnlocks(grants(id, 6)), [badge]);
  }
  assert.deepEqual(a.getBadgeUnlocks(grants(99, 6, "Saturday Spark")), ["spark5"]);
  assert.deepEqual(a.getBadgeUnlocks([...grants(1, 3), ...grants(16, 3)]), []);
});

test("the daily login is earned once a day, only in its own voice channel", async () => {
  const w = raidWorld();
  const a = new AchievementsModule();
  w.client.achievementsModule.GiveAchievement = a.GiveAchievement.bind(a);
  w.db.add("Achievements", { ID: 13, Type: "VoiceLogin", Name: "Daily", Minimum: 1, XpIncrease: 10, points: 2 });
  w.members.get("m1").voice = { channel: {}, channelId: DISCORD_IDS.dailyLoginVoiceChannel };
  w.members.get("m2").voice = { channel: {}, channelId: "elsewhere" };
  await a.checkAchievements(w.members);
  await a.checkAchievements(w.members);
  assert.deepEqual(w.db.tables.Achievement_History.map((h) => [h.UserID, h.AchievementID]), [["m1", 13]]);
  assert.deepEqual([w.db.tables.Points[0].TotalPoints, w.db.tables.Members.find((m) => m.ID === "m1")!.XP], [2, 10]);
  mock.timers.setTime(NOW.getTime() + 24 * HOUR);
  await a.checkAchievements(w.members);
  assert.equal(w.db.tables.Achievement_History.length, 2);
});

test("an unknown achievement or member awards nothing", async () => {
  const w = raidWorld();
  const a = new AchievementsModule();
  w.db.add("Achievements", { ID: 5, Name: "Raider", XpIncrease: 10, points: 2 });
  await assert.rejects(a.GiveAchievement("m1", 99, "admin"), /no achievement/);
  await assert.rejects(a.GiveAchievement("nobody", 5, "admin"));
  assert.deepEqual([w.db.tables.Achievement_History.length, w.db.tables.Points.length], [0, 0]);
});
