import "./helpers/env";
import { ADMIN_ID, GUILD_ID, JWT_SECRET, settle, withEnv } from "./helpers/env";
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import net from "net";
import type { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";
import { raidWorld, RaidWorld } from "./helpers/raids";
import { tokenFor } from "./helpers/api";
import { WebApi } from "../modules/WebApi";
// The HTTP layer of the login strategy; `_request` is its one way out.
const { OAuth2 } = require("oauth");

/** The website's API as WebApi.ts builds it, on a free local port instead of 3000. */
let base: string;
let server: net.Server;
let requestedPort: unknown;
/** Errors that reached Bugsnag's error handler. */
const reported: string[] = [];

before(async () => {
  raidWorld();
  (globalThis as any).bugsnag.getPlugin = () => ({
    requestHandler: (_req: Request, _res: Response, next: NextFunction) => next(),
    errorHandler: (err: Error, _req: Request, _res: Response, next: NextFunction) => {
      reported.push(err.message);
      next(err);
    },
  });
  const listen: any = net.Server.prototype.listen;
  const listening = new Promise<void>((resolve) => {
    mock.method(net.Server.prototype, "listen", function (this: net.Server, port: unknown, ready: () => void) {
      server = this;
      requestedPort = port;
      return listen.call(this, 0, "127.0.0.1", () => {
        ready();
        resolve();
      });
    });
  });
  await withEnv(
    { OAUTHSECRET: "oauth-secret", CALLBACK_URL: "https://flamingpalm.com/callback", CORS_ORIGINS: " https://site.test/ , https://beta.site.test" },
    () => void new WebApi()
  );
  await listening;
  mock.restoreAll();
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  (server as any).closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

let w: RaidWorld;
beforeEach(() => {
  w = raidWorld();
  mock.timers.reset();
  reported.length = 0;
});
afterEach(() => mock.restoreAll());

const call = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(5000), ...init });

interface DiscordAnswers {
  profile?: object;
  guilds?: string[];
  /** Discord refuses the login code. */
  refuse?: boolean;
}

/** Discord's side of a login. */
function discordAnswers({ profile = { id: "m1", username: "Player1", avatar: "new-hash" }, guilds = [GUILD_ID], refuse }: DiscordAnswers) {
  const requests: { url: string; body: URLSearchParams | null; authorization?: string }[] = [];
  mock.method(OAuth2.prototype, "_request", (_method: string, url: string, headers: any, body: string | null, _token: any, done: any) => {
    requests.push({ url, body: body ? new URLSearchParams(body) : null, authorization: headers?.Authorization });
    if (url.endsWith("/oauth2/token")) {
      if (refuse) return done({ statusCode: 400, data: '{"error":"invalid_grant"}' });
      return done(null, JSON.stringify({ access_token: "discord-token", token_type: "Bearer" }), {});
    }
    if (url.endsWith("/users/@me")) return done(null, JSON.stringify(profile), {});
    if (url.endsWith("/users/@me/guilds")) return done(null, JSON.stringify(guilds.map((id) => ({ id }))), {});
    throw new Error(`Unexpected request to ${url}`);
  });
  return requests;
}

const savedAvatar = (id: string) => w.db.tables.Members.find((m) => m.ID === id)!.avatar;

test("the API listens on port 3000, which the reverse proxy forwards to", () => {
  assert.equal(requestedPort, 3000);
});

test("/auth sends the visitor to Discord to approve, with only the scopes the site needs", async () => {
  const res = await call("/auth");
  assert.equal(res.status, 302);
  const url = new URL(res.headers.get("location")!);
  assert.equal(url.origin + url.pathname, "https://discord.com/api/oauth2/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: "code",
    client_id: process.env.CLIENT_ID,
    redirect_uri: "https://flamingpalm.com/callback",
    scope: "identify guilds",
    prompt: "consent",
  });
});

test("a server member logs in with their code and gets a 30-day token the API accepts", async () => {
  const requests = discordAnswers({});
  const res = await call("/login?code=the-code");
  assert.equal(res.status, 200);
  const token = (await res.json()) as string;
  const claims = jwt.verify(token, JWT_SECRET) as jwt.JwtPayload;
  assert.deepEqual([claims.id, claims.username, claims.avatar, claims.isAdmin], ["m1", "Player1", "new-hash", false]);
  assert.equal(claims.exp! - claims.iat!, 30 * 24 * 3600);
  assert.ok(!JSON.stringify(claims).includes("discord-token"), "Discord's own token stays on the server");

  assert.equal(requests[0].body!.get("code"), "the-code");
  assert.equal(requests[0].body!.get("client_secret"), "oauth-secret");
  assert.equal(requests[1].authorization, "Bearer discord-token");

  const me = await call("/members/me", { headers: { Authorization: `Bearer ${token}` } });
  assert.deepEqual(await me.json(), { id: "m1", username: "Player1", avatar: "new-hash", isAdmin: false });
  assert.equal(res.headers.get("set-cookie"), null, "no session");
});

test("a login is recorded and refreshes the member's avatar", async () => {
  discordAnswers({});
  await call("/login?code=x");
  await settle();
  const [login] = w.db.tables.Login_History;
  assert.equal(login.UserID, "m1");
  assert.equal(JSON.parse(login.DiscordProfile).username, "Player1");
  assert.equal(savedAvatar("m1"), "new-hash");
});

test("an admin's token says so", async () => {
  discordAnswers({ profile: { id: ADMIN_ID, username: "Boss", avatar: null } });
  const claims = jwt.decode((await (await call("/login?code=x")).json()) as string) as jwt.JwtPayload;
  assert.deepEqual([claims.id, claims.isAdmin, claims.avatar], [ADMIN_ID, true, null]);
});

test("someone who isn't in the server gets no token, and the log channel hears about it", async () => {
  discordAnswers({ profile: { id: "stranger", username: "Stranger" }, guilds: ["999999999999999999"] });
  const res = await call("/login?code=x");
  assert.equal(res.status, 401);
  assert.equal(await res.text(), "Unauthorized");
  assert.deepEqual(w.logs, ["User not in guild tried logging in: Stranger"]);
});

test("a login still works when it can't be recorded", async () => {
  discordAnswers({});
  w.db.before("login_History.create", () => { throw new Error("db down"); });
  const res = await call("/login?code=x");
  assert.equal(res.status, 200);
  await settle();
  assert.equal(w.db.tables.Login_History.length, 0);
});

test("a code Discord refuses gives no token and no details", async () => {
  discordAnswers({ refuse: true });
  const res = await call("/login?code=used");
  assert.ok(res.status >= 400, String(res.status));
  const text = await res.text();
  assert.doesNotMatch(text, /invalid_grant|at .*\.js|oauth-secret/);
  assert.equal(w.db.tables.Login_History.length, 0);
});

test("a visitor who cancels at Discord gets a 401", async () => {
  const requests = discordAnswers({});
  assert.equal((await call("/login?error=access_denied")).status, 401);
  assert.deepEqual(requests, []);
});

test("/health answers without a token", async () => {
  const res = await call("/health");
  assert.equal(res.status, 200);
  const { uptime } = (await res.json()) as { uptime: number };
  assert.ok(uptime > 0);
});

test("only the configured sites may call the API from a browser", async () => {
  const allowed = async (origin: string) =>
    (await call("/health", { headers: { Origin: origin } })).headers.get("access-control-allow-origin");
  assert.equal(await allowed("https://site.test"), "https://site.test", "configured with a trailing slash");
  assert.equal(await allowed("https://beta.site.test"), "https://beta.site.test");
  for (const origin of ["https://evil.test", "https://site.test.evil.test", "http://site.test", "https://flamingpalm.com"]) {
    assert.equal(await allowed(origin), null, origin);
  }
  const preflight = await call("/members/points", {
    method: "OPTIONS",
    headers: { Origin: "https://site.test", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-headers"), "authorization");
});

test("the member routes are served, with JSON bodies", async () => {
  const headers = { Authorization: `Bearer ${tokenFor("m1")}`, "Content-Type": "application/json" };
  const res = await call("/members/raids", { method: "POST", headers, body: JSON.stringify({ title: "Vault", minPlayers: 3 }) });
  assert.equal(res.status, 201);
  assert.equal(w.db.tables.Raids[0].Title, "Vault");
  assert.equal((await call("/members/raids")).status, 401);
});

test("an unexpected error reaches Bugsnag once and the caller sees no details", async () => {
  w.db.before("points.findUnique", () => { throw new Error("secret table missing"); });
  const res = await call("/members/points", { headers: { Authorization: `Bearer ${tokenFor("m1")}` } });
  assert.deepEqual([res.status, await res.text()], [500, "Something broke!"]);
  assert.deepEqual(reported, ["secret table missing"]);
});

test("a body that isn't valid JSON is the caller's mistake (400)", async () => {
  const headers = { Authorization: `Bearer ${tokenFor("m1")}`, "Content-Type": "application/json" };
  const res = await call("/members/raids", { method: "POST", headers, body: "{oops" });
  assert.equal(res.status, 400);
});

test("the bot won't start its API without Bugsnag's Express plugin", () => {
  (globalThis as any).bugsnag.getPlugin = () => undefined;
  assert.throws(() => new WebApi(), /Bugsnag express plugin is not loaded/);
});
