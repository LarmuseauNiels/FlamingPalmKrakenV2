import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { captureJobs } from "./helpers/cron";
import { settle, withEnv } from "./helpers/env";
import { fakeInteraction, componentsOf } from "./helpers/discord";
import { raidWorld } from "./helpers/raids";
import { TimeParser } from "../utils/TimeParser";
import { OTHER_TIMEZONE, buildTimezonePicker, offerTimezoneOnce } from "../modules/TimezonePrompt";
import { DISCORD_IDS, assertRequiredEnv } from "../utils/config";
import clientReady from "../events/clientReady";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test("typed dates are read day first, in the given timezone, without asking the AI", async () => {
  const w = raidWorld();
  w.client.ollamaAI.parseDate = async (input: string) => assert.fail(`asked the AI about ${input}`);
  const cases: [string, string, string][] = [
    ["2026-07-03 18:30", "Europe/Brussels", "2026-07-03T16:30:00.000Z"],
    ["03/07/2026 18:30", "Europe/Brussels", "2026-07-03T16:30:00.000Z"],
    ["03/12/2026 18:30", "Europe/Brussels", "2026-12-03T17:30:00.000Z"],
    ["March 15 2027 6:30pm", "America/New_York", "2027-03-15T22:30:00.000Z"],
    ["15 March 2027 6:30 PM", "UTC", "2027-03-15T18:30:00.000Z"],
    ["03/07 18:30", "UTC", "2026-07-03T18:30:00.000Z"],
    ["18:30", "Asia/Tokyo", "2026-06-10T09:30:00.000Z"],
    ["03/07/2026", "UTC", "2026-07-03T00:00:00.000Z"],
  ];
  for (const [input, zone, expected] of cases) {
    assert.equal((await TimeParser.parse(input, zone)).toISOString(), expected, `${input} in ${zone}`);
  }
});

test("a time without a date is on the member's day", async () => {
  raidWorld();
  const at = async (now: string, zone: string) => {
    mock.timers.reset();
    mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
    return (await TimeParser.parse("23:00", zone)).format("YYYY-MM-DD HH:mm");
  };
  // 20:30 on the 10th in New York, half past midnight on the 11th in Brussels.
  assert.equal(await at("2026-06-11T00:30:00Z", "America/New_York"), "2026-06-10 23:00");
  assert.equal(await at("2026-06-10T22:30:00Z", "Europe/Brussels"), "2026-06-11 23:00");
});

test("anything else goes to the AI; without an answer the date is invalid", async () => {
  const w = raidWorld();
  w.client.ollamaAI.parseDate = async (input: string, zone: string) => {
    assert.deepEqual([input, zone], ["friday 8pm", "Europe/Brussels"]);
    return "2026-06-12T20:00:00+02:00";
  };
  assert.equal((await TimeParser.parse("friday 8pm", "Europe/Brussels")).toISOString(), "2026-06-12T18:00:00.000Z");
  w.client.ollamaAI.parseDate = async () => null;
  assert.equal((await TimeParser.parse("31/02/2026 10:00", "UTC")).isValid(), false);
  w.client.ollamaAI.parseDate = async () => { throw new Error("down"); };
  assert.equal((await TimeParser.parse("whenever", "UTC")).isValid(), false);
});

test("in December, a January date without a year is next January", async () => {
  raidWorld();
  mock.timers.setTime(Date.parse("2026-12-20T12:00:00Z"));
  assert.equal((await TimeParser.parse("03/01 20:00", "UTC")).toISOString(), "2027-01-03T20:00:00.000Z");
});

test("a left out year is this one, or next year's when that is long gone", async () => {
  const w = raidWorld();
  const cases: [now: string, input: string, zone: string, expected: string | null][] = [
    ["2026-12-20T12:00:00Z", "January 3 8:00 PM", "America/New_York", "2027-01-04T01:00:00.000Z"],
    ["2026-12-20T12:00:00Z", "3 January", "UTC", "2027-01-03T00:00:00.000Z"],
    // Only just past, or typed with its year: still past.
    ["2026-12-20T12:00:00Z", "19/12 20:00", "UTC", "2026-12-19T20:00:00.000Z"],
    ["2026-12-20T12:00:00Z", "03/01/2026 20:00", "UTC", "2026-01-03T20:00:00.000Z"],
    ["2026-01-05T12:00:00Z", "28/12 20:00", "UTC", "2026-12-28T20:00:00.000Z"],
    // New Year's Eve in one zone, New Year's Day in the other.
    ["2026-12-31T23:30:00Z", "01/01 20:00", "Europe/Brussels", "2027-01-01T19:00:00.000Z"],
    ["2027-01-01T02:00:00Z", "31/12 23:00", "America/New_York", "2027-01-01T04:00:00.000Z"],
    // 2028 is a leap year, 2026 and 2027 aren't.
    ["2027-12-20T12:00:00Z", "29/02 20:00", "UTC", "2028-02-29T20:00:00.000Z"],
    ["2028-02-01T12:00:00Z", "29/02 20:00", "UTC", "2028-02-29T20:00:00.000Z"],
    ["2026-02-01T12:00:00Z", "29/02 20:00", "UTC", null],
    // The clocks change on 28 March 2027 and 25 October 2026, between now and then.
    ["2026-12-20T12:00:00Z", "28/03 20:00", "Europe/Brussels", "2027-03-28T18:00:00.000Z"],
    ["2026-10-24T22:30:00Z", "20:00", "Europe/Brussels", "2026-10-25T19:00:00.000Z"],
  ];
  w.client.ollamaAI.parseDate = async () => null;
  for (const [now, input, zone, expected] of cases) {
    mock.timers.setTime(Date.parse(now));
    const parsed = await TimeParser.parse(input, zone);
    assert.equal(parsed.isValid() ? parsed.toISOString() : null, expected, `${input} in ${zone} at ${now}`);
  }
});

test("the timezone picker puts likely zones first, shows their clocks, and fits a menu", () => {
  raidWorld();
  const options = (locale?: string) => componentsOf({ components: [buildTimezonePicker("x", locale)] })[0].options;
  assert.deepEqual(options("en-US").slice(0, 2).map((o: any) => [o.value, o.label]), [
    ["America/New_York", "08:00 — America/New York"],
    ["America/Chicago", "07:00 — America/Chicago"],
  ]);
  assert.equal(options("nl")[0].value, "Europe/Brussels");
  for (const locale of [undefined, "xx", "de", "es-419", "uk", "zh-CN"]) {
    const values = options(locale).map((o: any) => o.value);
    assert.ok(values.length <= 25);
    assert.equal(new Set(values).size, values.length, "Discord refuses duplicate values");
    assert.equal(values[values.length - 1], OTHER_TIMEZONE);
  }
});

test("the timezone question is asked once, even with two quick clicks, and never breaks the action", async () => {
  const w = raidWorld();
  const interactions = [1, 2].map(() => fakeInteraction("button", { user: "m1" }));
  for (const i of interactions) await i.reply("done");
  await Promise.all(interactions.map(offerTimezoneOnce));
  assert.equal(interactions.flatMap((i) => i.answers).length, 3);
  w.db.before("members.findUnique", () => { throw new Error("db down"); });
  await offerTimezoneOnce(interactions[0]);
});

test("the bot says what is missing before it starts", async () => {
  await withEnv({ TOKEN: undefined, DATABASE_URL: " " }, () => {
    assert.throws(assertRequiredEnv, /TOKEN, DATABASE_URL$/);
  });
});

test("after login the channels are found and every scheduled job starts, whatever fails", async () => {
  const w = raidWorld();
  const { client } = w;
  Object.assign(client, { on() {}, logChannel: undefined, lfg: undefined, updateChannel: undefined });
  const byId = (id: string) => ({ id, name: id });
  for (const id of [DISCORD_IDS.logChannel, DISCORD_IDS.updateChannel, DISCORD_IDS.lfgChannel]) w.channels.set(id, byId(id));
  w.guild.invites.fetch = async () => { throw new Error("Missing Permissions"); };
  const jobs = await withEnv({ REGISTER_COMMANDS_ON_START: "false" }, () =>
    captureJobs(async () => {
      new clientReady().execute(client);
      await settle();
    })
  );
  assert.deepEqual([client.logChannel.id, client.updateChannel.id, client.lfg.id], [DISCORD_IDS.logChannel, DISCORD_IDS.updateChannel, DISCORD_IDS.lfgChannel]);
  assert.deepEqual(jobs.map((j) => j.expression).sort(), ["15 * * * * *", "0 0 21 * * 6", "0 40 4 * * *", "10 * * * * *", "30 0,15,30,45 * * * *"].sort());
});
