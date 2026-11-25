import { ActivityType, GuildMember, Presence } from "discord.js";
import { createLogger } from "../../utils/logger";
import { GuildMusicPlayer } from "./MusicPlayer";
import { MusicSourceError, Track, findSong } from "./MusicSource";
import { escapeMarkdown } from "./MusicEmbeds";

const log = createLogger("SpotifyFollow");

/**
 * Discord drops the Spotify activity when the member pauses, but also for a
 * moment now and then; only an absence that lasts this long pauses the bot.
 */
const STOPPED_DEBOUNCE_MS = 3_000;
/** A bigger gap than this between the bot and Spotify (a seek in Spotify) restarts the song at Spotify's position. */
const RESYNC_MS = 12_000;
/** A song this close to its end isn't started; the bot waits for the next one. */
const MIN_REMAINING_MS = 5_000;

/** What a member is playing on Spotify, from their Discord presence. */
export interface SpotifySong {
  /** Spotify track ID. */
  syncId: string;
  title: string;
  /** "Artist A; Artist B", as Discord gives it. */
  artists: string;
  albumArt: string | null;
  /** Epoch ms at which the song started; Spotify moves it on pauses and seeks. */
  startedAt: number;
  /** Seconds, when Discord says. */
  duration: number | null;
}

/**
 * The member's "Listening to Spotify" activity, or null. Needs the
 * GuildPresences intent, and the member must show Spotify as their status
 * (Discord settings → Connections → Spotify → "Display Spotify as your status").
 */
export function spotifySong(presence: Presence | null | undefined): SpotifySong | null {
  const activity = presence?.activities.find(
    (a) => a.type === ActivityType.Listening && a.name === "Spotify" && !!a.syncId
  );
  if (!activity?.syncId || !activity.details) return null;
  const start = activity.timestamps?.start?.getTime() ?? Date.now();
  const end = activity.timestamps?.end?.getTime() ?? null;
  return {
    syncId: activity.syncId,
    title: activity.details,
    artists: activity.state ?? "",
    albumArt: activity.assets?.largeImageURL() ?? null,
    startedAt: start,
    duration: end && end > start ? Math.round((end - start) / 1000) : null,
  };
}

/** "A, B" from Discord's "A; B". */
export function artistNames(song: SpotifySong): string {
  return song.artists.split(";").map((a) => a.trim()).filter(Boolean).join(", ");
}

/** Routed from events/presenceUpdate.ts. */
export function onPresenceUpdate(_old: Presence | null, presence: Presence) {
  const guildId = presence.guild?.id;
  const follow = guildId ? GuildMusicPlayer.get(guildId)?.follow : null;
  if (follow && follow.userId === presence.userId) follow.update(spotifySong(presence));
}

/**
 * Makes a guild's player play whatever one member is playing on Spotify:
 * each new song is looked up on YouTube and started at Spotify's position,
 * and pausing or seeking in Spotify is mirrored. Owned by the player
 * (`GuildMusicPlayer.follow`), which disposes it on unfollow or leave.
 */
export class SpotifyFollow {
  readonly userId: string;
  readonly name: string;
  /** What they're playing as last seen; null while Spotify is paused or closed. */
  song: SpotifySong | null = null;
  /** The song being played or looked up. */
  private syncId: string | null = null;
  /** The track handed to the player for `syncId`. */
  private playing: Track | null = null;
  private lookup = 0;
  private pausedBySpotify = false;
  private stoppedTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(private readonly music: GuildMusicPlayer, member: GuildMember) {
    this.userId = member.id;
    this.name = member.displayName;
  }

  update(song: SpotifySong | null) {
    if (this.disposed) return;
    this.song = song;
    if (!song) {
      this.stoppedTimer ??= setTimeout(() => this.onStopped(), STOPPED_DEBOUNCE_MS);
      return;
    }
    this.clearStoppedTimer();
    if (song.syncId === this.syncId) this.sync(song);
    else {
      this.syncId = song.syncId;
      void this.play(song);
    }
  }

  dispose() {
    this.disposed = true;
    this.lookup++;
    this.clearStoppedTimer();
  }

  /** Same song as before: a resume, a seek, or an unrelated presence change. */
  private sync(song: SpotifySong) {
    const track = this.music.current;
    // Still looking it up: play() reads the latest song.
    if (!track || track !== this.playing) return;
    track.startedAt = song.startedAt;
    // A listener paused the bot themselves; leave that alone.
    if (this.music.paused && !this.pausedBySpotify) return;
    if (this.pausedBySpotify) {
      this.pausedBySpotify = false;
      this.music.resume();
    }
    // The stream is still starting, so the position means nothing yet.
    if (this.music.loading) return;
    if (Math.abs(this.music.position - (Date.now() - song.startedAt)) > RESYNC_MS) {
      this.playing = { ...track };
      this.music.playNow(this.playing);
    }
  }

  private onStopped() {
    this.stoppedTimer = null;
    if (this.disposed || this.song || this.music.paused || !this.music.current) return;
    this.pausedBySpotify = this.music.pause();
  }

  private async play(song: SpotifySong) {
    const lookup = ++this.lookup;
    let track: Track | null = null;
    try {
      track = await findSong(song.title, song.artists, song.duration, this.userId);
    } catch (err) {
      if (!(err instanceof MusicSourceError)) log.error(`Looking up "${song.title}" failed`, err);
      else log.warn(`Looking up "${song.title}" failed: ${err.message}`);
    }
    if (this.disposed || lookup !== this.lookup) return;
    if (!track) {
      this.music.announce(
        `⚠️ Couldn't find **${escapeMarkdown(song.title)}** by ${escapeMarkdown(artistNames(song))} on YouTube, so I'm sitting this one out.`
      );
      return;
    }

    // Seeks or pauses during the lookup moved the start; use the latest.
    const latest = this.song?.syncId === song.syncId ? this.song : song;
    const length = (song.duration ?? track.duration ?? Infinity) * 1000;
    if (length - (Date.now() - latest.startedAt) < MIN_REMAINING_MS) return;

    // Show it as Spotify does; the link still goes to the YouTube source.
    track.title = song.title;
    track.author = artistNames(song) || track.author;
    if (song.albumArt) track.thumbnail = song.albumArt;
    track.startedAt = latest.startedAt;
    this.playing = track;
    this.pausedBySpotify = false;
    this.music.playNow(track);
    // Spotify got paused while we were looking it up.
    if (!this.song) this.pausedBySpotify = this.music.pause();
  }

  private clearStoppedTimer() {
    if (this.stoppedTimer) clearTimeout(this.stoppedTimer);
    this.stoppedTimer = null;
  }
}
