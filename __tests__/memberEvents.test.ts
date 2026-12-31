import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import { settle } from "./helpers/env";
import { textOf } from "./helpers/discord";
import { raidWorld } from "./helpers/raids";
import guildMemberAdd from "../events/guildMemberAdd";
import guildMemberUpdate from "../events/guildMemberUpdate";
import inviteCreate from "../events/inviteCreate";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

// --- joining -----------------------------------------------------------------------

function joinWorld() {
  const w = raidWorld([], { new: { name: "Newbie" }, host: { name: "Host" } });
  w.db.tables.Members.splice(0);
  const rewarded: any[][] = [];
  w.client.achievementsModule.GiveAchievement = async (...args: any[]) => void rewarded.push(args);
  const given: string[] = [];
  const member = w.members.get("new");
  member.roles.add = async (role: any) => void given.push(role.name);
  w.guild.roles.cache.set("1", { id: "1", name: "Guest" });
  const invites = (uses: number) => new Collection<string, any>([["abc", { code: "abc", uses, inviter: w.client.users.cache.get("host") }]]);
  let uses = 0;
  w.client.invites.set(w.guild.id, invites(0));
  w.guild.invites.fetch = async () => invites(++uses);
  const join = async () => {
    await new guildMemberAdd().execute(member);
    await settle();
  };
  return { ...w, join, rewarded, given, member };
}

test("someone new gets the Guest role and a row, and their inviter the credit", async () => {
  const w = joinWorld();
  await w.join();
  assert.deepEqual(w.given, ["Guest"]);
  assert.deepEqual(w.db.tables.Members.map((m) => [m.ID, m.DisplayName]), [["new", "Newbie"], ["host", "Host"]]);
  assert.deepEqual(w.db.tables.Refferals.map((r) => [r.userid, r.refferer]), [["new", "host"]]);
  assert.equal(w.rewarded.length, 1);
  assert.equal(w.rewarded[0][0], "host");
  assert.match(textOf(w.logChannel.sent[0]), /Newbie joined[\s\S]*`abc` by <@host>/);
});

test("leaving and joining again through the same person rewards them once", async () => {
  const w = joinWorld();
  await w.join();
  await w.join();
  assert.equal(w.db.tables.Refferals.length, 1);
  assert.equal(w.rewarded.length, 1);
  assert.equal(w.logChannel.sent.length, 2, "both joins are logged");
});

test("two joins creating the same inviter at once still credit them", async () => {
  const w = joinWorld();
  w.db.before("members.upsert", () => {
    w.db.add("Members", { ID: "new", DisplayName: "Newbie" });
    throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
  });
  await w.join();
  assert.deepEqual(w.db.tables.Refferals.map((r) => r.refferer), ["host"]);
  assert.equal(w.rewarded.length, 1);
});

test("a join is saved without the role, and logged without the database", async () => {
  const w = joinWorld();
  w.member.roles.add = async () => { throw new Error("Missing Permissions"); };
  await w.join();
  assert.ok(w.db.tables.Members.some((m) => m.ID === "new"));

  const broken = joinWorld();
  broken.db.before("members.upsert", () => { throw new Error("connection lost"); });
  await broken.join();
  assert.deepEqual(broken.rewarded, []);
  assert.match(textOf(broken.logChannel.sent[0]), /Newbie joined/);
});

// --- promotions ----------------------------------------------------------------------

test("a referred member's promotion names the referrer; others and other roles are quiet", async () => {
  const w = raidWorld();
  w.db.add("Refferals", { userid: "m2", refferer: "m1" });
  const withRoles = (id: string, ...names: string[]) => ({
    ...w.members.get(id),
    roles: { cache: new Collection(names.map((name) => [name, { id: name, name }])) },
  });
  const update = async (id: string, before: string[], after: string[]) => {
    w.logChannel.sent.length = 0;
    await new guildMemberUpdate().execute(withRoles(id, ...before) as any, withRoles(id, ...after) as any);
    await settle();
    return w.logChannel.sent.map(textOf);
  };
  const [message, ...rest] = await update("m2", ["Community Regular"], ["Community Regular", "Community Member"]);
  assert.match(message, /Player2 is now a Member[\s\S]*Player1/);
  assert.deepEqual(rest, []);
  assert.match((await update("m2", [], ["Community Regular"]))[0], /now a Regular/);
  assert.deepEqual(await update("m2", ["Community Member"], []), [], "losing a role");
  assert.deepEqual(await update("m3", [], ["Community Member"]), [], "nobody referred them");

  w.db.before("refferals.findFirst", () => { throw new Error("connection lost"); });
  assert.deepEqual(await update("m2", [], ["Community Member"]), []);
});

// --- invites ---------------------------------------------------------------------------

test("a new invite refreshes the counts joins are compared with", async () => {
  const w = raidWorld();
  const before = new Collection<string, any>();
  w.client.invites.set(w.guild.id, before);
  const fresh = new Collection<string, any>([["abc", { code: "abc", uses: 0 }]]);
  const create = async (guild: any) => {
    new inviteCreate().execute({ guild } as any);
    await settle();
    return w.client.invites.get(w.guild.id);
  };
  w.guild.invites.fetch = async () => { throw new Error("Missing Permissions"); };
  assert.equal(await create(w.guild), before, "a failed refresh keeps the old counts");
  assert.equal(await create(null), before, "group DM invite");
  w.guild.invites.fetch = async () => fresh;
  assert.equal(await create(w.guild), fresh);
});
