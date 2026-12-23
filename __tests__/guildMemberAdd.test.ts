import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import GuildMemberAdd, { findUsedInviteCode } from "../events/guildMemberAdd";

const inviter = { id: "inviter-1", username: "Inviter", avatar: null };

function invites(uses: Record<string, number>) {
  return new Collection<string, any>(Object.entries(uses).map(([code, n]) => [code, { code, uses: n, inviter }]));
}

const uses = (counts: Record<string, number>) => new Map(Object.entries(counts));

test("the used invite is the one with more uses, or the one that disappeared", () => {
  assert.equal(findUsedInviteCode(uses({ a: 1, b: 4 }), uses({ a: 2, b: 4 })), "a");
  assert.equal(findUsedInviteCode(uses({ a: 1 }), uses({ a: 1, fresh: 1 })), "fresh");
  assert.equal(findUsedInviteCode(uses({ a: 1, once: 0 }), uses({ a: 1 })), "once");
});

test("no invite is picked when it is ambiguous, unchanged or without a baseline", () => {
  assert.equal(findUsedInviteCode(uses({ a: 1, b: 4 }), uses({ a: 2, b: 5 })), undefined);
  assert.equal(findUsedInviteCode(uses({ a: 1 }), uses({ a: 1 })), undefined);
  assert.equal(findUsedInviteCode(undefined, uses({ a: 7 })), undefined);
});

let saved: string[];
let referrals: any[];
let rewarded: string[];
let joinLogs: any[];

beforeEach(() => {
  saved = [];
  referrals = [];
  rewarded = [];
  joinLogs = [];
  (global as any).client = {
    invites: new Collection(),
    logChannel: { send: async (message: any) => void joinLogs.push(message) },
    achievementsModule: { GiveAchievement: async (id: string) => void rewarded.push(id) },
    prisma: {
      members: { upsert: async ({ where }: any) => void saved.push(where.ID) },
      refferals: { create: async ({ data }: any) => void referrals.push(data) },
    },
  };
});

async function join(fetchInvites: () => Promise<unknown>) {
  await new GuildMemberAdd().execute({
    id: "new-1",
    user: { username: "Newbie", avatar: null, createdAt: new Date(0), displayAvatarURL: () => "https://example.com/a.png" },
    guild: { id: "guild-1", roles: { cache: new Collection() }, invites: { fetch: fetchInvites } },
  } as any);
}

function loggedInvite() {
  assert.equal(joinLogs.length, 1);
  return joinLogs[0].embeds[0].toJSON().fields.find((f: any) => f.name === "Invite").value;
}

test("a known invite credits its inviter and refreshes the cache", async () => {
  const client = (global as any).client;
  client.invites.set("guild-1", invites({ a: 1 }));
  const current = invites({ a: 2 });
  await join(async () => current);
  assert.deepEqual(saved, ["new-1", "inviter-1"]);
  assert.deepEqual(referrals, [{ userid: "new-1", refferer: "inviter-1" }]);
  assert.deepEqual(rewarded, ["inviter-1"]);
  assert.match(loggedInvite(), /`a` by <@inviter-1>/);
  assert.equal(client.invites.get("guild-1"), current);
});

test("an invite is recognised although fetch() updates the cached objects in place", async () => {
  const cached = invites({ a: 1 });
  (global as any).client.invites.set("guild-1", cached);
  await join(async () => {
    // What discord.js does: patch the cached Invite and return that same object.
    cached.get("a").uses = 2;
    return new Collection(cached);
  });
  assert.deepEqual(referrals, [{ userid: "new-1", refferer: "inviter-1" }]);
});

test("a single-use invite that was deleted on use credits its inviter", async () => {
  (global as any).client.invites.set("guild-1", invites({ a: 1, once: 0 }));
  await join(async () => invites({ a: 1 }));
  assert.deepEqual(referrals, [{ userid: "new-1", refferer: "inviter-1" }]);
  assert.match(loggedInvite(), /`once`/);
});

test("without cached invites the member is saved, nobody is credited, and the cache is filled", async () => {
  await join(async () => invites({ a: 7 }));
  assert.deepEqual(saved, ["new-1"]);
  assert.deepEqual(referrals, []);
  assert.deepEqual(rewarded, []);
  assert.equal(loggedInvite(), "Unknown");
  assert.equal((global as any).client.invites.get("guild-1").size, 1);
});

test("a join before clientReady (no invites map, no log channel) still saves the member", async () => {
  delete (global as any).client.invites;
  delete (global as any).client.logChannel;
  await join(async () => invites({ a: 7 }));
  assert.deepEqual(saved, ["new-1"]);
  assert.deepEqual(referrals, []);
});

test("a failed invite fetch still saves the member, logs the join and keeps the baseline", async () => {
  const client = (global as any).client;
  const baseline = invites({ a: 1 });
  client.invites.set("guild-1", baseline);
  await join(async () => {
    throw new Error("Missing Permissions");
  });
  assert.deepEqual(saved, ["new-1"]);
  assert.deepEqual(referrals, []);
  assert.equal(loggedInvite(), "Unknown");
  assert.equal(client.invites.get("guild-1"), baseline);
});
