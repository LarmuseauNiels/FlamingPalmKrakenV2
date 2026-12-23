import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import { AchievementsModule } from "../modules/AchievementsModule";
import { DISCORD_IDS } from "../utils/config";

interface State {
  history: any[];
  xp: Record<string, number>;
  points: Record<string, { TotalPoints: number; lastComment: string }>;
}

let state: State;
let events: string[];
let historyAtStart: number;
let module_: AchievementsModule;

const settle = () => new Promise((r) => setImmediate(r));

/** An in-memory stand-in; like MySQL, it refuses text longer than VARCHAR(255). */
function fakeDb() {
  const fits = (text: string | null | undefined) => {
    if ([...(text ?? "")].length > 255) throw new Error("P2000: value too long for column");
  };
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray) => {
      assert.match(sql.join("?"), /FROM Members .*FOR UPDATE/);
      assert.equal(state.history.length, historyAtStart, "the member must be locked before any write");
      events.push("lock");
    },
    achievement_History: {
      create: async ({ data }: any) => {
        fits(data.Description);
        state.history.push(data);
      },
    },
    members: {
      update: async ({ where, data }: any) => {
        if (!(where.ID in state.xp)) throw new Error("P2025: no member");
        state.xp[where.ID] += data.XP.increment;
      },
    },
    points: {
      upsert: async ({ where, update, create }: any) => {
        fits(update.lastComment);
        fits(create.lastComment);
        const row = state.points[where.userid];
        if (row) {
          row.TotalPoints += update.TotalPoints.increment;
          row.lastComment = update.lastComment;
        } else {
          state.points[create.userid] = { TotalPoints: create.TotalPoints, lastComment: create.lastComment };
        }
      },
    },
  };
  module_ = new AchievementsModule();
  // Rendering the profile image needs real fonts, assets and an avatar.
  module_.GetProfile = async () => "image" as any;
  (global as any).client = {
    log: () => {},
    idToName: () => "Member",
    achievementsModule: module_,
    updateChannel: { send: async () => void events.push("announce") },
    users: { cache: { get: () => ({ send: async () => void events.push("dm") }) } },
    prisma: {
      achievements: {
        findFirst: async () => ({ ID: 5, Name: "Raider", Description: "Raided", points: 10, XpIncrease: 20 }),
        findMany: async () => [{ ID: 5, Type: "VoiceLogin", Minimum: 1 }],
      },
      achievement_History: {
        findFirst: async ({ where }: any) => state.history.find((h) => h.UserID === where.UserID) ?? null,
      },
      members: { findFirst: async () => ({ AchievementNotifications: true }) },
      $transaction: async (fn: (t: unknown) => Promise<unknown>) => {
        const snapshot = JSON.stringify(state);
        historyAtStart = state.history.length;
        try {
          const result = await fn(tx);
          events.push("commit");
          return result;
        } catch (err) {
          Object.assign(state, JSON.parse(snapshot));
          throw err;
        }
      },
    },
  };
  return tx;
}

beforeEach(() => {
  state = { history: [], xp: { m1: 0, m2: 0, m3: 0 }, points: { m1: { TotalPoints: 100, lastComment: "old" } } };
  events = [];
});

test("an achievement adds history, XP and points, then announces it", async () => {
  fakeDb();
  await module_.GiveAchievement("m1", 5, "admin", "Friday");
  await settle();
  assert.equal(state.history.length, 1);
  assert.equal(state.xp.m1, 20);
  assert.deepEqual(state.points.m1, { TotalPoints: 110, lastComment: "Raider Friday" });
  assert.deepEqual(events.slice(0, 2), ["lock", "commit"]);
  assert.deepEqual([...events].sort(), ["announce", "commit", "dm", "lock"]);
});

test("a member without a Points row gets one", async () => {
  fakeDb();
  await module_.GiveAchievement("m2", 5, "admin");
  assert.deepEqual(state.points.m2, { TotalPoints: 10, lastComment: "Raider" });
  assert.equal(state.history.length, 1);
});

test("a failing points write saves nothing and announces nothing", async () => {
  const tx = fakeDb();
  tx.points.upsert = async () => {
    throw new Error("connection lost");
  };
  await assert.rejects(module_.GiveAchievement("m1", 5, "admin"), /connection lost/);
  await settle();
  assert.equal(state.history.length, 0);
  assert.equal(state.xp.m1, 0);
  assert.equal(state.points.m1.TotalPoints, 100);
  assert.deepEqual(events, ["lock"]);
});

test("an over-long description is clipped to the column, without splitting an emoji", async () => {
  fakeDb();
  await module_.GiveAchievement("m1", 5, "admin", "🏆".repeat(400));
  assert.equal(state.history[0].Description, "🏆".repeat(255));
  assert.equal(state.points.m1.lastComment, "Raider " + "🏆".repeat(248));
});

function inLoginChannel(...ids: string[]) {
  const channelId = DISCORD_IDS.dailyLoginVoiceChannel;
  return new Collection<string, any>(ids.map((id) => [id, { id, voice: { channel: {}, channelId } }]));
}

test("checkAchievements waits for every member, and one failure doesn't stop the rest", async () => {
  fakeDb();
  const given: string[] = [];
  module_.GiveAchievement = async (id: string) => {
    await settle();
    if (id === "m1") throw new Error("boom");
    given.push(id);
  };
  state.history.push({ UserID: "m2" }); // already has today's
  await module_.checkAchievements(inLoginChannel("m1", "m2", "m3"));
  assert.deepEqual(given, ["m3"]);
});

test("checkAchievements does not throw when the database is down", async () => {
  fakeDb();
  (global as any).client.prisma.achievements.findMany = async () => {
    throw new Error("db down");
  };
  await module_.checkAchievements(inLoginChannel("m1"));
});
