import "./helpers/env";
import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { FpgClient } from "../components/FpgClient";
import { bootClient } from "./helpers/bot";
import { fakeChannel } from "./helpers/discord";
import { settle } from "./helpers/env";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kraken-test-handlers-"));
let client: FpgClient;
before(() => void (client = bootClient()));
after(async () => {
  await client.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});
afterEach(() => mock.restoreAll());

/** Boots with an extra file in the given handler directory (or "events"). */
async function bootWith(where: string, source: string): Promise<FpgClient> {
  const file = path.join(dir, `${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(file, source);
  const real = fs.readdirSync;
  mock.method(fs, "readdirSync", ((target: string, ...rest: any[]) => {
    const files = (real as any)(target, ...rest);
    return path.basename(String(target)) === where ? [...files, path.relative(target, file)] : files;
  }) as any);
  try {
    const booted = bootClient();
    void booted.destroy();
    return booted;
  } finally {
    mock.restoreAll();
  }
}

// --- loading ------------------------------------------------------------------------------------

test("one handler file that breaks doesn't take the others down", async () => {
  const booted = await bootWith("commands", "throw new Error('broken');");
  assert.equal(booted.commands.size, client.commands.size);
});

test("a handler without a name or with a taken one stops the boot", async () => {
  await assert.rejects(bootWith("buttons", "exports.default = class {};"), /without a name/);
  await assert.rejects(bootWith("commands", "exports.default = class { name = 'raids'; };"), /Duplicate commands handler name "raids"/);
});

test("an event file that breaks or exports nothing is skipped", async () => {
  for (const source of ["throw new Error('broken');", "exports.other = 1;"]) {
    const booted = await bootWith("events", source);
    assert.equal(booted.listenerCount("interactionCreate"), 1);
  }
});

test("an event that fails is caught, and a one-time event runs once", async () => {
  const seen: any[] = ((globalThis as any).seenEvents = []);
  try {
    const failing = await bootWith("events", "exports.default = class { name = 'test'; async execute(x) { seenEvents.push(x); throw new Error('boom'); } };");
    failing.emit("test", 1);
    failing.emit("test", 2);
    const once = await bootWith("events", "exports.default = class { name = 'test'; once = true; execute(x) { seenEvents.push(x); } };");
    once.emit("test", 3);
    once.emit("test", 4);
    // An unhandled rejection would fail this test.
    await settle();
    assert.deepEqual(seen.sort(), [1, 2, 3]);
  } finally {
    delete (globalThis as any).seenEvents;
  }
});

// --- the client itself -----------------------------------------------------------------------------

test("only other bots are swept from the user cache", () => {
  const sweep = (client.options.sweepers!.users as any).filter();
  const kraken = { user: { id: "kraken" } };
  assert.equal(sweep({ id: "1", bot: false, client: kraken }), false);
  assert.equal(sweep({ id: "2", bot: true, client: kraken }), true);
  assert.equal(sweep({ id: "kraken", bot: true, client: kraken }), false);
});

test("names come from the cache, and the bot's own user needs a login", () => {
  mock.method(client.users.cache, "get", ((id: string) => (id === "1" ? { username: "palm" } : undefined)) as any);
  assert.equal(client.idToName("1"), "palm");
  assert.equal(client.idToName("2"), null);
  assert.throws(() => client.requireUser(), /before login/);
  const user: any = { id: "kraken" };
  client.user = user;
  assert.equal(client.requireUser(), user);
  client.user = null;
});

test("log lines go to the log channel once there is one, cut to what Discord accepts", async () => {
  assert.doesNotThrow(() => client.log("too early"));
  const channel = fakeChannel("1", "bot-log");
  client.logChannel = channel as any;
  client.log("hello");
  client.log(new Error("boom"));
  client.log("x".repeat(5000));
  await settle();
  assert.deepEqual(channel.sent.slice(0, 2), ["```hello```", "```Error: boom```"]);
  assert.ok(channel.sent[2].endsWith("x```"));
  channel.failing = true;
  client.log("missing permissions");
  await settle();
  assert.equal(channel.sent.length, 3);
});

test("a log line can't close its own code block", () => {
  const channel = fakeChannel("1", "bot-log");
  client.logChannel = channel as any;
  client.log("before ``` **after**");
  assert.doesNotMatch(channel.sent[0].slice(3, -3), /```/);
});
