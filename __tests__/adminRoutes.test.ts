import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "net";
import type { Server } from "http";

import {
  authenticateAdmin,
  authenticateToken,
  buildAuthPayload,
  currentMember,
  getAdminIds,
  isAdminId,
  signAuthToken,
} from "../modules/ApiFunctions/Helpers";
import { registerApiEndPoints } from "../modules/ApiFunctions/Routes";

const SECRET = "test-secret";
const ADMIN_ID = "100";
const MEMBER_ID = "200";
process.env.JWT_SECRET = SECRET;
process.env.ADMIN_IDS = ` ${ADMIN_ID} , 300,`;

function tokenFor(payload: object): string {
  return jwt.sign(payload, SECRET, { expiresIn: "1h" });
}

// --- payload builder + admin check ----------------------------------------

test("getAdminIds trims and drops empty entries", () => {
  assert.deepEqual(getAdminIds(), [ADMIN_ID, "300"]);
});

test("isAdminId matches only listed IDs, and never an empty ID", () => {
  assert.equal(isAdminId(ADMIN_ID), true);
  assert.equal(isAdminId(MEMBER_ID), false);
  assert.equal(isAdminId("", [""]), false);
  assert.equal(isAdminId(ADMIN_ID, []), false);
  assert.equal(isAdminId("10"), false, "no prefix matching");
});

test("buildAuthPayload carries exactly id, username, avatar and isAdmin", () => {
  assert.deepEqual(buildAuthPayload({ id: ADMIN_ID, username: "Boss", avatar: "abc" }), {
    id: ADMIN_ID,
    username: "Boss",
    avatar: "abc",
    isAdmin: true,
  });
  assert.deepEqual(buildAuthPayload({ id: MEMBER_ID, username: "Member" }), {
    id: MEMBER_ID,
    username: "Member",
    avatar: null,
    isAdmin: false,
  });
  // Extra Passport profile fields (guilds, email, …) must not leak into the token.
  const passportProfile = { id: MEMBER_ID, username: "M", avatar: null, guilds: [{ id: "g" }], email: "x" };
  assert.deepEqual(Object.keys(buildAuthPayload(passportProfile)).sort(), ["avatar", "id", "isAdmin", "username"]);
});

test("signAuthToken signs the shared payload with the requested expiry", () => {
  const website = jwt.verify(signAuthToken({ id: ADMIN_ID, username: "Boss" }), SECRET) as jwt.JwtPayload;
  assert.equal(website.isAdmin, true);
  assert.equal(website.id, ADMIN_ID);
  assert.equal(website.exp! - website.iat!, 30 * 24 * 3600);

  const activity = jwt.verify(signAuthToken({ id: MEMBER_ID, username: "M" }, "7d"), SECRET) as jwt.JwtPayload;
  assert.equal(activity.isAdmin, false);
  assert.equal(activity.exp! - activity.iat!, 7 * 24 * 3600);
});

test("currentMember computes isAdmin live, ignoring the token's claim", () => {
  assert.equal(currentMember({ id: MEMBER_ID, username: "M", isAdmin: true }).isAdmin, false);
  assert.equal(currentMember({ id: ADMIN_ID, username: "B", isAdmin: false }).isAdmin, true);
  assert.equal(currentMember({ id: ADMIN_ID, username: "B" }, []).isAdmin, false, "removed from ADMIN_IDS");
});

// --- route table ------------------------------------------------------------

interface RouteInfo {
  method: string;
  path: string;
  handlers: Function[];
}

function buildApp() {
  const app = express();
  app.use(express.json());
  registerApiEndPoints(app);
  return app;
}

function routesOf(app: express.Express): RouteInfo[] {
  const stack: any[] = (app as any)._router.stack;
  return stack
    .filter((layer) => layer.route)
    .flatMap((layer) =>
      Object.keys(layer.route.methods).map((method) => ({
        method: method.toUpperCase(),
        path: layer.route.path as string,
        handlers: layer.route.stack.map((s: any) => s.handle as Function),
      }))
    );
}

/** Admin-only routes that live outside the /admin/ prefix. */
const ADMIN_ROUTES_OUTSIDE_PREFIX = ["POST /members/raids/:id/close", "GET /profileTester"];

const key = (r: RouteInfo) => `${r.method} ${r.path}`;

test("every /admin/ route, and the listed admin routes elsewhere, run authenticateAdmin first", () => {
  const routes = routesOf(buildApp());
  const adminRoutes = routes.filter((r) => r.path.startsWith("/admin/") || ADMIN_ROUTES_OUTSIDE_PREFIX.includes(key(r)));
  assert.ok(adminRoutes.filter((r) => r.path.startsWith("/admin/")).length >= 16, "found the /admin/ routes");
  for (const extra of ADMIN_ROUTES_OUTSIDE_PREFIX) {
    assert.ok(routes.some((r) => key(r) === extra), `${extra} is registered`);
  }
  for (const route of adminRoutes) {
    assert.equal(route.handlers[0], authenticateAdmin, `${key(route)} must use authenticateAdmin`);
  }
});

test("no other route uses authenticateAdmin, so the admin set is exactly what the test lists", () => {
  const unexpected = routesOf(buildApp())
    .filter((r) => r.handlers.includes(authenticateAdmin))
    .filter((r) => !r.path.startsWith("/admin/") && !ADMIN_ROUTES_OUTSIDE_PREFIX.includes(key(r)))
    .map(key);
  assert.deepEqual(unexpected, []);
});

test("GET /members/me is behind authenticateToken", () => {
  const me = routesOf(buildApp()).find((r) => key(r) === "GET /members/me");
  assert.ok(me, "GET /members/me is registered");
  assert.equal(me.handlers[0], authenticateToken);
});

// --- over HTTP, in process (no DB: requests are rejected before any handler runs)

let server: Server;
let base: string;

before(() => {
  // Only GET /admin/yearOverview reaches a handler below; give it a fake Prisma.
  (globalThis as any).client = {
    prisma: {
      $queryRaw: async () => [{ date: "2026-01-01", activity: BigInt(3) }],
      $queryRawUnsafe: async () => [{ date: "2026-01-01", activity: BigInt(3) }],
    },
  };
  server = buildApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  delete (globalThis as any).client;
});

function request(method: string, path: string, token?: string) {
  return fetch(base + path.replace(/:\w+/g, "1"), {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: method === "GET" ? undefined : "{}",
    signal: AbortSignal.timeout(2000),
  });
}

test("admin routes: 401 without a token, 403 for a member, 403 for a forged-claim member", async () => {
  const routes = routesOf(buildApp()).filter(
    (r) => r.path.startsWith("/admin/") || ADMIN_ROUTES_OUTSIDE_PREFIX.includes(key(r))
  );
  const member = tokenFor({ id: MEMBER_ID, username: "M", isAdmin: false });
  // A validly signed token that claims admin (e.g. issued before the member
  // was removed from ADMIN_IDS) must not get in: the server checks ADMIN_IDS.
  const staleAdminClaim = tokenFor({ id: MEMBER_ID, username: "M", isAdmin: true });
  for (const route of routes) {
    assert.equal((await request(route.method, route.path)).status, 401, `${key(route)} without token`);
    assert.equal((await request(route.method, route.path, member)).status, 403, `${key(route)} as member`);
    assert.equal((await request(route.method, route.path, staleAdminClaim)).status, 403, `${key(route)} stale claim`);
  }
});

test("GET /admin/yearOverview works for an admin, even with a token that has no isAdmin claim", async () => {
  const res = await request("GET", "/admin/yearOverview", tokenFor({ id: ADMIN_ID, username: "Boss" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), [{ date: "2026-01-01", activity: 3 }]);
});

test("GET /members/me answers isAdmin from ADMIN_IDS, not from the token", async () => {
  const oldAdminToken = tokenFor({ id: ADMIN_ID, username: "Boss", avatar: "a" });
  const res = await request("GET", "/members/me", oldAdminToken);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: ADMIN_ID, username: "Boss", avatar: "a", isAdmin: true });

  const forged = await request("GET", "/members/me", tokenFor({ id: MEMBER_ID, username: "M", isAdmin: true }));
  assert.deepEqual(await forged.json(), { id: MEMBER_ID, username: "M", avatar: null, isAdmin: false });

  assert.equal((await request("GET", "/members/me")).status, 401);
});
