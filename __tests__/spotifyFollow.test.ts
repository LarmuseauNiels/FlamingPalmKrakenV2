import { test } from "node:test";
import assert from "node:assert/strict";
import { ActivityType } from "discord.js";
import { Track, pickSong } from "../modules/Music/MusicSource";
import { SpotifyFollow, SpotifySong, artistNames, spotifySong } from "../modules/Music/SpotifyFollow";

function track(title: string, duration: number | null): Track {
  return { title, url: `https://youtube.com/watch?v=${title}`, duration, author: null, thumbnail: null, isLive: false, requestedBy: "1" };
}

test("pickSong prefers the result whose length matches Spotify's", () => {
  const video = track("Song (Official Video)", 262);
  const audio = track("Song", 215);
  assert.equal(pickSong([video, audio], "Song", 214), audio);
});

test("pickSong skips live/remix versions unless the song is one", () => {
  const live = track("Song (Live at Wembley)", 214);
  const studio = track("Song", 218);
  assert.equal(pickSong([live, studio], "Song", 214), studio);
  assert.equal(pickSong([live, studio], "Song - Live at Wembley", 214), live);
});

test("pickSong falls back to the first result without lengths, and null without results", () => {
  const first = track("A", null);
  assert.equal(pickSong([first, track("B", null)], "A", null), first);
  assert.equal(pickSong([], "A", 200), null);
});

test("spotifySong reads Discord's Spotify activity", () => {
  const start = new Date("2026-11-22T12:00:00Z");
  const end = new Date("2026-11-22T12:03:30Z");
  const presence: any = {
    activities: [
      { type: ActivityType.Playing, name: "Valheim", syncId: null },
      {
        type: ActivityType.Listening,
        name: "Spotify",
        syncId: "4uLU6hMCjMI75M1A2tKUQC",
        details: "Never Gonna Give You Up",
        state: "Rick Astley; Someone Else",
        timestamps: { start, end },
        assets: { largeImageURL: () => "https://i.scdn.co/image/abc" },
      },
    ],
  };
  const song = spotifySong(presence)!;
  assert.equal(song.syncId, "4uLU6hMCjMI75M1A2tKUQC");
  assert.equal(song.title, "Never Gonna Give You Up");
  assert.equal(song.duration, 210);
  assert.equal(song.startedAt, start.getTime());
  assert.equal(song.albumArt, "https://i.scdn.co/image/abc");
  assert.equal(artistNames(song), "Rick Astley, Someone Else");
  assert.equal(spotifySong({ activities: [presence.activities[0]] } as any), null);
  assert.equal(spotifySong(null), null);
});

/** Just enough of GuildMusicPlayer for SpotifyFollow's sync logic. */
function fakePlayer() {
  return {
    current: null as Track | null,
    paused: false,
    loading: false,
    position: 0,
    played: [] as Track[],
    playNow(t: Track) {
      this.played.push(t);
      this.current = t;
    },
    pause() {
      this.paused = true;
      return true;
    },
    resume() {
      this.paused = false;
      return true;
    },
  };
}

/** A follower already playing `song`, without the YouTube lookup. */
function following(song: SpotifySong) {
  const music = fakePlayer();
  const follow = new SpotifyFollow(music as any, { id: "1", displayName: "Niels" } as any);
  const playing = { ...track(song.title, 200), startedAt: song.startedAt };
  Object.assign(follow as any, { syncId: song.syncId, playing, song });
  music.current = playing;
  return { music, follow, playing };
}

const song = (startedAt: number): SpotifySong => ({
  syncId: "abc",
  title: "Song",
  artists: "Artist",
  albumArt: null,
  startedAt,
  duration: 200,
});

test("a Spotify pause pauses the bot and the resume resumes it", async (t) => {
  (t.mock as any).timers.enable({ apis: ["setTimeout"] });
  const startedAt = Date.now() - 60_000;
  const { music, follow } = following(song(startedAt));
  music.position = 60_000;

  follow.update(null);
  (t.mock as any).timers.tick(3_000);
  assert.equal(music.paused, true);

  follow.update(song(startedAt));
  assert.equal(music.paused, false);
  assert.equal(music.played.length, 0, "a resume in step shouldn't restart the song");
  follow.dispose();
});

test("a brief activity drop doesn't pause", (t) => {
  (t.mock as any).timers.enable({ apis: ["setTimeout"] });
  const startedAt = Date.now() - 30_000;
  const { music, follow } = following(song(startedAt));
  music.position = 30_000;
  follow.update(null);
  (t.mock as any).timers.tick(1_000);
  follow.update(song(startedAt));
  (t.mock as any).timers.tick(5_000);
  assert.equal(music.paused, false);
  follow.dispose();
});

test("a seek in Spotify restarts the song at the new position", () => {
  const { music, follow, playing } = following(song(Date.now() - 30_000));
  music.position = 30_000;
  const seekedStart = Date.now() - 150_000;
  follow.update(song(seekedStart));
  assert.equal(music.played.length, 1);
  assert.equal(music.played[0].startedAt, seekedStart);
  assert.notEqual(music.played[0], playing);
  follow.dispose();
});

test("a manual pause isn't undone by a presence update", () => {
  const startedAt = Date.now() - 30_000;
  const { music, follow } = following(song(startedAt));
  music.position = 30_000;
  music.paused = true;
  follow.update(song(startedAt - 60_000));
  assert.equal(music.paused, true);
  assert.equal(music.played.length, 0);
  follow.dispose();
});

test("a Spotify resume while the stream is still starting resumes the bot", (t) => {
  (t.mock as any).timers.enable({ apis: ["setTimeout"] });
  const startedAt = Date.now() - 10_000;
  const { music, follow } = following(song(startedAt));
  music.loading = true;
  follow.update(null);
  (t.mock as any).timers.tick(3_000);
  assert.equal(music.paused, true);
  follow.update(song(startedAt + 3_000));
  assert.equal(music.paused, false);
  assert.equal(music.played.length, 0);
  follow.dispose();
});
