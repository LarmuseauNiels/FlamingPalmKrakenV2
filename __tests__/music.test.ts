import "./helpers/env";
import { voice, ytdlpAnswers as ytdlp, ytdlpArgs } from "./helpers/music";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import dns from "dns";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import type { Track } from "../modules/Music/MusicSource";
import { GuildMusicPlayer, MAX_QUEUE } from "../modules/Music/MusicPlayer";
import { TOOL_HANDLERS } from "../components/ai/toolRegistry";
import { send, withHandlers } from "./helpers/bot";
import { textOf } from "./helpers/discord";
import { settle } from "./helpers/env";
import { raidWorld } from "./helpers/raids";

const source = require("../modules/Music/MusicSource") as typeof import("../modules/Music/MusicSource");

let player: GuildMusicPlayer | undefined;
afterEach(async () => {
  player?.destroy();
  player = undefined;
  await settle();
  mock.timers.reset();
  mock.restoreAll();
});

const song = (title: string, more: Partial<Track> = {}): Track => ({
  title, url: `https://youtube.com/watch?v=${title}`, duration: 200, author: null, thumbnail: null, isLive: false, requestedBy: "m1", ...more,
});

// --- looking songs up ------------------------------------------------------------------------

test("links into the host's own network are refused before yt-dlp sees them", async () => {
  ytdlp({ webpage_url: "https://example.com", title: "x" });
  for (const url of [
    "http://localhost/", "http://localhost:3000/a", "http://captain/", "http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://0.0.0.0/",
    "http://10.1.2.3/", "http://172.16.0.1/", "http://172.31.255.1/", "http://192.168.1.1/", "http://169.254.169.254/latest", "http://100.64.0.1/",
    "http://[::1]/", "http://[::ffff:10.0.0.1]/", "http://[fd00::1]/", "http://router.local/", "http://db.internal/", "http://user@127.0.0.1/", "HTTP://LOCALHOST/",
  ]) {
    await assert.rejects(source.resolveQuery(url, "m1"), /public websites/, url);
  }
  await assert.rejects(source.resolveQuery("http://", "m1"), /valid link/);
  assert.equal(ytdlpArgs(), null);
  for (const url of ["https://youtu.be/abc", "http://172.32.0.1/a.mp3", "http://8.8.8.8/"]) {
    assert.equal((await source.resolveQuery(url, "m1")).tracks.length, 1, url);
  }
});

test("a trailing dot doesn't get a link past the guard", async () => {
  ytdlp({ webpage_url: "https://example.com", title: "x" });
  for (const url of ["http://localhost./", "http://captain./", "http://db.internal./"]) {
    await assert.rejects(source.resolveQuery(url, "m1"), /public websites/, url);
  }
});

test("other spellings of private addresses are refused, public ones aren't", async () => {
  ytdlp({ webpage_url: "https://example.com", title: "x" });
  for (const url of [
    "http://localhost../", "http://127.0.0.1./", "http://a.localhost/", "http://router.lan/", "http://0/", "http://0177.0.0.1/", "http://127.1/",
    "http://100.127.255.254/", "http://198.18.0.1/", "http://255.255.255.255/", "http://[::]/", "http://[0:0:0:0:0:0:0:1]/", "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/", "http://[::127.0.0.1]/", "http://[64:ff9b::a00:1]/", "http://[2002:a00:1::]/", "http://[fc00::1]/", "http://[fe80::1]/",
    "http://[febf::1]/", "http://[ff02::1]/",
  ]) {
    await assert.rejects(source.resolveQuery(url, "m1"), source.MusicSourceError, url);
    assert.equal(ytdlpArgs(), null, url);
  }
  for (const url of ["http://100.128.0.1/", "http://[2606:4700:4700::1111]/"]) {
    assert.equal((await source.resolveQuery(url, "m1")).tracks.length, 1, url);
  }
});

test("a name that resolves to a private address is refused, and so is one that doesn't resolve", async () => {
  ytdlp({ webpage_url: "https://example.com", title: "x" });
  let answer: string[] = [];
  mock.method(dns.promises, "lookup", async () => {
    if (answer.length === 0) throw new Error("ENOTFOUND");
    return answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  });
  for (answer of [["10.0.0.5"], ["93.184.215.14", "127.0.0.1"], ["::1"], ["fe80::1%eth0"], ["::ffff:192.168.1.1"]]) {
    await assert.rejects(source.resolveQuery("https://sneaky.test/a.mp3", "m1"), /public websites/, answer.join());
  }
  answer = [];
  await assert.rejects(source.resolveQuery("https://gone.test/", "m1"), /couldn't find that website/);
  assert.equal(ytdlpArgs(), null);
});

test("yt-dlp gets the link as it was checked, and a playlist can't list private addresses", async () => {
  ytdlp({ _type: "playlist", title: "Mix", entries: [
    { url: "http://10.0.0.1/a.mp3", title: "Router" }, { url: "http://localhost./b.mp3", title: "Self" }, { url: "https://a.test/1", title: "One" },
  ] });
  // Python would read 127.0.0.1 as the host of this one.
  const { tracks } = await source.resolveQuery("http://a.test\\@127.0.0.1/", "m1");
  assert.equal(ytdlpArgs()!.pop(), "http://a.test/@127.0.0.1/");
  assert.deepEqual(tracks.map((t) => t.title), ["One"]);
});

test("words are searched for, and can't be taken for yt-dlp options", async () => {
  ytdlp({ _type: "playlist", title: "search", entries: [{ id: "abc", ie_key: "Youtube", title: "Song", duration: 200.4, channel: "Band" }] });
  const { tracks, playlistTitle } = await source.resolveQuery("  --exec evil  ", "m1");
  assert.deepEqual(ytdlpArgs()!.slice(-2), ["--", "ytsearch1:--exec evil"]);
  assert.equal(playlistTitle, null);
  assert.deepEqual(tracks, [song("Song", { url: "https://www.youtube.com/watch?v=abc", author: "Band" })]);
});

test("a playlist keeps its playable songs", async () => {
  ytdlp({ _type: "playlist", title: "Mix", entries: [
    { url: "https://a.test/1", title: "One" }, { url: "https://a.test/2", title: "[Private video]" }, null,
    { url: "https://a.test/3", title: "Radio", live_status: "is_live" }, { url: "not a link" },
  ] });
  const { tracks, playlistTitle } = await source.resolveQuery("https://a.test/list", "m1");
  assert.equal(playlistTitle, "Mix");
  assert.deepEqual(tracks.map((t) => [t.title, t.isLive, t.duration]), [["One", false, null], ["Radio", true, null]]);
});

test("a failed lookup is explained in plain words", async () => {
  const cases: [string, RegExp][] = [
    ["ERROR: [youtube] abc: Sign in to confirm you’re not a bot", /blocking the bot/],
    ["ERROR: [youtube] abc: Sign in to confirm your age", /age-restricted/],
    ["ERROR: [youtube] abc: Private video", /unavailable/],
    ["ERROR: Unsupported URL: https://x.test", /can't play music from that site/],
    ["ERROR: something /etc/secret odd", /^Couldn't load that track\.$/],
  ];
  raidWorld();
  for (const [error, shown] of cases) {
    ytdlp("", error);
    await assert.rejects(source.resolveQuery("x", "m1"), (e: Error) => e instanceof source.MusicSourceError && shown.test(e.message), error);
  }
  ytdlp("not json");
  await assert.rejects(source.resolveQuery("x", "m1"), /Couldn't read/);
});

// --- the player ---------------------------------------------------------------------------------

/** m1 and m2 are in voice channel v1, m3 in v2, m4 in none. */
function musicWorld() {
  const w = withHandlers(raidWorld());
  mock.timers.reset();
  const channelOf = (id: string) => {
    const channel: any = {
      id, name: id, guild: w.guild, joinable: true, permissionsFor: () => ({ has: () => true }), isTextBased: () => true,
      get members() { return w.members.filter((m) => m.voice.channelId === id); },
    };
    w.channels.set(id, channel);
    return channel;
  };
  const v1 = channelOf("v1");
  const v2 = channelOf("v2");
  const move = (id: string, channel: any) => void (w.members.get(id).voice = { channel, channelId: channel?.id ?? null });
  move("m1", v1);
  move("m2", v1);
  move("m3", v2);
  w.guild.members.me = { voice: { channelId: "v1" }, roles: {} };
  w.guild.voiceAdapterCreator = () => {};

  const connection: any = Object.assign(new EventEmitter(), {
    joinConfig: { guildId: w.guild.id, channelId: "v1" },
    state: { status: "ready" },
    subscribe() {},
    destroy() { connection.state = { status: "destroyed" }; },
  });
  mock.method(voice, "joinVoiceChannel", () => connection);
  mock.method(voice, "entersState", async () => connection);
  const started: { title: string; end(error?: string): void }[] = [];
  mock.method(source, "createTrackStream", (track: Track) => {
    const stream = new PassThrough();
    let failure: string | null = null;
    started.push({ title: track.title, end(error) {
      failure = error ?? null;
      // No audio is encoded here, so tell the audio player that the song is over.
      (player as any).player.stop(true);
    }  });
    return { stream, offsetMs: 0, failure: () => failure, kill: () => stream.destroy() };
  });
  const titles = () => started.map((s) => s.title);
  return {
    ...w, v1, v2, move, connection, started, titles,
    async connect(...tracks: Track[]) {
      player = await GuildMusicPlayer.connect(v1, w.lfg as any);
      if (tracks.length) player.enqueue(tracks);
      return player;
    },
    /** The current song plays to its end. */
    async finish() {
      (player as any).resource.playbackDuration = 200_000;
      started[started.length - 1].end();
      await settle();
    },
    notices: () => w.lfg.sent.map(textOf),
  };
}

test("songs play in order, then the queue is finished", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"), song("B"));
  assert.equal(p.current!.title, "A");
  await w.finish();
  assert.deepEqual([p.current!.title, p.queue.length], ["B", 0]);
  await w.finish();
  assert.equal(p.current, null);
  p.enqueue([song("C")]);
  assert.equal(p.current!.title, "C");
  assert.deepEqual(w.titles(), ["A", "B", "C"]);
});

test("looping one song survives its end but not a skip; looping the queue keeps everything", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"), song("B"));
  p.setLoop("track");
  await w.finish();
  assert.equal(p.current!.title, "A");
  p.skip();
  await settle();
  assert.equal(p.current!.title, "B");
  p.enqueue([song("C")]);
  p.setLoop("queue");
  await w.finish();
  assert.deepEqual([p.current!.title, p.queue.map((t) => t.title)], ["C", ["B"]]);
  p.skip();
  await settle();
  assert.deepEqual([p.current!.title, p.queue.map((t) => t.title)], ["B", ["C"]]);
});

test("a song that fails to start is tried once more, then skipped with a notice", async () => {
  const w = musicWorld();
  const p = await w.connect(song("Broken"), song("Fine"));
  p.setLoop("queue");
  w.started[0].end("Private video");
  await settle();
  assert.deepEqual(w.titles(), ["Broken", "Broken"]);
  w.started[1].end("Private video");
  await settle();
  assert.equal(p.current!.title, "Fine");
  assert.deepEqual(p.queue, [], "a broken song isn't looped");
  assert.ok(w.notices().some((n) => /Couldn't play \*\*Broken\*\*: That video or link is unavailable/.test(n)));
});

test("the queue is bounded, and positions are checked when removing", async () => {
  const w = musicWorld();
  const p = await w.connect(song("now"));
  assert.equal(p.enqueue(Array.from({ length: MAX_QUEUE + 5 }, (_, n) => song(`s${n}`))), MAX_QUEUE);
  assert.equal(p.remove(0), null);
  assert.equal(p.remove(MAX_QUEUE + 1), null);
  assert.equal(p.remove(2)!.title, "s1");
  p.shuffle();
  assert.equal(new Set(p.queue.map((t) => t.title)).size, MAX_QUEUE - 1, "shuffling loses nothing");
  assert.equal(p.clearQueue(), MAX_QUEUE - 1);
  assert.equal(p.current!.title, "now");
});

test("pausing while a song still loads holds until it plays; a skip starts the next one", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"), song("B"));
  assert.equal(p.pause(), true);
  assert.equal(p.paused, true);
  assert.equal(p.pause(), false, "already paused");
  p.skip();
  await settle();
  assert.deepEqual([p.current!.title, p.paused], ["B", false]);
});

test("the bot leaves two minutes after the last listener, unless someone returns", async () => {
  const w = musicWorld();
  mock.timers.enable({ apis: ["setTimeout"] });
  const p = await w.connect(song("A"));
  const leave = (id: string, to: any = null) => {
    w.move(id, to);
    GuildMusicPlayer.onVoiceStateUpdate({ channelId: "v1" } as any, { guild: w.guild, channelId: to?.id ?? null } as any);
  };
  leave("m1");
  mock.timers.tick(200_000);
  assert.equal(GuildMusicPlayer.get(w.guild.id), p, "someone is still listening");
  leave("m2");
  mock.timers.tick(100_000);
  leave("m1", w.v1);
  mock.timers.tick(100_000);
  assert.equal(GuildMusicPlayer.get(w.guild.id), p);
  leave("m1");
  mock.timers.tick(120_000);
  assert.equal(GuildMusicPlayer.get(w.guild.id), undefined);
  assert.equal(w.connection.state.status, "destroyed");
});

test("the bot leaves five minutes after the music ran out", async () => {
  const w = musicWorld();
  mock.timers.enable({ apis: ["setTimeout"] });
  await w.connect(song("A"));
  await w.finish();
  mock.timers.tick(5 * 60_000 - 1);
  assert.ok(GuildMusicPlayer.get(w.guild.id));
  mock.timers.tick(1);
  assert.equal(GuildMusicPlayer.get(w.guild.id), undefined);
});

test("while following Spotify the queue waits, and carries on after unfollow", async () => {
  const w = musicWorld();
  const p = await w.connect(song("Queued one"), song("Queued two"));
  const follow: any = { userId: "m1", name: "Player1", dispose() {} };
  p.startFollowing(follow);
  p.playNow(song("Spotify", { startedAt: Date.now() }));
  await settle();
  assert.equal(p.current!.title, "Spotify");
  assert.deepEqual(p.queue.map((t) => t.title), ["Queued one", "Queued two"], "the song that was cut off comes back");
  await w.finish();
  assert.equal(p.current, null);
  assert.equal(p.stopFollowing(), follow);
  assert.equal(p.current!.title, "Queued one");
});

test("following stops when the followed member leaves the channel", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"));
  p.startFollowing({ userId: "m1", name: "Player1", dispose() {} } as any);
  w.move("m1", w.v2);
  GuildMusicPlayer.onVoiceStateUpdate({ channelId: "v1" } as any, { guild: w.guild, channelId: "v2" } as any);
  await settle();
  assert.equal(p.follow, null);
  assert.ok(w.notices().some((n) => /Player1 left the voice channel/.test(n)));
});

// --- commands and buttons --------------------------------------------------------------------------

test("/play joins, plays, and queues what comes after", async () => {
  const w = musicWorld();
  ytdlp({ webpage_url: "https://a.test/1", title: "One", duration: 61 });
  const play = (user: string, query = "one") => send("command", { user, commandName: "play", options: { query } });
  assert.match((await play("m4")).shown(), /Join a voice channel first/);
  const lookup = async (user: string) => {
    const i = await play(user);
    player = GuildMusicPlayer.get(w.guild.id);
    return i;
  };
  assert.match((await lookup("m1")).shown(), /Playing .*One.*1:01/);
  assert.match((await lookup("m2")).shown(), /Queued .*One.*position \*\*1\*\*/);
  assert.match((await play("m3")).shown(), /already playing music in <#v1>/);
  assert.match((await play("m1", "http://localhost/")).shown(), /❌ I can only play links to public websites/);
  assert.equal(player!.queue.length, 1);
});

test("/play needs permission to join and speak", async () => {
  const w = musicWorld();
  ytdlp({ webpage_url: "https://a.test/1", title: "One" });
  w.v1.permissionsFor = () => ({ has: () => false });
  const i = await send("command", { user: "m1", commandName: "play", options: { query: "one" } });
  assert.match(i.shown(), /don't have permission to join/);
  assert.equal(GuildMusicPlayer.get(w.guild.id), undefined);
});

test("only listeners control the music; anyone can look at the queue", async () => {
  const w = musicWorld();
  const cmd = (user: string, subcommand: string, options = {}) => send("command", { user, commandName: "music", subcommand, options });
  const button = (user: string, action: string) => send("button", { user, customId: `music_${action}` });
  assert.match((await cmd("m1", "skip")).shown(), /Nothing is playing/);
  assert.match((await button("m1", "skip")).shown(), /isn't running anymore/);

  const p = await w.connect(song("A"), song("B"), song("C"));
  for (const sub of ["skip", "pause", "stop", "clear", "volume"]) assert.match((await cmd("m3", sub, { percent: 1 })).shown(), /Join <#v1>/, sub);
  for (const action of ["skip", "pause", "stop"]) assert.match((await button("m3", action)).shown(), /Join <#v1>/, action);
  assert.deepEqual([p.current!.title, p.queue.length, p.volume, p.paused], ["A", 2, 50, false]);
  assert.match((await cmd("m3", "queue")).shown(), /B[\s\S]*C/);

  assert.match((await cmd("m1", "volume", { percent: 80 })).shown(), /80%/);
  assert.equal(p.volume, 80);
  await button("m2", "pause");
  assert.equal(p.paused, true);
  assert.match((await cmd("m1", "skip")).shown(), /skipped .*A/);
  assert.equal(p.current!.title, "B");
  assert.match((await cmd("m1", "remove", { position: 9 })).shown(), /no song at position 9/);
  await button("m1", "stop");
  assert.equal(GuildMusicPlayer.get(w.guild.id), undefined);
});

test("skip is refused while following someone's Spotify", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"), song("B"));
  p.startFollowing({ userId: "m1", name: "Player1", dispose() {} } as any);
  assert.match((await send("button", { user: "m2", customId: "music_skip" })).shown(), /following Player1's Spotify/);
  assert.equal(p.current!.title, "A");
});

test("the assistant follows the same rules, and tells listeners who changed the music", async () => {
  const w = musicWorld();
  ytdlp({ webpage_url: "https://a.test/1", title: "One", duration: 61 });
  const run = (tool: string, authorId: string, args: any) =>
    Promise.resolve(TOOL_HANDLERS[tool](args, { authorId, timezone: null, pendingActions: [], isDM: true, channelId: "dm" }));
  assert.match(await run("playMusic", "m4", { query: "one" }), /not in a voice channel/);
  const p = await w.connect(song("A"), song("B"));
  assert.match(await run("controlMusic", "m3", { action: "skip" }), /Can't do that: Join <#v1>/);
  assert.equal(p.current!.title, "A");
  assert.match(await run("playMusic", "m1", { query: "one" }), /Queued "One" \(1:01\) at position 2/);
  assert.match(await run("controlMusic", "m1", { action: "skip" }), /Skipped "A".*Next up: "B"/);
  await settle();
  assert.equal(p.current!.title, "B");
  assert.ok(w.notices().some((n) => /Skipped \*\*A\*\* — <@m1> via Kraken/.test(n)));
  assert.match(await run("setMusicVolume", "m1", { percent: 500 }), /between 1 and 150/);
  assert.doesNotMatch(await run("getMusicQueue", "m4", {}), /<@/, "names, because the reply could ping");
});

