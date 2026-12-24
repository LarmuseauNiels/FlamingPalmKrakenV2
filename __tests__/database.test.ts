/**
 * What only a real database can prove: transactions, locks, unique keys and
 * raw SQL. Skipped unless TEST_DATABASE_URL points at a throwaway MySQL or
 * MariaDB with the schema in place (`prisma db push`). EVERY TABLE IS EMPTIED,
 * so helpers/database.ts refuses anything but a local database named *test*.
 */
import "./helpers/env";
import { ADMIN_ID } from "./helpers/env";
import { after, before, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { Api, adminToken, startApi, tokenFor } from "./helpers/api";
import { fakeInteraction, createFakeClient, install, FakeDiscord } from "./helpers/discord";
import { settle } from "./helpers/env";
import { assertThrowawayDatabase, connectTestDatabase, emptyDatabase } from "./helpers/database";
import { AchievementsModule } from "../modules/AchievementsModule";
import { RaidModule } from "../modules/RaidModule";
import { RaidScheduler } from "../modules/RaidScheduler";
import { RaidInvites } from "../modules/RaidInvites";
import { runStatsRetention } from "../modules/StatsRetention";
import { lastSeenInVoice, voiceActivityThisYear, voiceHoursByDay } from "../modules/VoiceActivity";
import { IslanderModule } from "../islander/IslanderModule";
import RaidVoteHandler from "../interactionHandlers/selects/raidVote";

test("the database suite refuses anything that could be a real database", () => {
  const ok = ["mysql://u:p@127.0.0.1:3307/kraken_test", "mysql://u@localhost/test?socket=/tmp/my.sock"];
  for (const url of ok) assert.doesNotThrow(() => assertThrowawayDatabase(url), url);
  const refused = [
    "mysql://u:p@db.example.com/kraken_test", "mysql://u:p@srv-captain--mysql/test", "mysql://127.0.0.1@db.example.com/test",
    "mysql://u:p@localhost.example.com/test", "mysql://u:p@127.0.0.1/discordstats", "mysql://u:p@127.0.0.1/discordstats?x=test",
    "mysql://test:test@127.0.0.1/", "postgresql://u@127.0.0.1/test", "test", "",
  ];
  for (const url of refused) assert.throws(() => assertThrowawayDatabase(url), /TEST_DATABASE_URL/, url);
});

const url = process.env.TEST_DATABASE_URL;

describe("against a real database", { skip: url ? false : "TEST_DATABASE_URL is not set" }, () => {
  let prisma: PrismaClient;
  let api: Api;
  let discord: FakeDiscord;
  const MEMBERS = ["m1", "m2", "m3", "m4", "m5", "m6"];

  before(async () => {
    prisma = connectTestDatabase(url!);
    api = await startApi();
  });
  after(async () => {
    await api?.close();
    await prisma?.$disconnect();
  });
  beforeEach(async () => {
    mock.restoreAll();
    await emptyDatabase(prisma);
    discord = install(createFakeClient(Object.fromEntries(MEMBERS.map((id) => [id, { name: `Player ${id}` }])), { client: prisma } as any));
    await prisma.members.createMany({ data: [...MEMBERS, ADMIN_ID].map((ID) => ({ ID, DisplayName: ID })) });
  });

  const all = <T>(n: number, run: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => run(i)));
  const inDays = (days: number) => new Date(Math.floor(Date.now() / 1000) * 1000 + days * 86_400_000);

  async function makeRaid(status: number, players: string[], options: { at: Date; votes?: string[] }[] = [], min = 6) {
    const raid = await prisma.raids.create({ data: { Title: "Raid", MinPlayers: min, Creator: "m1", Status: status, LastActivity: new Date() } });
    await prisma.raidAttendees.createMany({ data: players.map((MemberId) => ({ RaidId: raid.ID, MemberId })) });
    const ids: number[] = [];
    for (const [i, o] of options.entries()) {
      const option = await prisma.raidSchedulingOption.create({ data: { RaidId: raid.ID, Timestamp: o.at, Option: String.fromCharCode(65 + i) } });
      await prisma.raidAvailability.createMany({ data: (o.votes ?? []).map((MemberId) => ({ MemberId, SchedulingOptionId: option.ID })) });
      ids.push(option.ID);
    }
    return { id: raid.ID, options: ids, status: async () => (await prisma.raids.findUnique({ where: { ID: raid.ID } }))?.Status };
  }

  // --- points and shop --------------------------------------------------------------

  test("awards to one member at the same time all count", async () => {
    const { ID } = await prisma.achievements.create({ data: { Name: "Event", points: 5, XpIncrease: 10 } });
    const achievements = new AchievementsModule();
    await all(12, () => achievements.GiveAchievement("m1", ID, ADMIN_ID, "at once"));
    assert.equal((await prisma.members.findUnique({ where: { ID: "m1" } }))!.XP, 120);
    assert.equal((await prisma.points.findUnique({ where: { userid: "m1" } }))!.TotalPoints, 60);
    assert.equal(await prisma.achievement_History.count(), 12);
  });

  test("an award that fails halfway leaves nothing behind", async () => {
    const { ID } = await prisma.achievements.create({ data: { Name: "Event", points: 5, XpIncrease: 10 } });
    await assert.rejects(new AchievementsModule().GiveAchievement("nobody", ID, ADMIN_ID));
    assert.equal(await prisma.achievement_History.count(), 0);
    assert.equal(await prisma.points.count(), 0);
  });

  async function shop(copies: number, Price: number, balances: Record<string, number>) {
    const { RewardID } = await prisma.reward.create({ data: { Title: "Key", Description: "", imageurl: "", Price, visible: true } });
    await prisma.rewardItem.createMany({ data: Array.from({ length: copies }, (_, n) => ({ RewardID, RedemptionText: `KEY-${n}`, RedeemedBy: "" })) });
    await prisma.points.createMany({ data: Object.entries(balances).map(([userid, TotalPoints]) => ({ userid, TotalPoints })) });
    return {
      RewardID,
      /** Buys once, trying again as the reply asks when someone else got that key first. */
      buy: async (member: string): Promise<string> => {
        for (;;) {
          const res = await api.post("/members/redeemItem", tokenFor(member), { rewardId: RewardID });
          if (res.status === 200) return "bought";
          if (!/try again/.test(res.text)) return `${res.status} ${res.text}`;
        }
      },
      sold: () => prisma.rewardItem.findMany({ where: { RedeemedBy: { not: "" } } }),
      balance: async (userid: string) => (await prisma.points.findUnique({ where: { userid } }))!.TotalPoints,
    };
  }

  test("the last copies are sold once each, and losers keep their points", async () => {
    const s = await shop(2, 10, Object.fromEntries(MEMBERS.map((id) => [id, 10])));
    const outcomes = await Promise.all(MEMBERS.map((id) => s.buy(id)));
    assert.deepEqual(outcomes.sort(), [...Array(4).fill("400 No items left"), "bought", "bought"]);
    const buyers = (await s.sold()).map((i) => i.RedeemedBy);
    assert.equal(new Set(buyers).size, 2);
    for (const id of MEMBERS) assert.equal(await s.balance(id), buyers.includes(id) ? 0 : 10, id);
  });

  test("one member clicking five times pays for what they get, and never goes below zero", async () => {
    const s = await shop(5, 10, { m1: 25 });
    await all(5, () => s.buy("m1"));
    assert.equal((await s.sold()).length, 2);
    assert.equal(await s.balance("m1"), 5);
  });

  test("two admins rewarding a referral at once pay once", { todo: "AdminEndPoints reward-* checks first and then updates without a condition" }, async () => {
    const paid: number[] = [];
    for (let round = 0; round < 10; round++) {
      await prisma.points.deleteMany();
      await prisma.refferals.deleteMany();
      await prisma.refferals.create({ data: { userid: "m2", refferer: "m1", IsValid: new Date() } });
      await prisma.points.create({ data: { userid: "m1" } });
      await all(4, () => api.post("/admin/referrals/m2/m1/reward-regular", adminToken()));
      paid.push((await prisma.points.findUnique({ where: { userid: "m1" } }))!.TotalPoints);
    }
    assert.deepEqual(paid, paid.map(() => 50));
  });

  // --- raids ---------------------------------------------------------------------------

  test("signing up twice at once signs up once", async () => {
    const raid = await makeRaid(1, ["m1"]);
    const outcomes = (await all(5, () => RaidModule.joinRaid(raid.id, "m2"))).map((r) => r.outcome);
    assert.deepEqual(outcomes.filter((o) => o === "joined").length, 1);
    assert.deepEqual(new Set(outcomes), new Set(["joined", "already"]));
    assert.equal(await prisma.raidAttendees.count(), 2);
  });

  test("a full raid opens scheduling once, however many notice", async () => {
    const raid = await makeRaid(1, ["m1", "m2", "m3"], [], 3);
    await all(6, () => RaidScheduler.SchedulingCreationCheck(raid.id));
    await settle();
    assert.equal(await raid.status(), 2);
    for (const id of ["m1", "m2", "m3"]) assert.equal(discord.rawDmsTo(id).length, 1, id);
  });

  test("a settled raid is booked once, however many notice", async () => {
    const players = ["m1", "m2"];
    const raid = await makeRaid(2, players, [{ at: inDays(1), votes: players }, { at: inDays(2) }], 2);
    await all(6, () => RaidScheduler.recheckRaid(raid.id));
    await settle();
    assert.equal(await raid.status(), 3);
    assert.equal(await prisma.raidSchedulingOption.count({ where: { IsSelected: true } }), 1);
    assert.equal(discord.scheduledEvents.length, 1);
    for (const id of players) assert.equal(discord.rawDmsTo(id).length, 1, id);
  });

  test("the same time suggested at once becomes one option", async () => {
    const players = ["m1", "m2", "m3", "m4"];
    const raid = await makeRaid(2, players);
    const at = inDays(3);
    await Promise.allSettled(players.map((id) => RaidScheduler.suggestTime(raid.id, id, at)));
    assert.equal(await prisma.raidSchedulingOption.count({ where: { RaidId: raid.id, Timestamp: at } }), 1);
  });

  const vote = async (raidId: number, user: string, options: number[]) => {
    const i = fakeInteraction("select", { user, customId: `raidVote_${raidId}`, values: options.map(String) });
    await new RaidVoteHandler().execute(i);
    return i.answers[0].content as string;
  };

  test("overlapping votes by one member end as one whole selection", async () => {
    const raid = await makeRaid(2, ["m1", "m2", "m3"], [1, 2, 3, 4].map((d) => ({ at: inDays(d) })));
    const [a, b, c, d] = raid.options;
    for (let round = 0; round < 15; round++) {
      await Promise.all([vote(raid.id, "m1", [a, b]), vote(raid.id, "m1", [c, d])]);
      const saved = (await prisma.raidAvailability.findMany({ where: { MemberId: "m1" } })).map((v) => v.SchedulingOptionId).sort((x, y) => x - y);
      assert.ok([`${a},${b}`, `${c},${d}`].includes(saved.join()), `a mix of both: ${saved}`);
    }
  });

  test("voting while leaving never leaves a vote behind, and never fails", async () => {
    const raid = await makeRaid(2, ["m2", "m3"], [{ at: inDays(1) }, { at: inDays(2) }]);
    for (let round = 0; round < 20; round++) {
      await prisma.raidAttendees.create({ data: { RaidId: raid.id, MemberId: "m1" } });
      const [answer, left] = await Promise.all([
        vote(raid.id, "m1", raid.options),
        // Half the time the vote gets a head start, so either can come first.
        new Promise((resolve) => setTimeout(resolve, round % 2 ? 0 : round)).then(() => RaidModule.leaveRaid(raid.id, "m1")),
      ]);
      assert.equal(left, true);
      assert.match(answer, /has been updated|not signed up/);
      assert.equal(await prisma.raidAvailability.count({ where: { MemberId: "m1" } }), 0);
    }
  });

  test("voting on the raid board while leaving never leaves a vote behind", { todo: "RaidScheduler.setAvailability saves without the attendee lock that raidVote takes" }, async () => {
    const raid = await makeRaid(2, ["m2", "m3"], [{ at: inDays(1) }]);
    let orphans = 0;
    for (let round = 0; round < 40; round++) {
      await prisma.raidAttendees.create({ data: { RaidId: raid.id, MemberId: "m1" } });
      await Promise.all([
        api.post(`/members/raids/${raid.id}/availability`, tokenFor("m1"), { optionId: raid.options[0], available: true }),
        // The vote arrives over HTTP, so give it a head start that varies.
        new Promise((resolve) => setTimeout(resolve, round % 10)).then(() => RaidModule.leaveRaid(raid.id, "m1")),
      ]);
      orphans += (await prisma.raidAvailability.deleteMany({ where: { MemberId: "m1" } })).count;
    }
    assert.equal(orphans, 0);
  });

  test("deleting a raid while people vote and leave removes all of it", async () => {
    for (let round = 0; round < 10; round++) {
      const raid = await makeRaid(2, MEMBERS, [{ at: inDays(1), votes: ["m1", "m2"] }, { at: inDays(2) }]);
      await prisma.raidInvites.create({ data: { RaidId: raid.id, MemberId: "m6", InvitedBy: "m1" } });
      const [removed] = await Promise.all([
        api.delete(`/admin/raids/${raid.id}`, adminToken()),
        vote(raid.id, "m1", raid.options),
        vote(raid.id, "m2", [raid.options[0]]),
        RaidModule.leaveRaid(raid.id, "m3"),
      ]);
      assert.equal(removed.status, 204, removed.text);
      const left = [prisma.raids, prisma.raidAttendees, prisma.raidSchedulingOption, prisma.raidAvailability, prisma.raidInvites] as any[];
      for (const table of left) assert.equal(await table.count(), 0);
    }
  });

  test("two people inviting the same friend send one DM", async () => {
    const raid = await makeRaid(1, ["m1", "m2"]);
    const results = await Promise.all(["m1", "m2"].map((id) => RaidInvites.invite(raid.id, id, ["m3"])));
    await settle();
    assert.equal(await prisma.raidInvites.count(), 1);
    assert.equal(discord.rawDmsTo("m3").length, 1);
    assert.equal(results.length, 2);
  });

  // --- voice history ----------------------------------------------------------------------

  /** Voice samples for a member: `n` quarter hours from noon, `daysAgo` days back, on the database's clock. */
  const samples = (id: string, daysAgo: number, n: number) =>
    all(n, (i) => prisma.$executeRawUnsafe(
      `INSERT INTO VoiceConnected (ID, TimeStamp, ChannelID) VALUES (?, CURDATE() - INTERVAL ${daysAgo} DAY + INTERVAL ${720 + i * 15} MINUTE, 'v')`, id));

  test("retention rolls up finished days, deletes only old rows and loses no history", async () => {
    await samples("m1", 500, 8);
    await samples("m1", 450, 4);
    await samples("m1", 3, 6);
    await samples("m1", 0, 2);
    await samples("m2", 450, 1);
    await prisma.$executeRaw`INSERT INTO Presence (userID, TimeStamp) VALUES ('m1', NOW() - INTERVAL 500 DAY), ('m1', NOW() - INTERVAL 5 DAY)`;
    const before = { hours: await voiceHoursByDay(prisma, "m1", 10), seen: await lastSeenInVoice(prisma), year: await voiceActivityThisYear(prisma) };
    assert.deepEqual(before.hours.map((d) => Number(d.hours)), [0.5, 1.5, 1, 2]);

    for (let run = 0; run < 2; run++) {
      await runStatsRetention(prisma);
      assert.equal(await prisma.voiceConnected.count(), 8, "raw rows younger than 400 days stay");
      assert.equal(await prisma.presence.count(), 1);
      assert.deepEqual(await voiceHoursByDay(prisma, "m1", 10), before.hours);
      assert.deepEqual(await lastSeenInVoice(prisma), before.seen);
      assert.deepEqual(await voiceActivityThisYear(prisma), before.year);
      assert.equal(await prisma.voiceDailyActivity.count(), 4, "today isn't over yet");
    }
    assert.equal((await voiceHoursByDay(prisma, "m1", 2)).length, 2);
    assert.equal(before.seen.size, 2);
  });

  test("the info chart and year overview add up across members", async () => {
    await samples("m1", 0, 3);
    await samples("m2", 0, 2);
    const year = await voiceActivityThisYear(prisma);
    assert.deepEqual(year.map((d) => Number(d.activity)), [5]);
  });

  test("a login streak counts days in a row up to today, each once", async () => {
    await prisma.achievements.create({ data: { ID: 13, Name: "Daily login" } });
    const login = (id: string, ...daysAgo: number[]) =>
      Promise.all(daysAgo.map((d) => prisma.$executeRawUnsafe(
        `INSERT INTO Achievement_History (AchievementID, UserID, TimeStamp) VALUES (13, ?, NOW() - INTERVAL ${d} DAY)`, id)));
    await login("m1", 0, 1, 2, 5, 6);
    await login("m2", 0);
    const streak = async (id: string) => Number((await new AchievementsModule().GetLoginStreak(id)) ?? 0);
    assert.equal(await streak("m1"), 3);
    assert.equal(await streak("m2"), 1);
    assert.equal(await streak("m3"), 0);
  });

  // --- Islander ------------------------------------------------------------------------------

  async function island(id: string, data = {}) {
    (IslanderModule as any).buildingIdByKey = null;
    mock.method(IslanderModule, "scheduleBuildComplete", () => {});
    await IslanderModule.prepare(id);
    await prisma.i_Island.update({ where: { ID: id }, data });
  }

  test("an island opened twice at once is created once", async () => {
    (IslanderModule as any).buildingIdByKey = null;
    await IslanderModule.ensureDefinitions();
    const views = await all(5, () => IslanderModule.prepare("m1"));
    assert.ok(views.every((v) => v.ID === "m1"));
    assert.equal(await prisma.i_Island.count(), 1);
    assert.ok(IslanderModule.townCenterLevel(await IslanderModule.fetch("m1")) === 1);
  });

  const currency = async (id: string) => (await prisma.i_Island.findUnique({ where: { ID: id } }))!.Currency;

  test("two rushes at once charge once", { todo: "IslanderModule.rush only checks the Currency, not that the build is still running" }, async () => {
    const rich = { Wood: 400, Stone: 400, Food: 400, Currency: 1000 };
    for (const id of ["m1", "m2"]) {
      await island(id, rich);
      assert.ok((await IslanderModule.startUpgrade(id, "towncenter")).ok);
    }
    await IslanderModule.rush("m2");
    const price = 1000 - (await currency("m2"));
    assert.ok(price > 0);
    await all(3, () => IslanderModule.rush("m1"));
    assert.equal(1000 - (await currency("m1")), price);
  });

  test("starting two builds at once starts one", { todo: "IslanderModule.startBuild checks for a running build before it spends, without a lock" }, async () => {
    await island("m1", { Wood: 400, Stone: 400, Food: 400 });
    const [a, b] = IslanderModule.buildableLines(await IslanderModule.fetch("m1"));
    await Promise.allSettled([a, b].map((line) => IslanderModule.startBuild("m1", line.key)));
    assert.equal(await prisma.i_Building_Island.count({ where: { IslandID: "m1", upgradeReady: { not: null } } }), 1);
  });

  test("clicking a build twice pays for it once", { todo: "IslanderModule.startBuild spends, then fails to create the building, without a transaction" }, async () => {
    const stock = { Wood: 400, Stone: 400, Food: 400 };
    await island("m1", stock);
    await island("m2", stock);
    const [line] = IslanderModule.buildableLines(await IslanderModule.fetch("m1"));
    const spent = async (id: string) => 400 - (await prisma.i_Island.findUnique({ where: { ID: id } }))!.Wood;
    assert.ok((await IslanderModule.startBuild("m2", line.key)).ok);
    await Promise.allSettled([1, 2].map(() => IslanderModule.startBuild("m1", line.key)));
    assert.ok((await spent("m2")) > 0);
    assert.equal(await spent("m1"), await spent("m2"));
  });

  test("an island can't spend wood it doesn't have by clicking two things at once", async () => {
    await island("m2", { Wood: 400, Stone: 400, Food: 400 });
    const [a, b] = IslanderModule.buildableLines(await IslanderModule.fetch("m2"));
    await IslanderModule.startBuild("m2", a.key);
    const price = 400 - (await prisma.i_Island.findUnique({ where: { ID: "m2" } }))!.Wood;
    await island("m1", { Wood: price, Stone: 400, Food: 400 });
    await Promise.allSettled([a, b].map((line) => IslanderModule.startBuild("m1", line.key)));
    const { Wood } = (await prisma.i_Island.findUnique({ where: { ID: "m1" } }))!;
    assert.ok(Wood >= 0 && Wood < price, `${Wood} left of ${price}`);
  });
});
