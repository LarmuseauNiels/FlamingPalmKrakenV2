import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import { captureJobs } from "./helpers/cron";
import { fakeChannel, textOf } from "./helpers/discord";
import { withEnv } from "./helpers/env";
import { inHours, raidWorld } from "./helpers/raids";
import { DISCORD_IDS } from "../utils/config";

afterEach(() => mock.timers.reset());

async function statistics(prepare: (w: ReturnType<typeof raidWorld>) => void = () => {}) {
  const w = raidWorld();
  w.client.on = () => {};
  const announcements = fakeChannel(DISCORD_IDS.announcementsChannel);
  w.channels.set(announcements.id, announcements);
  prepare(w);
  const [job] = await captureJobs(() => require("../modules/statistics.js")(w.client));
  return { ...w, announcements, tick: () => job.run() };
}

test("a member who can't be saved is tried again on the next tick, and doesn't hold up the others", async () => {
  const w = await statistics((w) => {
    w.addUser("new1");
    w.addUser("new2");
  });
  const saved = () => w.db.tables.Members.map((m) => m.ID).filter((id) => id.startsWith("new")).sort();
  w.db.before("members.upsert", () => {
    throw new Error("connection lost");
  });
  await w.tick();
  assert.deepEqual(saved(), ["new2"]);
  await w.tick();
  assert.deepEqual(saved(), ["new1", "new2"]);
});

test("statistics still start when the known members can't be loaded", async () => {
  const w = await statistics((w) => {
    w.db.before("members.findMany", () => {
      throw new Error("connection lost");
    });
    w.addUser("newbie");
  });
  await w.tick();
  const ids = w.db.tables.Members.map((m) => m.ID);
  assert.ok(ids.includes("newbie"));
  assert.equal(new Set(ids).size, ids.length);
});

test("an event that can't be announced doesn't stop the next one", async () => {
  const w = await statistics((w) => {
    const event = (id: string, name: string) => ({
      id, name, description: "", url: `https://discord.com/events/1/${id}`, creator: null,
      scheduledStartTimestamp: inHours(0.5).getTime(), scheduledStartAt: inHours(0.5), coverImageURL: () => null,
    });
    w.guild.scheduledEvents.fetch = async () => new Collection([["1", event("1", "Movie")], ["2", event("2", "Quiz")]] as any);
  });
  const send = w.announcements.send;
  w.announcements.send = async (message) => {
    if (/Movie/.test(textOf(message))) throw new Error("Missing Access");
    return send(message);
  };
  await w.tick();
  assert.deepEqual(w.announcements.sent.map((m) => /Quiz/.test(textOf(m))), [true]);
});

test("without admins nobody is reminded of the Spark points", async () => {
  const w = raidWorld();
  await withEnv({ ADMIN_IDS: "" }, async () => {
    const [job] = await captureJobs(() => require("../modules/SparkReminder.js")(w.client));
    await job.run();
  });
  for (const id of w.members.keys()) assert.deepEqual(w.dmsTo(id), []);
});
