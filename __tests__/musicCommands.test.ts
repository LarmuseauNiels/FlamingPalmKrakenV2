import "./helpers/env";
import { voice, ytdlpAnswers as ytdlp, ytdlpArgs } from "./helpers/music";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { ActivityType } from "discord.js";
import type { Track } from "../modules/Music/MusicSource";
import { GuildMusicPlayer, MAX_QUEUE } from "../modules/Music/MusicPlayer";
import presenceUpdate from "../events/presenceUpdate";
import voiceStateUpdate from "../events/voiceStateUpdate";
import { send, withHandlers } from "./helpers/bot";
import { componentsOf, textOf } from "./helpers/discord";
import { GUILD_ID, settle } from "./helpers/env";
import { raidWorld } from "./helpers/raids";

const source = require("../modules/Music/MusicSource") as typeof import("../modules/Music/MusicSource");

const SEC = 1_000;

afterEach(async () => {
  GuildMusicPlayer.get(GUILD_ID)?.destroy();
  await settle();
  mock.timers.reset();
  mock.restoreAll();
});

const song = (title: string, more: Partial<Track> = {}): Track => ({
  title, url: `https://youtube.com/watch?v=${title}`, duration: 200, author: null, thumbnail: null, isLive: false, requestedBy: "m1", ...more,
});

/** m1 and m2 are in the bot's channel v1, m3 in v2. */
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
  const entersState = mock.method(voice, "entersState", async () => connection);
  const started: Track[] = [];
  mock.method(source, "createTrackStream", (track: Track) => {
    const stream = new PassThrough();
    started.push(track);
    return { stream, offsetMs: 0, failure: () => null, kill: () => stream.destroy() };
  });
  // The now-playing message as it looks after its latest edit.
  const shown = { text: "", buttons: [] as string[] };
  const originalSend = w.lfg.send;
  const show = (m: any) => {
    shown.text = textOf(m);
    shown.buttons = componentsOf(m).map((c) => c.custom_id);
  };
  (w.lfg as any).send = async (m: any) => {
    const sent = await originalSend(m);
    if (m.embeds) show(m);
    return { ...sent, edit: async (e: any) => show(e) };
  };
  return {
    ...w, v1, v2, move, connection, entersState, started, shown,
    player: () => GuildMusicPlayer.get(GUILD_ID),
    async connect(...tracks: Track[]) {
      const player = await GuildMusicPlayer.connect(v1, w.lfg as any);
      if (tracks.length) player.enqueue(tracks);
      return player;
    },
    /** What plain notices the channel got. */
    notices: () => w.lfg.sent.filter((m) => !m.embeds).map(textOf),
  };
}

const music = (subcommand: string, options = {}, user = "m1") => send("command", { user, commandName: "music", subcommand, options });
const play = (query = "one", user = "m1") => send("command", { user, commandName: "play", options: { query } });
const press = (action: string, user = "m1") => send("button", { user, customId: `music_${action}` });

/** A lookup runs a program, so its result takes a moment. */
async function until(what: string, done: () => unknown) {
  const deadline = performance.now() + 5_000;
  while (!done()) {
    assert.ok(performance.now() < deadline, `timed out waiting until ${what}`);
    await settle(1);
  }
}

const listening = (title: string, startedAt = Date.now() - 30 * SEC): any => ({
  activities: [{
    type: ActivityType.Listening, name: "Spotify", syncId: title, details: title, state: "Artist A; Artist B",
    timestamps: { start: new Date(startedAt), end: new Date(startedAt + 200 * SEC) }, assets: { largeImageURL: () => "https://i.scdn.co/a" },
  }],
});
const found = { entries: [{ id: "abc", ie_key: "Youtube", title: "Some upload", duration: 200, channel: "Uploader" }] };

// --- /music ------------------------------------------------------------------------------------

test("/music pause and resume tell everyone, and only the member when there is nothing to do", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"));
  let i = await music("resume");
  assert.match(i.shown(), /isn't paused/);
  assert.equal(i.isPrivate(), true);

  i = await music("pause");
  assert.match(i.shown(), /<@m1> paused/);
  assert.equal(i.isPrivate(), false);
  assert.deepEqual(i.answers[0].allowedMentions, { parse: [] }, "nobody is pinged");
  assert.equal(p.paused, true);
  assert.match(w.shown.text, /Paused/);

  i = await music("pause");
  assert.match(i.shown(), /Already paused/);
  assert.equal(i.isPrivate(), true);
  assert.match((await music("resume")).shown(), /<@m1> resumed/);
  assert.equal(p.paused, false);
  assert.match(w.shown.text, /Now playing/);
});

test("/music changes the queue and says what changed", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"), song("B"));
  assert.match((await music("shuffle")).shown(), /Not enough songs/);
  p.enqueue([song("C"), song("D")]);
  assert.match((await music("shuffle")).shown(), /shuffled 3 songs/);
  assert.deepEqual(p.queue.map((t) => t.title).sort(), ["B", "C", "D"]);

  const second = p.queue[1].title;
  assert.match((await music("remove", { position: 2 })).shown(), new RegExp(`removed \\[${second}\\]`));
  assert.ok(!p.queue.some((t) => t.title === second));
  p.remove(1);
  assert.match((await music("clear")).shown(), /cleared 1 song from/);
  assert.match((await music("clear")).shown(), /cleared 0 songs from/);
  assert.equal(p.current!.title, "A");
});

test("/music loop sets each mode", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"));
  for (const [mode, text] of [["track", /looping the current song/], ["queue", /looping the queue/], ["off", /turned looping off/]] as const) {
    assert.match((await music("loop", { mode })).shown(), text);
    assert.equal(p.loop, mode);
  }
});

test("/music stop leaves the channel, and the old message loses its buttons", async () => {
  const w = musicWorld();
  await w.connect(song("A"));
  await settle();
  assert.ok(w.shown.buttons.includes("music_stop"));
  assert.match((await music("stop")).shown(), /<@m1> stopped the music/);
  assert.equal(w.player(), undefined);
  assert.equal(w.connection.state.status, "destroyed");
  assert.match(w.shown.text, /Player1 stopped the music/);
  assert.deepEqual(w.shown.buttons, []);
});

test("anyone can see what is playing, for themselves only", async () => {
  const w = musicWorld();
  await w.connect(song("A"));
  const i = await music("nowplaying", {}, "m3");
  assert.match(i.shown(), /Now playing[\s\S]*A/);
  assert.equal(i.isPrivate(), true);
});

test("skipping between songs changes nothing", async () => {
  const w = musicWorld();
  await w.connect();
  assert.match((await music("skip")).shown(), /Nothing is playing/);
  assert.ok(w.player());
});

test("music commands from a DM are turned away", async () => {
  musicWorld();
  for (const [commandName, subcommand] of [["music", "pause"], ["play", undefined]] as const) {
    const i = await send("command", { user: "m1", commandName, subcommand, options: { query: "x" }, guildId: null });
    assert.match(i.shown(), /only works in the server/, commandName);
  }
});

// --- /play --------------------------------------------------------------------------------------

test("/play adds a playlist, and says how many didn't fit", async () => {
  const w = musicWorld();
  const list = (n: number) => ({ _type: "playlist", title: "Mix *tape*", entries: Array.from({ length: n }, (_, i) => ({ url: `https://a.test/${i}`, title: `T${i}` })) });
  ytdlp(list(1));
  assert.match((await play("https://a.test/list")).shown(), /Added \*\*1\*\* track from \*\*Mix \\\*tape\\\*\*\*\.$/);
  const p = w.player()!;
  p.enqueue(Array.from({ length: MAX_QUEUE - 2 }, (_, n) => song(`s${n}`)));
  ytdlp(list(3));
  assert.match((await play("https://a.test/list")).shown(), /Added \*\*2\*\* tracks.*queue is full, so 1 were left out/);
  assert.equal(p.queue.length, MAX_QUEUE);
  assert.match((await play("https://a.test/list")).shown(), /❌ The queue is full/);
});

test("/play explains no results without joining, and hides unexpected errors", async () => {
  const w = musicWorld();
  ytdlp({ _type: "playlist", entries: [] });
  assert.match((await play("gibberish")).shown(), /❌ No results for "gibberish"/);
  assert.equal(w.player(), undefined);
  w.v1.permissionsFor = () => { throw new Error("secret detail"); };
  assert.match((await play()).shown(), /^❌ Something went wrong starting playback\.$/);
});

test("/play while following Spotify says the song has to wait", async () => {
  const w = musicWorld();
  ytdlp({ webpage_url: "https://a.test/1", title: "One", duration: 61 });
  const p = await w.connect();
  p.startFollowing({ userId: "m1", name: "Player1", dispose() {} } as any);
  assert.match((await play("one", "m2")).shown(), /Queued .*One.*position \*\*1\*\*[\s\S]*following Player1's Spotify, so this plays after/);
  assert.equal(p.current, null);
  assert.equal(p.queue.length, 1);
});

// --- buttons -----------------------------------------------------------------------------------

test("the buttons under the song work, and show the new state", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"), song("B"), song("C"));
  for (const mode of ["track", "queue", "off"]) {
    await press("loop");
    assert.equal(p.loop, mode);
    assert.match(w.shown.text, new RegExp(`Loop: ${mode}`, "i"));
  }
  await press("pause");
  await press("pause");
  assert.equal(p.paused, false, "pressing twice resumes");

  const random = mock.method(Math, "random", () => 0);
  await press("shuffle");
  assert.deepEqual(p.queue.map((t) => t.title), ["C", "B"]);
  random.mock.restore();
  const i = await press("skip", "m2");
  assert.equal(p.current!.title, "C");
  assert.equal(i.acknowledgedBy(), "deferUpdate", "the song's own message is the answer");
});

test("Unfollow Spotify hands the music back to the queue and says who did it", async () => {
  const w = musicWorld();
  const p = await w.connect();
  p.startFollowing({ userId: "m1", name: "Player1", dispose() {} } as any);
  await settle();
  assert.deepEqual(w.shown.buttons, ["music_unfollow", "music_stop"]);
  p.enqueue([song("Queued")]);
  // enqueue() doesn't start it: Spotify decides while following.
  assert.equal(p.current, null);
  await press("unfollow", "m2");
  assert.equal(p.follow, null);
  assert.equal(p.current!.title, "Queued");
  assert.deepEqual(w.notices(), ["🚫 Player2 stopped following Player1's Spotify."]);
  await press("unfollow", "m2");
  assert.equal(w.notices().length, 1, "an old button does nothing");
});

// --- following Spotify ---------------------------------------------------------------------------

test("/music follow plays what you hear on Spotify, from where you are", async () => {
  const w = musicWorld();
  ytdlp(found);
  const startedAt = Date.now() - 30 * SEC;
  w.members.get("m1").presence = listening("Hymn", startedAt);
  const i = await music("follow");
  assert.match(i.shown(), /Following <@m1>'s Spotify, starting with \*\*Hymn\*\* by Artist A, Artist B/);
  assert.deepEqual(i.answers[0].allowedMentions, { parse: [] });
  await until("it plays", () => w.started.length);
  assert.equal(ytdlpArgs()!.pop(), "ytsearch5:Artist A - Hymn");
  const [t] = w.started;
  assert.deepEqual([t.title, t.author, t.thumbnail, t.startedAt, t.url],
    ["Hymn", "Artist A, Artist B", "https://i.scdn.co/a", startedAt, "https://www.youtube.com/watch?v=abc"], "shown as on Spotify, linked to the source");

  assert.match((await music("follow")).shown(), /Already following your Spotify/);
  w.members.get("m2").presence = listening("Other");
  assert.match((await music("follow", {}, "m2")).shown(), /Following <@m2>'s Spotify instead of Player1's/);
  assert.equal(w.player()!.follow!.userId, "m2");
  await until("m2's song plays", () => w.started.length === 2);

  assert.match((await music("skip")).shown(), /following Player2's Spotify/);
  assert.match((await music("unfollow")).shown(), /stopped following Player2's Spotify\. This song plays out/);
  assert.equal(w.player()!.current!.title, "Other");
  assert.match((await music("unfollow")).shown(), /not following anyone/);
});

test("/music follow needs a voice channel and a song on Spotify, and doesn't join without", async () => {
  const w = musicWorld();
  const none = await music("follow", {}, "m4");
  assert.match(none.shown(), /Join a voice channel first/);
  assert.equal(none.isPrivate(), true);
  assert.match((await music("follow")).shown(), /❌ I can't see you listening to Spotify/);
  w.v1.permissionsFor = () => { throw new Error("secret detail"); };
  assert.match((await music("follow")).shown(), /^❌ Something went wrong following your Spotify\.$/);
  assert.equal(w.player(), undefined);
});

const presence = (userId: string, activity: any) => new presenceUpdate().execute(null, { ...activity, userId, guild: { id: GUILD_ID } } as any);
async function followed(w: ReturnType<typeof musicWorld>, activity = listening("First")) {
  ytdlp(found);
  w.members.get("m1").presence = activity;
  await music("follow");
  await until("the first song plays", () => w.started.length === 1);
}

test("a new song on Spotify replaces the old one; other members' songs don't", async () => {
  const w = musicWorld();
  await followed(w);
  await presence("m2", listening("Not this"));
  await presence("m1", listening("Second"));
  await until("the second song plays", () => w.started.length === 2);
  assert.equal(w.player()!.current!.title, "Second");
  assert.deepEqual(w.player()!.queue, [], "a followed song isn't queued again");
});

test("a presence without a player, or without a server, is ignored", async () => {
  const w = musicWorld();
  await presence("m1", listening("Hymn"));
  await new presenceUpdate().execute(null, { ...listening("Hymn"), userId: "m1", guild: null } as any);
  assert.deepEqual(w.started, []);
});

test("a song that isn't on YouTube, or whose lookup fails, is announced as skipped", async () => {
  const w = musicWorld();
  await followed(w);
  ytdlp({ entries: [] });
  await presence("m1", listening("Rare *one*"));
  await until("the channel hears it", () => w.notices().length === 1);
  assert.match(w.notices()[0], /Couldn't find \*\*Rare \\\*one\\\*\*\* by Artist A, Artist B/);
  ytdlp("", "ERROR: Private video");
  await presence("m1", listening("Broken"));
  await until("the channel hears it", () => w.notices().length === 2);
  assert.equal(w.started.length, 1);
});

test("of quick skips in Spotify only the last song is played", async () => {
  const w = musicWorld();
  await followed(w);
  const lookups: Record<string, (t: Track) => void> = {};
  mock.method(source, "findSong", (title: string) => new Promise((resolve) => (lookups[title] = resolve)));
  await presence("m1", listening("Second"));
  await presence("m1", listening("Third"));
  lookups.Third(song("x"));
  await settle();
  lookups.Second(song("y"));
  await settle();
  assert.deepEqual(w.started.map((t) => t.title), ["First", "Third"]);
});

test("the lookup takes time: a seek meanwhile counts, a pause holds, and a song nearly over is left out", async () => {
  const w = musicWorld();
  await followed(w);
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000_000 });
  let found!: (t: Track) => void;
  mock.method(source, "findSong", () => new Promise((resolve) => (found = resolve)));

  await presence("m1", listening("Seeked", 10_000_000 - 10 * SEC));
  await presence("m1", listening("Seeked", 10_000_000 - 90 * SEC));
  found(song("x"));
  await settle();
  assert.equal(w.started[w.started.length - 1].startedAt, 10_000_000 - 90 * SEC);

  await presence("m1", listening("Paused", 10_000_000));
  await presence("m1", { activities: [] });
  found(song("x"));
  await settle();
  assert.equal(w.player()!.current!.title, "Paused");
  assert.equal(w.player()!.paused, true);
  await presence("m1", listening("Paused", 10_000_000));
  assert.equal(w.player()!.paused, false, "resuming in Spotify resumes the bot");

  const before = w.started.length;
  await presence("m1", listening("Ending", 10_000_000 - 196 * SEC));
  found(song("x"));
  await settle();
  assert.equal(w.started.length, before);
});

// --- losing the voice channel --------------------------------------------------------------------

test("the voice event makes the bot leave an empty channel", async () => {
  const w = musicWorld();
  mock.timers.enable({ apis: ["setTimeout"] });
  await w.connect(song("A"));
  const leaves = async (id: string) => {
    w.move(id, null);
    await new voiceStateUpdate().execute({ channelId: "v1" } as any, { guild: w.guild, channelId: null } as any);
  };
  await leaves("m1");
  await leaves("m2");
  assert.ok(w.player());
  mock.timers.tick(120 * SEC);
  assert.equal(w.player(), undefined);
  await leaves("m3"); // no player anymore
});

test("a kicked or disconnected bot stops; a moved or reconnecting one plays on", async () => {
  const w = musicWorld();
  const kicked = { reason: voice.VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4014 };
  const dropped = { reason: voice.VoiceConnectionDisconnectReason.AdapterUnavailable };
  for (const state of [kicked, dropped]) {
    const p = await w.connect(song("A"));
    w.connection.emit("disconnected", {}, state);
    await settle();
    assert.equal(w.player(), p, "reconnected in time");
    w.entersState.mock.mockImplementation(async () => { throw new Error("timeout"); });
    w.connection.emit("disconnected", {}, state);
    await settle();
    assert.equal(w.player(), undefined);
    w.entersState.mock.mockImplementation(async () => w.connection);
    w.connection.removeAllListeners();
    w.connection.state = { status: "ready" };
  }
});

test("a song that breaks off with an error is retried, then given up", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"), song("B"));
  for (const expected of ["A", "B"]) {
    // The voice library reports the error and goes idle.
    (p as any).resource.playbackDuration = 60 * SEC;
    (p as any).player.emit("error", Object.assign(new Error("broken"), { resource: { metadata: p.current } }));
    (p as any).player.stop(true);
    await settle();
    assert.equal(p.current!.title, expected);
  }
  assert.deepEqual(w.started.map((t) => t.title), ["A", "A", "B"]);
  assert.equal(w.notices().filter((n) => /Couldn't play \*\*A\*\*/.test(n)).length, 1);
});

test("the music goes on when the bot can't write in the text channel", async () => {
  const w = musicWorld();
  w.lfg.failing = true;
  const p = await w.connect(song("A"), song("B"));
  p.announce("hello");
  await settle();
  p.skip();
  await settle();
  assert.equal(p.current!.title, "B");
});
