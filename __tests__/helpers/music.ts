/**
 * Stand-ins for yt-dlp, DNS and the voice library. Import right after helpers/env:
 * they are picked up when the bot's music modules load.
 */
import { after } from "node:test";
import dns from "dns";
import fs from "fs";
import os from "os";
import path from "path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kraken-test-ytdlp-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = (name: string) => path.join(dir, name);

// Prints a prepared answer and notes its arguments.
fs.writeFileSync(
  file("yt-dlp"),
  `#!/bin/sh\ncd '${dir}'\nprintf '%s\\n' "$@" > args\ncat error >&2\ncat answer\nexit "$(cat code)"\n`,
  { mode: 0o755 }
);
process.env.YTDLP_PATH = file("yt-dlp");

/** What the next yt-dlp runs print; with `error` they fail. */
export function ytdlpAnswers(answer: unknown, error = "") {
  fs.writeFileSync(file("answer"), typeof answer === "string" ? answer : JSON.stringify(answer));
  fs.writeFileSync(file("error"), error);
  fs.writeFileSync(file("code"), error ? "1" : "0");
  fs.rmSync(file("args"), { force: true });
}

/** The arguments of the last run, or null when yt-dlp wasn't started. */
export const ytdlpArgs = () => (fs.existsSync(file("args")) ? fs.readFileSync(file("args"), "utf8").trim().split("\n") : null);

/** Every website exists, at a public address. */
dns.promises.lookup = (async () => [{ address: "93.184.215.14", family: 4 }]) as any;

/** The voice library with its exports made replaceable for mock.method. */
export const voice: any = { ...require("@discordjs/voice") };
require.cache[require.resolve("@discordjs/voice")]!.exports = voice;
