import "./helpers/env";
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { Collection } from "discord.js";
import { GameDig } from "gamedig";
import { captureJobs } from "./helpers/cron";
import { componentsOf, fakeChannel, textOf } from "./helpers/discord";
import { settle, withEnv } from "./helpers/env";
import { NOW, inHours, raidWorld } from "./helpers/raids";
import { DISCORD_IDS } from "../utils/config";

const pelican = require("../modules/PelicanStatusMonitor.js");
const PANEL = { PELICAN_URL: "https://panel.test/", PELICAN_API_KEY: "key" };
const MINUTE = 60_000;

interface ServerSeed {
  id: string;
  name?: string;
  state?: string;
  suspended?: boolean;
  description?: string;
  /** What asking for its state throws. */
  error?: Error;
  /** When its last backup finished. */
  backup?: Date;
}
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

let servers: ServerSeed[];
let panelError: Error | null;
let requests: number;
/** The time of the test; the bot caches some answers, so it never goes back. */
let clock = NOW.getTime();

beforeEach(() => {
  servers = [];
  panelError = null;
  requests = 0;
  mock.method(axios, "get", async (url: string) => {
    requests++;
    const id = url.match(/servers\/(\w+)\//)?.[1];
    if (!id) {
      if (panelError) throw panelError;
      return { data: { data: servers.map((s) => ({ attributes: {
        identifier: s.id, name: s.name ?? s.id, description: s.description ?? null, limits: { memory: 4096, disk: 0, cpu: 0 },
        relationships: { allocations: { data: [{ attributes: { port: 2456, is_default: true } }] } },
      } })) } };
    }
    const s = servers.find((x) => x.id === id)!;
    if (s.error) throw s.error;
    if (url.endsWith("/backups")) {
      return { data: { data: s.backup ? [{ attributes: { is_successful: true, completed_at: s.backup.toISOString(), bytes: 1024 ** 2 } }] : [] } };
    }
    return { data: { attributes: {
      current_state: s.state ?? "running", is_suspended: s.suspended ?? false,
      resources: { memory_bytes: 0, cpu_absolute: 0, disk_bytes: 0, network_rx_bytes: 0, network_tx_bytes: 0, uptime: (26 * 60 + 5) * MINUTE },
    } } };
  });
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: (clock += 60 * MINUTE) });
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

/** The bot with a status channel that keeps what is posted in it. */
async function monitor(run: (m: Awaited<ReturnType<typeof start>>) => Promise<void>) {
  await withEnv({ ...PANEL, PELICAN_STATUS_CHANNEL_ID: "500000000000000001" }, async () => run(await start()));
}
async function start() {
  const w = raidWorld();
  mock.timers.setTime(clock);
  const status: any = fakeChannel("500000000000000001", "status");
  /** The messages now in the channel by id, as last edited. */
  const messages = new Map<string, any>();
  let editError: Error | null = null;
  const send = status.send;
  status.send = async (m: any) => {
    const { id } = await send(m);
    messages.set(id, m);
    return { id };
  };
  status.messages = {
    async fetch(what: any) {
      if (typeof what !== "string") return new Collection();
      if (!messages.has(what)) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
      return {
        async edit(m: any) {
          if (editError) throw editError;
          textOf(m);
          messages.set(what, m);
        },
      };
    },
  };
  w.channels.set(status.id, status);
  const [job] = await captureJobs(() => pelican(w.client));
  await settle();
  const minute = async () => {
    mock.timers.tick(MINUTE);
    await job.run();
  };
  return { ...w, status, messages, minute, failEdits: (err: Error | null) => void (editError = err) };
}

// --- the status messages -----------------------------------------------------------

test("without a panel or a channel for it nothing is monitored", async () => {
  const w = raidWorld();
  for (const missing of ["PELICAN_URL", "PELICAN_API_KEY", "PELICAN_STATUS_CHANNEL_ID"]) {
    await withEnv({ ...PANEL, PELICAN_STATUS_CHANNEL_ID: "500000000000000001", [missing]: undefined }, async () => {
      assert.deepEqual(await captureJobs(() => pelican(w.client)), [], missing);
    });
  }
  assert.equal(requests, 0);
});

test("a deleted status message is posted again; one that can't be edited isn't doubled", async () => {
  servers = [{ id: "server1", name: "Game" }];
  await monitor(async (m) => {
    assert.equal(m.status.sent.length, 1);
    m.failEdits(new Error("Discord is having a moment"));
    servers[0].state = "offline";
    await m.minute();
    assert.equal(m.status.sent.length, 1);
    m.failEdits(null);
    await m.minute();
    assert.match(textOf([...m.messages.values()][0]), /Offline/, "caught up on the next minute");
    assert.equal(m.status.sent.length, 1);

    m.messages.clear();
    await m.minute();
    assert.equal(m.status.sent.length, 2);
    await m.minute();
    assert.equal(m.status.sent.length, 2, "and that one is kept up to date from then on");
  });
});

test("while the panel is down the messages stay as they are", async () => {
  servers = [{ id: "server1", name: "Game" }];
  await monitor(async (m) => {
    const before = [...m.messages.values()];
    panelError = new Error("panel down");
    await m.minute();
    assert.deepEqual([...m.messages.values()], before);
    panelError = null;
    servers[0].state = "stopping";
    await m.minute();
    assert.match(textOf([...m.messages.values()][0]), /Stopping/);
  });
});

test("one server that doesn't answer is shown as unavailable, without power buttons; the rest is unaffected", async () => {
  servers = [
    { id: "server1", name: "Broken", error: new Error("wings down") },
    { id: "server2", name: "Busy", error: httpError(409) },
    { id: "server3", name: "Fine", backup: inHours(-24 * 3) },
  ];
  await monitor(async (m) => {
    const [broken, busy, fine] = m.status.sent;
    const usable = (message: any) => componentsOf(message).filter((c) => c.custom_id && !c.disabled).map((c) => c.label);
    for (const message of [broken, busy]) {
      assert.match(textOf(message), /Status unavailable/);
      assert.deepEqual(usable(message), []);
    }
    assert.match(textOf(fine), /Running[\s\S]*1d 2h 5m[\s\S]*3d ago/);
    assert.deepEqual(usable(fine), ["Restart", "Stop"]);
  });
});

// --- a server's own channel ---------------------------------------------------------

/** A server with its own channel, one per test since edits to it are spaced out. */
let channelId = 600000000000000000n;
async function mirrored(run: (m: Awaited<ReturnType<typeof start>>, mirror: any) => Promise<void>, seed: Partial<ServerSeed> = {}) {
  const id = String(++channelId);
  const mirror: any = fakeChannel(id, "game");
  mirror.topic = null;
  mirror.edits = 0;
  mirror.edit = async (change: any) => {
    mirror.edits++;
    if (mirror.failing) throw new Error("Missing Permissions");
    Object.assign(mirror, change);
  };
  servers = [{ id: "server1", name: "Game", description: `gamedig: valve\ndiscord_channel: ${id}`, state: "offline", ...seed }];
  await monitor(async (m) => {
    m.channels.set(id, mirror);
    await m.minute();
    await run(m, mirror);
  });
}
/** Past the spacing between channel edits. */
const later = async (m: { minute: () => Promise<void> }) => {
  mock.timers.tick(5 * MINUTE);
  await m.minute();
};

test("a server's channel says what state it is in", async () => {
  mock.method(GameDig, "query", async () => ({ numplayers: 3, maxplayers: 10, players: [] }));
  await mirrored(async (m, mirror) => {
    const seen: [string, string][] = [[mirror.name, mirror.topic]];
    for (const change of [{ state: "starting" }, { state: "running" }, { state: "stopping" }, { suspended: true, state: "offline" }]) {
      Object.assign(servers[0], change);
      await later(m);
      seen.push([mirror.name, mirror.topic]);
    }
    assert.deepEqual(seen, [
      ["game", "🔴 Offline"],
      ["game", "🟡 Starting…"],
      ["game-3", "🟢 3 online"],
      ["game", "🟠 Stopping…"],
      ["game", "🔴 Offline"],
    ]);
  });
});

test("an unknown player count leaves the channel as it was", async () => {
  let answers = true;
  mock.method(GameDig, "query", async () => {
    if (!answers) throw new Error("no answer");
    return { numplayers: 1, maxplayers: 10, players: [{ name: "Ann" }] };
  });
  await mirrored(async (m, mirror) => {
    assert.deepEqual([mirror.name, mirror.topic], ["game-1", "🟢 1 online: Ann"]);
    answers = false;
    await later(m);
    assert.deepEqual([mirror.name, mirror.topic], ["game-1", "🟢 1 online: Ann"]);
  }, { state: "running" });
});

test("a server whose state can't be read isn't called offline", async () => {
  mock.method(GameDig, "query", async () => ({ numplayers: 1, maxplayers: 10, players: [{ name: "Ann" }] }));
  await mirrored(async (m, mirror) => {
    servers[0].error = httpError(409);
    await later(m);
    assert.deepEqual([mirror.name, mirror.topic], ["game-1", "🟢 1 online: Ann"]);
  }, { state: "running" });
});

test("a channel edit that fails doesn't stop the status messages and is tried again the next minute", async () => {
  await mirrored(async (m, mirror) => {
    mirror.failing = true;
    servers[0].state = "starting";
    await later(m);
    assert.match(textOf([...m.messages.values()][0]), /Starting/);
    assert.equal(mirror.topic, "🔴 Offline");
    mirror.failing = false;
    await m.minute();
    assert.equal(mirror.topic, "🟡 Starting…");
    const edits = mirror.edits;
    await later(m);
    assert.equal(mirror.edits, edits, "nothing changed, nothing sent");
  });
});

// --- the assistant and the Activity -----------------------------------------------------

test("the assistant's list covers suspended servers, a dead machine and a full house", async () => {
  mock.method(GameDig, "query", async () => ({ maxplayers: 0, players: Array.from({ length: 12 }, (_, i) => ({ name: `P${i + 1}` })) }));
  await withEnv(PANEL, async () => {
    servers = [
      { id: "server1", name: "Full", description: "gamedig: valve" },
      { id: "server2", name: "Unpaid", suspended: true },
      { id: "server3", name: "Dead", state: "missing" },
    ];
    const lines = (await pelican.getServerStatuses()).trim().split("\n");
    assert.match(lines[0], /^Full: running .*Uptime: 1d 2h 5m .*Players: 12 \(P1, .*P10 \+2 more\)$/);
    assert.equal(lines[1], "Unpaid: Suspended");
    assert.match(lines[2], /^Dead: Offline \(machine down\)/);
    servers = [];
    assert.match(await pelican.getServerStatuses(), /No game servers found/);
    panelError = new Error("panel down");
    assert.match(await pelican.getServerStatuses(), /Failed to fetch/);
  });
  assert.match(await pelican.getServerStatuses(), /not configured/);
});

test("a power signal that fails is never reported as sent", async () => {
  servers = [{ id: "server1", name: "Game" }];
  let error = httpError(500);
  const post = mock.method(axios, "post", async () => { throw error; });
  assert.match(await pelican.powerServer("game", "stop"), /not configured/);
  await withEnv(PANEL, async () => {
    assert.match(await pelican.powerServer("game", "kill"), /Unknown power action/);
    assert.equal(post.mock.callCount(), 0);
    assert.match(await pelican.powerServer("game", "stop"), /Failed to stop/);
    await assert.rejects(pelican.powerServerById("server1", "stop"), /HTTP 500/);
    error = httpError(409);
    const busy = await pelican.powerServerById("server1", "stop");
    assert.equal(busy.ok, false);
    assert.match(busy.message, /busy/);
  });
});

test("after a power signal the Activity gets the new state right away", async () => {
  servers = [{ id: "server1", name: "Game" }];
  mock.method(axios, "post", async () => void (servers[0].state = "stopping"));
  await withEnv(PANEL, async () => {
    assert.equal((await pelican.getServerSnapshot())[0].state, "running");
    assert.equal((await pelican.powerServerById("server1", "stop")).ok, true);
    assert.equal((await pelican.getServerSnapshot())[0].state, "stopping");
  });
});

// --- Vintage Story ----------------------------------------------------------------------

test("Vintage Story: a server missing from the list counts as offline, and a failed rename is tried again", async () => {
  const w = raidWorld();
  const channel: any = fakeChannel(DISCORD_IDS.vintageStoryChannel, "🏕️┃vintage-story-2");
  let attempts = 0;
  channel.setName = async (name: string) => {
    if (++attempts === 1) throw new Error("Missing Permissions");
    channel.name = name;
  };
  w.channels.set(channel.id, channel);
  const [job] = await captureJobs(() => require("../modules/VintageStoryStatus.js")(w.client));
  mock.method(axios, "get", async () => ({ status: 200, data: { data: [{ serverName: "Other", players: 40 }] } }));
  await withEnv({ VS_SERVER_NAME: "Ours" }, async () => {
    await job.run();
    assert.equal(channel.name, "🏕️┃vintage-story-2");
    await job.run();
    assert.equal(channel.name, "🏕️┃vintage-story");
    await job.run();
    assert.equal(attempts, 2);
  });
});
