import "./helpers/env";
import { ADMIN_ID, settle } from "./helpers/env";
import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { PermissionsBitField } from "discord.js";
import { Api, startApi, tokenFor } from "./helpers/api";
import { inHours, raidWorld } from "./helpers/raids";
import Rank from "../modules/profile";
const pelican = require("../modules/PelicanStatusMonitor");

let api: Api;
before(async () => void (api = await startApi()));
after(() => api.close());
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});
const admin = () => tokenFor(ADMIN_ID);
const m1 = () => tokenFor("m1");

/** One scheduling raid (7) and one open raid (8), a shop item and a referral. */
function world() {
  const w = raidWorld([
    { id: 7, status: 2, players: ["m1", "m2"], options: [{ id: 70, at: inHours(30), votes: ["m2"] }] },
    { id: 8, status: 1, players: ["m2"] },
  ]);
  w.db.add("Members", { ID: ADMIN_ID, DisplayName: "Boss" });
  w.db.add("Reward", { RewardID: 1, Title: "Game", Description: "Fun", Price: 100, imageurl: "https://img/1.png", visible: true });
  w.db.add("Refferals", { userid: "m2", refferer: "m1", CreatedTimestamp: inHours(-48), IsValid: inHours(-1) });
  w.db.onRaw(/./, () => []);
  return w;
}

// --- the database is down ---------------------------------------------------------

const ITEM = { title: "Key", description: "A key", price: 5, image: "https://img/2.png" };
const PLAYER_ID = "200000000000000001";

/** Who asks, the request, the query that fails, and what the caller is told. */
const FAILURES: [who: "admin" | "member", request: string, body: object | undefined, query: string, message: string][] = [
  ["admin", "GET /admin/stats", undefined, "members.count", "Failed to load stats"],
  ["admin", "GET /admin/shopItems", undefined, "reward.findMany", "Failed to load shop items"],
  ["admin", "POST /admin/shopItems", ITEM, "reward.create", "Failed to create shop item"],
  ["admin", "PUT /admin/shopItems/1", { price: 9 }, "reward.update", "Failed to update shop item"],
  ["admin", "POST /admin/shopItems/1/stock", { redemptionText: "KEY" }, "rewardItem.create", "Failed to add stock item"],
  ["admin", "DELETE /admin/shopItems/1", undefined, "reward.delete", "Failed to delete shop item"],
  ["admin", "GET /admin/referrals", undefined, "refferals.findMany", "Failed to load referrals"],
  ["admin", "POST /admin/referrals/m2/m1/validate", {}, "refferals.update", "Failed to validate referral"],
  ["admin", "POST /admin/referrals/m2/m1/reward-member", {}, "points.upsert", "Failed to give member reward"],
  ["admin", "GET /admin/members", undefined, "members.findMany", "Failed to load members"],
  ["admin", "GET /admin/raids", undefined, "raids.findMany", "Failed to load raids"],
  ["admin", "POST /admin/raids", { title: "New", minPlayers: 4 }, "raids.create", "Failed to create raid"],
  ["admin", "PUT /admin/raids/7", { title: "Renamed" }, "raids.update", "Failed to update raid"],
  ["admin", "POST /members/raids/7/close", {}, "raids.*", "Failed to close the raid"],
  ["member", "GET /members/raids", undefined, "raids.findMany", "Failed to load raids"],
  ["member", "POST /members/raids", { title: "New", minPlayers: 4 }, "raids.create", "Failed to create the raid"],
  ["member", "GET /members/raids/7/board", undefined, "raids.findUnique", "Failed to load the raid board"],
  ["member", "POST /members/raids/7/availability", { optionId: 70, available: true }, "raidSchedulingOption.findFirst", "Failed to save your availability"],
  ["member", "POST /members/raids/7/options", { time: inHours(50).toISOString() }, "raids.findUnique", "Failed to add that time"],
  ["member", "GET /members/raids/7/invites", undefined, "raids.*", "Failed to load the member list"],
  ["member", "POST /members/raids/7/invites", { memberIds: [PLAYER_ID] }, "raids.*", "Failed to send the invites"],
  ["member", "POST /members/raids/7/invites/decline", {}, "raidInvites.*", "Failed to decline the invite"],
  ["member", "POST /members/raids/8/join", {}, "raids.*", "Failed to join raid"],
  ["member", "GET /members/referrals", undefined, "refferals.findMany", "Failed to load referrals"],
  ["member", "GET /members/library", undefined, "rewardItem.findMany", "Failed to load library"],
  ["member", "GET /members/pointHistory", undefined, "pointHistory.findMany", "Failed to load point history"],
  ["member", "POST /members/redeemItem", { rewardId: 1 }, "rewardItem.findFirst", "Failed to process redemption"],
  ["member", "POST /members/setProfileImage", { profile: { StatusColor: "#fff" } }, "profile.upsert", "Failed to update profile image"],
  ["member", "POST /members/setBackground", { fileName: "jungle" }, "profile.upsert", "Failed to update background"],
  ["member", "POST /members/setBadge", { slot: 1, fileName: "raid5" }, "profile.upsert", "Failed to update badge"],
];

for (const [who, request, body, query, message] of FAILURES) {
  test(`${request} with the database down says so without details, and changes nothing`, async () => {
    const w = world();
    let failed = false;
    w.db.before(query, () => {
      failed = true;
      throw new Error("connect ECONNREFUSED mysql:3306");
    });
    const before = JSON.stringify(w.db.tables);
    const [method, path] = request.split(" ");
    const res = await api.request(method, path, who === "admin" ? admin() : m1(), body);
    assert.ok(failed, `${query} never ran`);
    assert.deepEqual([res.status, res.text], [500, message]);
    assert.equal(JSON.stringify(w.db.tables), before);
  });
}

test("a new shop item whose stock can't be saved isn't left behind", async () => {
  const w = world();
  w.db.before("rewardItem.createMany", () => { throw new Error("db down"); });
  assert.equal((await api.post("/admin/shopItems", admin(), { ...ITEM, stock: 3 })).status, 500);
  assert.deepEqual(w.db.tables.Reward.map((r) => r.Title), ["Game"]);
});

test("the member list handles both of its queries failing", async () => {
  const w = world();
  w.db.onRaw(/VoiceConnected/, () => { throw new Error("db down"); });
  w.db.before("members.findMany", () => { throw new Error("db down"); });
  const unhandled: unknown[] = [];
  const listeners = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (err) => unhandled.push(err));
  try {
    assert.equal((await api.get("/admin/members", admin())).status, 500);
    await settle();
  } finally {
    process.removeAllListeners("unhandledRejection");
    for (const listener of listeners) process.on("unhandledRejection", listener);
  }
  assert.deepEqual(unhandled, []);
});

test("levels and badges of someone the bot doesn't know are a 404", async () => {
  world();
  for (const path of ["/members/getLevel", "/members/getBadgeUnlocks"]) {
    const res = await api.get(path, tokenFor("nobody"));
    assert.deepEqual([res.status, res.text], [404, "Member not found"], path);
  }
});

test("saving a profile without any data is a 400", async () => {
  world();
  const res = await api.post("/members/setProfileImage", m1(), {});
  assert.deepEqual([res.status, res.text], [400, "No profile data"]);
});

test("joining a raid with a malformed id is a 404, not an error", async () => {
  world();
  assert.equal((await api.post("/members/raids/abc/join", m1())).status, 404);
});

test("the raid board refuses malformed ids where the docs say so", async () => {
  world();
  for (const [method, path, token] of [
    ["GET", "/members/raids/abc/invites", m1()],
    ["POST", "/members/raids/abc/invites/decline", m1()],
    ["POST", "/members/raids/abc/close", admin()],
  ]) {
    const res = await api.request(method, path, token, method === "GET" ? undefined : {});
    assert.deepEqual([res.status, res.text], [400, "Invalid raid ID"], path);
  }
});

// --- Discord is unreachable --------------------------------------------------------

test("GET /events is a 500 when the server itself can't be loaded", async () => {
  const w = world();
  w.client.events = null;
  w.client.guilds.fetch = async () => { throw new Error("gateway down"); };
  const res = await api.get("/events");
  assert.deepEqual([res.status, res.text], [500, "Failed to load events"]);
});

test("when Discord can't say what someone may do, they may not control servers", async () => {
  const w = world();
  w.members.get("m1").permissions = new PermissionsBitField(PermissionsBitField.All);
  mock.method(pelican, "getServerSnapshot", async () => [{ id: "abc" }]);
  const sent = mock.method(pelican, "powerServerById", async () => ({ ok: true, message: "sent" }));
  assert.equal((await api.get("/members/servers", m1())).json.canManage, true);

  w.client.guilds.fetch = async () => { throw new Error("gateway down"); };
  assert.deepEqual((await api.get("/members/servers", m1())).json, { canStart: false, canManage: false, servers: [{ id: "abc" }] });
  assert.equal((await api.post("/members/servers/abc/power", m1(), { signal: "stop" })).status, 403);
  assert.equal(sent.mock.callCount(), 0);
});

// --- the Activity ---------------------------------------------------------------------

function activityLogin(tokenReply: object = { access_token: "discord-token" }) {
  mock.method(axios, "post", async () => ({ data: tokenReply }));
  const profile = mock.method(axios, "get", async () => ({ data: { id: "m1", username: "Player1", avatar: "hash" } }));
  return { profile, exchange: () => api.post("/api/activity/token", null, { code: "x" }) };
}

test("an Activity login without an access token from Discord is a 502 and stops there", async () => {
  world();
  const { profile, exchange } = activityLogin({});
  const res = await exchange();
  assert.deepEqual([res.status, res.text], [502, "Discord did not return an access token"]);
  assert.equal(profile.mock.callCount(), 0);
});

test("nobody gets an Activity token while the bot can't see its own server", async () => {
  const w = world();
  const { exchange } = activityLogin();
  w.client.guilds.cache.clear();
  const res = await exchange();
  assert.equal(res.status, 403);
  assert.equal(res.json, undefined);
});

test("an Activity login works when it can't be recorded, and for a member the bot hasn't saved yet", async () => {
  const w = world();
  const { exchange } = activityLogin();
  w.db.before("login_History.create", () => { throw new Error("db down"); });
  assert.equal((await exchange()).status, 200);
  await settle();
  assert.equal(w.db.tables.Login_History.length, 0);

  w.db.tables.Members.splice(0);
  assert.equal((await exchange()).status, 200);
  await settle();
  assert.equal(w.db.tables.Login_History.length, 1);
});

test("a reward image that can't be fetched is a 404; a failing database a 500", async () => {
  const w = world();
  const get = mock.method(axios, "get", async () => { throw new Error("timeout"); });
  assert.equal((await api.get("/api/activity/images/reward/1")).status, 404);
  assert.equal(get.mock.callCount(), 1);
  w.db.tables.Reward[0].imageurl = "not a link";
  assert.equal((await api.get("/api/activity/images/reward/1")).status, 404);
  assert.equal(get.mock.callCount(), 1, "nothing was fetched");
  w.db.before("reward.findUnique", () => { throw new Error("db down"); });
  assert.equal((await api.get("/api/activity/images/reward/1")).status, 500);
});

test("a missing Activity script is a 404, never the page itself", async () => {
  world();
  const res = await api.get("/activity/assets/gone.js");
  assert.equal(res.status, 404);
});

// --- the profile card preview ---------------------------------------------------------

test("the profile preview draws the chosen colors and images, and ignores anything not allowed", async () => {
  world();
  const setAvatar = Rank.prototype.setAvatar;
  mock.method(Rank.prototype, "setAvatar", function (this: Rank) {
    return setAvatar.call(this, "assets/badges/raid5.png");
  });
  const card = async (query = "") => {
    const res = await api.get(`/profileTester${query}`, admin());
    assert.deepEqual([res.status, res.headers.get("content-type")], [200, "image/png"], query);
    return res.text;
  };
  const plain = await card();
  assert.equal(plain.slice(1, 4), "PNG");
  for (const allowed of ["statusColor=%2300ff00", "backgroundColor=%23fff", "backgroundImage=jungle", "achievement1=party5"]) {
    assert.notEqual(await card(`?${allowed}`), plain, allowed);
  }
  for (const refused of ["statusColor=green", "backgroundColor=%23ggg", "backgroundImage=..%2F..%2Fsecret", "achievement1=..%2Fjungle", "achievement1=a&achievement1=b"]) {
    assert.equal(await card(`?${refused}`), plain, refused);
  }
});
