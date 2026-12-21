import axios, { isAxiosError } from "axios";
import jwt from "jsonwebtoken";
import { createLogger } from "../utils/logger";

const log = createLogger("GoogleCalendar");

/**
 * Keeps scheduled raids in a Google Calendar (the FlamingPalm community calendar):
 * confirmed raids are added, and removed again when they are cancelled,
 * closed, expired or deleted.
 *
 * Auth is a Google service account: share the calendar with the service
 * account's email ("Make changes to events") and give the bot the account's
 * JSON key. Off when GOOGLE_CALENDAR_ID or the key is unset.
 *
 *   GOOGLE_CALENDAR_ID            e.g. 3k81…@group.calendar.google.com
 *   GOOGLE_SERVICE_ACCOUNT_JSON   the key file, base64-encoded (raw JSON also accepted)
 */

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const REQUEST_TIMEOUT_MS = 10_000;
/** Google access tokens last an hour; refresh a minute early. */
const TOKEN_LIFETIME_SECONDS = 3600;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
/** How long a confirmed raid blocks the calendar (matches the Discord event). */
export const RAID_DURATION_MS = 2 * 60 * 60 * 1000;
/** Events are created with this time zone so they show in local time on phones. */
const CALENDAR_TIME_ZONE = "Europe/Brussels";

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

export interface RaidCalendarInput {
  raidId: number;
  title: string;
  start: Date;
  participants: string[];
  location: string;
}

/** Body for events.insert. Exported for tests. */
export function buildRaidEvent(input: RaidCalendarInput) {
  const end = new Date(input.start.getTime() + RAID_DURATION_MS);
  const people = input.participants.length > 0 ? input.participants.join(", ") : "none";
  return {
    // A fixed ID per raid makes the insert idempotent: a second attempt for the
    // same raid gets 409 instead of a duplicate event.
    id: raidEventId(input.raidId),
    // Explicit so that updating an event removed earlier (Google keeps it as
    // "cancelled" under the same ID) brings it back.
    status: "confirmed",
    summary: `Raid: ${input.title}`,
    description:
      `Scheduled by the FlamingPalm Kraken bot.\n` +
      `Participants (${input.participants.length}): ${people}`,
    location: input.location,
    start: { dateTime: input.start.toISOString(), timeZone: CALENDAR_TIME_ZONE },
    end: { dateTime: end.toISOString(), timeZone: CALENDAR_TIME_ZONE },
  };
}

/**
 * Google event IDs may only use base32hex characters (0-9, a-v) and must be
 * 5–1024 long; "fpgraid" + the numeric raid ID fits both rules.
 */
export function raidEventId(raidId: number): string {
  return `fpgraid${raidId}`;
}

/** Parses GOOGLE_SERVICE_ACCOUNT_JSON (base64 or raw). Exported for tests. */
export function parseServiceAccountKey(raw: string): ServiceAccountKey {
  const text = raw.trim().startsWith("{") ? raw : Buffer.from(raw.trim(), "base64").toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON (or base64 of JSON)");
  }
  const key = parsed as Partial<ServiceAccountKey>;
  if (typeof key.client_email !== "string" || typeof key.private_key !== "string") {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key");
  }
  return { client_email: key.client_email, private_key: key.private_key };
}

export abstract class GoogleCalendar {
  private static key: ServiceAccountKey | null | undefined;
  private static token: { value: string; expiresAt: number } | null = null;

  /** The service account key, or null when the integration is off. */
  private static loadKey(): ServiceAccountKey | null {
    if (this.key !== undefined) return this.key;
    const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
    const calendarId = process.env.GOOGLE_CALENDAR_ID?.trim();
    if (!raw || !calendarId) {
      this.key = null;
      return null;
    }
    try {
      this.key = parseServiceAccountKey(raw);
    } catch (err) {
      // A broken key must not throw into the raid flow; log once and stay off.
      log.error("Google Calendar sync is off:", err);
      this.key = null;
    }
    return this.key;
  }

  private static eventsUrl(calendarId: string): string {
    return `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
  }

  static isEnabled(): boolean {
    return this.loadKey() !== null;
  }

  private static async accessToken(key: ServiceAccountKey): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;

    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign(
      { iss: key.client_email, scope: CALENDAR_SCOPE, aud: TOKEN_URL, iat: now, exp: now + TOKEN_LIFETIME_SECONDS },
      key.private_key,
      { algorithm: "RS256" }
    );
    const res = await axios.post(
      TOKEN_URL,
      new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
      { timeout: REQUEST_TIMEOUT_MS }
    );
    const expiresIn = Number(res.data.expires_in) || TOKEN_LIFETIME_SECONDS;
    this.token = {
      value: res.data.access_token,
      expiresAt: Date.now() + expiresIn * 1000 - TOKEN_REFRESH_MARGIN_MS,
    };
    return this.token.value;
  }

  /**
   * Adds a confirmed raid to the calendar, or updates its event when one
   * already exists (also one removed earlier, which Google keeps as
   * "cancelled" under the same ID). Returns false when the integration is off.
   * Throws on API errors; callers treat it as non-fatal.
   */
  static async addRaid(input: RaidCalendarInput): Promise<boolean> {
    const key = this.loadKey();
    const calendarId = process.env.GOOGLE_CALENDAR_ID?.trim();
    if (!key || !calendarId) return false;

    const token = await this.accessToken(key);
    const headers = { Authorization: `Bearer ${token}` };
    const event = buildRaidEvent(input);
    try {
      await axios.post(this.eventsUrl(calendarId), event, { headers, timeout: REQUEST_TIMEOUT_MS });
      log.info(`Added raid ${input.raidId} to Google Calendar`);
      return true;
    } catch (err) {
      if (!(isAxiosError(err) && err.response?.status === 409)) throw describeError(err);
    }
    try {
      await axios.put(`${this.eventsUrl(calendarId)}/${event.id}`, event, { headers, timeout: REQUEST_TIMEOUT_MS });
    } catch (err) {
      throw describeError(err);
    }
    log.info(`Updated the Google Calendar event of raid ${input.raidId}`);
    return true;
  }

  /**
   * Removes a raid's event. An event that doesn't exist (404) or is already
   * deleted (410) counts as removed. Returns false when the integration is
   * off. Throws on other API errors; callers treat it as non-fatal.
   */
  static async removeRaid(raidId: number): Promise<boolean> {
    const key = this.loadKey();
    const calendarId = process.env.GOOGLE_CALENDAR_ID?.trim();
    if (!key || !calendarId) return false;

    const token = await this.accessToken(key);
    try {
      await axios.delete(`${this.eventsUrl(calendarId)}/${raidEventId(raidId)}`, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      const status = isAxiosError(err) ? err.response?.status : undefined;
      if (status === 404 || status === 410) return true;
      throw describeError(err);
    }
    log.info(`Removed raid ${raidId} from Google Calendar`);
    return true;
  }
}

/**
 * Google's error body says what's wrong (e.g. calendar not shared with the
 * service account); the bare axios message doesn't.
 */
function describeError(err: unknown): unknown {
  if (isAxiosError(err) && err.response) {
    return new Error(
      `Google Calendar returned ${err.response.status}: ${JSON.stringify(err.response.data?.error ?? err.response.data)}`
    );
  }
  return err;
}
