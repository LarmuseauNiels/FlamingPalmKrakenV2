import "./helpers/env";
import { ADMIN_ID, JWT_SECRET, settle, withEnv } from "./helpers/env";
import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import axios from "axios";
import jwt from "jsonwebtoken";
import { Collection, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { Api, startApi, tokenFor } from "./helpers/api";
import { componentsOf } from "./helpers/discord";
import { HOUR, NOW, inHours, raidWorld } from "./helpers/raids";
import { AchievementsModule } from "../modules/AchievementsModule";
import { VALID_BACKGROUNDS, VALID_BADGES } from "../modules/profile";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pelican = require("../modules/PelicanStatusMonitor");

let api: Api;
before(async () => void (api = await startApi()));
after(() => api.close());
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const DAY = 24 * HOUR;
const m1 = () => tokenFor("m1");

// --- signing in ------------------------------------------------------------

test("member routes answer 401 without a token, or with an invalid, expired or 30-day-old one", async () => {
  raidWorld();
  const bad = {
    none: null,
    garbage: "not-a-token",
    "wrong secret": jwt.sign({ id: "m1" }, "someone-else"),
    expired: tokenFor("m1", { expiresIn: -1 }),
    "issued 31 days ago without expiry": jwt.sign({ id: "m1", iat: Math.floor((NOW.getTime() - 31 * DAY) / 1000) }, JWT_SECRET),
    unsigned: jwt.sign({ id: "m1" }, "", { algorithm: "none" }),
  };
  for (const [what, token] of Object.entries(bad)) {
    for (const path of ["/members/me", "/members/points", "/members/raids", "/members/dashboard", "/members/library", "/members/servers"]) {
      assert.equal((await api.get(path, token)).status, 401, `${path} with ${what}`);
    }
    assert.equal((await api.post("/members/redeemItem", token, { rewardId: 1 })).status, 401);
  }
  const old = jwt.sign({ id: "m1", username: "x", iat: Math.floor((NOW.getTime() - 29 * DAY) / 1000) }, JWT_SECRET);
  assert.equal((await api.get("/members/me", old)).status, 200);
});

test("POST /members/profile returns the token's identity with a live isAdmin", async () => {
  raidWorld();
  const { json } = await api.post("/members/profile", tokenFor("m1", { expiresIn: "1h" }, { isAdmin: true, avatar: "abc" }));
  assert.deepEqual([json.id, json.username, json.avatar, json.isAdmin], ["m1", "userm1", "abc", false]);
  assert.ok(json.iat && json.exp);
});

test("an unexpected failure is a plain 500, not a hanging request or a stack trace", async () => {
  const w = raidWorld();
  w.db.before("points.findUnique", () => { throw new Error("secret database detail"); });
  const res = await api.get("/members/points", m1());
  assert.deepEqual([res.status, res.text], [500, "Something broke!"]);
});

// --- points, dashboard, library ----------------------------------------------

test("points: the balance, and 0 without an account or when blocked", async () => {
  const w = raidWorld();
  w.db.add("Points", { userid: "m1", TotalPoints: 120 }, { userid: "m2", TotalPoints: 50, Blocked: true });
  assert.deepEqual([(await api.get("/members/points", m1())).json, (await api.get("/members/points", tokenFor("m2"))).json], [120, 0]);
  assert.equal((await api.get("/members/points", tokenFor("m3"))).json, 0);
});

test("point history is your own, newest first", async () => {
  const w = raidWorld();
  w.db.add("PointHistory",
    { userid: "m1", points: 5, comment: "old", TimeStamp: inHours(-2) },
    { userid: "m1", points: -3, comment: "new", TimeStamp: inHours(-1) },
    { userid: "m2", points: 9, comment: "other" });
  assert.deepEqual((await api.get("/members/pointHistory", m1())).json, [
    { points: -3, timestamp: inHours(-1).toISOString(), comment: "new" },
    { points: 5, timestamp: inHours(-2).toISOString(), comment: "old" },
  ]);
});

test("the dashboard combines points, open raids and the last five point changes", async () => {
  const w = raidWorld([{ id: 1, title: "Open", players: ["m1", "m2"] }, { id: 2, title: "Busy", status: 2, players: ["m1"] }]);
  w.db.add("Points", { userid: "m1", TotalPoints: 120 });
  for (let i = 0; i < 7; i++) w.db.add("PointHistory", { userid: "m1", points: i, comment: "c", TimeStamp: inHours(i) });
  const { json } = await api.get("/members/dashboard", m1());
  assert.equal(json.dashboardPoints, 120);
  assert.deepEqual(json.raids, [{ ID: 1, Title: "Open", MinPlayers: 4, CreationTime: NOW.toISOString(), Status: 1, Attending: 2 }]);
  assert.deepEqual(json.pointHistory.map((h: any) => h.points), [6, 5, 4, 3, 2]);
  assert.deepEqual((await api.get("/members/dashboard", tokenFor("m5"))).json.dashboardPoints, 0);
});

test("the dashboard shows the five most recent raids", async () => {
  const w = raidWorld(Array.from({ length: 7 }, (_, i) => ({ id: i + 1, players: ["m1"] })));
  for (const raid of w.db.tables.Raids) raid.CreationTime = inHours(raid.ID);
  const { json } = await api.get("/members/dashboard", m1());
  assert.deepEqual(json.raids.map((r: any) => r.ID).sort(), [3, 4, 5, 6, 7]);
});

test("the library holds only what you redeemed", async () => {
  const w = raidWorld();
  w.db.add("Reward", { RewardID: 1, Title: "Game", Description: "d", Price: 1, imageurl: "i" });
  w.db.add("RewardItem",
    { RewardItemID: 7, RewardID: 1, RedemptionText: "KEY-A", RedeemedBy: "m1", RedemptionTimeStamp: NOW },
    { RewardItemID: 8, RewardID: 1, RedemptionText: "KEY-B", RedeemedBy: "m2" },
    { RewardItemID: 9, RewardID: 1, RedemptionText: "KEY-C" });
  assert.deepEqual((await api.get("/members/library", m1())).json, [
    { game: "Game", orderId: 7, redemptionText: "KEY-A", timestamp: NOW.toISOString() },
  ]);
});

test("referrals list who you brought in, newest first, with reward dates", async () => {
  const w = raidWorld();
  w.db.add("Refferals",
    { userid: "m2", refferer: "m1", CreatedTimestamp: inHours(-9), IsValid: inHours(-8) },
    { userid: "m3", refferer: "m1", CreatedTimestamp: inHours(-1) },
    { userid: "m1", refferer: "m4" });
  const { json } = await api.get("/members/referrals", m1());
  assert.deepEqual(json.map((r: any) => r.userId), ["m3", "m2"]);
  assert.deepEqual(json[1], {
    userId: "m2", displayName: "Player2", avatar: null, createdTimestamp: inHours(-9).toISOString(),
    isValid: inHours(-8).toISOString(), regularRewarded: null, memberRewarded: null,
  });
});

// --- shop ------------------------------------------------------------------

function shop(balance: number, extra = {}) {
  const w = raidWorld();
  w.db.add("Reward",
    { RewardID: 1, Title: "Game", Description: "d", Price: 40, imageurl: "https://img/1.png", ...extra },
    { RewardID: 2, Title: "Hidden", Description: "d", Price: 1, imageurl: "i", visible: false });
  w.db.add("RewardItem", { RewardItemID: 11, RewardID: 1, RedemptionText: "KEY-1" }, { RewardItemID: 12, RewardID: 1, RedemptionText: "KEY-2" });
  w.db.add("RewardItem", { RewardItemID: 21, RewardID: 2, RedemptionText: "SECRET" });
  w.db.add("Points", { userid: "m1", TotalPoints: balance });
  return w;
}

test("the shop lists only visible items", async () => {
  shop(0, { nonSalePrice: 60 });
  assert.deepEqual((await api.get("/members/shopItems", m1())).json, [
    { id: 1, title: "Game", description: "d", price: 40, image: "https://img/1.png", stock: 2, nonSalePrice: 60 },
  ]);
});

test("redeeming returns the key as documented, and the next one gets the next key", async () => {
  const w = shop(100);
  const { json } = await api.post("/members/redeemItem", m1(), { rewardId: 1 });
  assert.deepEqual(Object.keys(json).sort(), ["CreationTimeStamp", "RedeemedBy", "RedemptionText", "RedemptionTimeStamp", "RewardID", "RewardItemID"]);
  assert.deepEqual([json.RedemptionText, json.RedeemedBy, json.RedemptionTimeStamp], ["KEY-1", "m1", NOW.toISOString()]);
  assert.equal((await api.post("/members/redeemItem", m1(), { rewardId: 1 })).json.RedemptionText, "KEY-2");
  assert.deepEqual([w.db.tables.Points[0].TotalPoints, w.db.tables.Points[0].lastComment], [20, "Redeemed Game"]);
});

test("refused redemptions say why and cost nothing", async () => {
  const w = shop(100);
  w.db.add("Points", { userid: "m2", TotalPoints: 100, Blocked: true });
  const redeem = async (who: string, body: unknown) => {
    const { status, text } = await api.post("/members/redeemItem", tokenFor(who), body);
    return `${status} ${text}`;
  };
  for (const body of [{}, { rewardId: "abc" }, { rewardId: 0 }, { rewardId: -1 }, { rewardId: 1.5 }]) {
    assert.equal(await redeem("m1", body), "400 No rewardId");
  }
  assert.equal(await redeem("m1", { rewardId: 99 }), "400 No items left");
  assert.equal(await redeem("m3", { rewardId: 1 }), "400 No points account found");
  assert.equal(await redeem("m2", { rewardId: 1 }), "400 You are blocked from redeeming items");
  w.db.tables.Points[0].TotalPoints = 39;
  assert.equal(await redeem("m1", { rewardId: 1 }), "400 Not enough points");
  assert.ok(w.db.tables.RewardItem.every((i) => i.RedeemedBy === ""));
  assert.deepEqual(w.db.tables.Points.map((p) => p.TotalPoints), [39, 100]);
});

test("an exact balance is enough", async () => {
  const w = shop(40);
  assert.equal((await api.post("/members/redeemItem", m1(), { rewardId: 1 })).status, 200);
  assert.equal(w.db.tables.Points[0].TotalPoints, 0);
});

test("a hidden item can't be redeemed", async () => {
  const w = shop(100);
  const res = await api.post("/members/redeemItem", m1(), { rewardId: 2 });
  assert.equal(res.status, 400);
  assert.equal(w.db.tables.Points[0].TotalPoints, 100);
});

// --- raid board --------------------------------------------------------------

test("joining over the API: 200, then 409, and 404 when it isn't open to you", async () => {
  const w = raidWorld([{ players: ["m2"] }, { id: 8, status: 2, players: ["m2"] }]);
  const join = (id: string) => api.post(`/members/raids/${id}/join`, m1());
  const first = await join("7");
  assert.deepEqual([first.status, first.text], [200, "Joined raid successfully"]);
  assert.equal((await join("7")).status, 409);
  for (const id of ["8", "99", "abc"]) assert.equal((await join(id)).status, 404, id);
  assert.deepEqual(w.players(), ["m2", "m1"]);
});

test("the raid list shows open and scheduling raids, and who invited you", async () => {
  const w = raidWorld([
    { id: 1, players: ["m1", "m2"] }, { id: 2, status: 2, players: ["m2"] }, { id: 3, status: 3, players: ["m1"] }, { id: 4, status: 4, players: ["m1"] },
  ]);
  w.raid(2)!.CreationTime = inHours(1);
  w.db.add("RaidInvites", { RaidId: 2, MemberId: "m1", InvitedBy: "m2" });
  const { json } = await api.get("/members/raids", m1());
  assert.deepEqual(json, [
    { id: 2, title: "Deep Dungeon", minPlayers: 4, status: 2, attendeeCount: 1, attending: false, invitedBy: "Player2", canClose: false },
    { id: 1, title: "Deep Dungeon", minPlayers: 4, status: 1, attendeeCount: 2, attending: true, invitedBy: null, canClose: false },
  ]);
  assert.equal((await api.get("/members/raids", tokenFor(ADMIN_ID))).json[0].canClose, true);
});

test("creating a raid over the API signs you up; bad input is a 400", async () => {
  const w = raidWorld();
  const res = await api.post("/members/raids", m1(), { title: "  Mars  ", minPlayers: 3 });
  assert.equal(res.status, 201);
  assert.deepEqual([w.raid(res.json.id)!.Title, w.raid(res.json.id)!.MinPlayers, w.players(res.json.id)], ["Mars", 3, ["m1"]]);
  for (const body of [{}, { title: " ", minPlayers: 3 }, { title: "x".repeat(101), minPlayers: 3 }, { title: "x", minPlayers: 0 }, { title: "x", minPlayers: 51 }, { title: "x", minPlayers: 2.5 }]) {
    assert.equal((await api.post("/members/raids", m1(), body)).status, 400, JSON.stringify(body));
  }
  assert.equal(w.db.tables.Raids.length, 1);
});

test("the board matches the documented shape and ignores votes of people who left", async () => {
  raidWorld([{ status: 2, players: ["m1", "m2"], options: [{ id: 2, at: inHours(9) }, { id: 1, at: inHours(5), votes: ["m1", "m3"] }] }]);
  const { json } = await api.get("/members/raids/7/board", m1());
  assert.deepEqual(json, {
    id: 7, title: "Deep Dungeon", minPlayers: 4, status: 2, maxOptions: 25, canClose: false, attending: true, invitedBy: null,
    attendees: [{ id: "m1", name: "Player1", avatar: null, canRemind: false }, { id: "m2", name: "Player2", avatar: null, canRemind: true }],
    options: [
      { id: 1, time: inHours(5).toISOString(), selected: false, voters: ["m1"] },
      { id: 2, time: inHours(9).toISOString(), selected: false, voters: [] },
    ],
  });
  assert.equal((await api.get("/members/raids/99/board", m1())).status, 404);
});

test("reminding players to vote: 200 with a summary, 409 with the reason, 400 for a bad id", async () => {
  const w = raidWorld([{ status: 2, players: ["m1", "m2"] }]);
  const remind = (id: string, who = "m1") => api.post(`/members/raids/${id}/vote-reminders`, tokenFor(who));
  assert.equal((await remind("x")).status, 400);
  assert.equal((await remind("7", "m3")).status, 409);
  assert.deepEqual((await remind("7")).json, { sent: ["m2"], message: "Asked 1 player to vote." });
  assert.equal(w.dmsTo("m2").length, 1);
  assert.equal((await remind("7")).status, 409);
  const { json } = await api.get("/members/raids/7/board", m1());
  assert.equal(json.attendees[1].canRemind, false, "just reminded");
});

test("voting on the board saves, can book the raid, and follows the documented errors", async () => {
  const w = raidWorld([
    { status: 2, min: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(5), votes: ["m2"] }] },
    { id: 8, status: 1, players: ["m1"], options: [{ id: 2, at: inHours(5) }] },
  ]);
  const vote = async (raid: number, body: unknown, who = "m1") => (await api.post(`/members/raids/${raid}/availability`, tokenFor(who), body)).status;
  assert.equal(await vote(7, { optionId: "x", available: true }), 400);
  assert.equal(await vote(7, { optionId: 1 }), 400);
  assert.equal(await vote(7, { optionId: 1, available: true }, "m3"), 403);
  assert.equal(await vote(99, { optionId: 1, available: true }), 404);
  assert.equal(await vote(7, { optionId: 2, available: true }), 404, "an option of another raid");
  assert.equal(await vote(8, { optionId: 2, available: true }), 409);
  assert.deepEqual([w.votes(1), w.votes(2), w.raid()!.Status], [["m2"], [], 2]);
  assert.equal(await vote(7, { optionId: 1, available: true }), 204);
  assert.equal(w.raid()!.Status, 3);
});

test("suggesting a time on the board drops seconds and follows the documented errors", async () => {
  const w = raidWorld([{ status: 2, players: ["m1"] }, { id: 8, players: ["m1"] }]);
  const suggest = (raid: number, time: unknown, who = "m1") => api.post(`/members/raids/${raid}/options`, tokenFor(who), { time });
  const ok = await suggest(7, "2026-06-11T18:30:45.500Z");
  assert.equal(ok.status, 201);
  assert.deepEqual(w.options()[0].Timestamp, new Date("2026-06-11T18:30:00Z"));
  assert.equal(ok.json.id, w.options()[0].ID);
  assert.equal((await suggest(7, "soon")).status, 400);
  assert.equal((await suggest(7, 123)).status, 400);
  const past = await suggest(7, "2026-06-09T18:30:00Z");
  assert.deepEqual([past.status, past.text], [400, "That time is in the past."]);
  assert.equal((await suggest(7, "2026-06-12T18:30:00Z", "m2")).status, 403);
  assert.equal((await suggest(8, "2026-06-12T18:30:00Z")).status, 409);
  assert.equal((await suggest(99, "2026-06-12T18:30:00Z")).status, 404);
});

test("inviting from the board: candidates, sending, declining and their errors", async () => {
  const me = "200000000000000001", friend = "200000000000000002", bot = "200000000000000003";
  const w = raidWorld([], { [me]: { name: "Me" }, [friend]: { name: "Ava" }, [bot]: { name: "Bot", bot: true } });
  w.db.add("Raids", { ID: 7, Title: "Dungeon", Creator: me });
  w.db.add("RaidAttendees", { RaidId: 7, MemberId: me });
  const list = await api.get("/members/raids/7/invites", tokenFor(me));
  assert.deepEqual([list.json.maxPerSend, list.json.remaining], [10, 25]);
  assert.ok(!list.json.members.some((m: any) => [me, bot].includes(m.id)));
  assert.deepEqual(list.json.members.find((m: any) => m.id === friend), { id: friend, name: "Ava", avatar: null, raidsTogether: 0, invited: false });
  assert.equal((await api.get("/members/raids/7/invites", tokenFor(friend))).status, 409);

  const send = (memberIds: unknown, who = me) => api.post("/members/raids/7/invites", tokenFor(who), { memberIds });
  for (const bad of [undefined, [], ["abc"], Array(11).fill(friend), "x"]) assert.equal((await send(bad)).status, 400);
  const sent = await send([friend, bot]);
  assert.deepEqual(sent.json, { sent: [friend], message: "Invited Ava. Bots can't raid: Bot." });
  assert.equal(componentsOf(w.rawDmsTo(friend)[0]).length, 2);
  assert.equal((await send([friend], friend)).status, 409);

  const decline = (who: string) => api.post("/members/raids/7/invites/decline", tokenFor(who));
  assert.equal((await decline(friend)).status, 204);
  assert.equal((await decline(bot)).status, 404);
  w.db.add("RaidInvites", { RaidId: 7, MemberId: me, InvitedBy: friend });
  assert.equal((await decline(me)).status, 409);
});

test("closing a raid is for admins: 204, 409 once closed, 404 unknown", async () => {
  const w = raidWorld([{ players: ["m1"] }]);
  assert.equal((await api.post("/members/raids/7/close", m1())).status, 403);
  assert.equal(w.raid()!.Status, 1);
  const admin = tokenFor(ADMIN_ID);
  assert.equal((await api.post("/members/raids/7/close", admin)).status, 204);
  assert.equal(w.raid()!.Status, 4);
  assert.equal((await api.post("/members/raids/7/close", admin)).status, 409);
  assert.equal((await api.post("/members/raids/99/close", admin)).status, 404);
  assert.equal((await api.post("/members/raids/x/close", admin)).status, 400);
});

// --- game servers --------------------------------------------------------------

test("game servers: 503 when not set up, 502 when the panel is down, else servers and your rights", async (t) => {
  const w = raidWorld();
  assert.equal((await api.get("/members/servers", m1())).status, 503);
  t.mock.method(pelican, "getServerSnapshot", async () => { throw new Error("down"); });
  assert.equal((await api.get("/members/servers", m1())).status, 502);
  t.mock.method(pelican, "getServerSnapshot", async () => [{ id: "abc" }]);
  assert.deepEqual((await api.get("/members/servers", m1())).json, { canStart: false, canManage: false, servers: [{ id: "abc" }] });
  await withEnv({ PELICAN_START_ROLE_ID: "starter", PELICAN_MANAGE_ROLE_ID: "manager" }, async () => {
    const rights = async (roles: string[], permissions: bigint[] = []) => {
      const member = w.members.get("m1");
      member.roles.cache = new Collection(roles.map((r) => [r, {}]));
      member.permissions = new PermissionsBitField(permissions);
      const { json } = await api.get("/members/servers", m1());
      return [json.canStart, json.canManage];
    };
    assert.deepEqual(await rights(["starter"]), [true, false]);
    assert.deepEqual(await rights(["manager"]), [true, true]);
    assert.deepEqual(await rights([], [PermissionFlagsBits.ManageMessages]), [true, true]);
    w.members.delete("m1");
    assert.deepEqual((await api.get("/members/servers", m1())).json.canStart, false, "someone who left the server");
  });
});

test("server power needs the matching right, and refusals come through", async (t) => {
  const w = raidWorld();
  const sent: string[] = [];
  let answer: any = { ok: true, message: "Valheim is starting." };
  t.mock.method(pelican, "powerServerById", async (id: string, signal: string) => {
    sent.push(`${signal} ${id}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const power = (signal: string) => api.post("/members/servers/abc/power", m1(), { signal });
  await withEnv({ PELICAN_START_ROLE_ID: "starter" }, async () => {
    assert.equal((await power("start")).status, 403);
    w.members.get("m1").roles.cache.set("starter", {});
    assert.equal((await power("kill")).status, 400);
    assert.equal((await power("stop")).status, 403);
    assert.equal((await power("restart")).status, 403);
    assert.deepEqual(sent, []);
    assert.deepEqual((await power("start")).json, { message: "Valheim is starting." });
    answer = { ok: false, message: "already running" };
    assert.deepEqual([(await power("start")).status, (await power("start")).text], [409, "already running"]);
    answer = new Error("timeout");
    assert.equal((await power("start")).status, 502);
  });
  assert.equal(sent[0], "start abc");
});

// --- profile -------------------------------------------------------------------

test("profile settings are saved per member; clearing a badge empties its slot", async () => {
  const w = raidWorld();
  assert.equal((await api.post("/members/setBackground", m1(), { fileName: "jungle" })).text, "true");
  assert.equal((await api.post("/members/setBadge", m1(), { slot: 3, fileName: "party5" })).text, "true");
  await api.post("/members/setBadge", m1(), { slot: 1, fileName: "raid5" });
  await api.post("/members/setBadge", m1(), { slot: 3, fileName: "" });
  const [profile] = w.db.tables.Profile;
  assert.deepEqual([profile.userid, profile.BackgroundImage, profile.Achievement1, profile.Achievement3], ["m1", "jungle", "raid5", null]);
  const res = await api.post("/members/setProfileImage", m1(), { profile: { StatusColor: "#FF0000", Achievement2: "tank" } });
  assert.deepEqual([res.status, res.text], [200, "ok"]);
  assert.deepEqual([w.db.tables.Profile[0].StatusColor, w.db.tables.Profile[0].BackgroundImage, w.db.tables.Profile[0].Achievement2], ["#FF0000", "jungle", "tank"]);
  assert.equal((await api.post("/members/setProfileImage", m1(), {})).status, 400);
});

test("level and unlocked badges come from XP and more than five grants", async () => {
  const w = raidWorld();
  w.client.achievementsModule = new AchievementsModule();
  w.db.tables.Members.find((m) => m.ID === "m1")!.XP = 2500;
  w.db.add("Achievements", { ID: 1, Name: "Party Night" }, { ID: 16, Name: "Arma" }, { ID: 40, Name: "Saturday Spark" });
  const grant = (AchievementID: number, times: number) => {
    for (let i = 0; i < times; i++) w.db.add("Achievement_History", { AchievementID, UserID: "m1" });
  };
  grant(1, 6);
  grant(16, 5);
  grant(40, 6);
  assert.equal((await api.get("/members/getLevel", m1())).json, 10);
  assert.deepEqual((await api.get("/members/getBadgeUnlocks", m1())).json, ["party5", "spark5"]);
  assert.equal((await api.get("/members/getLevel", tokenFor("nobody"))).status, 404);
  assert.equal((await api.get("/members/getBadgeUnlocks", tokenFor("nobody"))).status, 404);
});

const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function profileWorld() {
  const w = raidWorld();
  w.client.achievementsModule = new AchievementsModule();
  const user = w.client.users.cache.get("m1");
  user.avatarURL = () => null;
  user.displayAvatarURL = () => PIXEL;
  return w;
}

test("the profile card is a PNG, also with a background and badges", async () => {
  const w = profileWorld();
  w.db.add("Profile", { userid: "m1", BackgroundImage: "jungle", Achievement1: "party5", ProgressBarColor: "#00FF00" });
  const res = await api.get("/members/profileImage", m1());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.text.slice(1, 4), "PNG");
  assert.equal((await api.get("/members/profileImage", tokenFor("nobody"))).status, 500);
});

test("an unknown background or badge name doesn't break the profile card", async () => {
  profileWorld();
  await api.post("/members/setBackground", m1(), { fileName: "no-such-background" });
  assert.equal((await api.get("/members/profileImage", m1())).status, 200);
});

test("only images that exist can be saved; none or a missing field is fine", async () => {
  const w = raidWorld();
  const set = async (path: string, body: unknown) => {
    const { status, text } = await api.post(`/members/${path}`, m1(), body);
    return `${status} ${text}`;
  };
  for (const fileName of ["no-such", "../badges/tank", "Jungle", "badges/tank", 5, ["tank"]]) {
    assert.equal(await set("setBackground", { fileName }), "400 Unknown background");
    assert.equal(await set("setBadge", { slot: 1, fileName }), "400 Unknown badge");
    assert.equal(await set("setProfileImage", { profile: { BackgroundImage: fileName } }), "400 Unknown background");
    assert.equal(await set("setProfileImage", { profile: { Achievement5: fileName } }), "400 Unknown badge");
  }
  assert.equal(w.db.tables.Profile.length, 0);

  assert.equal(await set("setBackground", { fileName: "tropical_islands" }), "200 true");
  assert.equal(await set("setBadge", { slot: 1, fileName: "island" }), "200 true");
  assert.equal(await set("setProfileImage", { profile: { Achievement1: null, Achievement2: "" } }), "200 ok");
  assert.deepEqual([w.db.tables.Profile[0].BackgroundImage, w.db.tables.Profile[0].Achievement1], ["tropical_islands", null]);
  assert.equal(await set("setBackground", { fileName: null }), "200 true");
  assert.equal(w.db.tables.Profile[0].BackgroundImage, null);
});

test("the allowed badges and backgrounds are exactly the image files", () => {
  const images = (folder: string) => readdirSync(folder).filter((f) => f.endsWith(".png")).map((f) => f.slice(0, -4)).sort();
  assert.deepEqual([...VALID_BADGES].sort(), images("assets/badges"));
  assert.deepEqual([...VALID_BACKGROUNDS].sort(), images("assets"));
});

test("a profile saved with names that have no image keeps its other images and can still be changed", async () => {
  const w = profileWorld();
  const profile = w.db.add("Profile", { userid: "m1", BackgroundImage: "gone", Achievement1: "gone", Achievement2: "party5", Achievement3: "" });
  const card = async () => {
    const res = await api.get("/members/profileImage", m1());
    assert.equal(res.status, 200);
    return res.text;
  };
  const withOldNames = await card();
  Object.assign(profile, { BackgroundImage: null, Achievement1: null, Achievement3: null });
  assert.equal(withOldNames, await card());
  Object.assign(profile, { Achievement2: null });
  assert.notEqual(withOldNames, await card());
  Object.assign(profile, { BackgroundImage: "gone" });
  assert.equal((await api.post("/members/setBadge", m1(), { slot: 1, fileName: "raid5" })).status, 200);
});

test("a profile saved with empty colors gets the default ones", async () => {
  const w = profileWorld();
  const profile = w.db.add("Profile", { userid: "m1", StatusColor: null, ProgressBarColor: null });
  const card = async () => (await api.get("/members/profileImage", m1())).text;
  const defaults = await card();
  Object.assign(profile, { StatusColor: "", ProgressBarColor: "" });
  assert.equal(await card(), defaults);
});

test("GET /profileTester is for admins outside production", async () => {
  raidWorld();
  assert.equal((await api.get("/profileTester")).status, 401);
  assert.equal((await api.get("/profileTester", m1())).status, 403);
  await withEnv({ NODE_ENV: "production" }, async () => {
    assert.equal((await api.get("/profileTester", tokenFor(ADMIN_ID))).status, 404);
  });
});

// --- Activity and public routes ---------------------------------------------------

test("the Activity config gives the client ID without a token", async () => {
  raidWorld();
  assert.deepEqual((await api.get("/api/activity/config")).json, { clientId: process.env.CLIENT_ID });
});

test("an Activity code becomes a 7-day token for server members only", async (t) => {
  const w = raidWorld([], { out: { outside: true } });
  let who: any = { id: "m1", username: "Player1", avatar: "hash" };
  let refusal: number | null = null;
  t.mock.method(axios, "post", async (url: string, body: string) => {
    assert.equal(url, "https://discord.com/api/oauth2/token");
    assert.match(body, /grant_type=authorization_code&code=the-code/);
    if (refusal) throw Object.assign(new Error("bad"), { response: { status: refusal } });
    return { data: { access_token: "discord-token" } };
  });
  t.mock.method(axios, "get", async () => ({ data: who }));
  const exchange = (body: unknown = { code: "the-code" }) => api.post("/api/activity/token", null, body);

  const res = await exchange();
  assert.equal(res.status, 200);
  assert.equal(res.json.access_token, "discord-token");
  const claims = jwt.verify(res.json.token, JWT_SECRET) as jwt.JwtPayload;
  assert.deepEqual([claims.id, claims.isAdmin, claims.exp! - claims.iat!], ["m1", false, 7 * 24 * 3600]);
  assert.equal((await api.get("/members/me", res.json.token)).json.id, "m1");
  await settle();
  assert.equal(w.db.tables.Login_History[0].UserID, "m1");
  assert.equal(w.db.tables.Members.find((m) => m.ID === "m1")!.avatar, "hash");

  assert.equal((await exchange({})).status, 400);
  who = { id: "out", username: "Out" };
  assert.equal((await exchange()).status, 403);
  who = {};
  assert.equal((await exchange()).status, 502);
  refusal = 400;
  assert.equal((await exchange()).status, 401);
  refusal = 503;
  assert.equal((await exchange()).status, 500);
});

test("reward images are relayed only for visible rewards and only when they are safe images", async (t) => {
  const w = shop(0);
  let type = "image/png";
  t.mock.method(axios, "get", async (url: string) => {
    assert.equal(url, "https://img/1.png");
    return { data: Buffer.from("bytes"), headers: { "content-type": type } };
  });
  const ok = await api.get("/api/activity/images/reward/1");
  assert.deepEqual([ok.status, ok.text, ok.headers.get("content-type")], [200, "bytes", "image/png"]);
  for (type of ["text/html", "image/svg+xml"]) assert.equal((await api.get("/api/activity/images/reward/1")).status, 404, type);
  type = "image/png";
  assert.equal((await api.get("/api/activity/images/reward/2")).status, 404, "hidden");
  assert.equal((await api.get("/api/activity/images/reward/99")).status, 404);
  assert.equal((await api.get("/api/activity/images/reward/abc")).status, 400);
  w.db.tables.Reward[0].imageurl = "file:///etc/passwd";
  assert.equal((await api.get("/api/activity/images/reward/1")).status, 404);
});

test("avatar images only ever come from Discord's CDN", async (t) => {
  raidWorld();
  const urls: string[] = [];
  t.mock.method(axios, "get", async (url: string) => {
    urls.push(url);
    return { data: Buffer.from("x"), headers: { "content-type": "image/png" } };
  });
  const hash = "a_" + "0".repeat(32);
  assert.equal((await api.get(`/api/activity/images/avatar/200000000000000001/${hash}`)).status, 200);
  assert.equal((await api.get("/api/activity/images/avatar/200000000000000001/..%2F..%2Fsecret")).status, 400);
  assert.equal((await api.get(`/api/activity/images/avatar/abc/${hash}`)).status, 400);
  assert.deepEqual(urls, [`https://cdn.discordapp.com/avatars/200000000000000001/${hash}.png?size=64`]);
});

test("GET /events answers from the cache, or asks Discord when there is none", async () => {
  const w = raidWorld();
  w.client.events = new Collection([["1", { id: "1", name: "Spark" }]]);
  assert.match((await api.get("/events")).text, /Spark/);
  w.client.events = undefined;
  w.guild.scheduledEvents.fetch = async () => [{ name: "Live" }];
  assert.deepEqual((await api.get("/events")).json, [{ name: "Live" }]);
  w.guild.scheduledEvents.fetch = async () => { throw new Error("down"); };
  assert.equal((await api.get("/events")).status, 500);
});
