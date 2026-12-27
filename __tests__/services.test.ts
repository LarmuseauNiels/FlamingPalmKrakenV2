import "./helpers/env";
import { ADMIN_ID } from "./helpers/env";
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { Collection, Status } from "discord.js";
import { GameDig } from "gamedig";
import { captureJobs } from "./helpers/cron";
import { fakeChannel, textOf } from "./helpers/discord";
import { settle, withEnv } from "./helpers/env";
import { HOUR, NOW, inHours, raidWorld, RaidSeed } from "./helpers/raids";
import { DISCORD_IDS } from "../utils/config";
import { ValheimPlayerTracker } from "../modules/ValheimPlayerLog";
import guildMemberRemove from "../events/guildMemberRemove";
import guildMemberUpdate from "../events/guildMemberUpdate";

const pelican = require("../modules/PelicanStatusMonitor.js");

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

// --- the 15-minute statistics tick ------------------------------------------------------

async function statistics(raids: RaidSeed[] = []) {
  const w = raidWorld(raids);
  const listeners: Record<string, () => void> = {};
  w.client.on = (event: string, listener: () => void) => void (listeners[event] = listener);
  const checked: string[][] = [];
  w.client.achievementsModule.checkAchievements = async (members: any) => void checked.push([...members.keys()]);
  const announcements = fakeChannel(DISCORD_IDS.announcementsChannel);
  w.channels.set(announcements.id, announcements);
  const jobs = await captureJobs(() => require("../modules/statistics.js")(w.client));
  const inVoice = (id: string, channelId: string, name = "General") => {
    Object.assign(w.members.get(id), { voice: { channelId, channel: { id: channelId, name }, mute: false, deaf: false, streaming: true } });
  };
  return { ...w, listeners, checked, announcements, inVoice, tick: () => jobs[0].run() };
}

test("a tick records who is in voice, registers new members and checks achievements", async () => {
  const w = await statistics();
  w.addUser("newbie", { name: "Newbie" });
  w.inVoice("m1", "v1", "🎮 Games");
  w.inVoice("m2", DISCORD_IDS.afkVoiceChannel);
  await w.tick();
  const rows = w.db.tables.VoiceConnected;
  assert.deepEqual(rows.map((r) => [r.ID, r.ChannelID, r.ChannelName, r.streaming]), [["m1", "v1", " Games", true]]);
  assert.equal(w.db.tables.Members.find((m) => m.ID === "newbie")!.DisplayName, "Newbie");
  assert.equal(w.checked.length, 1);
  assert.ok(w.checked[0].includes("newbie"));
});

/** A raid that would expire: shows that the rest of the tick still ran. */
const IDLE_RAID: RaidSeed = { players: ["m1"], idleSince: inHours(-24 * 60) };

test("while disconnected nothing is counted, but raids are still looked after", async () => {
  const w = await statistics([IDLE_RAID]);
  w.inVoice("m1", "v1");
  w.guild.shard.status = Status.Reconnecting;
  await w.tick();
  assert.deepEqual(w.db.tables.VoiceConnected, []);
  assert.deepEqual(w.checked, []);
  assert.equal(w.raid()!.Status, 4);
  w.guild.shard.status = Status.Ready;
  await w.tick();
  assert.equal(w.db.tables.VoiceConnected.length, 1, "and it picks up again");
});

test("a connection that drops during the member download doesn't count stale voice time", async () => {
  const w = await statistics([IDLE_RAID]);
  w.inVoice("m1", "v1");
  w.addUser("newbie");
  for (const drop of [() => (w.guild.shard.status = Status.Disconnected), () => (w.guild.available = false)]) {
    Object.assign(w.guild, { available: true, shard: { status: Status.Ready } });
    w.listeners.shardReady?.(); // so this tick downloads the members
    w.guild.members.fetch = async () => {
      drop();
      throw new Error("Members didn't arrive in time.");
    };
    await w.tick();
    assert.deepEqual(w.db.tables.VoiceConnected, []);
    assert.deepEqual(w.checked, []);
    assert.equal(w.db.tables.Members.some((m) => m.ID === "newbie"), false);
  }
  assert.equal(w.raid()!.Status, 4);
});

test("one failing step doesn't stop the rest of the tick", async () => {
  const w = await statistics([IDLE_RAID]);
  w.inVoice("m1", "v1");
  w.guild.invites.fetch = async () => { throw new Error("no permission"); };
  w.guild.scheduledEvents.fetch = async () => { throw new Error("no permission"); };
  w.client.achievementsModule.checkAchievements = async () => { throw new Error("boom"); };
  await w.tick();
  assert.equal(w.db.tables.VoiceConnected.length, 1);
  assert.equal(w.raid()!.Status, 4);
});

test("an event half an hour away is announced once, tagging its role; a raid isn't", async () => {
  const w = await statistics();
  const event = (id: string, name: string, minutes: number, description: string | null = null) => ({
    id, name, description, url: `https://discord.com/events/${id}`, creator: null,
    scheduledStartTimestamp: Date.now() + minutes * 60_000, scheduledStartAt: new Date(Date.now() + minutes * 60_000),
    coverImageURL: () => null,
  });
  const events = new Collection([event("1", "Spark: Valheim", 30), event("2", "Movie night", 24 * 60), event("3", "Valheim raid", 30, "Raid scheduled via FlamingPalm. Participants: 4")].map((e) => [e.id, e]));
  w.guild.scheduledEvents.fetch = async () => events;
  w.guild.roles.fetch = async () => new Collection([["r1", { id: "r1", name: "Valheim" }], ["r2", { id: "r2", name: "Sparks" }]]);
  await w.tick();
  assert.equal(w.announcements.sent.length, 1);
  assert.match(textOf(w.announcements.sent[0]), /<@&r2>[\s\S]*Spark: Valheim/);
  assert.equal(w.client.events, events, "the website gets the fresh list");
  mock.timers.setTime(NOW.getTime() + HOUR / 4);
  await w.tick();
  assert.equal(w.announcements.sent.length, 1);
});

// --- Vintage Story ------------------------------------------------------------------------

test("the Vintage Story channel shows the player count and is renamed only on change", async () => {
  const w = raidWorld();
  const channel: any = fakeChannel(DISCORD_IDS.vintageStoryChannel, "old name");
  const renames: string[] = [];
  channel.setName = async (name: string) => void renames.push((channel.name = name));
  w.channels.set(channel.id, channel);
  const activity: string[] = [];
  w.client.user.setActivity = (text: string) => void activity.push(text);
  const [job] = await captureJobs(() => require("../modules/VintageStoryStatus.js")(w.client));
  let answer: any = { status: 200, data: { data: [{ serverName: "Other", players: 40 }, { serverName: "Ours", players: 3 }] } };
  mock.method(axios, "get", async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  await withEnv({ VS_SERVER_NAME: "Ours" }, async () => {
    await job.run();
    await job.run();
    assert.deepEqual(renames, ["🏕️┃vintage-story-3"]);
    assert.deepEqual(activity, ["VintageStory 3/8"]);
    answer = new Error("timeout");
    await job.run();
    answer = { status: 503, statusText: "down", data: null };
    await job.run();
    assert.deepEqual(renames.slice(1), ["🏕️┃vintage-story"]);
    assert.deepEqual(activity.slice(1), ["flamingpalm.com"]);
  });
});

// --- Spark reminder ---------------------------------------------------------------------------

test("every admin is reminded of the Spark points, also when one can't be reached", async () => {
  const w = raidWorld([], { [ADMIN_ID]: { name: "Boss" } });
  await withEnv({ ADMIN_IDS: `404, m1,${ADMIN_ID}` }, async () => {
    w.closedDms.add("m1");
    const [job] = await captureJobs(() => require("../modules/SparkReminder.js")(w.client));
    assert.deepEqual([job.expression, job.timezone], ["0 0 21 * * 6", "Europe/Brussels"]);
    await job.run();
  });
  assert.match(w.dmsTo(ADMIN_ID)[0], /Spark points/);
});

// --- member events -------------------------------------------------------------------------------

test("leaving and promotions of referred members are posted in the log channel", async () => {
  const w = raidWorld();
  w.db.add("Refferals", { userid: "m2", refferer: "m1", CreatedTimestamp: NOW });
  const member = (roles: string[]) => ({ ...w.members.get("m2"), joinedAt: NOW, roles: { cache: new Collection(roles.map((name) => [name, { id: name, name }])) } }) as any;
  await new guildMemberUpdate().execute(member([]), member(["Valheim"]));
  assert.equal(w.logChannel.sent.length, 0);
  await new guildMemberUpdate().execute(member(["Valheim"]), member(["Valheim", "Community Regular"]));
  assert.match(textOf(w.logChannel.sent[0]), /Player2 is now a Regular[\s\S]*Player1/);
  new guildMemberRemove().execute(member([]));
  await settle();
  assert.match(textOf(w.logChannel.sent[1]), /Player2 left/);
});

// --- Pelican --------------------------------------------------------------------------------------

const PANEL = { PELICAN_URL: "https://panel.test/", PELICAN_API_KEY: "key" };
const SECRET = "hunter2";

interface ServerSeed {
  id: string;
  name: string;
  state?: string;
  suspended?: boolean;
  description?: string;
  failing?: boolean;
}

/** A Pelican panel with these servers; `signals` are the power signals it received. */
function panel(servers: ServerSeed[]) {
  const signals: string[] = [];
  let requests = 0;
  mock.method(axios, "get", async (url: string) => {
    requests++;
    assert.ok(url.startsWith("https://panel.test/api/client"), url);
    const id = url.match(/servers\/(\w+)\//)?.[1];
    if (!id) {
      return {
        data: {
          data: servers.map((s) => ({
            attributes: {
              identifier: s.id, name: s.name, node: "node1 ", description: s.description ?? "", limits: { memory: 4096, disk: 0, cpu: 0 },
              relationships: {
                allocations: { data: [{ attributes: { port: 1, is_default: false } }, { attributes: { port: 2456, is_default: true } }] },
                variables: { data: [{ attributes: { name: "Password", server_value: SECRET } }] },
              },
            },
          })),
        },
      };
    }
    const s = servers.find((x) => x.id === id)!;
    if (s.failing) throw new Error("wings down");
    if (url.endsWith("/backups")) {
      return { data: { data: [
        { attributes: { is_successful: true, completed_at: inHours(-30).toISOString(), bytes: 1 } },
        { attributes: { is_successful: true, completed_at: inHours(-3).toISOString(), bytes: 1024 ** 3 * 1.5 } },
        { attributes: { is_successful: false, completed_at: inHours(-1).toISOString(), bytes: 0 } },
      ] } };
    }
    return { data: { attributes: {
      current_state: s.state ?? "running", is_suspended: s.suspended ?? false,
      resources: { memory_bytes: 1024 ** 3, cpu_absolute: 12.34, disk_bytes: 5, network_rx_bytes: 0, network_tx_bytes: 0, uptime: 90 * 60_000 },
    } } };
  });
  mock.method(axios, "post", async (url: string, body: any) => void signals.push(`${body.signal} ${url.match(/servers\/(\w+)\//)![1]}`));
  return { signals, requests: () => requests };
}

/** The snapshot is cached for 8 seconds; every test starts past that. */
let clock = NOW.getTime();
beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: NOW });
  mock.timers.setTime((clock += 60_000));
});

test("power signals are only sent in a state that allows them", async () => {
  const allowed: Record<string, string[]> = { start: ["offline"], restart: ["running"], stop: ["running", "starting"] };
  await withEnv(PANEL, async () => {
    for (const signal of Object.keys(allowed)) {
      for (const state of ["offline", "starting", "running", "stopping", "missing"]) {
        const { signals } = panel([{ id: "abc", name: "Valheim", state }]);
        const { ok } = await pelican.powerServerById("abc", signal);
        const expected = allowed[signal].includes(state);
        assert.equal(ok, expected, `${signal} while ${state}`);
        assert.deepEqual(signals, expected ? [`${signal} abc`] : []);
      }
    }
    const { signals } = panel([{ id: "abc", name: "Valheim", suspended: true }]);
    assert.match((await pelican.powerServerById("abc", "stop")).message, /suspended/);
    assert.match((await pelican.powerServerById("zzz", "stop")).message, /not found/);
    assert.match((await pelican.powerServerById("abc", "kill")).message, /Unknown power action/);
    assert.deepEqual(signals, []);
  });
  assert.match((await pelican.powerServerById("abc", "stop")).message, /not configured/);
});

test("the assistant finds a server by part of its name, but never guesses", async () => {
  await withEnv(PANEL, async () => {
    const { signals } = panel([{ id: "a1", name: "Valheim" }, { id: "a2", name: "Valheim Modded" }, { id: "a3", name: "Minecraft" }]);
    assert.match(await pelican.powerServer("valheim", "stop"), /Valheim is stopping/);
    assert.match(await pelican.powerServer("craft", "restart"), /Minecraft is restarting.*server\.flamingpalm\.com:2456/);
    assert.match(await pelican.powerServer("m", "stop"), /matches several/);
    assert.match(await pelican.powerServer("ark", "stop"), /No game server matches/);
    assert.deepEqual(signals, ["stop a1", "restart a3"]);
    mock.method(axios, "post", async () => { throw Object.assign(new Error(), { response: { status: 409 } }); });
    assert.match(await pelican.powerServer("craft", "stop"), /busy/);
  });
});

test("the server snapshot has state, players and backup, and no server variables", async () => {
  await withEnv(PANEL, async () => {
    const queries: any[] = [];
    mock.method(GameDig, "query", async (q: any) => (queries.push([q.type, q.port]), { numplayers: 2, maxplayers: 10, players: [{ name: "Ann" }, { name: "" }] }));
    panel([
      { id: "a1", name: "Game", description: "gamedig: Protocol-Valve\ngamedig_port: 27016" },
      { id: "a2", name: "Plain" },
      { id: "a3", name: "Off", state: "offline", description: "gamedig: minecraft" },
      { id: "a4", name: "Broken", failing: true },
    ]);
    const [game, plain, off, broken] = await pelican.getServerSnapshot();
    assert.deepEqual(queries, [["protocol-valve", 27016]]);
    assert.deepEqual(game.players, { online: 2, max: 10, names: ["Ann"] });
    assert.deepEqual([game.state, game.address, game.uptimeMs], ["running", "server.flamingpalm.com:2456", 90 * 60_000]);
    assert.equal(game.lastBackup.size, "1.5GB");
    assert.match(game.lastBackup.age, /^\d+h ago$/);
    assert.deepEqual([plain.players, plain.tracksPlayers], [null, false]);
    assert.deepEqual([off.state, off.players, off.tracksPlayers, off.uptimeMs], ["offline", null, true, 0]);
    assert.deepEqual([broken.state, broken.lastBackup], ["unknown", null]);
    assert.doesNotMatch(JSON.stringify([game, plain, off, broken]), new RegExp(SECRET));
  });
});

test("polls share one snapshot for a few seconds; a failure isn't kept", async () => {
  await withEnv(PANEL, async () => {
    const p = panel([{ id: "a1", name: "Game" }]);
    await Promise.all([pelican.getServerSnapshot(), pelican.getServerSnapshot()]);
    const once = p.requests();
    await pelican.getServerSnapshot();
    assert.equal(p.requests(), once);
    mock.timers.tick(8_000);
    mock.method(axios, "get", async () => { throw new Error("panel down"); });
    await assert.rejects(pelican.getServerSnapshot());
    panel([{ id: "a1", name: "Game" }]);
    assert.equal((await pelican.getServerSnapshot()).length, 1);
  });
  assert.equal(pelican.getServerSnapshot(), null, "not configured");
});

test("the assistant's server list says what is up, and unknown player counts are unknown", async () => {
  await withEnv(PANEL, async () => {
    mock.method(GameDig, "query", async () => { throw new Error("no answer"); });
    panel([{ id: "a1", name: "Game", description: "gamedig: valve" }, { id: "a2", name: "Off", state: "offline" }, { id: "a3", name: "Broken", failing: true }]);
    const text = await pelican.getServerStatuses();
    assert.match(text, /Game: running .*Uptime: 1h 30m .*Players: unknown/);
    assert.match(text, /Off: Offline/);
    assert.match(text, /Broken: Status unavailable/);
    assert.doesNotMatch(text, new RegExp(SECRET));
  });
});

test("the status channel keeps one message per server and mirrors players into its own channel", async () => {
  const w = raidWorld();
  mock.timers.setTime(clock);
  const status: any = fakeChannel("500000000000000001", "status");
  const edits: any[] = [];
  let deleted = 0;
  const old = (id: string) => ({
    id, author: { id: w.client.user.id }, embeds: [{ footer: { text: "server1 · Last updated" } }],
    edit: async (m: any) => void edits.push([id, textOf(m)]), delete: async () => void deleted++,
  });
  const messages = new Collection([["new", old("new")], ["older", old("older")]]);
  status.messages = { fetch: async (what: any) => (typeof what === "string" ? messages.get(what) : messages) };
  const mirror: any = fakeChannel("500000000000000002", "game-1");
  mirror.topic = "🟢 Online\nThe rules";
  mirror.edit = async (change: any) => void Object.assign(mirror, change);
  w.channels.set(status.id, status).set(mirror.id, mirror);
  let players = [{ name: "Ann" }, { name: "Bob" }];
  mock.method(GameDig, "query", async () => ({ numplayers: players.length, maxplayers: 10, players }));
  panel([{ id: "server1", name: "Game", description: "gamedig: valve\ndiscord_channel: 500000000000000002" }, { id: "server2", name: "Other", state: "offline" }]);

  await withEnv({ ...PANEL, PELICAN_STATUS_CHANNEL_ID: status.id }, async () => {
    const [job] = await captureJobs(() => pelican(w.client));
    await settle();
    assert.deepEqual(edits.map((e) => e[0]), ["new"], "the message from before the restart is reused");
    assert.match(edits[0][1], /Game[\s\S]*2\/10[\s\S]*Ann, Bob/);
    assert.equal(deleted, 1, "an older duplicate is removed");
    assert.equal(status.sent.length, 1);
    assert.match(textOf(status.sent[0]), /Other/);
    assert.deepEqual([mirror.name, mirror.topic], ["game-2", "🟢 2 online: Ann, Bob\nThe rules"]);

    players = [];
    await job.run();
    assert.equal(mirror.name, "game-2", "Discord allows few channel edits, so they are spaced");
    mock.timers.tick(5 * 60_000);
    await job.run();
    assert.deepEqual([mirror.name, mirror.topic], ["game-0", "🟢 Online · nobody playing\nThe rules"]);
  });
});

// --- Valheim names from the console ------------------------------------------------------------------

test("Valheim: joins, deaths, leaves and restarts", () => {
  const t = new ValheimPlayerTracker();
  const join = (name: string, peer: string) => t.feed(`06/10 12:00:00: Got character ZDOID from ${name} : ${peer}:1`);
  t.feed("Got connection SteamID 76561198000000001");
  join("Big Bob", "-111");
  join("Ann", "222");
  assert.deepEqual(t.namesFor(2), ["Big Bob", "Ann"]);
  t.feed("\x1b[32mGot character ZDOID from Ann : 0:0\x1b[0m");
  assert.deepEqual(t.namesFor(2), ["Big Bob", "Ann"], "a death isn't a leave");
  t.feed("Destroying abandoned non persistent zdo 222:5 owner 222");
  assert.deepEqual(t.namesFor(1), ["Big Bob"]);
  t.feed("Closing socket 76561198000000001");
  assert.deepEqual(t.namesFor(0), []);
  join("Ann", "333");
  t.feed("Load world: Midgard");
  join("Cid", "444");
  assert.deepEqual(t.namesFor(1), ["Cid"]);
});

test("Valheim: names are only shown when they match the player count", () => {
  const t = new ValheimPlayerTracker();
  t.feed("Got character ZDOID from Ann : 1:1");
  assert.equal(t.namesFor(2), null);
  t.feed("Got character ZDOID from Ann : 2:1");
  assert.deepEqual(t.namesFor(1), ["Ann"], "a rejoin isn't a second player");
  assert.deepEqual(t.namesFor(0), []);
  assert.equal(t.namesFor(1), null, "an empty server clears stale names");
});

