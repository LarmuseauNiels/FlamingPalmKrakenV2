import "./helpers/env";
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import axios, { AxiosError, AxiosHeaders } from "axios";
import { settle } from "./helpers/env";
import { inHours, raidWorld } from "./helpers/raids";
import { GoogleCalendar } from "../modules/GoogleCalendar";
import { RAID_EXPIRY_DAYS, RaidScheduler } from "../modules/RaidScheduler";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function googleError(status: number, message: string): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError(`status ${status}`, "ERR", config, null, { status, statusText: "", headers: {}, config, data: { error: { message } } });
}

/** The calendar as Google keeps it: events by id. */
let events: Map<string, any>;
let failWith: Error | null;

beforeEach(() => {
  process.env.GOOGLE_CALENDAR_ID = "test@group.calendar.google.com";
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "bot@x.iam.gserviceaccount.com", private_key: privateKey });
  (GoogleCalendar as any).key = undefined;
  (GoogleCalendar as any).token = null;
  events = new Map();
  failWith = null;
  const idOf = (url: string) => url.split("/").pop()!;
  mock.method(axios, "post", async (url: string, event: any) => {
    if (url.includes("oauth2")) return { data: { access_token: "tok", expires_in: 3600 } };
    if (failWith) throw failWith;
    if (events.has(event.id)) throw googleError(409, "duplicate");
    events.set(event.id, event);
    return { data: {} };
  });
  mock.method(axios, "put", async (url: string, event: any) => {
    if (failWith) throw failWith;
    events.set(idOf(url), event);
    return { data: {} };
  });
  mock.method(axios, "delete", async (url: string) => {
    if (failWith) throw failWith;
    if (!events.delete(idOf(url))) throw googleError(404, "Not Found");
    return { data: {} };
  });
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  delete process.env.GOOGLE_CALENDAR_ID;
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  (GoogleCalendar as any).key = undefined;
});

/** settle() with room for signing the token. */
const finish = () => settle(60);
const BOOKED = { status: 3, min: 2, players: ["m1", "m2"], options: [{ id: 1, at: inHours(3) }, { id: 2, at: inHours(5), selected: true }] };

test("a booked raid lands on the calendar with its players by server name", async () => {
  const w = raidWorld([{ status: 2, min: 2, title: "Deep Dungeon", players: ["m1", "m2", "m3"], options: [{ id: 1, at: inHours(5), votes: ["m1", "m2"] }] }]);
  w.members.get("m1").displayName = "Captain";
  w.members.delete("m3");
  await RaidScheduler.checkSchedules();
  await finish();
  const event = events.get("fpgraid7");
  assert.equal(event.summary, "Raid: Deep Dungeon");
  assert.equal(event.start.dateTime, inHours(5).toISOString());
  assert.match(event.description, /Participants \(3\): Captain, Player2, unknown member/);
  assert.equal(event.location, "Discord #lfg");
});

test("a calendar that is down doesn't stop a booking or a closing", async () => {
  failWith = new Error("socket hang up");
  const w = raidWorld([{ id: 1, ...BOOKED, status: 2, options: [{ id: 1, at: inHours(5), votes: ["m1", "m2"] }] }, { id: 2, status: 1, players: ["m3"] }]);
  await RaidScheduler.checkSchedules();
  await RaidScheduler.closeRaid(2, "m8");
  await finish();
  assert.deepEqual([w.raid(1)!.Status, w.raid(2)!.Status], [3, 4]);
  for (const id of ["m1", "m2", "m3"]) assert.equal(w.dmsTo(id).length, 1);
});

test("an admin edit brings the calendar in line: title, status and removal", async () => {
  const w = raidWorld([BOOKED]);
  await RaidScheduler.syncGoogleCalendar(7);
  assert.equal(events.get("fpgraid7").start.dateTime, inHours(5).toISOString(), "the picked time, not the first");
  w.raid()!.Title = "Deeper Dungeon";
  await RaidScheduler.syncGoogleCalendar(7);
  assert.equal(events.get("fpgraid7").summary, "Raid: Deeper Dungeon");
  w.raid()!.Status = 2;
  await RaidScheduler.syncGoogleCalendar(7);
  assert.equal(events.size, 0);
  events.set("fpgraid99", {});
  await RaidScheduler.syncGoogleCalendar(99);
  assert.equal(events.size, 0, "a raid that no longer exists");
});

test("a failing sync never throws into the admin's request", async () => {
  raidWorld([BOOKED]);
  failWith = googleError(403, "calendar not shared");
  await RaidScheduler.syncGoogleCalendar(7);
  assert.equal(events.size, 0);
});

test("cancelled, closed and expired raids come off the calendar", async () => {
  const w = raidWorld([
    { id: 1, status: 2, min: 2, players: ["m1"], options: [{ id: 1, at: inHours(-1) }] },
    { id: 2, status: 1, players: ["m1"] },
    { id: 3, status: 1, players: ["m1"], idleSince: inHours(-24 * RAID_EXPIRY_DAYS - 1) },
  ]);
  for (const id of [1, 2, 3, 4]) events.set(`fpgraid${id}`, {});
  await RaidScheduler.checkSchedules();
  await RaidScheduler.closeRaid(2, "m8");
  await RaidScheduler.expireStaleRaids();
  await finish();
  assert.deepEqual([1, 2, 3].map((id) => w.raid(id)!.Status), [4, 4, 4]);
  assert.deepEqual([...events.keys()], ["fpgraid4"]);
});

test("without a calendar nothing is asked of Google", async () => {
  delete process.env.GOOGLE_CALENDAR_ID;
  raidWorld([BOOKED]);
  await RaidScheduler.syncGoogleCalendar(7);
  RaidScheduler.removeFromGoogleCalendar(7);
  await finish();
  assert.equal((axios.post as any).mock.callCount() + (axios.delete as any).mock.callCount(), 0);
});

test("errors say what Google objected to, or why it couldn't be reached", async () => {
  const input = { raidId: 7, title: "x", start: inHours(5), participants: [], location: "x" };
  events.set("fpgraid7", {});
  mock.method(axios, "put", async () => { throw googleError(403, "calendar not shared"); });
  await assert.rejects(GoogleCalendar.addRaid(input), /403.*calendar not shared/);
  failWith = new Error("socket hang up");
  await assert.rejects(GoogleCalendar.addRaid(input), /socket hang up/);
});
