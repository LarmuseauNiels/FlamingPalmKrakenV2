import type { Express } from "express";
import { legacyEndPoints } from "./LegacyEndPoints";
import { memberEndPoints } from "./MemberEndPoints";
import { profileEndPoints } from "./ProfileEndPoints";
import { shopEndPoints } from "./ShopEndPoints";
import { adminEndPoints } from "./AdminEndPoints";
import { raidEndPoints } from "./RaidEndPoints";
import { raidBoardEndPoints } from "./RaidBoardEndPoints";
import { gameServerEndPoints } from "./GameServerEndPoints";
import { musicEndPoints } from "./MusicEndPoints";
import { activityEndPoints } from "./ActivityEndPoints";

/**
 * Every API route except the Passport ones (/auth, /login) and /health, which
 * WebApi.ts registers itself. Split out so __tests__/adminRoutes.test.ts can
 * register the real route table on a bare Express app and check each route's
 * auth middleware without Discord, Passport or a database.
 */
export function registerApiEndPoints(app: Express) {
  legacyEndPoints(app);
  memberEndPoints(app);
  profileEndPoints(app);
  shopEndPoints(app);
  adminEndPoints(app);
  raidEndPoints(app);
  raidBoardEndPoints(app);
  gameServerEndPoints(app);
  musicEndPoints(app);
  activityEndPoints(app);
}
