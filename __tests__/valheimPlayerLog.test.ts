// Warnings are how a lost console connection shows; they are captured below.
process.env.LOG_LEVEL = "WARN";
import "./helpers/env";
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import axios from "axios";
import { Collection } from "discord.js";
import { GameDig } from "gamedig";
import WebSocket, { WebSocketServer } from "ws";
import { captureJobs } from "./helpers/cron";
import { fakeChannel, textOf } from "./helpers/discord";
import { withEnv } from "./helpers/env";
import { raidWorld } from "./helpers/raids";
import { ValheimPlayerTracker, watchServerConsole } from "../modules/ValheimPlayerLog";

const PANEL = "https://panel.test";

/** Waits for something that crosses the local network; timers are mocked, so this polls. */
async function until(what: string, done: () => boolean): Promise<void> {
  const deadline = process.hrtime.bigint() + 5_000_000_000n;
  while (!done()) {
    assert.ok(process.hrtime.bigint() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

interface Console {
  socket: WebSocket;
  origin?: string;
  /** What the bot sent, parsed. */
  received: { event: string; args: unknown[] }[];
  say: (event: string, ...args: string[]) => void;
}

/** Wings, the part of Pelican that streams consoles. */
let wings: WebSocketServer;
let consoles: Console[];
/** Requests for console credentials. */
let requests: { url: string; auth?: string }[];
/** What the panel answers the next ones; the last one repeats. */
let answers: (() => unknown)[];
let logged: string[];
let watching: boolean;

const credentials = (token: string) => () => ({
  data: { data: { token, socket: `ws://127.0.0.1:${(wings.address() as AddressInfo).port}` } },
});
const lost = () => logged.filter((line) => line.includes("closed, reconnecting")).length;

beforeEach(async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  consoles = [];
  requests = [];
  logged = [];
  watching = false;
  for (const level of ["warn", "error"] as const) mock.method(console, level, (line: string) => void logged.push(line));
  wings = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wings.once("listening", resolve));
  wings.on("connection", (socket, request) => {
    const c: Console = {
      socket,
      origin: request.headers.origin,
      received: [],
      say: (event, ...args) => socket.send(JSON.stringify({ event, args })),
    };
    socket.on("message", (data) => c.received.push(JSON.parse(data.toString())));
    consoles.push(c);
  });
  answers = [credentials("token-1")];
  mock.method(axios, "get", async (url: string, config: any) => {
    requests.push({ url, auth: config.headers.Authorization });
    return (answers.length > 1 ? answers.shift()! : answers[0])();
  });
});

afterEach(async () => {
  // The bot must notice while timers are still mocked, or it would reconnect for real.
  if (watching && consoles.length > 0 && lost() < consoles.length) {
    consoles[consoles.length - 1].socket.terminate();
    await until("the bot to notice the end", () => lost() === consoles.length);
  }
  await new Promise((resolve) => wings.close(resolve));
  mock.timers.reset();
  mock.restoreAll();
});

function watch(tracker = new ValheimPlayerTracker()): ValheimPlayerTracker {
  watching = true;
  watchServerConsole(PANEL, "key", "abc12345", tracker);
  return tracker;
}

/** The nth connection, once the bot has authenticated on it. */
async function connected(n = 1): Promise<Console> {
  await until(`connection ${n}`, () => consoles.length >= n && consoles[n - 1].received.length > 0);
  assert.equal(consoles.length, n);
  return consoles[n - 1];
}

const joins = (name: string, peer: string) => `Got character ZDOID from ${name} : ${peer}:1`;

test("the console is opened as Wings wants it, and asked for what happened before", async () => {
  watch();
  const c = await connected();
  assert.deepEqual(requests, [{ url: `${PANEL}/api/client/servers/abc12345/websocket`, auth: "Bearer key" }]);
  assert.equal(c.origin, PANEL, "Wings refuses any other origin");
  assert.deepEqual(c.received, [{ event: "auth", args: ["token-1"] }]);
  c.say("auth success");
  await until("the log request", () => c.received.length === 2);
  assert.equal(c.received[1].event, "send logs", "so a bot restart recovers who is online");
});

test("console lines say who is online, until the server stops", async () => {
  const tracker = watch();
  const c = await connected();
  c.socket.send("not json");
  c.say("status", "running");
  c.say("console output", joins("Ann", "1"));
  c.say("console output");
  c.say("stats", "{}");
  c.say("console output", joins("Bob", "2"));
  await until("both joins", () => tracker.namesFor(2) !== null);
  assert.deepEqual(tracker.namesFor(2), ["Ann", "Bob"]);

  c.say("status", "stopping");
  c.say("console output", joins("Cid", "3"));
  await until("the reset", () => tracker.namesFor(1) !== null);
  assert.deepEqual(tracker.namesFor(1), ["Cid"], "nobody stays online through a restart");
});

test("an expiring token is renewed on the same connection", async () => {
  answers = [credentials("token-1"), credentials("token-2")];
  watch();
  const c = await connected();
  c.say("token expiring");
  await until("the new token", () => c.received.length === 2);
  assert.deepEqual(c.received[1], { event: "auth", args: ["token-2"] });
  assert.equal(lost(), 0);
});

test("a lost connection comes back after 30 seconds with a fresh token", async () => {
  answers = [credentials("token-1"), credentials("token-2")];
  const tracker = watch();
  (await connected()).socket.terminate();
  await until("the loss", () => lost() === 1);
  mock.timers.tick(29_999);
  assert.equal(requests.length, 1);
  mock.timers.tick(1);
  const c = await connected(2);
  assert.deepEqual(c.received[0], { event: "auth", args: ["token-2"] });
  c.say("console output", joins("Ann", "1"));
  await until("the join", () => tracker.namesFor(1) !== null);
});

test("a refused or expired token, or one that can't be renewed, starts a new connection", async () => {
  watch();
  let n = 1;
  for (const event of ["token expired", "jwt error", "token expiring"]) {
    const c = await connected(n);
    if (event === "token expiring") answers = [() => { throw new Error("panel down"); }, credentials("token-9")];
    c.say(event);
    await until(`the bot to hang up on "${event}"`, () => lost() === n);
    mock.timers.tick(30_000);
    n++;
  }
  assert.deepEqual((await connected(n)).received[0].args, ["token-9"]);
});

test("while the panel is down the console is tried again every minute", async () => {
  answers = [() => { throw new Error("panel down"); }, () => { throw new Error("panel down"); }, credentials("token-1")];
  watch();
  const failures = () => logged.filter((line) => line.includes("Failed to get console websocket")).length;
  for (const n of [1, 2]) {
    await until(`failure ${n}`, () => failures() === n);
    mock.timers.tick(59_999);
    assert.equal(requests.length, n);
    mock.timers.tick(1);
  }
  await connected();
});

test("a console that can't be reached is tried again", async () => {
  answers = [() => ({ data: { data: { token: "t", socket: "ws://127.0.0.1:1" } } }), credentials("token-1")];
  watch();
  await until("the failure", () => lost() === 1);
  // This one never became a connection on our side.
  logged = [];
  mock.timers.tick(30_000);
  await connected();
});

test("an answer without a console address is tried again", async () => {
  const unhandled: unknown[] = [];
  const caught = (err: unknown) => void unhandled.push(err);
  process.on("unhandledRejection", caught);
  try {
    // CapRover answers 200 with an HTML page for an app it doesn't know.
    answers = [() => ({ data: "<html>" }), credentials("token-1")];
    watch();
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled.map(String), []);
    assert.equal(requests.length, 2);
  } finally {
    process.off("unhandledRejection", caught);
  }
  await connected();
});

test("the status message names Valheim players from the console, but only when the count agrees", async () => {
  const w = raidWorld();
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout"] });
  const status: any = fakeChannel("500000000000000001", "status");
  const shown: string[] = [];
  const message = { edit: async (m: any) => void shown.push(textOf(m)) };
  status.messages = { fetch: async (what: any) => (typeof what === "string" ? message : new Collection()) };
  w.channels.set(status.id, status);
  let online = 1;
  // Valheim answers a player query with the right number of blank names.
  mock.method(GameDig, "query", async () => ({ numplayers: online, maxplayers: 10, players: Array.from({ length: online }, () => ({ name: "" })) }));
  const attributes = { identifier: "abc12345", name: "Valheim", description: "gamedig: valheim", limits: { memory: 0, disk: 0, cpu: 0 },
    relationships: { allocations: { data: [{ attributes: { port: 2456, is_default: true } }] } } };
  const resources = { memory_bytes: 0, cpu_absolute: 0, disk_bytes: 0, network_rx_bytes: 0, network_tx_bytes: 0, uptime: 60_000 };
  mock.method(axios, "get", async (url: string) => {
    if (url.endsWith("/websocket")) return credentials("token-1")();
    if (url.endsWith("/backups")) return { data: { data: [] } };
    if (url.endsWith("/resources")) return { data: { attributes: { current_state: "running", is_suspended: false, resources } } };
    return { data: { data: [{ attributes }] } };
  });

  await withEnv({ PELICAN_URL: PANEL, PELICAN_API_KEY: "key", PELICAN_STATUS_CHANNEL_ID: status.id }, async () => {
    const [job] = await captureJobs(() => require("../modules/PelicanStatusMonitor.js")(w.client));
    watching = true;
    const c = await connected();
    assert.match(textOf(status.sent[0]), /1\/10/);
    c.say("console output", joins("Big *Bob*", "1"));
    c.say("auth success");
    await until("the bot to have read the join", () => c.received.length === 2);
    await job.run();
    assert.match(shown[0], /1\/10[\s\S]*Big \\\*Bob\\\*/);
    online = 2;
    await job.run();
    assert.match(shown[1], /2\/10/);
    assert.doesNotMatch(shown[1], /Bob/, "one of the two is missing from the log");
    assert.equal(consoles.length, 1, "one console connection per server");
  });
});
