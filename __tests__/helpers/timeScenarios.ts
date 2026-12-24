/**
 * What a member types, when and where they type it, and the moment it has to mean.
 * Written from the rules rather than from the parser's output, so it can catch the
 * parser being wrong. Expected values were computed with Python's zoneinfo.
 */
export interface TimeScenario {
  group: string;
  /** UTC ISO */
  now: string;
  zone: string;
  input: string;
  /** UTC ISO, or null when the input must be rejected. */
  expected: string | null;
  /** Wording too loose for a rule-based parser. */
  needsAi?: true;
}

const BRUSSELS = "Europe/Brussels";
const NEW_YORK = "America/New_York";
const TOKYO = "Asia/Tokyo";
const KOLKATA = "Asia/Kolkata";

type Row = [input: string, expected: string | null, needsAi?: true];

const at = (group: string, now: string, zone: string, rows: Row[]): TimeScenario[] =>
  rows.map(([input, expected, needsAi]) => ({ group, now, zone, input, expected, ...(needsAi && { needsAi }) }));

export const TIME_SCENARIOS: TimeScenario[] = [
  // Thu 12:03
  ...at("reported bug", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["sunday 8pm", "2026-12-27T19:00:00Z"],
  ]),
  // Thu 12:03
  ...at("time notation", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["sunday 8 pm", "2026-12-27T19:00:00Z"],
    ["Sunday 8PM", "2026-12-27T19:00:00Z"],
    ["sunday 8.30pm", "2026-12-27T19:30:00Z"],
    ["sunday 8p.m.", "2026-12-27T19:00:00Z"],
    ["sunday 20h", "2026-12-27T19:00:00Z"],
    ["sunday 20h30", "2026-12-27T19:30:00Z"],
    ["sunday 20u", "2026-12-27T19:00:00Z"],
    ["sunday 20u30", "2026-12-27T19:30:00Z"],
    ["sunday 09:15", "2026-12-27T08:15:00Z"],
  ]),
  // Thu 12:03; "midnight" with a date is the start of that date, like 12am
  ...at("noon and midnight", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["sunday noon", "2026-12-27T11:00:00Z"],
    ["tomorrow at noon", "2026-12-25T11:00:00Z"],
    ["sunday 12:30am", "2026-12-26T23:30:00Z"],
    ["27/12/2026 12am", "2026-12-26T23:00:00Z"],
    ["27/12/2026 midnight", "2026-12-26T23:00:00Z"],
  ]),
  // Thu 12:03
  ...at("weekday", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["monday 8pm", "2026-12-28T19:00:00Z"],
    ["tuesday 20:00", "2026-12-29T19:00:00Z"],
    ["wednesday 8pm", "2026-12-30T19:00:00Z"],
    ["thursday 8pm", "2026-12-24T19:00:00Z"],
    ["thursday 11:00", "2026-12-31T10:00:00Z"],
    ["friday 8pm", "2026-12-25T19:00:00Z"],
    ["this sunday 8pm", "2026-12-27T19:00:00Z"],
    ["on monday at 7pm", "2026-12-28T18:00:00Z"],
    ["next friday 8pm", "2026-12-25T19:00:00Z"],
    ["next thursday 8pm", "2026-12-31T19:00:00Z"],
    ["friday next week 8pm", "2027-01-01T19:00:00Z"],
    ["next week friday 20:00", "2027-01-01T19:00:00Z"],
  ]),
  // Mon 10:00
  ...at("weekday", "2026-06-15T08:00:00Z", BRUSSELS, [
    ["monday 9am", "2026-06-22T07:00:00Z"],
    ["monday 8pm", "2026-06-15T18:00:00Z"],
    ["next monday 8pm", "2026-06-22T18:00:00Z"],
    ["tuesday 8pm", "2026-06-16T18:00:00Z"],
    ["friday 8pm", "2026-06-19T18:00:00Z"],
    ["sunday 8pm", "2026-06-21T18:00:00Z"],
    ["friday next week 8pm", "2026-06-26T18:00:00Z"],
  ]),
  // Wed 18:30
  ...at("weekday", "2026-09-09T16:30:00Z", BRUSSELS, [
    ["wednesday 6pm", "2026-09-16T16:00:00Z"],
    ["wednesday 19:00", "2026-09-09T17:00:00Z"],
    ["saturday 14:00", "2026-09-12T12:00:00Z"],
    ["monday 21:30", "2026-09-14T19:30:00Z"],
  ]),
  // Sun 15:00; Sunday closes the week: "next week" starts tomorrow
  ...at("weekday", "2026-06-21T13:00:00Z", BRUSSELS, [
    ["sunday 2pm", "2026-06-28T12:00:00Z"],
    ["sunday 8pm", "2026-06-21T18:00:00Z"],
    ["next sunday 8pm", "2026-06-28T18:00:00Z"],
    ["friday next week 8pm", "2026-06-26T18:00:00Z"],
  ]),
  // Thu 12:03
  ...at("order and separators", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["8pm on sunday", "2026-12-27T19:00:00Z"],
    ["20:00 friday", "2026-12-25T19:00:00Z"],
    ["sunday @ 8pm", "2026-12-27T19:00:00Z"],
    ["sunday, 8pm", "2026-12-27T19:00:00Z"],
    ["  sunday   8pm ", "2026-12-27T19:00:00Z"],
  ]),
  // Thu 12:03
  ...at("abbreviations", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["sun 8pm", "2026-12-27T19:00:00Z"],
    ["tues 8pm", "2026-12-29T19:00:00Z"],
    ["weds 8pm", "2026-12-30T19:00:00Z"],
    ["tmrw 8pm", "2026-12-25T19:00:00Z"],
    ["tmr 20:00", "2026-12-25T19:00:00Z"],
  ]),
  // Thu 12:03
  ...at("relative day", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["20:00", "2026-12-24T19:00:00Z"],
    ["10:00", "2026-12-24T09:00:00Z"],
    ["today 20:00", "2026-12-24T19:00:00Z"],
    ["tonight 8pm", "2026-12-24T19:00:00Z"],
    ["tomorrow 8pm", "2026-12-25T19:00:00Z"],
    ["day after tomorrow 20:00", "2026-12-26T19:00:00Z"],
    ["in 3 days at 8pm", "2026-12-27T19:00:00Z"],
    ["in 2 weeks at 20:00", "2027-01-07T19:00:00Z"],
  ]),
  // Thu 12:03
  ...at("elapsed time", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["in 2 hours", "2026-12-24T13:03:00Z"],
    ["in 90 minutes", "2026-12-24T12:33:00Z"],
    ["in 36 hours", "2026-12-25T23:03:00Z"],
  ]),
  // Thu 12:03
  ...at("explicit date", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["27/12 20:00", "2026-12-27T19:00:00Z"],
    ["27/12/2026 20:00", "2026-12-27T19:00:00Z"],
    ["27-12-2026 8pm", "2026-12-27T19:00:00Z"],
    ["27.12.2026 20:00", "2026-12-27T19:00:00Z"],
    ["2026-12-27 20:00", "2026-12-27T19:00:00Z"],
    ["27th december 8pm", "2026-12-27T19:00:00Z"],
    ["december 27th at 8pm", "2026-12-27T19:00:00Z"],
    ["27 dec 20:00", "2026-12-27T19:00:00Z"],
    ["27 December 2026, 20:00", "2026-12-27T19:00:00Z"],
    ["sunday 27 december 8pm", "2026-12-27T19:00:00Z"],
    ["sunday 27/12/2026 20:00", "2026-12-27T19:00:00Z"],
    ["01/02/2027 20:00", "2027-02-01T19:00:00Z"],
    ["4/7/2027 20:00", "2027-07-04T18:00:00Z"],
  ]),
  // Thu 12:03; over 6 months ago rolls to next year, more recent stays
  ...at("missing year", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["3/1 20:00", "2027-01-03T19:00:00Z"],
    ["3 january 8pm", "2027-01-03T19:00:00Z"],
    ["1/6 20:00", "2027-06-01T18:00:00Z"],
    ["15/11 20:00", "2026-11-15T19:00:00Z"],
  ]),
  // Thu 12:03
  ...at("past date with year", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["15/03/2026 20:00", "2026-03-15T19:00:00Z"],
    ["2025-12-27 20:00", "2025-12-27T19:00:00Z"],
  ]),
  // Thu 12:03
  ...at("day without time", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["sunday", "2026-12-26T23:00:00Z"],
    ["thursday", "2026-12-30T23:00:00Z"],
    ["tomorrow", "2026-12-24T23:00:00Z"],
    ["27/12/2026", "2026-12-26T23:00:00Z"],
  ]),
  // Thu 12:03
  ...at("named zone", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["sunday 8pm UTC", "2026-12-27T20:00:00Z"],
    ["20:00 GMT", "2026-12-24T20:00:00Z"],
    ["sunday 8pm EST", "2026-12-28T01:00:00Z"],
    ["27/12/2026 20:00 PST", "2026-12-28T04:00:00Z"],
    ["sunday 20:00 cet", "2026-12-27T19:00:00Z"],
  ]),
  // Thu 06:03
  ...at("named zone", "2026-12-24T11:03:00Z", NEW_YORK, [
    ["sunday 8pm CET", "2026-12-27T19:00:00Z"],
    ["27/12/2026 20:00 UTC", "2026-12-27T20:00:00Z"],
  ]),
  // Mon 00:30, still Sunday in UTC
  ...at("late evening", "2026-06-14T22:30:00Z", BRUSSELS, [
    ["today 20:00", "2026-06-15T18:00:00Z"],
    ["monday 8pm", "2026-06-15T18:00:00Z"],
    ["sunday 8pm", "2026-06-21T18:00:00Z"],
  ]),
  // Thu 22:30, already Friday in UTC
  ...at("late evening", "2026-12-25T03:30:00Z", NEW_YORK, [
    ["thursday 11pm", "2026-12-25T04:00:00Z"],
    ["thursday 8pm", "2027-01-01T01:00:00Z"],
    ["tomorrow 8pm", "2026-12-26T01:00:00Z"],
  ]),
  // Mon 01:00, still Sunday in UTC
  ...at("Asia", "2026-06-14T16:00:00Z", TOKYO, [
    ["monday 9pm", "2026-06-15T12:00:00Z"],
    ["sunday 9pm", "2026-06-21T12:00:00Z"],
  ]),
  // Tue 00:30, still Monday in UTC
  ...at("Asia", "2026-06-15T19:00:00Z", KOLKATA, [
    ["today 20:00", "2026-06-16T14:30:00Z"],
    ["monday 8pm", "2026-06-22T14:30:00Z"],
    ["in 3 days at 8.30pm", "2026-06-19T15:00:00Z"],
  ]),
  // Thu 12:00
  ...at("year end", "2026-12-31T11:00:00Z", BRUSSELS, [
    ["tomorrow 20:00", "2027-01-01T19:00:00Z"],
    ["saturday 8pm", "2027-01-02T19:00:00Z"],
    ["thursday 23:00", "2026-12-31T22:00:00Z"],
  ]),
  // Fri 1 Jan 00:30, still 2026 in UTC
  ...at("year end", "2026-12-31T23:30:00Z", BRUSSELS, [
    ["today 20:00", "2027-01-01T19:00:00Z"],
    ["5/1 20:00", "2027-01-05T19:00:00Z"],
  ]),
  // Mon 12:00
  ...at("leap day", "2028-02-28T11:00:00Z", BRUSSELS, [
    ["tomorrow 8pm", "2028-02-29T19:00:00Z"],
    ["29/02 20:00", "2028-02-29T19:00:00Z"],
    ["in 2 days at 20:00", "2028-03-01T19:00:00Z"],
    ["29/02/2027 20:00", null],
  ]),
  // Sat 12:00; clocks go forward Sunday 29 March
  ...at("Brussels DST start", "2026-03-28T11:00:00Z", BRUSSELS, [
    ["sunday 01:00", "2026-03-29T00:00:00Z"],
    ["sunday 8pm", "2026-03-29T18:00:00Z"],
    ["in 2 days at 8pm", "2026-03-30T18:00:00Z"],
    ["in 24 hours", "2026-03-29T11:00:00Z"],
  ]),
  // Sun 01:30
  ...at("Brussels DST start", "2026-03-29T00:30:00Z", BRUSSELS, [
    ["in 2 hours", "2026-03-29T02:30:00Z"],
    ["in 90 minutes", "2026-03-29T02:00:00Z"],
  ]),
  // Sat 12:00; clocks go back Sunday 25 October
  ...at("Brussels DST end", "2026-10-24T10:00:00Z", BRUSSELS, [
    ["sunday 8pm", "2026-10-25T19:00:00Z"],
    ["tomorrow", "2026-10-24T22:00:00Z"],
    ["friday next week 20:00", "2026-10-30T19:00:00Z"],
  ]),
  // Sun 01:30
  ...at("Brussels DST end", "2026-10-24T23:30:00Z", BRUSSELS, [
    ["in 3 hours", "2026-10-25T02:30:00Z"],
  ]),
  // Sat 12:00; clocks go forward Sunday 8 March
  ...at("New York DST", "2026-03-07T17:00:00Z", NEW_YORK, [
    ["saturday 8pm", "2026-03-08T01:00:00Z"],
    ["sunday 8pm", "2026-03-09T00:00:00Z"],
  ]),
  // Sun 01:30
  ...at("New York DST", "2026-03-08T06:30:00Z", NEW_YORK, [
    ["in 2 hours", "2026-03-08T08:30:00Z"],
  ]),
  // Sat 12:00; clocks go back Sunday 1 November
  ...at("New York DST", "2026-10-31T16:00:00Z", NEW_YORK, [
    ["tomorrow 8pm", "2026-11-02T01:00:00Z"],
  ]),
  // Thu 12:03
  ...at("rejected", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["monday 27/12/2026 20:00", null],
    ["31/02/2026 10:00", null],
    ["31 april 2027 20:00", null],
    ["2026-02-30 20:00", null],
    ["25:00", null],
    ["20:75", null],
    ["dog", null],
    ["whenever", null],
    ["", null],
    ["raid 5", null],
    ["8 people", null],
    ["i sat this one out", null],
  ]),
  // Thu 12:03
  ...at("sentences", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["can we do sunday at 8pm please", "2026-12-27T19:00:00Z", true],
    ["lets raid tomorrow around 9pm if everyone is ok", "2026-12-25T20:00:00Z", true],
    ["how about the 27th at 8pm", "2026-12-27T19:00:00Z", true],
    ["2 hours from now", "2026-12-24T13:03:00Z", true],
    ["in half an hour", "2026-12-24T11:33:00Z", true],
    ["I'm free saturday, say 21:00?", "2026-12-26T20:00:00Z", true],
    ["a week from sunday at 8pm", "2027-01-03T19:00:00Z", true],
    ["new years eve 10pm", "2026-12-31T21:00:00Z", true],
  ]),
  // Thu 12:03
  ...at("typos", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["sundya 8pm", "2026-12-27T19:00:00Z", true],
    ["tommorow 20:00", "2026-12-25T19:00:00Z", true],
    ["wendesday 8pm", "2026-12-30T19:00:00Z", true],
  ]),
  // Thu 12:03
  ...at("Dutch", "2026-12-24T11:03:00Z", BRUSSELS, [
    ["zondag 20u", "2026-12-27T19:00:00Z", true],
    ["morgen 20:30", "2026-12-25T19:30:00Z", true],
    ["overmorgen 21u", "2026-12-26T20:00:00Z", true],
    ["vanavond 21u", "2026-12-24T20:00:00Z", true],
    ["woensdag om 20u30", "2026-12-30T19:30:00Z", true],
    ["27 december om 20 uur", "2026-12-27T19:00:00Z", true],
    ["over 2 uur", "2026-12-24T13:03:00Z", true],
    ["volgende week vrijdag 20u", "2027-01-01T19:00:00Z", true],
  ]),
];
