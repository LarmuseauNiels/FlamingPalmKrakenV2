import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const statistics = require("../modules/statistics");

test("every event start time is announced by exactly one 15-minute tick", () => {
  const interval: number = statistics.STATISTICS_INTERVAL_MINUTES;
  // Every quarter minute of a day, against ticks spanning more than that day.
  for (let startMinute = 0; startMinute < 24 * 60; startMinute += 0.25) {
    let announcements = 0;
    for (let tickMinute = -2 * 60; tickMinute < 26 * 60; tickMinute += interval) {
      if (statistics.isDueForAnnouncement(startMinute - tickMinute)) announcements++;
    }
    assert.equal(announcements, 1, `event at minute ${startMinute}`);
  }
});

test("events already started or far away are not announced", () => {
  for (const minutesToGo of [-5, 0, 10, 22.5, 37.6, 60, 24 * 60]) {
    assert.equal(statistics.isDueForAnnouncement(minutesToGo), false, `${minutesToGo} min`);
  }
  assert.equal(statistics.isDueForAnnouncement(30), true);
});

const HOUR_MS = 60 * 60 * 1000;

test("the full member list is fetched first, daily and after a cache reset; otherwise the cache is used", () => {
  const needs = statistics.needsFullMemberFetch;
  const now = 1_000 * HOUR_MS;
  assert.equal(needs({ lastFullFetchAt: null, cacheReset: false }, now), true, "never fetched");
  assert.equal(needs({ lastFullFetchAt: now - HOUR_MS / 4, cacheReset: false }, now), false, "next tick");
  assert.equal(needs({ lastFullFetchAt: now - 24 * HOUR_MS + 1, cacheReset: false }, now), false, "just under a day");
  assert.equal(needs({ lastFullFetchAt: now - 24 * HOUR_MS, cacheReset: false }, now), true, "a day");
  assert.equal(needs({ lastFullFetchAt: now - 1, cacheReset: true }, now), true, "cache reset");
});

/** A guild whose member download runs `fetch`, counting the calls. */
function fakeGuild(cachedIds: string[], fetch: () => Promise<void> = async () => {}) {
  const guild = {
    fetches: 0,
    members: {
      cache: new Map(cachedIds.map((id) => [id, { id }])),
      fetch: () => {
        guild.fetches++;
        return fetch();
      },
    },
  };
  return guild;
}

test("a failed member download falls back to the cache and is retried on the next tick", async () => {
  let failing = true;
  const guild = fakeGuild(["1"], async () => {
    if (failing) throw new Error("members timeout");
  });
  const state = { lastFullFetchAt: 0, cacheReset: true };

  assert.equal((await statistics.loadMembers(guild, state, 1)).size, 1);
  failing = false;
  await statistics.loadMembers(guild, state, 2);
  assert.equal(guild.fetches, 2);
  await statistics.loadMembers(guild, state, 3);
  assert.equal(guild.fetches, 2, "fetched only once after it succeeded");
});

test("a failed member download with an empty cache is an error", async () => {
  const guild = fakeGuild([], async () => {
    throw new Error("members timeout");
  });
  await assert.rejects(statistics.loadMembers(guild, { lastFullFetchAt: null, cacheReset: false }, 1), /members timeout/);
});

test("a new session or a returning guild refetches, also when it happens during a download; a resume doesn't", async () => {
  const client = new EventEmitter();
  const state = { lastFullFetchAt: null, cacheReset: false };
  statistics.watchMemberCacheResets(client, state);
  let duringFetch = () => {};
  const guild = fakeGuild(["1"], async () => duringFetch());

  await statistics.loadMembers(guild, state, 1);
  client.emit("shardResume", 0, 5);
  await statistics.loadMembers(guild, state, 2);
  assert.equal(guild.fetches, 1);

  client.emit("shardReady", 0);
  duringFetch = () => client.emit("guildAvailable", guild);
  await statistics.loadMembers(guild, state, 3);
  assert.equal(guild.fetches, 2);

  duringFetch = () => {};
  await statistics.loadMembers(guild, state, 4);
  assert.equal(guild.fetches, 3);
  await statistics.loadMembers(guild, state, 5);
  assert.equal(guild.fetches, 3);
});

test("members only count as live while the gateway and the guild are up", () => {
  const { Status } = require("discord.js");
  assert.equal(statistics.isLive({ available: true, shard: { status: Status.Ready } }), true);
  assert.equal(statistics.isLive({ available: false, shard: { status: Status.Ready } }), false);
  assert.equal(statistics.isLive({ available: true, shard: { status: Status.Resuming } }), false);
  assert.equal(statistics.isLive({ available: true, shard: undefined }), false);
});

test("presence stores one row per activity, without custom statuses, bots and offline members", async () => {
  const { ActivityType } = require("discord.js");
  const activity = (type: number, name: string) => ({ type, name, applicationId: null, details: null, url: null, state: "Näme" });
  const member = (id: string, status: string | null, activities: any[], bot = false) =>
    [id, { id, user: { bot }, presence: status && { status, activities } }] as const;
  const game = activity(ActivityType.Playing, "Valheim");
  const batches: any[][] = [];
  const client = { prisma: { presence: { createMany: async ({ data }: any) => (batches.push(data), { count: data.length }) } } };

  await statistics.trackPresence(client, new Map([
    member("1", "online", [game, activity(ActivityType.Listening, "Spotify"), activity(ActivityType.Custom, "Custom Status")]),
    member("2", "online", [game], true),
    member("3", "offline", [game]),
    member("4", null, []),
    member("5", "idle", []),
  ]));
  assert.deepEqual(batches.map((rows) => rows.map((r) => [r.userID, r.name, r.type, r.status, r.state])), [
    [["1", "Valheim", "0", "online", "Nme"], ["1", "Spotify", "2", "online", "Nme"]],
  ]);

  await statistics.trackPresence(client, new Map([member("5", "idle", [])]));
  assert.equal(batches.length, 1, "nothing to store, no query");
});
