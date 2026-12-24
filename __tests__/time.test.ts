import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { captureJobs } from "./helpers/cron";
import { settle, withEnv } from "./helpers/env";
import { fakeInteraction, componentsOf } from "./helpers/discord";
import { raidWorld } from "./helpers/raids";
import { TIME_SCENARIOS } from "./helpers/timeScenarios";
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
  w.client.ollamaAI.rewriteDate = async (input: string) => assert.fail(`asked the AI about ${input}`);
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
  w.client.ollamaAI.rewriteDate = async (input: string, zone: string) => {
    assert.deepEqual([input, zone], ["fridya 8pm", "Europe/Brussels"]);
    return "friday 20:00";
  };
  assert.equal((await TimeParser.parse("fridya 8pm", "Europe/Brussels")).toISOString(), "2026-06-12T18:00:00.000Z");
  w.client.ollamaAI.rewriteDate = async () => null;
  assert.equal((await TimeParser.parse("31/02/2026 10:00", "UTC")).isValid(), false);
  w.client.ollamaAI.rewriteDate = async () => { throw new Error("down"); };
  assert.equal((await TimeParser.parse("whenever", "UTC")).isValid(), false);
});

test("rules alone read every plainly worded time, and leave the rest to the AI instead of guessing", () => {
  for (const { now, zone, input, expected, needsAi } of TIME_SCENARIOS) {
    const parsed = TimeParser.parseLocal(input, zone, new Date(now));
    const got = parsed?.isValid() ? parsed.valueOf() : null;
    if (needsAi && got === null) continue;
    assert.equal(got, expected && Date.parse(expected), `${JSON.stringify(input)} in ${zone} at ${now}`);
  }
});

test("weeks after a weekday, and the nth weekday of a month", () => {
  const cases: [string, string | null][] = [
    ["2 weeks after sunday 20:00", "2027-01-10 20:00"],
    ["two weeks from sunday 8pm", "2027-01-10 20:00"],
    ["a week from sunday at 8pm", "2027-01-03 20:00"],
    ["1 week after thursday 10:00", "2027-01-07 10:00"],
    ["first friday of january 21:00", "2027-01-01 21:00"],
    ["2nd saturday of january 21:00", "2027-01-09 21:00"],
    ["last sunday of march 20:00", "2027-03-28 20:00"],
    ["last thursday of december 20:00", "2026-12-31 20:00"],
    ["first friday of december 21:00", "2027-12-03 21:00"],
    ["2 weeks after next sunday 20:00", "2027-01-10 20:00"],
  ];
  for (const [input, expected] of cases) {
    const parsed = TimeParser.parseLocal(input, "Europe/Brussels", new Date("2026-12-24T11:03:00Z"));
    assert.equal(parsed?.format("YYYY-MM-DD HH:mm") ?? null, expected, input);
  }
});

test("wording that chrono misreads is read right or left to the AI, never wrong", () => {
  const thursday = "2026-12-24T11:03:00Z";
  // [input, right answer in Brussels, null when it must be left alone, now]
  const cases: [string, string | null, string?][] = [
    ["sunday – 8pm", "2026-12-27 20:00"],
    ["27/12/2026 – 20:00", "2026-12-27 20:00"],
    ["friday to sunday 8pm", null],
    ["friday until 8pm", null],
    ["this week friday 8pm", "2026-12-25 20:00"],
    ["this week sunday 8pm", "2026-12-27 20:00"],
    ["2 weeks after sunday 27/12 8pm", null],
    ["dec 27-28 8pm", null],
    ["jan 3-5 8pm", null],
    ["27/12 2000", null],
    ["dec 27 20", null],
    ["december 26 27", null],
    ["tonight midnight", "2026-12-25 00:00"],
    ["midnight", "2026-12-25 00:00"],
    ["in 2 days midnight", "2026-12-26 00:00"],
    ["overmorgen midnight", "2026-12-26 00:00"],
    ["tonight 1am", "2026-12-25 01:00"],
    ["sunday night 1am", null],
    ["sunday 8pm +2", null],
    ["20:00 +2", null],
    ["15 to 9pm", null],
    ["1 hour before sunday", null],
    ["sunday before 8pm", null],
    ["zondag 8 uur", null],
    ["next next sunday 8pm", null],
    ["this weekend 23:00", null],
    ["zondag morgen 10:00", "2026-12-27 10:00"],
    ["27 januari 20u", "2027-01-27 20:00"],
    ["za 20u", "2026-12-26 20:00"],
    ["komende zondag 20u", "2026-12-27 20:00"],
    ["over 2 uur", "2026-12-24 14:03"],
    ["27-12 20:00", "2026-12-27 20:00"],
    ["27.12 20.30", "2026-12-27 20:30"],
    ["27-12", "2026-12-27 00:00"],
    ["thursday 8pm EST", "2026-12-25 02:00", "2026-12-25T00:00:00Z"],
    ["in 1 hour", "2026-03-29 03:30", "2026-03-29T00:30:00Z"],
  ];
  for (const [input, right, now] of cases) {
    const parsed = TimeParser.parseLocal(input, "Europe/Brussels", new Date(now ?? thursday));
    assert.equal(parsed?.format("YYYY-MM-DD HH:mm") ?? null, right, input);
  }
});

test("an AI rewrite that changes what was typed is refused; a right one isn't", () => {
  const now = new Date("2026-12-24T11:03:00Z");
  const faithful = (input: string, phrase: string) =>
    TimeParser.isFaithful(input, phrase, TimeParser.parseLocal(phrase, "Europe/Brussels", now)!, now);
  const refused: [string, string][] = [
    ["27/12/2027 around 9", "27/12 21:00"],
    ["27/12 at 9", "27/11 21:00"],
    ["jan 5th around nine at night", "05/02 21:00"],
    ["the 27th 9ish", "28 december 21:00"],
    ["the 28th at 8ish", "sunday 20:00"],
    ["friday 1 january 8 in the evening", "friday 20:00"],
    ["friday next week at 8", "friday 20:00"],
    ["somewhere tomorrow around nine at night", "today 21:00"],
    ["not sunday 8pm", "sunday 20:00"],
    ["31/02 at 8pm", "31/01 20:00"],
    ["10 man raid 27 december 20u or so", "10/12 20:00"],
  ];
  const kept: [string, string][] = [
    ["new years eve at 10", "31/12 22:00"],
    ["new years eve 2026 around 10", "31/12 22:00"],
    ["oudejaarsavond 22 uur", "31/12 22:00"],
    ["sunday 8pm EST-ish", "sunday 20:00 EST"],
    ["wed like to go tomorrow 9pm", "tomorrow 21:00"],
    ["tomorrow, i sat out last time, 8pm", "tomorrow 20:00"],
    ["tomorrow 9ish, not sunday", "tomorrow 21:00"],
    ["the first of january 8ish", "01/01 20:00"],
    ["the day before sunday around 8pm", "saturday 20:00"],
    ["friday next week at 8", "friday next week 20:00"],
    ["maybe the 27th of december, 9ish", "27/12 21:00"],
  ];
  for (const [input, phrase] of refused) assert.equal(faithful(input, phrase), false, `${input} -> ${phrase}`);
  for (const [input, phrase] of kept) assert.equal(faithful(input, phrase), true, `${input} -> ${phrase}`);
});

test("the AI's wording is only used when it keeps the day that was typed", async () => {
  const w = raidWorld();
  mock.timers.setTime(Date.parse("2026-12-24T11:03:00Z"));
  const cases: [input: string, phrase: string, expected: string | null][] = [
    ["can we do sundya or so, 8pm", "sunday 20:00", "2026-12-27T19:00:00.000Z"],
    ["zondagavond om acht", "sunday 20:00", "2026-12-27T19:00:00.000Z"],
    ["new years eve 10pm", "31/12 22:00", "2026-12-31T21:00:00.000Z"],
    // The live bug: Sunday became Monday the 28th.
    ["lets do sunday 8pm", "28/12/2026 20:00", null],
    ["lets do sunday 8pm", "monday 20:00", null],
    ["zondagavond om acht", "28/12 20:00", null],
    ["ergens 27 dec 20:00", "27/12/2024 20:00", null],
    ["the 31/02/2026 or so", "28/02/2027", null],
    ["lets do sunday 8pm", "Sure! That is sunday", null],
  ];
  for (const [input, phrase, expected] of cases) {
    w.client.ollamaAI.rewriteDate = async () => phrase;
    const parsed = await TimeParser.parse(input, "Europe/Brussels");
    assert.equal(parsed.isValid() ? parsed.toISOString() : null, expected, `${input} -> ${phrase}`);
  }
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
  w.client.ollamaAI.rewriteDate = async () => null;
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
