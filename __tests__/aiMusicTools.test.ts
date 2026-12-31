import "./helpers/env";
import { voice, ytdlpAnswers as ytdlp } from "./helpers/music";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { ActivityType } from "discord.js";
import { TOOL_HANDLERS } from "../components/ai/toolRegistry";
import { GuildMusicPlayer, MAX_QUEUE } from "../modules/Music/MusicPlayer";
import type { Track } from "../modules/Music/MusicSource";
import { textOf } from "./helpers/discord";
import { GUILD_ID, settle } from "./helpers/env";
import { raidWorld } from "./helpers/raids";

const source = require("../modules/Music/MusicSource") as typeof import("../modules/Music/MusicSource");

afterEach(async () => {
  GuildMusicPlayer.get(GUILD_ID)?.destroy();
  await settle();
  mock.timers.reset();
  mock.restoreAll();
});

const song = (title: string, more: Partial<Track> = {}): Track => ({
  title, url: `https://youtube.com/watch?v=${title}`, duration: 200, author: null, thumbnail: null, isLive: false, requestedBy: "m1", ...more,
});

/** m1 and m2 are in voice channel v1, the rest in none. Nothing is really streamed. */
function musicWorld() {
  const w = raidWorld([], { stranger: { outside: true } });
  mock.timers.reset();
  const v1: any = {
    id: "v1", name: "General", guild: w.guild, joinable: true, permissionsFor: () => ({ has: () => true }), sent: [] as any[],
    async send(message: any) {
      v1.sent.push(message);
      return { edit: async () => {}, delete: async () => {} };
    },
    get members() { return w.members.filter((m) => m.voice.channelId === "v1"); },
  };
  w.channels.set("v1", v1);
  for (const id of ["m1", "m2"]) w.members.get(id).voice = { channel: v1, channelId: "v1" };
  w.guild.members.me = { voice: { channelId: null }, roles: {} };
  w.guild.voiceAdapterCreator = () => {};
  mock.method(voice, "joinVoiceChannel", (config: any) => {
    const connection: any = Object.assign(new EventEmitter(), {
      joinConfig: config, state: { status: "ready" }, subscribe() {},
      destroy() { connection.state = { status: "destroyed" }; },
    });
    return connection;
  });
  mock.method(voice, "entersState", async (connection: any) => connection);
  mock.method(source, "createTrackStream", () => ({ stream: new PassThrough(), offsetMs: 0, failure: () => null, kill() {} }));
  return {
    ...w, v1,
    player: () => GuildMusicPlayer.get(GUILD_ID),
    async connect(...tracks: Track[]) {
      const player = await GuildMusicPlayer.connect(v1, w.lfg as any);
      if (tracks.length) player.enqueue(tracks);
      return player;
    },
    /** What listeners were told about changes made through Kraken. */
    notices: () => [...w.lfg.sent, ...v1.sent].map(textOf).filter((t) => t.includes("via Kraken")),
  };
}

/** A tool call from a DM, or from a server channel when `channelId` is given. */
async function run(tool: string, args: unknown = {}, authorId = "m1", channelId?: string) {
  const answer = await TOOL_HANDLERS[tool](args, { authorId, timezone: null, pendingActions: [], isDM: !channelId, channelId: channelId ?? "dm" });
  await settle();
  return answer;
}
const control = (action: string, more: object = {}, authorId = "m1") => run("controlMusic", { action, ...more }, authorId);

// --- playMusic -----------------------------------------------------------------------------------

test("asked in a channel, Kraken joins, plays and puts the controls there", async () => {
  const w = musicWorld();
  ytdlp({ webpage_url: "https://a.test/1", title: "One", duration: 61, uploader: "Band" });
  const answer = await run("playMusic", { query: " one " }, "m1", w.lfg.id);
  assert.match(answer, /^Now playing "One" by Band \(1:01\) in <#v1>\./);
  assert.ok(answer.includes(`<#${w.lfg.id}>`));
  assert.equal(w.player()!.current?.title, "One");
  assert.equal(w.lfg.sent.length, 1, "only the now-playing message: everyone there saw the request");
});

test("asked in a DM, the controls go to the voice channel's chat and listeners are told who did it", async () => {
  const w = musicWorld();
  ytdlp({ webpage_url: "https://a.test/1", title: "*One*", duration: 61 });
  assert.match(await run("playMusic", { query: "one" }), /control buttons is in <#v1>/);
  assert.deepEqual(w.notices(), ["🎵 Playing **\\*One\\*** — <@m1> via Kraken"]);
});

test("a playlist reports how many songs fit", async () => {
  const w = musicWorld();
  const playlist = { _type: "playlist", title: "Mix", entries: ["A", "B", "C"].map((t) => ({ url: `https://a.test/${t}`, title: t, duration: 60 })) };
  ytdlp(playlist);
  assert.match(await run("playMusic", { query: "https://a.test/list" }), /Added 3 songs from the playlist "Mix" in <#v1>\. Now playing "A"/);
  assert.match(w.notices()[0], /Added playlist \*\*Mix\*\*/);
  const player = w.player()!;
  player.enqueue(Array.from({ length: MAX_QUEUE - player.queue.length - 1 }, (_, i) => song(`s${i}`)));
  assert.match(await run("playMusic", { query: "https://a.test/list" }), /Added 1 songs .*\(2 didn't fit, the queue is full\)/);
  assert.match(await run("playMusic", { query: "https://a.test/list" }), /Couldn't play that: The queue is full/);
});

test("a song queued while following Spotify says it has to wait", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"));
  p.startFollowing({ userId: "m2", name: "Player2", dispose() {} } as any);
  ytdlp({ webpage_url: "https://a.test/1", title: "One", duration: 61 });
  assert.match(await run("playMusic", { query: "one" }), /Queued "One".*following Player2's Spotify, so the queue only plays after/);
  assert.match(await run("getMusicQueue"), /Following Player2's Spotify/);
});

test("playing needs a query, a server member and a song that exists; an unexpected error isn't shown", async () => {
  const w = musicWorld();
  assert.match(await run("playMusic", { query: "  " }), /provide a song name/);
  assert.match(await run("playMusic", { query: "x" }, "stranger"), /not on the FlamingPalm server/);
  mock.method(source, "resolveQuery", async () => ({ tracks: [], playlistTitle: null }), { times: 1 });
  assert.match(await run("playMusic", { query: "x" }), /Couldn't play that: No results for "x"/);
  mock.method(source, "resolveQuery", async () => { throw new Error("secret path"); });
  assert.match(await run("playMusic", { query: "x" }), /^Something went wrong starting the music/);
  assert.equal(w.player(), undefined, "didn't join for nothing");
});

// --- getMusicQueue ----------------------------------------------------------------------------------

test("the queue shows the first 15 songs with who asked for them", async () => {
  const w = musicWorld();
  assert.match(await run("getMusicQueue"), /not running/);
  const p = await w.connect();
  assert.match(await run("getMusicQueue"), /Nothing is playing; the queue is empty/);
  p.enqueue([song("A", { requestedBy: "m2" })]);
  assert.match(await run("getMusicQueue"), /Now playing in <#v1>: "A" \(3:20\), 0:00 in, requested by Player2\.\nVolume 50%, loop: off\.\nNothing queued/);
  p.enqueue(Array.from({ length: 17 }, (_, i) => song(`s${i}`, { requestedBy: "gone" })));
  p.pause();
  const text = await run("getMusicQueue");
  assert.match(text, /^Paused in/);
  assert.match(text, /Up next \(17 total\):\n1\. "s0" \(3:20\), requested by a member/);
  assert.match(text, /15\. "s14".*\n…and 2 more\.$/);
});

// --- controlMusic, setMusicVolume, setMusicLoop --------------------------------------------------------

test("without a player, controls suggest asking for a song instead of a slash command", async () => {
  musicWorld();
  assert.equal(await control("pause"), "Can't do that: Nothing is playing. They can ask you to play something.");
  assert.match(await control("pause", {}, "stranger"), /not on the FlamingPalm server/);
});

test("pause and resume only report a change that happened", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"));
  assert.equal(await control("pause"), "Paused the music.");
  assert.equal(p.paused, true);
  assert.equal(await control("resume"), "Resumed the music.");
  assert.equal(p.paused, false);
  assert.match(await control("resume"), /isn't paused/);
  assert.deepEqual(w.notices(), ["⏸️ Paused — <@m1> via Kraken", "▶️ Resumed — <@m1> via Kraken"]);
});

test("volume and loop are applied and announced; other values are refused", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"));
  assert.equal(await run("setMusicVolume", { percent: "80" }), "Volume set to 80%.");
  assert.match(await run("setMusicVolume", { percent: "loud" }), /between 1 and 150/);
  assert.equal(await run("setMusicLoop", { mode: "queue" }), "Looping the whole queue.");
  assert.match(await run("setMusicLoop", { mode: "forever" }), /must be "off", "track" or "queue"/);
  assert.deepEqual([p.volume, p.loop, w.notices().length], [80, "queue", 2]);
});

test("skipping names what comes next, also when the queue loops or runs out", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"));
  p.setLoop("queue");
  assert.match(await control("skip"), /Skipped "A".*Next up: "A"/);
  assert.equal(p.current?.title, "A");
  p.setLoop("off");
  assert.match(await control("skip"), /The queue is now empty/);
  assert.equal(p.current, null);
  assert.match(await control("skip"), /Nothing is playing to skip/);
});

test("a skip while following Spotify is refused in words the model can act on", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"), song("B"));
  p.startFollowing({ userId: "m2", name: "Player2", dispose() {} } as any);
  const answer = await control("skip");
  assert.match(answer, /Can't skip: I'm following Player2's Spotify.*followSpotify with action "stop"/);
  assert.doesNotMatch(answer, /\/music/);
  assert.equal(p.current?.title, "A");
});

test("shuffle, remove and clear change the queue and leave the current song", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"), song("B"));
  const queue = () => p.queue.map((t) => t.title);
  assert.match(await control("shuffle"), /aren't enough songs/);
  p.enqueue([song("C"), song("D")]);
  assert.equal(await control("shuffle"), "Shuffled 3 songs.");
  assert.deepEqual(queue().sort(), ["B", "C", "D"]);
  const second = queue()[1];
  assert.equal(await control("remove", { position: 2 }), `Removed "${second}" (3:20) from the queue.`);
  assert.ok(!queue().includes(second));
  assert.match(await control("remove", { position: 9 }), /no song at position 9; the queue has 2/);
  assert.match(await control("remove"), /Give the position/);
  assert.match(await control("clear"), /Removed 2 upcoming songs/);
  assert.deepEqual([p.current?.title, queue()], ["A", []]);
  assert.match(await control("explode"), /Unknown action/);
});

test("stop leaves the channel", async () => {
  const w = musicWorld();
  await w.connect(song("A"), song("B"));
  assert.match(await control("stop"), /Stopped the music/);
  assert.equal(w.player(), undefined);
});

test("a control that breaks is an apology", async () => {
  const w = musicWorld();
  const p = await w.connect(song("A"));
  mock.method(p, "pause", () => { throw new Error("internal detail"); });
  assert.match(await control("pause"), /^Something went wrong controlling the music/);
});

// --- followSpotify ------------------------------------------------------------------------------------------

const listeningTo = (title: string, artists: string) => ({
  activities: [{
    type: ActivityType.Listening, name: "Spotify", syncId: title, details: title, state: artists,
    timestamps: { start: new Date(Date.now() - 10_000), end: new Date(Date.now() + 190_000) }, assets: null,
  }],
});

test("following plays the member's Spotify song, once, until they stop", async () => {
  const w = musicWorld();
  mock.method(source, "findSong", async () => song("Found"));
  w.members.get("m1").presence = listeningTo("Hit", "Ann; Bob");
  assert.match(await run("followSpotify", { action: "start" }, "m1", w.lfg.id), /Now following their Spotify in <#v1>, starting with "Hit" by Ann, Bob/);
  const p = w.player()!;
  assert.equal(p.follow?.userId, "m1");
  assert.ok(p.current, "plays right away");
  assert.equal(p.textChannelId, w.lfg.id);
  assert.match(await run("followSpotify", { action: "start" }), /Already following their Spotify; they're on "Hit"/);

  w.members.get("m2").presence = listeningTo("Other", "Cy");
  assert.match(await run("followSpotify", { action: "start" }, "m2"), /\(instead of Player1's\)/);
  assert.ok(w.notices().some((n) => /Following \*\*Player2\*\*'s Spotify — <@m2>/.test(n)));

  assert.match(await run("followSpotify", { action: "stop" }), /Stopped following Player2's Spotify.*\(0 songs\)/);
  assert.equal(p.follow, null);
  assert.match(await run("followSpotify", { action: "stop" }), /isn't following anyone/);
});

test("following is refused without a voice channel, a visible song or a known action", async () => {
  const w = musicWorld();
  assert.match(await run("followSpotify", { action: "start" }, "m4"), /not in a voice channel/);
  assert.match(await run("followSpotify", { action: "start" }), /Couldn't follow their Spotify: I can't see you listening/);
  assert.match(await run("followSpotify", { action: "dance" }), /Unknown action/);
  assert.match(await run("followSpotify", { action: "start" }, "stranger"), /not on the FlamingPalm server/);
  assert.equal(await run("followSpotify", { action: "stop" }), "Can't do that: Nothing is playing.");
  assert.equal(w.player(), undefined, "the bot doesn't join to sit idle");
  mock.method(w.client.guilds, "fetch", async () => { throw new Error("internal detail"); });
  assert.match(await run("followSpotify", { action: "start" }), /^Something went wrong following/);
});
