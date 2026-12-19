import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";
import { createLogger } from "../../utils/logger";
import { requiredEnv } from "../../utils/config";

/** What the website and Activity JWTs carry (see /login and /api/activity/token). */
export interface AuthUser {
  id: string;
  username: string;
  avatar?: string | null;
  /**
   * Whether the member was an admin when the token was signed. A hint for the
   * client's UI only: it can be up to JWT_MAX_AGE stale, and tokens signed
   * before it existed don't carry it. Server-side admin checks always use
   * isAdminId() (ADMIN_IDS at request time), never this claim.
   */
  isAdmin?: boolean;
}

/** The Discord profile fields a token is signed from (Passport or /users/@me). */
export interface AuthProfile {
  id: string;
  username: string;
  avatar?: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    // Passport types req.user as Express.User; ours is the JWT payload.
    // eslint-disable-next-line @typescript-eslint/no-empty-interface
    interface User extends AuthUser {}
  }
}

/**
 * The signed-in member on a route behind authenticateToken. Throwing (→ 500)
 * if it's missing turns a route registered without the middleware into a loud
 * bug instead of a quiet "undefined" user id in a query.
 */
export function authUser(req: Request): AuthUser {
  const user = req.user;
  if (!user?.id) throw new Error(`No authenticated user on ${req.method} ${req.path}: route is missing authenticateToken`);
  return user;
}

const log = createLogger("Helpers");

/**
 * Longest a token is accepted, counted from when it was issued (`iat`), on top
 * of any `exp` it carries. Website tokens used to be signed without an expiry;
 * this bounds those too, so no login stays valid forever.
 */
export const JWT_MAX_AGE = "30d";

/** The Prisma error code (e.g. "P2025" record not found) of a caught error, if any. */
export function prismaErrorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

export function jsonify(obj: unknown) {
  return JSON.stringify(obj, (_key, value) =>
    typeof value === "bigint" ? Number(value) : value
  );
}

export function authenticateToken(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (token == null) return res.sendStatus(401);

  jwt.verify(token, requiredEnv("JWT_SECRET"), { maxAge: JWT_MAX_AGE }, (err, user) => {
    if (err) {
      // 401, not 403: the caller isn't authenticated. Clients log out and sign
      // in again on 401; 403 is kept for "signed in, but not allowed".
      log.debug("JWT rejected:", err.message);
      return res.sendStatus(401);
    }

    req.user = user as AuthUser;

    next();
  });
}

export function getAdminIds(): string[] {
  return (process.env.ADMIN_IDS || "").split(",").map((id) => id.trim()).filter(Boolean);
}

/**
 * The one admin check: is this Discord ID in ADMIN_IDS right now? Read at
 * request time, so removing someone from ADMIN_IDS takes effect on the next
 * request, whatever their token says.
 */
export function isAdminId(id: string, adminIds: readonly string[] = getAdminIds()): boolean {
  return id.length > 0 && adminIds.includes(id);
}

/**
 * The JWT payload for a member. Both mint sites (/login and the Activity's
 * /api/activity/token) go through this, so the payload can't drift between them.
 */
export function buildAuthPayload(
  profile: AuthProfile,
  adminIds: readonly string[] = getAdminIds()
): Required<Pick<AuthUser, "id" | "username" | "isAdmin">> & Pick<AuthUser, "avatar"> {
  return {
    id: profile.id,
    username: profile.username,
    avatar: profile.avatar ?? null,
    isAdmin: isAdminId(profile.id, adminIds),
  };
}

/** Sign a member's JWT. `expiresIn` must not exceed JWT_MAX_AGE (verification caps it there anyway). */
export function signAuthToken(profile: AuthProfile, expiresIn: "7d" | typeof JWT_MAX_AGE = JWT_MAX_AGE): string {
  return jwt.sign(buildAuthPayload(profile), requiredEnv("JWT_SECRET"), { expiresIn });
}

/** What GET /members/me answers: the token's member, with isAdmin computed live. */
export function currentMember(user: AuthUser, adminIds: readonly string[] = getAdminIds()) {
  return {
    id: user.id,
    username: user.username,
    avatar: user.avatar ?? null,
    isAdmin: isAdminId(user.id, adminIds),
  };
}

export function authenticateAdmin(req: Request, res: Response, next: NextFunction) {
  authenticateToken(req, res, () => {
    const user = authUser(req);
    if (!isAdminId(user.id)) {
      log.warn("Non-admin user attempted admin access:", user.id);
      return res.sendStatus(403);
    }
    next();
  });
}
