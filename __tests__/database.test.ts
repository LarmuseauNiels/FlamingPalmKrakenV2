/**
 * What only a real database can prove: transactions, locks, unique keys and
 * raw SQL. Skipped unless TEST_DATABASE_URL points at a throwaway MySQL or
 * MariaDB with the schema in place (`prisma db push`). EVERY TABLE IS EMPTIED,
 * so helpers/database.ts refuses anything but a local database named *test*.
 */
import "./helpers/env";
import { ADMIN_ID } from "./helpers/env";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { Collection } from "discord.js";
import { Api, adminToken, startApi, tokenFor } from "./helpers/api";
import { fakeInteraction, createFakeClient, install, FakeDiscord } from "./helpers/discord";
import { settle } from "./helpers/env";
import { assertThrowawayDatabase, connectTestDatabase, emptyDatabase } from "./helpers/database";
import { AchievementsModule } from "../modules/AchievementsModule";
import { AiConversationStore } from "../components/AiConversationStore";
import AiConfirmHandler from "../interactionHandlers/buttons/aiConfirm";
import { RaidModule } from "../modules/RaidModule";
import { RaidRuleError, RaidScheduler } from "../modules/RaidScheduler";
import { RaidInvites } from "../modules/RaidInvites";
import { runStatsRetention } from "../modules/StatsRetention";
import { lastSeenInVoice, voiceActivityThisYear, voiceHoursByDay } from "../modules/VoiceActivity";
import { buildYearReview } from "../modules/YearReview";
import GuildMemberAdd from "../events/guildMemberAdd";
import { setRaidAvailabilityString } from "../components/ai/raidTools";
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

  test("two admins rewarding a referral at once pay once", async () => {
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

  test("referral rewards, awards and purchases for one member at once all count, also for the first points", async () => {
    const { ID } = await prisma.achievements.create({ data: { Name: "Event", points: 5, XpIncrease: 10 } });
    const achievements = new AchievementsModule();
    const s = await shop(40, 10, {});
    for (let round = 0; round < 20; round++) {
      await prisma.points.deleteMany();
      await prisma.refferals.deleteMany();
      await prisma.refferals.create({ data: { userid: "m2", refferer: "m1", IsValid: new Date() } });
      // Half the rounds start without a Points row, so all of them want to create it.
      if (round % 2) await prisma.points.create({ data: { userid: "m1", TotalPoints: 20 } });
      const reward = (kind: string) => api.post(`/admin/referrals/m2/m1/reward-${kind}`, adminToken());
      const [replies, bought] = await Promise.all([
        Promise.all(["regular", "regular", "member", "member"].map(reward)),
        all(2, () => s.buy("m1")),
        all(3, () => achievements.GiveAchievement("m1", ID, ADMIN_ID, "at once")),
      ]);
      assert.deepEqual(replies.map((r) => r.status).sort(), [200, 200, 400, 400], replies.map((r) => r.text).join());
      // Without a Points row yet, a purchase may be refused, but never fail.
      for (const b of bought) assert.match(b, round % 2 ? /^bought$/ : /^(bought|400 (No points account found|Not enough points))$/);
      const spent = bought.filter((b) => b === "bought").length * 10;
      assert.equal(await s.balance("m1"), (round % 2 ? 20 : 0) + 50 + 100 + 15 - spent);
    }
  });

  test("everyone joining at once through a new inviter counts as a referral", async () => {
    const { ID } = await prisma.achievements.create({ data: { ID: 14, Name: "Referral", points: 5 } });
    const inviter = { id: "inviter", username: "Inviter", avatar: null };
    const client = (global as any).client;
    client.achievementsModule = new AchievementsModule();
    const invites = (uses: number) => new Collection([["a", { code: "a", uses, inviter }]]);
    for (let round = 0; round < 20; round++) {
      await emptyDatabase(prisma);
      await prisma.achievements.create({ data: { ID, Name: "Referral", points: 5 } });
      client.invites = new Collection([["guild", invites(1)]]);
      await all(3, (i) =>
        new GuildMemberAdd().execute({
          id: `new-${i}`,
          user: { username: `New ${i}`, avatar: null, createdAt: new Date(0), displayAvatarURL: () => "https://example.com/a.png" },
          guild: { id: "guild", roles: { cache: new Collection() }, invites: { fetch: async () => invites(2) } },
        } as any)
      );
      assert.equal(await prisma.refferals.count({ where: { refferer: "inviter" } }), 3);
      assert.equal((await prisma.points.findUnique({ where: { userid: "inviter" } }))!.TotalPoints, 15);
    }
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

  test("voting on the raid board while leaving never leaves a vote behind", async () => {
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

  test("the assistant's vote and a suggested time never outlive a leave either", async () => {
    const raid = await makeRaid(2, ["m2", "m3"], [{ at: inDays(1) }]);
    const at = inDays(4);
    const writes = [
      () => setRaidAvailabilityString({ raidId: raid.id, available: ["A"] }, { authorId: "m1" } as any),
      () => RaidScheduler.suggestTime(raid.id, "m1", at).catch((err) => assert.ok(err instanceof RaidRuleError, err)),
    ];
    for (let round = 0; round < 40; round++) {
      await prisma.raidAttendees.create({ data: { RaidId: raid.id, MemberId: "m1" } });
      await Promise.all([
        writes[round % 2](),
        new Promise((resolve) => setTimeout(resolve, round % 10)).then(() => RaidModule.leaveRaid(raid.id, "m1")),
      ]);
      assert.equal(await prisma.raidAvailability.count({ where: { MemberId: "m1" } }), 0);
    }
  });

  test("everyone voting at the same moment is saved, without deadlocks", async () => {
    const raid = await makeRaid(2, MEMBERS, [1, 2, 3].map((d) => ({ at: inDays(d) })), 7);
    for (let round = 0; round < 20; round++) {
      const picks = round % 2 ? raid.options.slice(1) : raid.options.slice(0, 2);
      for (const answer of await Promise.all(MEMBERS.map((id) => vote(raid.id, id, picks)))) assert.match(answer, /has been updated/);
      assert.equal(await prisma.raidAvailability.count(), 2 * MEMBERS.length);
    }
  });

  test("a board toggle and a voting-menu answer at the same moment both succeed", async () => {
    const raid = await makeRaid(2, MEMBERS, [{ at: inDays(1) }, { at: inDays(2) }], 7);
    for (let round = 0; round < 40; round++) {
      const results = await Promise.all([
        RaidScheduler.setAvailability(raid.id, "m1", raid.options[0], true),
        RaidScheduler.setAvailability(raid.id, "m1", raid.options[0], true),
        vote(raid.id, "m1", raid.options),
      ]);
      assert.deepEqual(results.slice(0, 2), [true, true]);
      assert.match(results[2] as string, /has been updated/);
      await prisma.raidAvailability.deleteMany();
    }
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

  // --- Confirm buttons ------------------------------------------------------------------------

  test("clicking Confirm several times at once runs each action once", async () => {
    const ran: string[] = [];
    discord.client.ollamaAI.runConfirmedAction = async (action: any) => (ran.push(action.label), "done");
    const press = async (message: string, choice: number | "cancel") => {
      const i = fakeInteraction("button", { user: "m1", customId: `aiConfirm_${choice}`, message: { id: message } });
      await new AiConfirmHandler().execute(i as any);
      return i.shown();
    };
    for (let round = 0; round < 20; round++) {
      ran.length = 0;
      const id = `answer-${round}`;
      const pending = ["A", "B"].map((label) => ({ tool: "createRaid", args: {}, label, userId: "m1" }));
      await AiConversationStore.save([id], "c1", "m1", [], pending);
      const shown = await Promise.all([0, 1, 0, 1, 0, 1].map((n) => press(id, n)));
      assert.deepEqual([...ran].sort(), ["A", "B"]);
      assert.equal(shown.filter((s) => /already been handled|expired/.test(s)).length, 4);
      assert.equal((await prisma.aiConversation.findUnique({ where: { MessageId: id } }))!.PendingActions, null);

      ran.length = 0;
      await AiConversationStore.save([id], "c1", "m1", [], [pending[0]]);
      const [confirmed, cancelled] = await Promise.all([press(id, 0), press(id, "cancel")]);
      assert.equal(/nothing was changed/.test(cancelled), ran.length === 0, `${confirmed} / ${cancelled}`);
    }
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

  test("a year review adds up voice and status samples, the same before and after the rollup", async () => {
    await samples("m1", 500, 8);
    await samples("m1", 3, 6);
    await samples("m1", 0, 2);
    await samples("m2", 3, 4);
    const playing = (id: string, name: string, type: string, minutesAgo: number) =>
      prisma.$executeRaw`INSERT INTO Presence (userID, name, type, TimeStamp) VALUES (${id}, ${name}, ${type}, NOW() - INTERVAL 5 DAY - INTERVAL ${minutesAgo} MINUTE)`;
    for (const minutes of [0, 15, 30, 45]) await playing("m1", "Valheim", "0", minutes);
    // The same moment on a second device counts once.
    await prisma.$executeRaw`INSERT INTO Presence (userID, name, type, TimeStamp) SELECT userID, name, type, TimeStamp FROM Presence`;
    await playing("m1", "Factorio", "0", 60);
    await playing("m1", "Spotify", "2", 0);
    await playing("m2", "Chess", "0", 0);

    // In January the review covers the previous year, so these recent samples are not in it.
    const now = new Date();
    const review = () => buildYearReview(prisma, "m1", null, now);
    const before = await review();
    if (now.getUTCMonth() !== 0) {
      assert.match(before, /Voice chat: 2 hours on 2 different days/);
      assert.match(before, /Favourite voice channels: Unnamed channel \(2 hours\)/);
      assert.match(before, /Playing \(from their Discord status\), most first: Valheim \(1 hours\), Factorio \(0\.3 hours\)\. 2 different/);
      assert.match(before, /Listening to .*Spotify/);
    }
    assert.doesNotMatch(before, /Chess/);
    // Asked on January 31 after the samples of 5 days ago: their year is still there.
    const year = inDays(-5).getUTCFullYear();
    const nextJanuary = () => buildYearReview(prisma, "m1", null, new Date(Date.UTC(year + 1, 0, 31)));
    const january = await nextJanuary();
    assert.match(january, new RegExp(`the year ${year} `));
    assert.match(january, /Valheim \(1 hours\)/);
    await runStatsRetention(prisma);
    assert.equal(await review(), before);
    assert.equal(await nextJanuary(), january);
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
});
