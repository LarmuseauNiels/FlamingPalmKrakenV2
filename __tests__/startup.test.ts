import "./helpers/env";
import { after, afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REST } from "discord.js";
import { withEnv } from "./helpers/env";
import { collectCommands, registerCommands } from "../utils/commandRegistration";

/**
 * The entry points run in a process of their own, in an empty folder (no .env)
 * and with Discord replaced, so nothing here can reach a live service.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kraken-test-startup-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
afterEach(() => mock.restoreAll());

const BIN = path.join(__dirname, "..");
const REPO = path.join(BIN, "..");
const ENV = {
  TOKEN: "test-token",
  CLIENT_ID: "100000000000000002",
  GUILD_ID: "100000000000000001",
  DATABASE_URL: "mysql://nobody@127.0.0.1:1/none",
  JWT_SECRET: "test-secret",
  OLLAMA_AI_KEY: "test",
  BUGSNAG_API_KEY: "0".repeat(32),
  LOG_LEVEL: "INFO",
};

// Loaded before the entry point. env.js blocks the network and clears TOKEN and friends.
const preload = path.join(dir, "preload.js");
fs.writeFileSync(
  preload,
  `const env = { ...process.env };
require(${JSON.stringify(path.join(__dirname, "helpers/env.js"))});
for (const name of ${JSON.stringify(Object.keys(ENV))}) {
  if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
}
const say = (text) => require("fs").writeSync(1, "<" + text + ">\\n");
const never = new Promise(() => {});
const mode = env.FAKE_DISCORD;
const client = require.resolve(${JSON.stringify(path.join(BIN, "components/FpgClient.js"))});
class FpgClient {
  constructor() {
    say("client, bugsnag " + typeof global.bugsnag.getPlugin("express").errorHandler);
    this.prisma = { $disconnect: async () => say("disconnected") };
  }
  async login(token) {
    if (mode === "refused") throw new Error("An invalid token was provided.");
    this.alive = setInterval(() => {}, 1000);
    // index.ts has its signal handlers in place by then.
    setImmediate(() => say("login " + token));
  }
  async destroy() {
    say("destroyed");
    if (mode === "hangs") await never;
    if (mode === "breaks") throw new Error("socket already closed");
  }
}
require.cache[client] = { id: client, filename: client, loaded: true, exports: { FpgClient } };
if (mode === "hangs") {
  // The shutdown limit passes at once.
  const later = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => { if (ms >= 10000) say("limit " + ms); return later(fn, ms >= 10000 ? 1 : ms, ...args); };
}
const { REST } = require(${JSON.stringify(require.resolve("discord.js"))});
REST.prototype.put = async (route, { body }) => say("put " + route + " " + body.length);
`
);

interface Run {
  code: number | null;
  output: string;
  /** What the fakes saw, in order. */
  seen: string[];
}

function run(script: string, env: Record<string, string | undefined>, signals?: { when: string; send: NodeJS.Signals[] }, args = ["-r", preload]): Promise<Run> {
  return new Promise((resolve, reject) => {
    // NODE_V8_COVERAGE lets these runs count in a coverage report.
    const base = { PATH: process.env.PATH, HOME: dir, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE };
    const child = spawn(process.execPath, [...args, script], { cwd: dir, env: { ...base, ...env } as NodeJS.ProcessEnv });
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${script} didn't stop:\n${output}`));
    }, 20_000);
    let output = "";
    let sent = false;
    const read = (chunk: Buffer) => {
      output += chunk;
      if (signals && !sent && output.includes(signals.when)) {
        sent = true;
        for (const signal of signals.send) child.kill(signal);
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(deadline);
      resolve({ code, output, seen: [...output.matchAll(/^<(.*)>$/gm)].map((m) => m[1]) });
    });
  });
}

const INDEX = path.join(BIN, "index.js");
const STARTED = ["client, bugsnag function", "login test-token"];

// --- the bot -------------------------------------------------------------------------

test("the bot logs in, and SIGTERM disconnects Discord and the database before a clean exit", async () => {
  const { code, seen, output } = await run(INDEX, ENV, { when: "<login", send: ["SIGTERM"] });
  assert.deepEqual(seen, [...STARTED, "destroyed", "disconnected"], output);
  assert.equal(code, 0);
});

test("an impatient second signal doesn't shut down twice", async () => {
  const { code, seen } = await run(INDEX, ENV, { when: "<login", send: ["SIGTERM", "SIGINT"] });
  assert.deepEqual(seen, [...STARTED, "destroyed", "disconnected"]);
  assert.equal(code, 0);
});

test("a shutdown that hangs is cut off after 10 seconds, one that fails still exits", async () => {
  const hung = await run(INDEX, { ...ENV, FAKE_DISCORD: "hangs" }, { when: "<login", send: ["SIGTERM"] });
  assert.equal(hung.code, 1, hung.output);
  assert.ok(hung.seen.includes("limit 10000"));
  assert.match(hung.output, /forcing exit/);
  const broken = await run(INDEX, { ...ENV, FAKE_DISCORD: "breaks" }, { when: "<login", send: ["SIGTERM"] });
  assert.equal(broken.code, 0, broken.output);
});

test("a refused login ends the process, so CapRover restarts it", async () => {
  const { code, output } = await run(INDEX, { ...ENV, FAKE_DISCORD: "refused" });
  assert.equal(code, 1);
  assert.match(output, /Discord login failed: Error: An invalid token was provided/);
});

test("missing configuration stops the start before Discord, naming every variable", async () => {
  const { code, output, seen } = await run(INDEX, { ...ENV, JWT_SECRET: undefined, DATABASE_URL: " " });
  assert.notEqual(code, 0);
  assert.match(output, /Missing required environment variables: DATABASE_URL, JWT_SECRET/);
  assert.deepEqual(seen, []);
});

test("the bot starts without a Bugsnag key, which index.ts calls optional", async () => {
  const { seen, output } = await run(INDEX, { ...ENV, BUGSNAG_API_KEY: undefined }, { when: "<login", send: ["SIGTERM"] });
  assert.deepEqual(seen.slice(0, 2), STARTED, output);
});

test("DISABLE keeps the bot off", async () => {
  const { code, seen } = await run(INDEX, { ...ENV, DISABLE: "1" });
  assert.deepEqual([code, seen], [1, []]);
});

// --- registering commands ---------------------------------------------------------------

test("npm run deploy sends the slash commands to the app and the context menus to the server", async () => {
  const { commands, guildCommands } = collectCommands();
  const { code, seen, output } = await run(path.join(BIN, "deploy-commands.js"), ENV);
  assert.equal(code, 0, output);
  assert.deepEqual(seen.sort(), [
    `put /applications/${ENV.CLIENT_ID}/commands ${commands.length}`,
    `put /applications/${ENV.CLIENT_ID}/guilds/${ENV.GUILD_ID}/commands ${guildCommands.length}`,
  ]);
});

test("npm run deploy without a token fails", async () => {
  const { code, output, seen } = await run(path.join(BIN, "deploy-commands.js"), { ...ENV, TOKEN: undefined });
  assert.equal(code, 1);
  assert.match(output, /Couldn't register commands: Error: Missing required environment variable: TOKEN/);
  assert.deepEqual(seen, []);
});

test("Discord refusing one set of commands neither stops the other nor the bot", async () => {
  mock.method(console, "error", () => {});
  for (const refused of ["guilds", "applications/100000000000000002/commands"]) {
    const accepted: string[] = [];
    const put = mock.method(REST.prototype, "put", async (route: string) => {
      if (route.includes(refused)) throw new Error("Invalid Form Body");
      accepted.push(route);
    });
    await withEnv({ TOKEN: "test-token", ACTIVITY_ENABLED: "true" }, () => registerCommands());
    assert.equal(accepted.length, 1, refused);
    put.mock.restore();
  }
});

// --- database migrations ------------------------------------------------------------------

/** Runs migrate-deploy.js with an `npx` that notes its arguments and fails where told to. */
async function migrate(failing = "nothing") {
  const bin = path.join(dir, "fake-npx");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "npx"), `#!/bin/sh\necho "<$*>"\ncase "$*" in *${failing}*) exit 1;; esac\n`, { mode: 0o755 });
  return run(path.join(REPO, "prisma/migrate-deploy.js"), { PATH: `${bin}:${process.env.PATH}` }, undefined, []);
}
const BASELINE = "prisma migrate resolve --applied 20260311000000_add_timezone_to_members";

test("a start marks the pre-Prisma migration as applied, then applies the rest", async () => {
  const { code, seen } = await migrate();
  assert.deepEqual([code, seen], [0, [BASELINE, "prisma migrate deploy"]]);
  assert.ok(fs.existsSync(path.join(REPO, "prisma/migrations", BASELINE.split(" ").pop()!)), "a renamed migration would run again");
});

test("on later starts the mark is already there, which isn't a problem", async () => {
  const { code, seen } = await migrate("resolve");
  assert.deepEqual([code, seen], [0, [BASELINE, "prisma migrate deploy"]]);
});

test("a failed migration stops the start, so the bot never runs on the wrong tables", async () => {
  const { code, output } = await migrate("deploy");
  assert.equal(code, 1);
  assert.match(output, /migrate deploy failed/);
});
