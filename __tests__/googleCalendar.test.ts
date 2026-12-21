import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRaidEvent,
  parseServiceAccountKey,
  raidEventId,
  RAID_DURATION_MS,
} from "../modules/GoogleCalendar";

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
