import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";

const file = require.resolve("../utils/logger");
const savedLevel = process.env.LOG_LEVEL;

/** A logger as it is after a start with this LOG_LEVEL, and what it prints. */
function loggerAt(level: string | undefined) {
  if (level === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = level;
  delete require.cache[file];
  const { createLogger } = require(file) as typeof import("../utils/logger");
  const lines: string[] = [];
  for (const method of ["log", "warn", "error"] as const) {
    mock.method(console, method, (line: string) => void lines.push(line));
  }
  return { log: createLogger("Test"), lines };
}

afterEach(() => {
  mock.restoreAll();
  delete (globalThis as any).bugsnag;
  if (savedLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = savedLevel;
  delete require.cache[file];
});

test("LOG_LEVEL hides everything less severe; unset or unknown means INFO", () => {
  const all = ["DEBUG", "INFO", "WARN", "ERROR"];
  for (const [level, shown] of [["DEBUG", all], ["info", all.slice(1)], ["WARN", all.slice(2)], ["ERROR", all.slice(3)], [undefined, all.slice(1)], ["loud", all.slice(1)]] as const) {
    const { log, lines } = loggerAt(level);
    log.debug("x");
    log.info("x");
    log.warn("x");
    log.error("x");
    assert.deepEqual(lines.map((l) => l.match(/\] \[(\w+) *\] \[Test\] x/)?.[1]), shown, String(level));
    mock.restoreAll();
  }
});

test("a line stays readable whatever is logged", () => {
  const { log, lines } = loggerAt("INFO");
  const circular: any = { id: 12n };
  circular.self = circular;
  log.info("got", circular, null, 5);
  log.info({ text: "x".repeat(100_000) });
  log.info("odd", { toJSON() { throw new Error("no"); } });
  assert.match(lines[0], /got \{"id":"12","self":"\[Circular\]"\} null 5/);
  assert.ok(lines[1].length < 4200);
  assert.match(lines[1], /…\(truncated\)/);
  assert.match(lines[2], /odd \[object Object\]/);
});

test("a logged Error is reported to Bugsnag once, with its stack in the log; text isn't", () => {
  const { log, lines } = loggerAt("ERROR");
  const notified: unknown[] = [];
  (globalThis as any).bugsnag = { notify: (err: unknown) => notified.push(err) };
  const error = new Error("boom");
  log.error("Saving failed:", error, new Error("second"));
  log.error("only words");
  log.warn("a warning", new Error("minor"));
  assert.deepEqual(notified, [error]);
  assert.match(lines[0], /Saving failed: Error: boom\n\s+at /);
});
