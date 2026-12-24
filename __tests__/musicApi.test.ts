import { GUILD_ID, settle } from "./helpers/env";
import { voice, ytdlpAnswers as ytdlp, ytdlpArgs } from "./helpers/music";
import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import dns from "dns";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { ActivityType } from "discord.js";
import type { Track } from "../modules/Music/MusicSource";
import { GuildMusicPlayer, MAX_QUEUE, MAX_RECENT } from "../modules/Music/MusicPlayer";
import { trackById, trackId } from "../modules/Music/TrackRegistry";
import { Api, startApi, tokenFor } from "./helpers/api";
import { textOf } from "./helpers/discord";
import { raidWorld } from "./helpers/raids";

const source = require("../modules/Music/MusicSource") as typeof import("../modules/Music/MusicSource");

const SEC = 1_000;
const MUSIC = "/members/music";

let api: Api;
before(async () => void (api = await startApi()));
after(() => api.close());
afterEach(async () => {
  GuildMusicPlayer.get(GUILD_ID)?.destroy();
  await settle();
  mock.timers.reset();
  mock.restoreAll();
});

const song = (title: string, more: Partial<Track> = {}): Track => ({
  title, url: `https://youtube.com/watch?v=${title}`, duration: 200, author: "Band", thumbnail: null, isLive: false, requestedBy: "m2", ...more,
});
const songs = (...titles: string[]) => titles.map((t) => song(t));
const many = (n: number) => Array.from({ length: n }, (_, i) => song(`s${i}`));

/** m1 and m2 are in the bot's channel v1 ("General"), m3 in v2, m4 in none; "stranger" isn't on the server. */
function musicWorld() {
  const w = raidWorld([], { stranger: { outside: true }, dj: { bot: true } });
  mock.timers.reset();
  const channelOf = (id: string, name: string) => {
    const channel: any = {
      id, name, guild: w.guild, joinable: true, permissionsFor: () => ({ has: () => true }), isTextBased: () => true, isVoiceBased: () => true,
      sent: [] as any[],
      async send(message: any) {
        channel.sent.push(message);
        return { edit: async () => {}, delete: async () => {} };
      },
      get members() { return w.members.filter((m) => m.voice.channelId === id); },
    };
    w.channels.set(id, channel);
    return channel;
  };
  const v1 = channelOf("v1", "General");
  const v2 = channelOf("v2", "Raids");
  const move = (id: string, channel: any) => void (w.members.get(id).voice = { channel, channelId: channel?.id ?? null });
  move("m1", v1);
  move("m2", v1);
  move("dj", v1);
  move("m3", v2);
  w.guild.members.me = { voice: { channelId: null }, roles: {} };
  w.guild.voiceAdapterCreator = () => {};

  mock.method(voice, "joinVoiceChannel", (config: any) => {
    const connection: any = Object.assign(new EventEmitter(), {
      joinConfig: config,
      state: { status: "ready" },
      subscribe() {},
      destroy() { connection.state = { status: "destroyed" }; },
    });
    return connection;
  });
  const ready = mock.method(voice, "entersState", async (connection: any) => connection);

  const started: { track: Track; pcm: PassThrough; killed: boolean }[] = [];
  mock.method(source, "createTrackStream", (track: Track) => {
    const entry = { track, pcm: new PassThrough(), killed: false };
    started.push(entry);
    return { stream: entry.pcm, offsetMs: 0, failure: () => null, kill: () => { entry.killed = true; } };
  });

  const world = {
    ...w, v1, v2, move, ready, started,
    startedTitles: () => started.map((s) => s.track.title),
    player: () => GuildMusicPlayer.get(GUILD_ID)!,
    async connect(...tracks: Track[]) {
      const player = await GuildMusicPlayer.connect(v1, w.lfg as any);
      if (tracks.length) player.enqueue(tracks);
      return player;
    },
    /** The current song plays to its end. */
    async finish() {
      const player = world.player() as any;
      player.resource.playbackDuration = 200 * SEC;
      player.player.stop(true);
      await settle();
    },
    /** The current song is almost over, so the next one gets prefetched. */
    prefetch() {
      const player = world.player() as any;
      player.resource.playbackDuration = 190 * SEC;
      player.maybePrefetch();
      return started[started.length - 1];
    },
    queue: () => world.player().queue.map((t) => t.title),
    playing: () => world.player().current?.title ?? null,
    notices: () => [...w.lfg.sent, ...v1.sent].map(textOf).filter((t) => t.includes("via the Activity")),
  };
  return world;
}
type MusicWorld = ReturnType<typeof musicWorld>;

const get = (user = "m1", query = "") => api.get(MUSIC + query, tokenFor(user));
const post = (path: string, body: unknown, user = "m1") => api.post(MUSIC + path, tokenFor(user), body);
const control = (action: string, value?: unknown, user = "m1") => post("/control", { action, value }, user);
const add = (tracks: Track[], placement: unknown = "end", user = "m1") => post("/queue", { trackIds: tracks.map(trackId), placement }, user);

/** Refusals are shown to members as they are. */
function refused(reply: { status: number; text: string }, status: number, text: RegExp, about?: string) {
  assert.equal(reply.status, status, `${about ?? ""} ${reply.text}`);
  assert.match(reply.text, text, about);
  plain(reply.text);
}
const plain = (text: string) => assert.doesNotMatch(text, /<[@#:]|`|\*\*|(^|\s)\/(play|music)\b|<\w+>/, text);

function follow(w: MusicWorld, name = "Player2") {
  const by: any = { userId: "m2", name, dispose() {} };
  w.player().startFollowing(by);
  return by;
}

const listening = (title: string, startedAt = Date.now() - 30 * SEC): any => ({
  activities: [{
    type: ActivityType.Listening, name: "Spotify", syncId: title, details: title, state: "Artist A; Artist B",
    timestamps: { start: new Date(startedAt), end: new Date(startedAt + 200 * SEC) }, assets: { largeImageURL: () => "https://i.scdn.co/a" },
  }],
});

// --- state ----------------------------------------------------------------------------------

test("without a player the page still learns what you can do", async () => {
  const w = musicWorld();
  w.members.get("m1").presence = listening("Hymn");
  const { status, json } = await get();
  assert.equal(status, 200);
  const { recent, queueRev, ...rest } = json;
  assert.ok(Array.isArray(recent) && queueRev);
  assert.deepEqual(rest, {
    channel: null, listeners: [], listenerCount: 0, current: null, positionMs: 0, paused: false, loading: false, volume: 50, loop: "off",
    follow: null, queue: [], queueLength: 0, queueSeconds: 0, maxQueue: 500,
    you: {
      channel: { id: "v1", name: "General" }, canControl: false, canAdd: true, hint: null,
      spotify: { title: "Hymn", artists: "Artist A, Artist B" },
    },
  });
  const away = (await get("m4")).json.you;
  assert.deepEqual([away.channel, away.canAdd, away.spotify], [null, false, null]);
  assert.match(away.hint, /^Join a voice channel/);
});

test("the state shows the song, the queue and who is listening", async () => {
  const w = musicWorld();
  w.members.get("m2").user.avatar = "abc";
  await w.connect(song("A", { thumbnail: "https://i.test/a.jpg" }), song("B", { requestedBy: "gone" }), song("C", { duration: null }), song("D", { isLive: true, duration: 5 }));
  const { json } = await get();
  assert.deepEqual(json.channel, { id: "v1", name: "General" });
  assert.deepEqual(json.listeners.map((p: any) => p.name), ["Player1", "Player2"], "bots don't count");
  assert.equal(json.listenerCount, 2);
  assert.deepEqual(json.current, {
    id: json.current.id, title: "A", author: "Band", url: "https://youtube.com/watch?v=A", duration: 200, isLive: false, hasArt: true,
    requestedBy: { id: "m2", name: "Player2", avatar: "abc" },
  });
  assert.equal(json.loading, true);
  assert.deepEqual(json.queue.map((t: any) => [t.title, t.duration, t.hasArt]), [["B", 200, false], ["C", null, false], ["D", null, false]]);
  assert.deepEqual(json.queue[0].requestedBy, { id: "gone", name: "A member", avatar: null });
  assert.deepEqual([json.queueLength, json.queueSeconds], [3, 200]);
  assert.equal(json.you.canControl, true);

  const elsewhere = (await get("m3")).json.you;
  assert.deepEqual([elsewhere.canControl, elsewhere.canAdd], [false, false]);
  assert.match(elsewhere.hint, /“General”/);
  plain(elsewhere.hint);
  assert.match((await get("m4")).json.you.hint, /Join “General”/);
});

test("an unchanged queue is left out, and every change to it is noticed", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A", "B", "C"));
  let rev = (await get()).json.queueRev;
  assert.deepEqual((({ queue, queueRev, queueLength }) => [queue, queueRev, queueLength])((await get("m1", `?queueRev=${rev}`)).json), [null, rev, 2]);
  assert.equal((await get("m1", "?queueRev=old")).json.queue.length, 2);
  for (const change of [() => p.queue.reverse(), () => p.remove(1), () => p.enqueue([song("E")]), () => p.clearQueue()]) {
    change();
    const next = (await get("m1", `?queueRev=${rev}`)).json;
    assert.ok(next.queue, String(change));
    rev = next.queueRev;
  }
  const reply = await control("volume", 60);
  assert.deepEqual(reply.json.state.queue, [], "replies always have the queue");
});

test("only server members get in, and a failed lookup isn't taken for a stranger", async () => {
  const w = musicWorld();
  assert.equal((await api.get(MUSIC)).status, 401);
  assert.equal((await api.post(MUSIC + "/control", null, { action: "stop" })).status, 401);
  refused(await get("stranger"), 403, /members of the FlamingPalm server/);
  refused(await control("stop", undefined, "stranger"), 403, /members/);
  w.guild.members.fetch = async () => { throw new Error("socket hang up"); };
  refused(await get("stranger"), 503, /Try again/);
});

// --- control --------------------------------------------------------------------------------------

test("only listeners in the bot's channel change the music", async () => {
  const w = musicWorld();
  refused(await control("pause"), 409, /No music is playing/);
  const p = await w.connect(...songs("A", "B", "C"));
  const [b, c] = p.queue.map(trackId);
  const every: [string, unknown][] = [
    ["/queue", { trackIds: [b], placement: "end" }], ["/queue", { trackIds: [b], placement: "now" }], ["/queue/move", { id: b, beforeId: null }],
    ["/queue/remove", { id: b }], ["/queue/play", { id: c }],
    ...["pause", "resume", "skip", "stop", "shuffle", "clear", "follow", "unfollow"].map((action): [string, unknown] => ["/control", { action }]),
    ["/control", { action: "volume", value: 10 }], ["/control", { action: "loop", value: "track" }],
  ];
  for (const user of ["m3", "m4"]) {
    for (const [path, body] of every) refused(await post(path, body, user), 403, /General/, `${user} ${path} ${JSON.stringify(body)}`);
  }
  assert.deepEqual([w.playing(), w.queue(), p.volume, p.loop, p.paused], ["A", ["B", "C"], 50, "off", false]);
  assert.deepEqual(w.notices(), []);
});

test("malformed bodies are refused before anything happens", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A", "B"));
  const id = trackId(p.queue[0]);
  const bad: [string, unknown][] = [
    ["/queue", {}], ["/queue", { trackIds: id, placement: "end" }], ["/queue", { trackIds: [], placement: "end" }],
    ["/queue", { trackIds: Array(101).fill(id), placement: "end" }], ["/queue", { trackIds: [id, 5], placement: "end" }],
    ["/queue", { trackIds: ["x".repeat(65)], placement: "end" }], ["/queue", { trackIds: [id], placement: "first" }], ["/queue", { trackIds: [id] }],
    ["/queue/move", { id }], ["/queue/move", { id, beforeId: 1 }], ["/queue/move", { beforeId: null }], ["/queue/remove", {}], ["/queue/remove", { id: [id] }],
    ["/queue/play", { id: "" }], ["/queue/play", []],
    ["/control", {}], ["/control", { action: "seek" }], ["/control", { action: "constructor" }], ["/control", { action: ["skip"] }],
    ...[0, 151, 1.5, "50", null, undefined, true].map((value): [string, unknown] => ["/control", { action: "volume", value }]),
    ...["all", null, undefined, ["track"]].map((value): [string, unknown] => ["/control", { action: "loop", value }]),
  ];
  for (const [path, body] of bad) refused(await post(path, body), 400, /\w/, `${path} ${JSON.stringify(body)?.slice(0, 80)}`);
  assert.deepEqual([w.playing(), w.queue(), p.volume, p.loop], ["A", ["B"], 50, "off"]);
});

test("pause, resume, volume and loop speak for themselves; skip and clear are announced", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A <#1>", "B", "C", "D"));
  let r = await control("pause");
  assert.deepEqual([r.json.message, r.json.state.paused], [null, true]);
  assert.equal((await control("pause")).status, 200, "someone else was first");
  assert.equal((await control("resume")).json.state.paused, false);
  assert.equal((await control("resume")).status, 200);
  assert.equal((await control("volume", 150)).json.state.volume, 150);
  assert.equal((await control("loop", "queue")).json.state.loop, "queue");
  await control("loop", "off");
  assert.equal((await control("shuffle")).json.state.queue.length, 3);
  assert.deepEqual(w.notices(), []);

  r = await control("skip");
  assert.match(r.json.message, /^Skipped “A/);
  assert.notEqual(r.json.state.current.title, "A <#1>");
  r = await control("clear");
  assert.equal(r.json.message, "Removed 2 songs from the queue.");
  assert.equal((await control("clear")).json.message, "The queue was already empty.");
  refused(await control("shuffle"), 409, /enough songs/);
  await settle();
  assert.equal(w.notices().length, 2);
  assert.match(w.notices()[0], /Skipped \*\*A .*\*\* — <@m1> via the Activity/);
  assert.match(w.notices()[1], /Cleared 2 songs .* — <@m1> via the Activity/);

  await control("skip");
  assert.equal(p.current, null);
  refused(await control("skip"), 409, /No music is playing/);
  refused(await control("pause"), 409, /No music is playing/);
});

test("stop leaves the channel and says who did it", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A", "B"));
  const destroy = mock.method(p, "destroy");
  const r = await control("stop");
  assert.deepEqual([r.json.state.channel, r.json.state.current, r.json.state.queue], [null, null, []]);
  assert.match(destroy.mock.calls[0].arguments[0]!, /Player1 via the Activity/);
  assert.equal(w.player(), undefined);
});

// --- adding -----------------------------------------------------------------------------------------

test("adding joins your channel and makes a new entry requested by you", async () => {
  const w = musicWorld();
  const found = song("A", { requestedBy: "", startedAt: 12345 });
  const r = await add([found]);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.message, "Playing “A”.");
  assert.equal(r.json.state.current.requestedBy.id, "m1");
  assert.notEqual(r.json.state.current.id, trackId(found));
  assert.equal("startedAt" in w.player().current!, false, "it would start partway in");
  assert.deepEqual([found.requestedBy, found.startedAt], ["", 12345], "the search result itself is untouched");
  assert.equal(w.player().textChannelId, "v1");

  assert.equal((await add([found, found], "end", "m2")).json.message, "Added 2 songs to the queue.");
  const next = await add(songs("Next"), "next");
  assert.equal(next.json.message, "“Next” plays next.");
  assert.deepEqual(w.queue(), ["Next", "A", "A"]);
  assert.equal(new Set(next.json.state.queue.map((t: any) => t.id)).size, 3);
  assert.deepEqual(w.notices(), []);
});

test("songs can be added again from the queue, the current song and the recent ones", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A", "B"));
  const { json } = await get();
  const r = await post("/queue", { trackIds: [json.current.id, json.queue[0].id], placement: "end" });
  assert.equal(r.status, 200);
  assert.deepEqual(w.queue(), ["B", "A", "B"]);
  assert.deepEqual(p.queue.map((t) => t.requestedBy), ["m2", "m1", "m1"]);
});

test("an id that expired adds nothing", async () => {
  const w = musicWorld();
  refused(await post("/queue", { trackIds: [trackId(song("A")), "nope"], placement: "end" }), 404, /Search again/);
  assert.equal(w.player(), undefined, "and doesn't join");
});

test("songs in the queue stay addable after the registry forgot them", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A", "B"));
  const b = (await get()).json.queue[0].id;
  const old = trackId(song("old"));
  for (const t of many(2_100)) trackId(t);
  assert.equal(trackById(old), undefined);
  assert.equal(trackById(b), undefined);
  assert.equal((await post("/queue", { trackIds: [b], placement: "end" })).status, 200);
  assert.equal((await get()).json.queue[0].id, b, "and keep their id");
  assert.equal(trackById(b), p.queue[0]);
});

test("a nearly full queue takes what fits", async () => {
  const w = musicWorld();
  const p = await w.connect(song("now"), ...many(MAX_QUEUE - 2));
  const r = await add(songs("X", "Y", "Z"));
  assert.match(r.json.message, /Added 2 of 3 songs; the queue is full/);
  refused(await add(songs("X")), 409, /queue is full/);
  refused(await add(songs("X"), "next"), 409, /queue is full/);
  // Playing it now takes the current song's place, not one in the queue…
  assert.equal((await add(songs("X", "Y"), "now")).json.message, "Added 1 of 2 songs; the queue is full now.");
  assert.deepEqual([w.playing(), p.queue.length], ["X", MAX_QUEUE]);
  // …unless that song goes back into the queue.
  p.setLoop("queue");
  refused(await add(songs("X"), "now"), 409, /queue is full/);
  p.remove(1);
  assert.equal((await add(songs("Q"), "now")).status, 200);
  assert.deepEqual([w.playing(), p.queue.length, p.queue[MAX_QUEUE - 1].title], ["Q", MAX_QUEUE, "X"]);
});

test("the bot must be allowed to join; a full channel it is already in doesn't matter", async () => {
  const w = musicWorld();
  w.v1.permissionsFor = () => ({ has: () => false });
  refused(await add(songs("A")), 409, /not allowed to join/);
  assert.match((await get()).json.you.hint, /not allowed/);
  w.v1.permissionsFor = () => ({ has: () => true });
  await add(songs("A"));
  w.v1.joinable = false;
  assert.equal((await add(songs("B"))).status, 200);
});

test("two members starting the music at once share one player, in order", async () => {
  const w = musicWorld();
  let connected = () => {};
  w.ready.mock.mockImplementation((connection: any) => new Promise((resolve) => (connected = () => resolve(connection))));
  const both = [add(songs("A"), "end", "m1"), add(songs("B"), "end", "m2")];
  while (w.ready.mock.callCount() === 0) await settle();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(w.player().current, null, "nobody's song starts before the bot is connected");
  connected();
  for (const r of await Promise.all(both)) assert.equal(r.status, 200, r.text);
  assert.equal(w.ready.mock.callCount(), 1);
  assert.deepEqual([w.playing(), ...w.queue()].sort(), ["A", "B"]);
});

test("when joining fails, everyone who waited for it hears so", async () => {
  const w = musicWorld();
  let fail = () => {};
  w.ready.mock.mockImplementation(() => new Promise((_, reject) => (fail = () => reject(new Error("aborted")))));
  const both = [add(songs("A"), "end", "m1"), add(songs("B"), "now", "m2")];
  while (w.ready.mock.callCount() === 0) await settle();
  await new Promise((r) => setTimeout(r, 50));
  fail();
  for (const r of await Promise.all(both)) refused(r, 409, /couldn't connect/);
  assert.equal(w.player(), undefined);
});

test("leaving the channel while the bot joins adds nothing, and the bot doesn't stay forever", async () => {
  const w = musicWorld();
  w.ready.mock.mockImplementation(async (connection: any) => {
    w.move("m1", w.v2);
    return connection;
  });
  refused(await add(songs("A")), 403, /General/);
  assert.equal(w.player().current, null);
  assert.ok((w.player() as any).idleTimer, "it leaves when nothing gets played");
});

test("stopping the music while the bot joins isn't answered as a success", async () => {
  const w = musicWorld();
  w.ready.mock.mockImplementation(async (connection: any) => {
    w.player().destroy();
    return connection;
  });
  refused(await add(songs("A")), 409, /stopped before it could start/);

  // The library's own wait doesn't notice either, unless it's told.
  w.ready.mock.mockImplementation((_connection: any, _status: any, signal: AbortSignal) => {
    setImmediate(() => w.player().destroy());
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  refused(await add(songs("A")), 409, /stopped before it could start/);
});

// --- now, jump, move and remove -----------------------------------------------------------------------

test("playing now skips the current song and puts the rest right after", async () => {
  const w = musicWorld();
  await w.connect(...songs("A", "B"));
  const r = await add(songs("X", "Y"), "now");
  assert.deepEqual([w.playing(), w.queue()], ["X", ["Y", "B"]]);
  assert.equal(r.json.state.current.title, "X");
  await settle();
  assert.match(w.notices().join(), /Playing \*\*X\*\* now — <@m1> via the Activity/);
  await w.finish();
  assert.deepEqual([w.playing(), w.queue()], ["Y", ["B"]]);
  assert.deepEqual(w.startedTitles(), ["A", "X", "Y"]);
});

test("playing now or next with nothing on just plays, without a notice", async () => {
  for (const placement of ["now", "next"]) {
    const w = musicWorld();
    const p = await w.connect();
    const r = await add(songs("X", "Y"), placement);
    assert.equal(r.status, 200);
    assert.deepEqual([w.playing(), w.queue(), (p as any).idleTimer], ["X", ["Y"], null]);
    assert.deepEqual(w.notices(), []);
    p.destroy();
  }
});

test("a hidden voice channel keeps its name and listeners to itself", async () => {
  const w = musicWorld();
  await w.connect(...songs("A"));
  w.v1.permissionsFor = (member: any) => ({ has: () => member.id !== "m3" });
  const { json } = await api.get(MUSIC, tokenFor("m3"));
  assert.deepEqual([json.channel.name, json.listeners, json.listenerCount], ["a private channel", [], 0]);
  assert.doesNotMatch(json.you.hint, /General/);
  refused(await api.post(`${MUSIC}/control`, tokenFor("m3"), { action: "skip" }), 403, /^Join the bot's voice channel/);
  assert.equal((await api.get(MUSIC, tokenFor("m4"))).json.channel.name, "General");
});

test("two members skipping the same song skip only that one", async () => {
  const w = musicWorld();
  await w.connect(...songs("A", "B", "C"));
  const value = (await api.get(MUSIC, tokenFor("m1"))).json.current.id;
  for (const id of ["m1", "m2"]) {
    const reply = await api.post(`${MUSIC}/control`, tokenFor(id), { action: "skip", value });
    await settle();
    assert.equal(reply.status, 200);
  }
  assert.equal(w.playing(), "B");
  assert.equal(w.notices().length, 1);
  assert.equal((await api.post(`${MUSIC}/control`, tokenFor("m1"), { action: "skip", value: 7 })).status, 400);
});

test("a followed song that a loop queues again plays from its beginning", async () => {
  const w = musicWorld();
  const player = await w.connect();
  player.setLoop("queue");
  player.startFollowing({ userId: "m2", name: "Player2", dispose() {} } as any);
  player.playNow(song("Spotify", { startedAt: Date.now() - 60 * SEC }));
  player.stopFollowing();
  player.enqueue(songs("A"));
  player.skip();
  await settle();
  assert.deepEqual(w.queue(), ["Spotify"]);
  assert.equal(player.queue[0].startedAt, undefined);
});

test("a looped song that was followed is prefetched from its beginning", async () => {
  const w = musicWorld();
  const player = await w.connect();
  player.startFollowing({ userId: "m2", name: "Player2", dispose() {} } as any);
  player.playNow(song("Spotify", { startedAt: Date.now() - 60 * SEC }));
  player.stopFollowing();
  player.setLoop("track");
  assert.equal(w.prefetch().track.startedAt, undefined);
  await w.finish();
  assert.equal(w.playing(), "Spotify");
  assert.equal(w.started.length, 2, "the prefetched stream is the one that plays");
});

test("jumping keeps the other songs in place", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A", "B", "C", "D"));
  const c = trackId(p.queue[1]);
  const r = await post("/queue/play", { id: c });
  assert.equal(r.json.message, "Playing “C” now.");
  assert.deepEqual([w.playing(), w.queue()], ["C", ["B", "D"]]);
  assert.equal(r.json.state.current.id, c, "it is still the same entry");
  await settle();
  assert.match(w.notices().join(), /Skipped to \*\*C\*\* — <@m1> via the Activity/);
  refused(await post("/queue/play", { id: c }), 409, /isn't in the queue anymore/, "a double click");
  assert.equal(w.playing(), "C");
});

test("with a loop on, the interrupted song is treated as skipped", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A", "B", "C"));
  p.setLoop("track");
  await post("/queue/play", { id: trackId(p.queue[1]) });
  assert.deepEqual([w.playing(), w.queue()], ["C", ["B"]]);
  await w.finish();
  assert.equal(w.playing(), "C", "now this one repeats");
  await add(songs("X"), "now");
  assert.deepEqual([w.playing(), w.queue()], ["X", ["B"]]);

  p.setLoop("queue");
  await add(songs("Y"), "now");
  assert.deepEqual([w.playing(), w.queue()], ["Y", ["B", "X"]]);
  await post("/queue/play", { id: trackId(p.queue[1]) });
  assert.deepEqual([w.playing(), w.queue()], ["X", ["B", "Y"]]);
});

test("a jump while paused or still loading plays the new song", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A", "B", "C"));
  p.pause();
  const r = await post("/queue/play", { id: trackId(p.queue[1]) });
  assert.deepEqual([w.playing(), r.json.state.paused], ["C", false]);
  assert.equal(w.startedTitles().filter((t) => t === "A").length, 1, "the song that was still loading isn't retried");
});

test("moving goes by id, whatever the positions are by now", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("now", "A", "B", "C", "D"));
  const [a, b, c, d] = p.queue.map(trackId);
  const moveTo = (id: string, beforeId: string | null) => post("/queue/move", { id, beforeId });
  assert.deepEqual((await moveTo(d, a)).json.state.queue.map((t: any) => t.title), ["D", "A", "B", "C"]);
  await moveTo(d, c);
  assert.deepEqual(w.queue(), ["A", "B", "D", "C"]);
  await moveTo(a, null);
  assert.deepEqual(w.queue(), ["B", "D", "C", "A"]);
  assert.equal((await moveTo(a, a)).status, 200);
  assert.deepEqual(w.queue(), ["B", "D", "C", "A"]);

  await control("skip"); // B starts playing
  refused(await moveTo(b, a), 409, /isn't in the queue anymore/);
  refused(await moveTo(a, b), 409, /isn't in the queue anymore/);
  assert.deepEqual(w.queue(), ["D", "C", "A"], "a refused move loses nothing");
});

test("removing goes by id too", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("now", "A", "B"));
  const a = trackId(p.queue[0]);
  const r = await post("/queue/remove", { id: a });
  assert.equal(r.json.message, "Removed “A” from the queue.");
  refused(await post("/queue/remove", { id: a }), 409, /isn't in the queue anymore/);
  refused(await post("/queue/remove", { id: trackId(p.current!) }), 409, /isn't in the queue/);
  assert.deepEqual(w.queue(), ["B"]);
  await settle();
  assert.deepEqual(w.notices(), []);
});

test("a prefetched song that is no longer next makes way for the one that is", async () => {
  const changes: [string, (w: MusicWorld) => Promise<unknown> | unknown, string | null][] = [
    ["add next", () => add(songs("X"), "next"), "X"],
    ["move", (w) => post("/queue/move", { id: trackId(w.player().queue[0]), beforeId: null }), "C"],
    ["remove", (w) => post("/queue/remove", { id: trackId(w.player().queue[0]) }), "C"],
    ["clear", () => control("clear"), null],
    ["loop", () => control("loop", "track"), "A"],
  ];
  for (const [name, change, next] of changes) {
    const w = musicWorld();
    await w.connect(...songs("A", "B", "C"));
    const b = w.prefetch();
    assert.equal(b.track.title, "B");
    await change(w);
    assert.equal(b.killed, true, name);
    if (next) assert.equal(w.prefetch().track.title, next, name);
    w.player().destroy();
  }

  const w = musicWorld();
  await w.connect(...songs("A", "B", "C"));
  const b = w.prefetch();
  await add(songs("D"));
  await post("/queue/move", { id: trackId(w.player().queue[2]), beforeId: trackId(w.player().queue[1]) });
  assert.equal(b.killed, false, "still next");
  await control("skip");
  assert.deepEqual([w.playing(), w.startedTitles()], ["B", ["A", "B"]], "and used");
});

// --- Spotify --------------------------------------------------------------------------------------------

test("while following Spotify the queue waits, and skipping is refused", async () => {
  const w = musicWorld();
  const p = await w.connect(...songs("A", "B"));
  follow(w);
  const state = (await get()).json;
  assert.deepEqual(state.follow, { id: "m2", name: "Player2", avatar: null });
  for (const r of [await control("skip"), await add(songs("X"), "now"), await post("/queue/play", { id: trackId(p.queue[0]) })]) {
    refused(r, 409, /following Player2's Spotify/);
  }
  assert.deepEqual([w.playing(), w.queue()], ["A", ["B"]]);

  const r = await add(songs("N"), "next");
  assert.match(r.json.message, /^Added “N” to the queue\. .*Player2's Spotify/);
  await w.finish();
  assert.deepEqual([w.playing(), w.queue()], [null, ["N", "B"]]);
  await add(songs("Z"));
  assert.equal(w.playing(), null);

  assert.match((await control("unfollow")).json.message, /Player2/);
  assert.equal(w.playing(), "N");
  refused(await control("unfollow"), 409, /not following/);
  await settle();
  assert.match(w.notices().join(), /Stopped following \*\*Player2\*\*'s Spotify — <@m1> via the Activity/);
});

test("follow starts with what you're playing, and joins your channel for it", async () => {
  const w = musicWorld();
  mock.method(source, "findSong", async (title: string) => song(title));
  refused(await control("follow"), 409, /can't see you listening/);
  assert.equal(w.player(), undefined, "it doesn't join for nothing");
  refused(await control("follow", undefined, "m4"), 403, /Join a voice channel/);

  w.members.get("m1").presence = listening("Hymn");
  const r = await control("follow");
  assert.equal(r.json.message, "Following your Spotify, starting with “Hymn”.");
  assert.equal(r.json.state.follow.id, "m1");
  await settle();
  assert.equal(w.playing(), "Hymn");
  assert.match((await control("follow")).json.message, /already following/);

  // The followed song, added again, is an ordinary song.
  const again = await post("/queue", { trackIds: [trackId(w.player().current!)], placement: "end" });
  assert.equal(again.status, 200);
  assert.equal(w.player().queue[0].startedAt, undefined);

  w.members.get("m2").presence = listening("Anthem");
  assert.equal((await control("follow", undefined, "m2")).json.state.follow.id, "m2");
  await settle();
  assert.equal(w.notices().length, 2, w.notices().join("\n"));
});

// --- recently played ---------------------------------------------------------------------------------------

test("songs that really played are remembered, each once, also after the bot left", async () => {
  const w = musicWorld();
  /** The current song's audio arrives. */
  const plays = async () => {
    w.started[w.started.length - 1].pcm.write(Buffer.alloc(48_000 * 4));
    await new Promise((r) => setTimeout(r, 30));
    await settle();
  };
  const recent = async () => (await get()).json.recent.map((t: any) => t.title);
  const p = await w.connect(...songs("Silent", "R0"));
  // Ends without a sound, twice.
  for (let i = 0; i < 2; i++) {
    w.started[w.started.length - 1].pcm.end();
    await new Promise((r) => setTimeout(r, 60));
    // Nothing is listening to the fake connection, so the audio player waits here instead of ending the song.
    assert.equal((p as any).player.state.status, "autopaused");
    (p as any).player.stop(true);
  }
  assert.equal(w.playing(), "R0");
  assert.ok(!(await recent()).includes("Silent"));
  assert.ok(!(await recent()).includes("R0"), "not before there is audio");
  await plays();
  assert.equal((await recent())[0], "R0");

  for (let i = 1; i <= MAX_RECENT + 1; i++) {
    p.enqueueNow([song(`R${i}`)]);
    await plays();
  }
  p.enqueueNow([song("R5", { startedAt: Date.now() })]);
  await plays();
  p.destroy();
  const titles = await recent();
  assert.equal(titles.length, MAX_RECENT);
  assert.deepEqual(titles.slice(0, 3), ["R5", "R13", "R12"]);
  assert.equal(titles.filter((t: string) => t === "R5").length, 1);

  const { recent: list } = (await get()).json;
  assert.equal("requestedBy" in list[0], false);
  const again = await post("/queue", { trackIds: [list[0].id], placement: "end" });
  assert.equal(again.json.state.current.title, "R5");
  assert.equal(w.player().current!.startedAt, undefined);
});

// --- search -----------------------------------------------------------------------------------------------------

const search = (q: string, user = "m1") => api.get(`${MUSIC}/search?q=${encodeURIComponent(q)}`, tokenFor(user));
const youtube = (n: number) => ({
  _type: "playlist", title: "words",
  entries: Array.from({ length: n }, (_, i) => ({ id: `id${i}`, ie_key: "Youtube", title: `Hit ${i}`, duration: 100 + i, thumbnails: [{ url: "https://i.ytimg.com/x.jpg" }] })),
});

test("words give ten results to pick from, and one can be added without another lookup", async () => {
  const w = musicWorld();
  ytdlp(youtube(12));
  const { status, json } = await search(" --exec evil\u0000 ");
  assert.equal(status, 200);
  assert.deepEqual(ytdlpArgs()!.slice(-3), ["--flat-playlist", "--", "ytsearch10:--exec evil"]);
  assert.equal(json.playlistTitle, null);
  assert.equal(json.results.length, 10);
  assert.deepEqual(json.results[0], {
    id: json.results[0].id, title: "Hit 0", author: null, url: "https://www.youtube.com/watch?v=id0", duration: 100, isLive: false, hasArt: true,
  });
  ytdlp("", "ERROR: must not run");
  const r = await post("/queue", { trackIds: [json.results[3].id], placement: "end" });
  assert.equal(r.json.state.current.title, "Hit 3");
  assert.equal(ytdlpArgs(), null);
  assert.equal(w.player().current!.requestedBy, "m1");
});

test("a repeated search is answered from memory, for anyone, until it is old", async () => {
  const w = musicWorld();
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const lookup = mock.method(source, "searchSongs", async () => songs("Found"));
  const first = (await search("cached song", "m1")).json.results[0];
  const second = (await search(" Cached  SONG ", "m2")).json.results[0];
  assert.deepEqual(second, first);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(lookup.mock.calls[0].arguments[2 as any], "", "nobody requested it yet");
  await post("/queue", { trackIds: [second.id], placement: "end" }, "m2");
  assert.equal(w.player().current!.requestedBy, "m2");
  mock.timers.tick(5 * 60 * SEC);
  await search("cached song");
  assert.equal(lookup.mock.callCount(), 2);
});

test("links are looked up with the usual guards, and playlists keep their name", async () => {
  musicWorld();
  ytdlp({ _type: "playlist", title: "Mix", entries: [{ url: "https://a.test/1", title: "One" }, { url: "http://10.0.0.1/", title: "Router" }] });
  const list = (await search("https://a.test/list")).json;
  assert.deepEqual([list.playlistTitle, list.results.map((t: any) => t.title)], ["Mix", ["One"]]);
  ytdlp({ webpage_url: "https://a.test/1", title: "One" });
  const one = (await search("https://a.test/1")).json;
  assert.deepEqual([one.playlistTitle, one.results.length], [null, 1]);
  ytdlp(youtube(1));
  refused(await search("http://localhost:3000/"), 409, /public websites/);
  assert.equal(ytdlpArgs(), null);
});

test("no results is an empty list; odd queries and failures are explained", async () => {
  musicWorld();
  ytdlp({ _type: "playlist", entries: [] });
  const none = await search("nothing at all");
  assert.deepEqual([none.status, none.json], [200, { results: [], playlistTitle: null }]);
  refused(await search("   "), 400, /Type a song/);
  refused(await api.get(`${MUSIC}/search`, tokenFor("m1")), 400, /Type a song/);
  refused(await api.get(`${MUSIC}/search?q=a&q=b`, tokenFor("m1")), 400, /Type a song/);
  refused(await search("x".repeat(501)), 400, /too long/);
  ytdlp("", "ERROR: [youtube] abc: Sign in to confirm you're not a bot");
  refused(await search("blocked"), 409, /blocking the bot/);
  refused(await search("blocked", "stranger"), 403, /members/);
});

test("one search per member at a time, and a few in total", async () => {
  musicWorld();
  const waiting: (() => void)[] = [];
  mock.method(source, "searchSongs", () => new Promise<Track[]>((resolve) => waiting.push(() => resolve(songs("Found")))));
  const running = [];
  for (const user of ["m1", "m2", "m3", "m4"]) {
    running.push(search(`slow ${user}`, user));
    while (waiting.length < running.length) await settle();
  }
  refused(await search("another", "m1"), 429, /still running/);
  refused(await search("one more", "m5"), 429, /lot of people/);
  waiting.forEach((done) => done());
  for (const r of await Promise.all(running)) assert.equal(r.status, 200);

  mock.method(source, "searchSongs", async () => { throw new source.MusicSourceError("Couldn't load that track."); });
  for (let i = 0; i < 2; i++) refused(await search("broken"), 409, /Couldn't load/, "a failed search frees the slot");
});

// --- art ----------------------------------------------------------------------------------------------------------

test("track art is fetched by id, from public sites, and only when it is a picture", async () => {
  musicWorld();
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  const png = (headers: Record<string, string> = { "content-type": "image/png" }, status = 200, body: any = "png") => () => new Response(body, { status, headers });
  const sites: Record<string, () => Response> = {
    "https://i.test/a.png": png(),
    "https://i.test/moved": png({ location: "https://i.test/a.png" }, 302),
    "https://i.test/inside": png({ location: "http://169.254.169.254/latest" }, 302),
    "https://i.test/svg": png({ "content-type": "image/SVG+xml" }),
    "https://i.test/page": png({ "content-type": "text/html" }),
    "https://i.test/untyped": () => new Response(new Uint8Array(3)),
    "https://i.test/gone": png({ "content-type": "image/png" }, 404),
    "https://i.test/huge": png({ "content-type": "image/png" }, 200, new Uint8Array(5 * 1024 * 1024 + 1)),
    "https://i.test/down": () => { throw new Error("socket hang up"); },
  };
  mock.method(globalThis, "fetch", (async (url: any, init: any) => {
    const href = String(url);
    if (href.startsWith("http://127.0.0.1:") && !init?.signal?.reason && init?.method) return realFetch(url, init); // the test's own request
    fetched.push(href);
    return (sites[href] ?? assert.fail(`fetched ${href}`))();
  }) as any);
  const art = (thumbnail: string | null) => api.get(`/api/activity/images/track/${trackId(song("Art", { thumbnail }))}`);

  for (const url of ["https://i.test/a.png", "https://i.test/moved"]) {
    const r = await art(url);
    assert.deepEqual([r.status, r.text], [200, "png"], url);
    assert.equal(r.headers.get("content-type"), "image/png");
    assert.equal(r.headers.get("cache-control"), "public, max-age=86400");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  }
  for (const name of ["inside", "svg", "page", "untyped", "gone", "huge", "down"]) assert.equal((await art(`https://i.test/${name}`)).status, 404, name);

  fetched.length = 0;
  for (const url of [null, "http://localhost/a.png", "http://10.0.0.1/a.png", "file:///etc/passwd", "//i.test/a.png"]) {
    assert.equal((await art(url)).status, 404, String(url));
  }
  mock.method(dns.promises, "lookup", async () => [{ address: "127.0.0.1", family: 4 }]);
  assert.equal((await art("https://i.test/a.png")).status, 404, "a name that resolves inside");
  assert.equal((await api.get("/api/activity/images/track/unknown")).status, 404);
  assert.equal((await api.get("/api/activity/images/track/https%3A%2F%2Fi.test%2Fa.png")).status, 404, "a URL isn't an id");
  assert.deepEqual(fetched, []);
});
