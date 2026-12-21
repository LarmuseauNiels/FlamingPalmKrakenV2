import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import axios, { AxiosError, AxiosHeaders } from "axios";
import {
  buildRaidEvent,
  GoogleCalendar,
  parseServiceAccountKey,
  raidEventId,
  RAID_DURATION_MS,
} from "../modules/GoogleCalendar";
import { calendarActionFor } from "../modules/RaidScheduler";

test("a raid event runs two hours and lists the participants", () => {
  const start = new Date("2026-12-05T19:00:00Z");
  const event = buildRaidEvent({
    raidId: 42,
    title: "Deep Rock",
    start,
    participants: ["Alice", "Bob"],
    location: "Discord #lfg",
  });
  assert.equal(event.summary, "Raid: Deep Rock");
  assert.equal(event.start.dateTime, "2026-12-05T19:00:00.000Z");
  assert.equal(new Date(event.end.dateTime).getTime() - start.getTime(), RAID_DURATION_MS);
  assert.match(event.description, /Participants \(2\): Alice, Bob/);
  assert.equal(event.location, "Discord #lfg");
});

test("event IDs only use characters Google accepts", () => {
  for (const id of [1, 42, 99999]) {
    const eventId = raidEventId(id);
    assert.match(eventId, /^[0-9a-v]{5,1024}$/);
  }
  assert.notEqual(raidEventId(1), raidEventId(11));
});

test("the service account key is read as raw JSON or base64", () => {
  const json = JSON.stringify({ client_email: "bot@x.iam.gserviceaccount.com", private_key: "KEY", type: "service_account" });
  assert.equal(parseServiceAccountKey(json).client_email, "bot@x.iam.gserviceaccount.com");
  assert.equal(parseServiceAccountKey(Buffer.from(json).toString("base64")).private_key, "KEY");
});

test("a key without client_email or private_key is refused", () => {
  assert.throws(() => parseServiceAccountKey(JSON.stringify({ client_email: "a" })), /private_key/);
  assert.throws(() => parseServiceAccountKey("not json at all"), /not valid JSON/);
});

// --- HTTP layer mocked: the token endpoint and the Calendar API -------------

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const CALENDAR_ID = "test@group.calendar.google.com";
const EVENTS_URL = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}/events`;

function httpError(status: number): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, null, {
    status,
    statusText: "",
    headers: {},
    config,
    data: { error: { code: status, message: "nope" } },
  });
}

/** Token requests succeed; Calendar API calls go to `api`. */
function mockHttp(api: { post?: (url: string) => unknown; put?: (url: string) => unknown; delete?: (url: string) => unknown }) {
  const calls: { method: string; url: string; timeout?: number; auth?: string }[] = [];
  const record = (method: string, url: string, config: any) =>
    calls.push({ method, url, timeout: config?.timeout, auth: config?.headers?.Authorization });
  mock.method(axios, "post", async (url: string, _body: unknown, config: any) => {
    if (url === "https://oauth2.googleapis.com/token") return { data: { access_token: "tok", expires_in: 3600 } };
    record("POST", url, config);
    return api.post ? api.post(url) : { data: {} };
  });
  mock.method(axios, "put", async (url: string, _body: unknown, config: any) => {
    record("PUT", url, config);
    return api.put ? api.put(url) : { data: {} };
  });
  mock.method(axios, "delete", async (url: string, config: any) => {
    record("DELETE", url, config);
    return api.delete ? api.delete(url) : { data: {} };
  });
  return calls;
}

const input = { raidId: 42, title: "Deep Rock", start: new Date("2026-12-05T19:00:00Z"), participants: [], location: "x" };

beforeEach(() => {
  process.env.GOOGLE_CALENDAR_ID = CALENDAR_ID;
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "bot@x.iam.gserviceaccount.com", private_key: privateKey });
  // Forget the cached key and token between tests.
  (GoogleCalendar as any).key = undefined;
  (GoogleCalendar as any).token = null;
});

afterEach(() => {
  mock.restoreAll();
  delete process.env.GOOGLE_CALENDAR_ID;
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
});

test("removeRaid deletes the raid's event with the bearer token and a timeout", async () => {
  const calls = mockHttp({});
  assert.equal(await GoogleCalendar.removeRaid(42), true);
  assert.deepEqual(calls, [{ method: "DELETE", url: `${EVENTS_URL}/fpgraid42`, timeout: 10_000, auth: "Bearer tok" }]);
});

test("removeRaid treats a missing (404) or already deleted (410) event as removed", async () => {
  for (const status of [404, 410]) {
    mockHttp({ delete: () => Promise.reject(httpError(status)) });
    assert.equal(await GoogleCalendar.removeRaid(7), true);
    mock.restoreAll();
  }
});

test("removeRaid surfaces other API errors with Google's message", async () => {
  mockHttp({ delete: () => Promise.reject(httpError(403)) });
  await assert.rejects(GoogleCalendar.removeRaid(7), /Google Calendar returned 403: .*nope/);
});

test("removeRaid and addRaid do nothing when the integration is off", async () => {
  delete process.env.GOOGLE_CALENDAR_ID;
  const calls = mockHttp({});
  assert.equal(await GoogleCalendar.removeRaid(7), false);
  assert.equal(await GoogleCalendar.addRaid(input), false);
  assert.equal(calls.length, 0);
});

test("a broken key turns the integration off instead of throwing", () => {
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = "not json at all";
  mock.method(console, "error", () => {});
  assert.equal(GoogleCalendar.isEnabled(), false);
});

test("addRaid inserts a new event", async () => {
  const calls = mockHttp({});
  assert.equal(await GoogleCalendar.addRaid(input), true);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`POST ${EVENTS_URL}`]);
});

test("addRaid updates the event when it already exists (e.g. removed before, or a new time)", async () => {
  const calls = mockHttp({ post: () => Promise.reject(httpError(409)) });
  assert.equal(await GoogleCalendar.addRaid(input), true);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`POST ${EVENTS_URL}`, `PUT ${EVENTS_URL}/fpgraid42`]);
  // The update revives an event that Google keeps as "cancelled".
  assert.equal(buildRaidEvent(input).status, "confirmed");
});

test("the access token is fetched once and reused", async () => {
  mockHttp({});
  await GoogleCalendar.removeRaid(1);
  await GoogleCalendar.removeRaid(2);
  const tokenCalls = (axios.post as any).mock.calls.filter((c: any) => c.arguments[0].includes("oauth2"));
  assert.equal(tokenCalls.length, 1);
});

test("only a Scheduled raid with a selected time belongs on the calendar", () => {
  const start = new Date("2026-12-05T19:00:00Z");
  const selected = [{ IsSelected: true, Timestamp: start }];
  assert.deepEqual(calendarActionFor({ Status: 3, RaidSchedulingOption: selected }), { action: "add", start });
  for (const Status of [1, 2, 4, 5, null]) {
    assert.deepEqual(calendarActionFor({ Status, RaidSchedulingOption: selected }), { action: "remove" });
  }
  assert.deepEqual(calendarActionFor({ Status: 3, RaidSchedulingOption: [] }), { action: "remove" });
  assert.deepEqual(
    calendarActionFor({ Status: 3, RaidSchedulingOption: [{ IsSelected: false, Timestamp: start }] }),
    { action: "remove" }
  );
});
