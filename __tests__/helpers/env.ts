/**
 * Import this first in a test file: it puts the environment the bot reads at
 * load time in a known state, and makes any real network connection fail, so a
 * forgotten stub shows up as an error instead of a call to a live service.
 */
import dns from "dns";
import net from "net";
import axios from "axios";

export const GUILD_ID = "100000000000000001";
export const ADMIN_ID = "900000000000000001";
export const JWT_SECRET = "test-secret";

for (const name of Object.keys(process.env)) {
  if (/^(ACTIVITY_|PELICAN_|OLLAMA_|GOOGLE_|YTDLP_|RAID_|STATS_|DATABASE_URL|TOKEN$|OAUTHSECRET|CORS_|VS_|BUGSNAG|.*_CHANNEL_ID$)/.test(name)) {
    delete process.env[name];
  }
}
process.env.LOG_LEVEL ??= "ERROR";
process.env.GUILD_ID = GUILD_ID;
process.env.ADMIN_IDS = ADMIN_ID;
process.env.JWT_SECRET = JWT_SECRET;
process.env.CLIENT_ID = "100000000000000002";
process.env.OLLAMA_AI_KEY = "test"; // the bot does not boot without one

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "0.0.0.0", "::"]);

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const target = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof target === "object" ? target?.host : args[1];
  if (typeof host === "string" && !LOOPBACK.has(host)) {
    throw new Error(`A test tried to connect to ${host}`);
  }
  return (connect as any).apply(this, args);
} as any;

dns.promises.lookup = (async (host: string) => {
  throw new Error(`A test looked up ${host}`);
}) as any;

axios.defaults.adapter = async (config) => {
  throw new Error(`A test made an unstubbed request: ${config.method} ${config.url}`);
};

/** Runs `body` with some environment variables changed, then puts them back. */
export async function withEnv<T>(values: Record<string, string | undefined>, body: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  const apply = (all: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(all)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(values);
  try {
    return await body();
  } finally {
    apply(saved);
  }
}

/** Lets fire-and-forget work (DMs, announcements) finish. */
export async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}
