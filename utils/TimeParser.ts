import moment from "moment-timezone";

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
   * Parses a date/time string based on a given timezone and a set of predefined formats.
   * If traditional parsing fails, it falls back to Ollama AI.
   * @param input The date/time string to parse.
   * @param timezone The timezone to use for parsing (e.g., "Europe/Brussels", "UTC").
   * @returns A Promise resolving to a moment object (check .isValid() for success).
   */
  static async parse(input: string, timezone: string = "UTC"): Promise<moment.Moment> {
    const traditional = this.parseFormats(input, timezone);
    if (traditional) return traditional;

    // Fallback to AI
    try {
      const aiParsed = await global.client.ollamaAI.parseDate(input, timezone);
      if (aiParsed) {
        return moment.tz(aiParsed, timezone);
      }
    } catch (e) {
      // Silence AI errors and return an invalid moment
    }

    return moment.invalid();
  }

  /**
   * Fills in what was left out before parsing: moment would take it from the
   * UTC date, and would refuse 29/02 when only next year is a leap year.
   */
  private static parseFormats(input: string, timezone: string): moment.Moment | null {
    const now = moment.tz(timezone);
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
