import * as chrono from "chrono-node";
import moment from "moment-timezone";

/** Longer than any date someone types; keeps pasted text away from the parser and the AI. */
const MAX_INPUT_LENGTH = 200;

const WEEKDAYS: RegExp[] = [
  /\b(?:sun(?:day)?s?|zondag\w*)\b/i,
  /\b(?:mon(?:day)?s?|maandag\w*)\b/i,
  /\b(?:tue(?:s|sday)?s?|dinsdag\w*)\b/i,
  /\b(?:wed(?:nesday)?s?|woensdag\w*)\b/i,
  /\b(?:thu(?:r|rs|rsday)?s?|donderdag\w*)\b/i,
  /\b(?:fri(?:day)?s?|vrijdag\w*)\b/i,
  /\b(?:sat(?:urday)?s?|zaterdag\w*)\b/i,
];
const MONTH_NAME = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
const WEEKDAY_NAME = "(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*";

/** A month as members type it, Dutch included. Not a bare "may" or "mar" word like "maybe". */
const TYPED_MONTH = "(?:jan(?:uary|uari)?|feb(?:ruary|ruari)?|mar(?:ch)?|maart|apr(?:il)?|may|mei|june?|juni|july?|juli|aug(?:ust|ustus)?|sept?(?:ember)?|oct(?:ober)?|okt(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const MONTH_STARTS = ["jan", "feb", "ma", "apr", "", "jun", "jul", "aug", "sep", "o", "nov", "dec"];
const monthOf = (name: string) => (name === "may" || name === "mei" ? 5 : MONTH_STARTS.findIndex((start) => start && name.startsWith(start)) + 1);

/** Rewritten before chrono reads the text: Dutch, and wording it misreads. Order matters. */
const NORMALIZE: [RegExp, string | ((typed: string, ...groups: string[]) => string)][] = [
  [/[\u2010-\u2015]/g, "-"],
  [/\b(?:in|over) (\d{1,3}) ?(?:uur|u|h|hrs?)\b/g, "in $1 hours"],
  // "zondag morgen" is Sunday morning, not tomorrow.
  [/\b((?:zon|maan|dins|woens|donder|vrij|zater)dag) ?morgen\b/g, "$1 morning"],
  [/\b(zo|ma|wo|vr|za)\b(?= \d)/g, (typed) => ({ zo: "sunday", ma: "monday", wo: "wednesday", vr: "friday", za: "saturday" })[typed]!],
  [/\bjanuari\b/g, "january"],
  [/\bfebruari\b/g, "february"],
  [/\bmaart\b/g, "march"],
  [/\bmei\b/g, "may"],
  [/\bjuni\b/g, "june"],
  [/\bjuli\b/g, "july"],
  [/\baugustus\b/g, "august"],
  [/\bokt(?:ober)?\b/g, "october"],
  [/\bkomende\b/g, " "],
  [/^(?:at )?midnight$|\btonight (?:at )?(?:midnight|00:00)\b|\bmidnight tonight\b/g, "tomorrow 00:00"],
  // chrono makes "in 2 days midnight" noon.
  [/\bmidnight\b/g, "00:00"],
  [/\bzondag\b/g, "sunday"],
  [/\bmaandag\b/g, "monday"],
  [/\bdinsdag\b/g, "tuesday"],
  [/\bwoensdag\b/g, "wednesday"],
  [/\bdonderdag\b/g, "thursday"],
  [/\bvrijdag\b/g, "friday"],
  [/\bzaterdag\b/g, "saturday"],
  [/\bvolgende week\b/g, "next week"],
  [/\bvolgende\b/g, "next"],
  [/\bvandaag\b/g, "today"],
  [/\bvanavond\b/g, "tonight"],
  [/\bovermorgen\b/g, "in 2 days"],
  [/\bmorgen\b/g, "tomorrow"],
  [/\bom\b/g, "at"],
  [/(\d)\s*uur\b/g, "$1u"],
  [/\b(?:the )?day after (?:tomorrow|tmrw|tmr)\b/g, "in 2 days"],
  [/\btues\b/g, "tuesday"],
  [/\bweds\b/g, "wednesday"],
  [/@/g, " at "],
  // 20h, 20u30 — but "in 2h" is a duration.
  [/(?<!\bin )\b(\d{1,2})[hu](\d{2})\b/g, "$1:$2"],
  // A bare 8 may be the evening, so that is left unread.
  [/(?<!\bin )\b(\d{1,2})[hu]\b/g, (typed, hour) => (Number(hour) >= 12 || hour.startsWith("0") ? `${hour}:00` : typed)],
  [/\b(?:this )?(?:up)?coming\b/g, " "],
  // Day first: chrono reads "dec 31" as December 2031.
  [new RegExp(`\\b(${MONTH_NAME})\\.? (\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*[ap]\\.?m|[:.]\\d|\\s*-)`, "g"), "$2 $1"],
];

/** Wording chrono reads as something else; the AI does better. */
const UNSURE: RegExp[] = [
  /\b(?:before|since|past|weekend)\b/,
  /(?<!\bweeks? )\bafter\b/,
  /\b\d{1,2} (?:to|till|until) /, // 15 to 9pm
  new RegExp(`\\b${MONTH_NAME} \\d{1,2}(?:st|nd|rd|th)? ?-`), // dec 27-28
  new RegExp(`\\b(?:${MONTH_NAME} \\d{1,2}|\\d{1,2} ${MONTH_NAME}) \\d{1,2}(?![\\d:.]| ?[ap]\\.?m)`), // dec 27 20
  /(?<!utc|gmt) ?\+ ?\d/, // 8pm +2: two more players
  /\bnight\b/,
  /\b24\/7\b/,
];

const COUNTS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, first: 1, second: 2, third: 3, fourth: 4 };
const toCount = (word: string) => COUNTS[word] ?? parseInt(word, 10);

/** Words that may be left over next to a date without changing what it means. */
const FILLER = /\b(?:at|on|the|for|around|please|pls)\b|[\s,.!?~]+/g;

export class TimeParser {
  private static readonly TIME_FORMATS = [
    "HH:mm",
    "H:mm",
    "hh:mm A",
    "hh:mma",
    "h:mm A",
    "h:mma",
  ];

  private static readonly WITH_YEAR_FORMATS: string[] = [
    ...["YYYY-MM-DD", "DD/MM/YYYY", "MMMM D YYYY", "D MMMM YYYY"].flatMap((d) =>
      this.TIME_FORMATS.map((t) => `${d} ${t}`)
    ),
    // Date-only
    "YYYY-MM-DD",
    "DD/MM/YYYY",
  ];

  private static readonly WITHOUT_YEAR_FORMATS: string[] = ["DD/MM", "MMMM D", "D MMMM"].flatMap((d) => [
    ...this.TIME_FORMATS.map((t) => `${d} ${t}`),
    // Date-only
    d,
  ]);

  /**
   * A date without a year is in the current year, unless that was more than
   * this long ago: then it is next year's. A date that only just passed stays
   * in the past, so a raid isn't quietly planned a year away.
   */
  private static readonly NEXT_YEAR_AFTER_MONTHS = 6;

  /**
   * Parses a date/time someone typed. Wording the rules can't read is rewritten
   * by the AI as a plain phrase, which then goes through the same rules: the AI
   * never works out a date itself.
   * @param input The date/time string to parse.
   * @param timezone The timezone to use for parsing (e.g., "Europe/Brussels", "UTC").
   * @returns A Promise resolving to a moment object (check .isValid() for success).
   */
  static async parse(input: string, timezone: string = "UTC"): Promise<moment.Moment> {
    const now = new Date();
    const local = this.parseLocal(input, timezone, now);
    if (local) return local;
    // Digits only and still unreadable (25:00, 31/02/2026): nothing to reword.
    if (input.length > MAX_INPUT_LENGTH || !/\p{L}/u.test(input) || /\b(?:2[4-9]|[3-9]\d):\d\d\b/.test(input)) return moment.invalid();

    try {
      const phrase = await global.client.ollamaAI.rewriteDate(input, timezone);
      const parsed = phrase ? this.parseLocal(phrase, timezone, now) : null;
      if (phrase && parsed?.isValid() && this.isFaithful(input, phrase, parsed, now)) return parsed;
    } catch (e) {
      // rewriteDate logs its own errors
    }

    return moment.invalid();
  }

  /**
   * Reads a date/time with rules only. Null: not understood. An invalid moment:
   * understood, but it contradicts itself (a Monday that is a Sunday).
   */
  static parseLocal(input: string, timezone: string, now: Date = new Date()): moment.Moment | null {
    const text = input
      .trim()
      // 27-12 20:00 and 27.12 20:00; a lone 20.10 may be a time.
      .replace(/^(\d{1,2})[-.](0?[1-9]|1[0-2])(?= +\d{1,2}(?:[:.hu]|\s*[ap]\.?m)|$)/i, (typed, day, month, _at, whole) =>
        whole === typed && Number(day) < 24 ? typed : `${day}/${month}`
      );
    if (!text || text.length > MAX_INPUT_LENGTH) return null;
    return this.parseFormats(text, timezone, now) ?? this.parseWording(text, timezone, now);
  }

  /** Whether the AI's phrase agrees with every weekday, date and year that was typed, and adds no year. */
  static isFaithful(input: string, phrase: string, parsed: moment.Moment, now: Date = new Date()): boolean {
    const text = input.toLowerCase();
    const year = phrase.match(/\b\d{4}\b/)?.[0];
    if (year && !text.includes(year)) return false;

    // Compare days as typed: 8pm EST may be the next day for the member.
    const phraseInZone = phrase.replace(/ (?:utc|gmt|[a-z]{1,3}t)(?:[+-]\d+)?$/i, "");
    const day = phraseInZone === phrase ? parsed : this.parseLocal(phraseInZone, parsed.tz() ?? "UTC", now) ?? parsed;

    const dates = [
      ...[...text.matchAll(/\b(\d{1,2})[/-](\d{1,2})\b(?!\s*[ap]\.?m)/g)].map((m) => [Number(m[1]), Number(m[2])]),
      ...[...text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(${TYPED_MONTH})\\b`, "g"))].map((m) => [Number(m[1]), monthOf(m[2])]),
      ...[...text.matchAll(new RegExp(`\\b(${TYPED_MONTH}) (?:the )?(\\d{1,2})(?:st|nd|rd|th)?\\b(?![:.]\\d|\\s*[ap]\\.?m)`, "g"))].map((m) => [Number(m[2]), monthOf(m[1])]),
    ];
    if (dates.length > 0 && !dates.some(([d, m]) => d === day.date() && m === day.month() + 1)) return false;
    const ordinals = [...text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)\\b(?! ${WEEKDAY_NAME})`, "g"))].map((m) => Number(m[1]));
    if (ordinals.length > 0 && !ordinals.includes(day.date())) return false;
    const typedYear = text.match(new RegExp(`(?:\\d[/.-]|${TYPED_MONTH} |\\beve )(20\\d\\d)\\b`))?.[1];
    if (typedYear && Number(typedYear) !== day.year()) return false;

    if (/\b(?:tomorrow|tmrw?|overmorgen)\b/.test(text) && /\b(?:today|tonight)\b/i.test(phrase)) return false;
    if (/\bday (?:before|after)\b/.test(text)) return true;

    // "sat" and "wed" are also words, so short names only count against another weekday.
    const shortCounts = WEEKDAYS.some((name) => name.test(phrase));
    const weekdays = [...text.matchAll(/(\b(?:not|niet) (?:on |op )?)?\b([a-z]+)\b/g)].flatMap(([, not, word]) => {
      const weekday = WEEKDAYS.findIndex((name) => name.test(word));
      return weekday >= 0 && (shortCounts || /da[gy]/.test(word)) ? [{ weekday, not: Boolean(not) }] : [];
    });
    if (weekdays.some((w) => w.not && w.weekday === day.day())) return false;
    const wanted = weekdays.filter((w) => !w.not);
    if (wanted.length > 0 && !wanted.some((w) => w.weekday === day.day())) return false;
    return !(wanted.length > 0 && /\b(?:next|volgende) week\b/.test(text)) || /\bweeks?\b|\d\/\d/i.test(phrase);
  }

  /** chrono finds the day and time in the words; which date that is gets decided here. */
  private static parseWording(input: string, timezone: string, now: Date): moment.Moment | null {
    let today = moment.tz(now, timezone);
    let text = NORMALIZE.reduce((t, [from, to]) => t.replace(from, to as string), input.toLowerCase());
    if (UNSURE.some((pattern) => pattern.test(text))) return null;
    const elapsed = text.match(/^in (an?|\d{1,3}) ?(m|mins?|minutes?|h|hours?)$/);
    if (elapsed) return today.clone().add(toCount(elapsed[1]), elapsed[2].startsWith("m") ? "minutes" : "hours");
    const take = (pattern: RegExp) => {
      const rest = text.replace(pattern, " ");
      const found = rest !== text;
      text = rest;
      return found;
    };
    const hasWeekday = new RegExp(`\\b${WEEKDAY_NAME}\\b`).test(text);
    const nextWeek = hasWeekday && take(/\bnext week\b/);
    const next = hasWeekday && take(new RegExp(`\\bnext(?= ${WEEKDAY_NAME}\\b)`));
    const thisWeek = hasWeekday && take(/\bthis week\b/);
    if (/\bnext\b/.test(text) && hasWeekday) return null;
    // "the 27th": the next month that has one.
    text = text.replace(new RegExp(`(?:\\bthe )?\\b(\\d{1,2})(?:st|nd|rd|th)\\b(?! (?:of )?${MONTH_NAME}| ${WEEKDAY_NAME})`), (typed, digits) => {
      for (let months = 0; months < 3; months++) {
        const month = today.clone().startOf("month").add(months, "months");
        const day = Number(digits);
        if (day >= 1 && day <= month.daysInMonth() && (months > 0 || day >= today.date())) return `${day} ${month.format("MMMM YYYY")}`;
      }
      return typed;
    });
    // "2 weeks after sunday": the coming Sunday, plus two weeks.
    let weeksLater = 0;
    text = text.replace(new RegExp(`\\b(an?|one|two|three|four|\\d) weeks? (?:after|from) (?=(?:this )?${WEEKDAY_NAME}\\b)`), (_, count) => {
      weeksLater = toCount(count);
      return "";
    });
    // "first friday of january": that date, this year or next.
    text = text.replace(
      new RegExp(`\\b(?:the )?(first|second|third|fourth|last|[1-4](?:st|nd|rd|th)) (${WEEKDAY_NAME}) (?:of|in) (${MONTH_NAME})\\b(?: (\\d{4})\\b)?`),
      (typed, which, name, monthName, year) => {
        const weekday = WEEKDAYS.findIndex((day) => day.test(name));
        const month = moment.utc(monthName.slice(0, 3), "MMM", true).month();
        if (weekday < 0 || Number.isNaN(month)) return typed;
        const inYear = (y: number) => {
          const edge = moment.utc([y, month, 1]);
          if (which === "last") {
            edge.endOf("month").startOf("day");
            return edge.subtract((edge.day() - weekday + 7) % 7, "days");
          }
          return edge.add(((weekday - edge.day() + 7) % 7) + 7 * (toCount(which) - 1), "days");
        };
        const date = inYear(year ? Number(year) : today.year());
        const past = !year && date.format("YYYY-MM-DD") < today.format("YYYY-MM-DD");
        return (past ? inYear(today.year() + 1) : date).format("D MMMM YYYY");
      }
    );
    text = text.replace(/\s+/g, " ").trim();

    const results = chrono.en.GB.parse(text, { instant: now, timezone: today.utcOffset() }, { forwardDate: true });
    if (results.length !== 1) return null;
    const { index, text: read, start } = results[0];
    // An unread word may be the one that matters ("not", "zo", "25:00").
    if ((text.slice(0, index) + " " + text.slice(index + read.length)).replace(FILLER, "")) return null;

    const hasTime = start.isCertain("hour");
    // A range starts at its start, but only when that has the time.
    if (results[0].end && !hasTime) return null;
    // "sunday evening" and "friday at 8" need a guess, which is the AI's job.
    if (!hasTime && /\b(?:tonight|morning|afternoon|evening|night)\b/.test(read)) return null;
    if (hasTime && !start.isCertain("meridiem") && !/\d[:.]\d|noon|midnight/.test(read)) return null;

    const clock = { hour: hasTime ? start.get("hour")! : 0, minute: hasTime ? start.get("minute")! : 0, second: hasTime ? start.get("second") ?? 0 : 0 };
    const offset = start.isCertain("timezoneOffset") ? start.get("timezoneOffset") : null;
    if (offset !== null) {
      const named = /\b(?:utc|gmt|[a-z]{1,3}t)\b/.test(read);
      if (!named && !/\b(?:in|ago|now|later|from)\b/.test(read)) return null;
      // The weekday is the one it is over there.
      if (named) today = moment(now).utcOffset(offset);
    }
    const at = (year: number, month: number, day: number) => {
      const wall = [year, month - 1, day, clock.hour, clock.minute, clock.second];
      return offset === null ? moment.tz(wall, timezone) : moment.utc(wall).subtract(offset, "minutes").tz(timezone);
    };
    const on = (day: moment.Moment) => at(day.year(), day.month() + 1, day.date());

    const weekday = start.isCertain("weekday") ? start.get("weekday")! : null;
    const inYear = (year: number) => at(year, start.get("month")!, start.get("day")!);

    if (start.isCertain("year") && Math.abs(start.get("year")! - today.year()) > 5) return null; // 27/12 2000
    if (start.isCertain("day")) {
      if (weeksLater || thisWeek) return null;
      let year = start.get("year")!;
      if (!start.isCertain("year")) {
        const longAgo = today.clone().subtract(this.NEXT_YEAR_AFTER_MONTHS, "months");
        const thisYear = inYear(today.year());
        year = thisYear.isValid() && !thisYear.isBefore(longAgo) ? today.year() : today.year() + 1;
      }
      // "tonight 1am" is after midnight.
      if (/\btonight\b/.test(read) && clock.hour < 6 && !inYear(year).isAfter(now)) return on(today.clone().add(1, "day"));
      const typed = moment.utc([year, start.get("month")! - 1, start.get("day")!]);
      return weekday !== null && typed.day() !== weekday ? moment.invalid() : inYear(year);
    }
    if (start.isCertain("month") || start.isCertain("year")) return null;
    if (weekday === null) return hasTime ? on(today) : null;
    if (weeksLater && nextWeek) return null;
    if (nextWeek) return on(today.clone().startOf("isoWeek").add(7 + ((weekday + 6) % 7), "days"));

    const ahead = today.clone().add((weekday - today.day() + 7) % 7, "days");
    const date = on(ahead);
    if (thisWeek) return on(today.clone().startOf("isoWeek").add((weekday + 6) % 7, "days"));
    if (/\blast\b/.test(read)) return on(ahead.subtract(7, "days"));
    const isToday = ahead.isSame(today, "day");
    if (isToday && (next || !date.isAfter(now))) ahead.add(7, "days");
    return on(ahead.add(weeksLater, "weeks"));
  }

  /**
   * Fills in what was left out before parsing: moment would take it from the
   * UTC date, and would refuse 29/02 when only next year is a leap year.
   */
  private static parseFormats(input: string, timezone: string, at: Date): moment.Moment | null {
    const now = moment.tz(at, timezone);
    const read = (text: string, formats: string[]) => {
      const parsed = moment.tz(text, formats, true, timezone);
      return parsed.isValid() ? parsed : null;
    };
    const inYear = (year: number) => read(`${year} ${input}`, this.WITHOUT_YEAR_FORMATS.map((f) => `YYYY ${f}`));

    const complete =
      read(input, this.WITH_YEAR_FORMATS) ??
      read(`${now.format("YYYY-MM-DD")} ${input}`, this.TIME_FORMATS.map((t) => `YYYY-MM-DD ${t}`));
    if (complete) return complete;

    const thisYear = inYear(now.year());
    const longAgo = now.clone().subtract(this.NEXT_YEAR_AFTER_MONTHS, "months");
    if (thisYear && !thisYear.isBefore(longAgo)) return thisYear;
    return inYear(now.year() + 1) ?? thisYear;
  }
}
