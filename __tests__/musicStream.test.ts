import "./helpers/env";
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import fs from "fs";
import os from "os";
import path from "path";
import type { Readable } from "stream";
import type { Track } from "../modules/Music/MusicSource";
import { textOf } from "./helpers/discord";
import { settle, withEnv } from "./helpers/env";
import { raidWorld } from "./helpers/raids";

type Source = typeof import("../modules/Music/MusicSource");

/** Everything the module and the stand-in programs write goes here, not in the real temp directory. */
let dir: string;
const file = (name: string) => path.join(dir, name);
const read = (name: string) => fs.readFileSync(file(name), "utf8");
const lines = (name: string) => read(name).trimEnd().split("\n");
/** Installs a stand-in program that first notes its arguments and process id. */
const program = (name: string, body: string) =>
  fs.writeFileSync(file(name), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/${name}.args'\necho $$ > '${dir}/${name}.pid'\n${body}\n`, { mode: 0o755 });

const HANG = "exec tail -f /dev/null";
const fails = (error: string, code = 1) => `echo '${error}' >&2\nexit ${code}`;
const BOT_CHECK = "ERROR: [youtube] abc: Sign in to confirm you are not a bot. Use --cookies";

const track = (more: Partial<Track> = {}): Track => ({
  title: "Song", url: "https://youtube.com/watch?v=abc", duration: 200, author: null, thumbnail: null, isLive: false, requestedBy: "m1", ...more,
});

let running: { kill(): void }[] = [];
let savedTmp: string | undefined;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "kraken-test-stream-"));
  savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  program("ffmpeg", "exec cat"); // the "decoded" audio is whatever yt-dlp sent
});
afterEach(async () => {
  for (const stream of running) stream.kill();
  running = [];
  mock.timers.reset();
  mock.restoreAll();
  await settle();
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  fs.rmSync(dir, { recursive: true, force: true });
});

const MODULE = require.resolve("../modules/Music/MusicSource");
/** Runs `body` with the module as a fresh process with these settings would have it. */
function withSource(env: Record<string, string>, body: (source: Source) => Promise<void>) {
  return withEnv({ YTDLP_PATH: file("yt-dlp"), FFMPEG_PATH: file("ffmpeg"), ...env }, () => {
    delete require.cache[MODULE];
    return body(require(MODULE));
  });
}
function start(source: Source, t = track(), leadMs?: number) {
  const stream = source.createTrackStream(t, leadMs);
  running.push(stream);
  return stream;
}

const contents = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};
/** Waits for something another process does. */
async function until(what: string, done: () => unknown) {
  const deadline = performance.now() + 5_000;
  while (!done()) {
    assert.ok(performance.now() < deadline, `timed out waiting until ${what}`);
    await settle(1);
  }
}
const alive = (name: string) => {
  try {
    process.kill(Number(read(`${name}.pid`)), 0);
    return true;
  } catch {
    return false;
  }
};
const cookieCopies = () => fs.readdirSync(dir).filter((f) => /^kraken-ytdlp-cookies-/.test(f));

// --- the audio pipeline ----------------------------------------------------------------------

test("a song goes through yt-dlp and ffmpeg, from its beginning", () =>
  withSource({}, async (source) => {
    program("yt-dlp", "printf 'the audio'");
    const stream = start(source);
    assert.equal(await contents(stream.stream), "the audio");
    assert.equal(stream.offsetMs, 0);
    assert.equal(stream.failure(), null);
    assert.deepEqual(lines("yt-dlp.args").slice(-2), ["--", "https://youtube.com/watch?v=abc"], "a link can't be taken for an option");
    const ffmpeg = lines("ffmpeg.args").join(" ");
    assert.match(ffmpeg, /-f s16le -ar 48000 -ac 2/, "the format the voice library is told to expect");
    assert.doesNotMatch(ffmpeg, /-ss/);
  }));

test("a followed song joins where Spotify is, plus the time it takes to start", () =>
  withSource({}, async (source) => {
    program("yt-dlp", "printf x");
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const joined = start(source, track({ startedAt: 1_000_000 - 60_500 }), 5_000);
    await contents(joined.stream);
    assert.equal(joined.offsetMs, 65_500);
    const args = lines("ffmpeg.args");
    assert.equal(args[args.indexOf("-ss") + 1], "65.50");
    assert.ok(args.indexOf("-ss") > args.indexOf("-i"), "the input is a pipe, so it can only seek on the output side");

    for (const startedAt of [1_000_000 - 900, 1_000_000 + 30_000]) {
      const fromStart = start(source, track({ startedAt }));
      await contents(fromStart.stream);
      assert.equal(fromStart.offsetMs, 0, "about to start, or not started yet");
      assert.ok(!lines("ffmpeg.args").includes("-ss"));
    }
  }));

test("stopping a song ends both programs", () =>
  withSource({}, async (source) => {
    program("yt-dlp", HANG);
    program("ffmpeg", HANG);
    const stream = start(source);
    stream.stream.resume();
    await until("both run", () => fs.existsSync(file("yt-dlp.pid")) && fs.existsSync(file("ffmpeg.pid")) && alive("yt-dlp") && alive("ffmpeg"));
    stream.kill();
    await until("both are gone", () => !alive("yt-dlp") && !alive("ffmpeg"));
    assert.equal(stream.failure(), null, "stopped on purpose");
    stream.kill();
  }));

test("a failed download says why: yt-dlp's last error, or else its exit code", () =>
  withSource({}, async (source) => {
    for (const [body, reason] of [
      [`echo 'ERROR: first' >&2\necho 'ERROR: Private video' >&2\necho 'a hint' >&2\nexit 1`, "Private video"],
      [fails("Traceback: odd"), "Traceback: odd"],
      ["exit 3", "yt-dlp exited with code 3"],
    ]) {
      program("yt-dlp", body);
      const stream = start(source);
      assert.equal(await contents(stream.stream), "");
      await until("yt-dlp's exit is seen", () => stream.failure());
      assert.equal(stream.failure(), reason);
    }
  }));

test("a missing program ends the stream with a reason instead of crashing the bot", () =>
  withSource({}, async (source) => {
    const noYtdlp = start(source); // never installed
    assert.equal(await contents(noYtdlp.stream), "");
    assert.match(noYtdlp.failure()!, /^yt-dlp could not be started/);

    program("yt-dlp", "printf x");
    fs.rmSync(file("ffmpeg"));
    const noFfmpeg = start(source);
    await until("the stream is closed", () => noFfmpeg.stream.destroyed);
    assert.match(noFfmpeg.failure()!, /^ffmpeg could not be started/);
  }));

test("lookups say so when yt-dlp is missing or takes too long", () =>
  withSource({}, async (source) => {
    await assert.rejects(source.searchSongs("x", 1, "m1"), (e: Error) => e instanceof source.MusicSourceError && /yt-dlp is missing/.test(e.message));

    program("yt-dlp", HANG);
    mock.timers.enable({ apis: ["setTimeout"] });
    const refused = assert.rejects(source.searchSongs("x", 1, "m1"), (e: Error) => e instanceof source.MusicSourceError && /took too long/.test(e.message));
    await until("yt-dlp runs", () => fs.existsSync(file("yt-dlp.pid")) && alive("yt-dlp"));
    mock.timers.tick(30_000);
    await refused;
    await until("yt-dlp is stopped", () => !alive("yt-dlp"));
  }));

test("a song YouTube blocks is tried twice, then the channel hears why and the bot goes on", () =>
  withSource({}, async () => {
    const w = raidWorld();
    mock.timers.reset();
    program("yt-dlp", `echo run >> '${dir}/runs'\n${fails(BOT_CHECK)}`);
    const voice: any = { ...require("@discordjs/voice") };
    const voicePath = require.resolve("@discordjs/voice");
    const realVoice = require.cache[voicePath]!.exports;
    const playerPath = require.resolve("../modules/Music/MusicPlayer");
    const connection: any = Object.assign(new EventEmitter(), {
      joinConfig: { guildId: w.guild.id, channelId: "v1" }, state: { status: "ready" },
      // A listening connection: without one the audio player waits instead of reaching the end.
      subscribe: (player: any) => player.subscribe(connection), setSpeaking() {}, prepareAudioPacket() {}, dispatchAudio() {}, onSubscriptionRemoved() {},
      destroy() { connection.state = { status: "destroyed" }; },
    });
    voice.joinVoiceChannel = () => connection;
    voice.entersState = async () => connection;
    require.cache[voicePath]!.exports = voice;
    delete require.cache[playerPath];
    try {
      w.guild.members.me = { voice: { channelId: "v1" } };
      const { GuildMusicPlayer } = require(playerPath) as typeof import("../modules/Music/MusicPlayer");
      const player = await GuildMusicPlayer.connect({ id: "v1", name: "v1", guild: w.guild } as any, w.lfg as any);
      try {
        player.enqueue([track({ title: "Blocked" })]);
        await until("the song is given up", () => !player.current);
        await settle();
      } finally {
        player.destroy();
      }
    } finally {
      require.cache[voicePath]!.exports = realVoice;
      delete require.cache[playerPath];
    }
    assert.equal(lines("runs").length, 2);
    assert.equal(w.lfg.sent.map(textOf).filter((t) => /Couldn't play \*\*Blocked\*\*: YouTube is blocking the bot/.test(t)).length, 1);
    assert.equal(w.logs.length, 1, "the admins hear it once, not for every song");
  }));

// --- getting past YouTube's bot check --------------------------------------------------------

const HEADER = "# Netscape HTTP Cookie File\n";
const COOKIE = ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tsecret";

/** The cookies yt-dlp gets to see, or null when it isn't given any. */
async function cookiesGiven(source: Source): Promise<string | null> {
  fs.rmSync(file("seen"), { force: true });
  // Like yt-dlp, it writes the file again on exit.
  program("yt-dlp", `while [ $# -gt 0 ]; do if [ "$1" = --cookies ]; then cat "$2" > '${dir}/seen'; echo changed > "$2"; fi; shift; done\necho '{"entries":[]}'`);
  await source.searchSongs("x", 1, "m1");
  return fs.existsSync(file("seen")) ? read("seen") : null;
}

test("cookies are accepted the ways people paste them", async () => {
  const exported = `${HEADER}${COOKIE}\n`;
  for (const [how, value] of [
    ["base64", Buffer.from(exported).toString("base64")],
    ["as they are", exported],
    ["without the header", COOKIE],
    ["with newlines turned into \\n", exported.replace(/\n/g, "\\n")],
  ]) {
    await withSource({ YTDLP_COOKIES: value }, async (source) => {
      assert.equal(await cookiesGiven(source), exported, how);
      assert.equal(source.hasYoutubeWorkaround(), true, how);
    });
  }
  fs.writeFileSync(file("mine.txt"), exported);
  await withSource({ YTDLP_COOKIES_FILE: file("mine.txt") }, async (source) => assert.equal(await cookiesGiven(source), exported));
});

test("every run gets its own private copy of the cookies, removed afterwards", () =>
  withSource({ YTDLP_COOKIES: COOKIE }, async (source) => {
    const first = await cookiesGiven(source);
    assert.equal(await cookiesGiven(source), first, "what yt-dlp wrote back is not used");
    await until("the copies are gone", () => cookieCopies().length === 0);

    program("yt-dlp", HANG);
    const stream = start(source);
    await until("yt-dlp runs", () => cookieCopies().length === 1);
    assert.equal(fs.statSync(file(cookieCopies()[0])).mode & 0o777, 0o600, "only the bot's user can read it");
    stream.kill();
    await until("a killed run cleans up too", () => cookieCopies().length === 0);
  }));

test("unusable cookies are left out, and music still works", async () => {
  await withSource({ YTDLP_COOKIES: "hunter2" }, async (source) => {
    assert.equal(await cookiesGiven(source), null);
    assert.equal(source.hasYoutubeWorkaround(), false);
  });
  await withSource({ YTDLP_COOKIES_FILE: file("missing.txt") }, async (source) => assert.equal(await cookiesGiven(source), null));
  await withSource({ YTDLP_COOKIES: COOKIE }, async (source) => {
    await cookiesGiven(source);
    fs.rmSync(file("kraken-ytdlp-cookies.txt")); // cleaned up by the system
    assert.equal(await cookiesGiven(source), null);
  });
});

test("a proxy is used for lookups and playback", () =>
  withSource({ YTDLP_PROXY: "socks5://home.test:1080" }, async (source) => {
    const proxy = () => {
      const args = lines("yt-dlp.args");
      assert.ok(args.indexOf("--proxy") < args.indexOf("--"));
      return args[args.indexOf("--proxy") + 1];
    };
    assert.equal(source.hasYoutubeWorkaround(), true);
    await cookiesGiven(source);
    assert.equal(proxy(), "socks5://home.test:1080");
    program("yt-dlp", "printf x");
    await contents(start(source).stream);
    assert.equal(proxy(), "socks5://home.test:1080");
  }));

test("the bot check is reported to the admins once, with what to do about it", async () => {
  for (const [env, hint] of [[{}, /Set YTDLP_COOKIES/], [{ YTDLP_COOKIES: COOKIE }, /expired or been rotated/]] as const) {
    const w = raidWorld();
    await withSource(env, async (source) => {
      program("yt-dlp", fails(BOT_CHECK));
      for (let i = 0; i < 2; i++) await assert.rejects(source.searchSongs("x", 1, "m1"), /blocking the bot/);
      assert.equal(w.logs.length, 1);
      assert.match(w.logs[0], hint);
    });
  }
});

test("an age-restricted video isn't reported as the bot check", async () => {
  const w = raidWorld();
  await withSource({}, async (source) => {
    program("yt-dlp", fails("ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users."));
    await assert.rejects(source.searchSongs("x", 1, "m1"), /age-restricted/);
    assert.deepEqual(w.logs, []);
  });
});

test("connection trouble is explained as such", () =>
  withSource({}, async (source) => {
    assert.match(source.friendlyError("Unable to download webpage: The read operation timed out"), /couldn't reach the music site/);
    assert.match(source.friendlyError("No video formats found!"), /couldn't find any audio/);
  }));

test("a link without audio is explained as such", () =>
  withSource({}, async (source) => {
    assert.match(source.friendlyError("[generic] abc: Requested format is not available. Use --list-formats for a list of available formats"), /couldn't find any audio/);
  }));
