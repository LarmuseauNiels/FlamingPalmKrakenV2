/**
 * Startup configuration checks. Bad configuration should stop the bot at boot
 * with a clear message, not surface hours later as a NaN date or an undefined
 * JWT secret in the middle of a request.
 */

/** Variables the bot cannot run without. Optional ones are read where used. */
const REQUIRED_ENV = ["TOKEN", "CLIENT_ID", "GUILD_ID", "DATABASE_URL", "JWT_SECRET"] as const;

/** Throws when a required variable is missing or blank, naming all of them at once. */
export function assertRequiredEnv(): void {
  const missing = REQUIRED_ENV.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
}

/**
 * A variable from REQUIRED_ENV, typed as a definite string. assertRequiredEnv()
 * already ran at boot, so a throw here means it was skipped (e.g. in a script).
 */
export function requiredEnv(name: (typeof REQUIRED_ENV)[number]): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

/**
 * An integer environment variable within [min, max], or `fallback` when unset.
 * A value that is set but invalid throws at module load, so a typo like
 * RAID_EXPIRY_DAYS=21d fails the deploy instead of breaking every query.
 */
export function envInt(name: string, fallback: number, min: number, max: number): number {
  if (!(Number.isInteger(fallback) && min <= fallback && fallback <= max)) {
    throw new Error(`envInt(${name}): fallback ${fallback} is outside [${min}, ${max}]`);
  }
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;

  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer, got "${raw}"`);
  }
  const value = Number(raw);
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

/** A Discord ID (snowflake) is 17–20 decimal digits. */
const SNOWFLAKE_RE = /^\d{17,20}$/;

/**
 * A Discord ID from the environment, or `fallback` when unset. A value that is
 * set but isn't an ID throws at load, like envInt, instead of later turning
 * into "Unknown Channel" errors.
 */
export function envSnowflake(name: string, fallback: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!SNOWFLAKE_RE.test(fallback)) throw new Error(`envSnowflake(${name}): fallback "${fallback}" is not a Discord ID`);
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!SNOWFLAKE_RE.test(raw)) throw new Error(`${name} must be a Discord ID (17–20 digits), got "${raw}"`);
  return raw;
}

/**
 * The Discord channels and user the bot posts to or acts as. Each can be
 * overridden by an env var (e.g. for a test server); the defaults are the
 * FlamingPalm server's, so production needs no configuration.
 */
export function loadDiscordIds(env: NodeJS.ProcessEnv = process.env) {
  return {
    /** Bot log channel (client.log). */
    logChannel: envSnowflake("LOG_CHANNEL_ID", "1126413976155205713", env),
    /** Raid sign-up list / islander updates (client.updateChannel). */
    updateChannel: envSnowflake("UPDATE_CHANNEL_ID", "1194590523277725716", env),
    /** Looking-for-group channel: raid announcements (client.lfg). */
    lfgChannel: envSnowflake("LFG_CHANNEL_ID", "1221531160568659968", env),
    /** "Starting in 30 min" event announcements. */
    announcementsChannel: envSnowflake("ANNOUNCEMENTS_CHANNEL_ID", "1128266086119374848", env),
    /** Shop purchases are posted here for admins to fulfil. */
    purchasesChannel: envSnowflake("PURCHASES_CHANNEL_ID", "1128264366182125664", env),
    /** Forum channel /create-spark posts the Saturday Spark game in. */
    sparkForumChannel: envSnowflake("SPARK_FORUM_CHANNEL_ID", "1128667504428994641", env),
    /** Channel renamed with the Vintage Story player count. */
    vintageStoryChannel: envSnowflake("VINTAGE_STORY_CHANNEL_ID", "1423193044567462009", env),
    /** AFK voice channel, left out of voice statistics. */
    afkVoiceChannel: envSnowflake("AFK_VOICE_CHANNEL_ID", "1128264365854961766", env),
    /** Being in this voice channel earns the daily login achievement. */
    dailyLoginVoiceChannel: envSnowflake("DAILY_LOGIN_VOICE_CHANNEL_ID", "530537522921734178", env),
    /** Member recorded as the granter of automatic achievements (daily login, invites). */
    achievementGranter: envSnowflake("ACHIEVEMENT_GRANTER_ID", "178435947816419328", env),
  } as const;
}

export const DISCORD_IDS = loadDiscordIds();
