import {
  AudioPlayer,
  AudioPlayerStatus,
  AudioResource,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnection,
  VoiceConnectionDisconnectReason,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from "@discordjs/voice";
import {
  GuildMember,
  GuildTextBasedChannel,
  Message,
  VoiceBasedChannel,
  VoiceState,
} from "discord.js";
import { createLogger } from "../../utils/logger";
import {
  MusicSourceError,
  Track,
  TrackStream,
  createTrackStream,
  friendlyError,
} from "./MusicSource";
import { hasTrackId } from "./TrackRegistry";
import { endedPayload, escapeMarkdown, followWaitingPayload, nowPlayingPayload } from "./MusicEmbeds";
import type { SpotifyFollow } from "./SpotifyFollow";

const log = createLogger("MusicPlayer");

export type LoopMode = "off" | "track" | "queue";

export const MAX_QUEUE = 500;
export const MAX_RECENT = 12;
export const DEFAULT_VOLUME = 50;
const JOIN_TIMEOUT_MS = 20_000;
/** Leave after the queue has been empty this long. */
const IDLE_LEAVE_MS = 5 * 60_000;
/** Leave after being alone in the channel this long. */
const ALONE_LEAVE_MS = 2 * 60_000;
/** A track that stops sooner than this without a skip counts as failed. */
const FAILED_START_MS = 3_000;
/**
 * Starting a stream takes yt-dlp several seconds, so the next track's pipeline
 * is started this long before the current one ends. Until it's read, pipe
 * backpressure keeps it parked after the first few KB.
 */
const PREFETCH_MS = 20_000;
/**
 * A followed Spotify song starts this far past Spotify's position, so it is in
 * step once yt-dlp's start-up delay is over. Replaced by the last measured delay.
 */
const DEFAULT_FOLLOW_LEAD_MS = 5_000;
const MAX_FOLLOW_LEAD_MS = 12_000;

const players = new Map<string, GuildMusicPlayer>();
/** Last played songs per guild, newest first. Outlives the player, not a restart. */
const recentByGuild = new Map<string, Track[]>();

/** One per guild: the voice connection, the queue and the now-playing message. */
export class GuildMusicPlayer {
  readonly guildId: string;
  queue: Track[] = [];
  current: Track | null = null;
  loop: LoopMode = "off";
  volume = DEFAULT_VOLUME;
  /** Set while following someone's Spotify; the queue waits until it's cleared. */
  follow: SpotifyFollow | null = null;

  /** Settles once the voice connection is up, or rejects when that failed. */
  private ready: Promise<void> = Promise.resolve();
  /** Ends the wait for the connection when the music is stopped meanwhile. */
  private readonly joining = new AbortController();
  private readonly connection: VoiceConnection;
  private readonly player: AudioPlayer;
  private textChannel: GuildTextBasedChannel;
  private resource: AudioResource<Track> | null = null;
  private stream: TrackStream | null = null;
  private prefetched: { track: Track; stream: TrackStream } | null = null;
  /** Played next instead of the queue's head (see playNow()). */
  private pendingNow: Track | null = null;
  private followLeadMs = DEFAULT_FOLLOW_LEAD_MS;
  /** When the current followed track's stream was started, until it plays. */
  private followStreamStartedAt: number | null = null;
  private readonly prefetchTimer: NodeJS.Timeout;
  private skipping = false;
  private trackErrored = false;
  private retriedCurrent = false;
  /** Pause asked for while the track was still loading; applied once it plays. */
  private pendingPause = false;
  /** Last track added to the recent songs, so resuming it doesn't add it again. */
  private lastRecorded: Track | null = null;
  private destroyed = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private aloneTimer: NodeJS.Timeout | null = null;
  private nowPlayingMessage: Message | null = null;
  // Serialises now-playing message updates so a quick skip can't leave two behind.
  private messageChain: Promise<void> = Promise.resolve();

  static get(guildId: string): GuildMusicPlayer | undefined {
    return players.get(guildId);
  }

  /** The guild's last played songs, newest first, each link once. */
  static recent(guildId: string): readonly Track[] {
    return recentByGuild.get(guildId) ?? [];
  }

  /** Joins `channel` (or returns the guild's existing player). */
  static async connect(
    channel: VoiceBasedChannel,
    textChannel: GuildTextBasedChannel
  ): Promise<GuildMusicPlayer> {
    const existing = players.get(channel.guild.id);
    if (existing) {
      // Someone else's request may still be joining; if that fails, this one did too.
      await existing.untilUsable();
      return existing;
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    const music = new GuildMusicPlayer(connection, textChannel);
    players.set(channel.guild.id, music);

    music.ready = music.untilReady();
    await music.untilUsable();
    // Leaves if whoever asked for it ends up adding nothing.
    if (!music.current) music.startIdleTimer();
    log.info(`Joined voice channel ${channel.name} in ${channel.guild.name}`);
    return music;
  }

  private async untilReady() {
    try {
      const signal = AbortSignal.any([this.joining.signal, AbortSignal.timeout(JOIN_TIMEOUT_MS)]);
      await entersState(this.connection, VoiceConnectionStatus.Ready, signal);
    } catch (err) {
      // Stopped on purpose; untilUsable() says so.
      if (this.destroyed) return;
      log.error("Voice connection did not become ready", err);
      this.destroy();
      throw new MusicSourceError("I couldn't connect to your voice channel. Try again in a moment.");
    }
  }

  private async untilUsable() {
    await this.ready;
    if (this.destroyed) throw new MusicSourceError("The music was stopped before it could start. Try again.");
  }

  /** Routed from events/voiceStateUpdate.ts. */
  static onVoiceStateUpdate(oldState: VoiceState, newState: VoiceState) {
    const music = players.get(newState.guild.id);
    if (!music) return;
    const relevant = [oldState.channelId, newState.channelId].includes(music.channelId);
    if (relevant) music.checkAlone();
    music.checkFollowedListening();
  }

  private constructor(connection: VoiceConnection, textChannel: GuildTextBasedChannel) {
    this.guildId = connection.joinConfig.guildId;
    this.connection = connection;
    this.textChannel = textChannel;
    this.player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
    });
    connection.subscribe(this.player);
    this.prefetchTimer = setInterval(() => this.maybePrefetch(), 2_000);

    this.player.on("stateChange", (oldState, newState) => {
      if (newState.status === AudioPlayerStatus.Playing && this.followStreamStartedAt !== null) {
        const lag = Date.now() - this.followStreamStartedAt;
        this.followLeadMs = Math.min(MAX_FOLLOW_LEAD_MS, Math.max(0, lag));
        this.followStreamStartedAt = null;
      }
      // A stream that ends without any audio passes through Playing too.
      if (newState.status === AudioPlayerStatus.Playing && newState.resource.playStream.readableLength > 0) {
        this.recordRecent();
      }
      if (newState.status === AudioPlayerStatus.Playing && this.pendingPause) {
        this.pendingPause = false;
        this.player.pause(true);
      }
      if (newState.status === AudioPlayerStatus.Idle && oldState.status !== AudioPlayerStatus.Idle) {
        this.onTrackEnd();
      }
    });
    this.player.on("error", (err) => {
      log.error(`Playback error for ${(err.resource?.metadata as { url?: string } | undefined)?.url ?? "unknown track"}`, err);
      this.trackErrored = true;
    });

    connection.on(VoiceConnectionStatus.Disconnected, async (_old, state) => {
      // 4014 = kicked/moved by someone; give Discord a moment to reconnect us
      // (a move), otherwise treat it as a disconnect.
      if (
        state.reason === VoiceConnectionDisconnectReason.WebSocketClose &&
        state.closeCode === 4014
      ) {
        try {
          await entersState(connection, VoiceConnectionStatus.Connecting, 5_000);
        } catch {
          this.destroy();
        }
        return;
      }
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        this.destroy();
      }
    });
    connection.on(VoiceConnectionStatus.Destroyed, () => this.destroy());
    connection.on("error", (err) => log.error("Voice connection error", err));
  }

  /** The voice channel the bot is currently in. */
  get channelId(): string | null {
    const guild = global.client.guilds.cache.get(this.guildId);
    return guild?.members.me?.voice.channelId ?? this.connection.joinConfig.channelId;
  }

  /** Where the now-playing message and notices are posted. */
  get textChannelId(): string {
    return this.textChannel.id;
  }

  get paused(): boolean {
    return this.pendingPause || this.player.state.status === AudioPlayerStatus.Paused;
  }

  /** Still starting the current track's stream. */
  get loading(): boolean {
    return this.player.state.status === AudioPlayerStatus.Buffering;
  }

  /** Milliseconds into the current track. */
  get position(): number {
    if (!this.resource) return 0;
    return this.resource.playbackDuration + (this.stream?.offsetMs ?? 0);
  }

  /** Whether `member` is in the bot's voice channel (and may control playback). */
  isListening(member: GuildMember): boolean {
    return !!member.voice.channelId && member.voice.channelId === this.channelId;
  }

  /** Adds tracks; returns how many fit in the queue. Starts playing if idle. */
  enqueue(tracks: Track[], textChannel?: GuildTextBasedChannel): number {
    // Asked from another channel: the controls follow the request there.
    const moved = !!textChannel && textChannel.id !== this.textChannel.id;
    if (textChannel) this.textChannel = textChannel;
    const added = tracks.slice(0, Math.max(0, MAX_QUEUE - this.queue.length));
    this.queue.push(...added);
    this.clearIdleTimer();
    if (!this.current) this.playNext();
    else {
      this.dropStalePrefetch();
      if (moved) this.updateMessage(nowPlayingPayload(this), "repost");
      else this.refreshNowPlaying();
    }
    return added.length;
  }

  /** Like enqueue(), but in front of the songs already waiting. */
  enqueueNext(tracks: Track[]): number {
    const added = tracks.slice(0, Math.max(0, MAX_QUEUE - this.queue.length));
    if (added.length === 0) return 0;
    this.queue.unshift(...added);
    this.clearIdleTimer();
    if (!this.current) this.playNext();
    else this.queueChanged();
    return added.length;
  }

  /**
   * Skips to the first track and puts the rest right after it; returns how many
   * fit. Like skip(), not for while following Spotify.
   */
  enqueueNow(tracks: Track[]): number {
    // The first one takes the current song's place, unless that goes back into the queue.
    const freed = this.current && this.loop === "queue" ? 0 : 1;
    const added = tracks.slice(0, Math.max(0, MAX_QUEUE - this.queue.length + freed));
    if (added.length === 0) return 0;
    this.queue.unshift(...added);
    this.skipToHead();
    return added.length;
  }

  /**
   * Skips to a queued track; the others keep their place. Returns it, or null
   * if it's no longer queued. Like skip(), not for while following Spotify.
   */
  jumpTo(id: string): Track | null {
    const track = this.takeOut(id);
    if (!track) return null;
    this.queue.unshift(track);
    this.skipToHead();
    return track;
  }

  /** Moves a queued track before another one, or to the end; false if either is no longer queued. */
  move(id: string, beforeId: string | null): boolean {
    if (beforeId !== null && !this.queue.some((t) => hasTrackId(t, beforeId))) return false;
    if (id === beforeId) return true;
    const track = this.takeOut(id);
    if (!track) return false;
    const target = beforeId === null ? this.queue.length : this.queue.findIndex((t) => hasTrackId(t, beforeId));
    this.queue.splice(target, 0, track);
    this.queueChanged();
    return true;
  }

  /** Removes a queued track; returns it, or null if it's no longer queued. */
  removeById(id: string): Track | null {
    const track = this.takeOut(id);
    if (track) this.queueChanged();
    return track;
  }

  private takeOut(id: string): Track | null {
    const index = this.queue.findIndex((t) => hasTrackId(t, id));
    return index < 0 ? null : this.queue.splice(index, 1)[0];
  }

  /** Plays the head of the queue now. For the current song and the loop modes this is a skip. */
  private skipToHead() {
    this.clearIdleTimer();
    if (this.current && this.player.state.status !== AudioPlayerStatus.Idle) this.skip();
    else this.playNext();
  }

  /**
   * Plays `track` right away, cutting off the current one. Used when following
   * Spotify; a queued song that gets cut off goes back to the front of the queue.
   */
  playNow(track: Track) {
    if (this.destroyed) return;
    this.clearIdleTimer();
    if (this.current && this.current.startedAt == null) this.queue.unshift(this.current);
    this.pendingNow = track;
    if (this.current && this.player.state.status !== AudioPlayerStatus.Idle) {
      this.skipping = true;
      // Triggers the Idle transition, which plays pendingNow.
      this.player.stop(true);
    } else {
      this.playNext();
    }
  }

  /** Starts following `follow`'s member, replacing anyone followed before. */
  startFollowing(follow: SpotifyFollow) {
    this.follow?.dispose();
    this.follow = follow;
    this.dropPrefetch();
    if (this.current) {
      this.refreshNowPlaying();
    } else {
      this.updateMessage(followWaitingPayload(this), "repost");
      // Leaves if their song never shows up; playNow() clears it.
      this.startIdleTimer();
    }
  }

  /**
   * Stops following; the current song plays out, then the queue carries on.
   * Returns who was followed, or null if nobody was.
   */
  stopFollowing(notice?: string): SpotifyFollow | null {
    const follow = this.follow;
    if (!follow) return null;
    follow.dispose();
    this.follow = null;
    if (notice) this.announce(notice);
    if (this.current) this.refreshNowPlaying();
    else this.playNext();
    return follow;
  }

  skip() {
    this.skipping = true;
    // Triggers the Idle transition, which plays the next track.
    this.player.stop(true);
  }

  /** Toggles pause; returns whether playback is now paused. */
  togglePause(): boolean {
    if (this.paused) this.resume();
    else this.pause();
    return this.paused;
  }

  pause(): boolean {
    let ok: boolean;
    if (this.player.state.status === AudioPlayerStatus.Buffering && this.current && !this.pendingPause) {
      // yt-dlp is still starting the stream; pause as soon as it plays.
      this.pendingPause = true;
      ok = true;
    } else {
      ok = this.player.pause(true);
    }
    // A parked download may time out during a long pause; re-fetch on resume.
    this.dropPrefetch();
    this.refreshNowPlaying();
    return ok;
  }

  resume(): boolean {
    const ok = this.pendingPause || this.player.unpause();
    this.pendingPause = false;
    this.refreshNowPlaying();
    return ok;
  }

  setVolume(percent: number) {
    this.volume = percent;
    this.resource?.volume?.setVolume(percent / 100);
    this.refreshNowPlaying();
  }

  setLoop(mode: LoopMode) {
    this.loop = mode;
    this.queueChanged();
  }

  cycleLoop(): LoopMode {
    const order: LoopMode[] = ["off", "track", "queue"];
    this.setLoop(order[(order.indexOf(this.loop) + 1) % order.length]);
    return this.loop;
  }

  shuffle() {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
    this.queueChanged();
  }

  /** Removes the track at 1-based queue position; returns it, or null if out of range. */
  remove(position: number): Track | null {
    if (position < 1 || position > this.queue.length) return null;
    const [track] = this.queue.splice(position - 1, 1);
    this.queueChanged();
    return track;
  }

  clearQueue(): number {
    const count = this.queue.length;
    this.queue = [];
    this.queueChanged();
    return count;
  }

  /** Stops playback, leaves the channel and forgets the queue. */
  destroy(farewell?: string) {
    if (this.destroyed) return;
    this.destroyed = true;
    this.joining.abort();
    players.delete(this.guildId);
    this.clearIdleTimer();
    this.clearAloneTimer();
    this.follow?.dispose();
    this.follow = null;
    this.pendingNow = null;
    clearInterval(this.prefetchTimer);
    this.dropPrefetch();
    this.stream?.kill();
    this.stream = null;
    this.queue = [];
    this.current = null;
    this.player.stop(true);
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      this.connection.destroy();
    }
    this.updateMessage(endedPayload(farewell ?? "Stopped and left the voice channel."), "edit");
    log.info(`Music player for guild ${this.guildId} destroyed`);
  }

  private onTrackEnd() {
    if (this.destroyed) return;
    const track = this.current;
    const played = this.resource?.playbackDuration ?? 0;
    const failure = this.stream?.failure() ?? null;
    const failed =
      !this.skipping &&
      !!track &&
      (this.trackErrored || (played < FAILED_START_MS && !track.isLive));

    // YouTube hands out the odd transient 403; one fresh attempt usually works.
    if (failed && !this.retriedCurrent) {
      log.info(`Retrying ${track.url} after a failed start: ${failure ?? "no audio"}`);
      this.retriedCurrent = true;
      this.trackErrored = false;
      this.startTrack(track, true);
      return;
    }
    if (failed) {
      this.announce(`⚠️ Couldn't play **${escapeMarkdown(track.title)}**: ${friendlyError(failure ?? "")}`);
    }
    this.playNext(failed);
  }

  private playNext(previousFailed = false) {
    if (this.destroyed) return;
    this.stream?.kill();
    this.stream = null;

    const previous = this.current;
    // While following Spotify, Spotify decides what's next; loop modes wait.
    if (previous && !previousFailed && !this.follow && !this.pendingNow) {
      // Followed until just now: from the queue it plays from its beginning.
      delete previous.startedAt;
      // Looping a track survives its natural end but not a skip.
      if (this.loop === "track" && !this.skipping) this.queue.unshift(previous);
      else if (this.loop === "queue") this.queue.push(previous);
    }
    this.skipping = false;
    this.trackErrored = false;
    this.retriedCurrent = false;

    const next = this.pendingNow ?? (this.follow ? undefined : this.queue.shift());
    this.pendingNow = null;
    if (!next) {
      this.current = null;
      this.resource = null;
      this.updateMessage(
        this.follow ? followWaitingPayload(this) : endedPayload("Queue finished. Use `/play` to add more."),
        "edit"
      );
      this.startIdleTimer();
      return;
    }

    this.startTrack(next, false);
    this.updateMessage(nowPlayingPayload(this), "repost");
  }

  private startTrack(next: Track, fresh: boolean) {
    this.stream?.kill();
    // Like a skip on a paused player, a new track starts playing.
    this.pendingPause = false;
    this.current = next;
    const prefetched = this.prefetched;
    const prefetchedThis = prefetched?.track === next;
    if (prefetched && prefetchedThis && !fresh) {
      this.stream = prefetched.stream;
      this.prefetched = null;
    } else {
      // A prefetch for some other track is stale now, unless this is a retry.
      if (prefetchedThis || !fresh) this.dropPrefetch();
      this.stream = createTrackStream(next, next.startedAt != null ? this.followLeadMs : 0);
    }
    this.followStreamStartedAt = next.startedAt != null ? Date.now() : null;
    this.resource = createAudioResource(this.stream.stream, {
      inputType: StreamType.Raw,
      inlineVolume: true,
      metadata: next,
    });
    this.resource.volume?.setVolume(this.volume / 100);
    this.player.play(this.resource);
  }

  /** The track playNext() would pick if the current one ended now. */
  private upcoming(): Track | null {
    if (this.follow) return null;
    if (this.loop === "track" && this.current) return this.current;
    return this.queue[0] ?? (this.loop === "queue" ? this.current : null);
  }

  private maybePrefetch() {
    const track = this.current;
    if (this.destroyed || this.paused || this.prefetched || !track) return;
    if (track.isLive || track.duration == null) return;
    if (track.duration * 1000 - this.position > PREFETCH_MS) return;
    const next = this.upcoming();
    if (!next) return;
    // The queue plays from the beginning, also a song that was followed on Spotify until just now.
    this.prefetched = { track: next, stream: createTrackStream({ ...next, startedAt: undefined }) };
  }

  private dropPrefetch() {
    this.prefetched?.stream.kill();
    this.prefetched = null;
  }

  /** Another track became the next one, so that one has to be prefetched instead. */
  private dropStalePrefetch() {
    if (this.prefetched && this.prefetched.track !== this.upcoming()) this.dropPrefetch();
  }

  private queueChanged() {
    this.dropStalePrefetch();
    this.refreshNowPlaying();
  }

  /** Puts the current track at the top of the recent songs, once it is really playing. */
  private recordRecent() {
    const track = this.current;
    if (!track || track === this.lastRecorded) return;
    this.lastRecorded = track;
    // A copy: the original can be queued again, and a followed song's start time moves.
    const { startedAt: _, ...copy } = track;
    const others = (recentByGuild.get(this.guildId) ?? []).filter((t) => t.url !== track.url);
    recentByGuild.set(this.guildId, [copy, ...others].slice(0, MAX_RECENT));
  }

  /** Re-renders the current now-playing message in place. */
  refreshNowPlaying() {
    if (this.current && !this.destroyed) this.updateMessage(nowPlayingPayload(this), "edit");
  }

  /**
   * "repost" deletes the old message and sends a new one, so the controls stay
   * at the bottom of the channel when a new track starts. "edit" updates the
   * existing message in place, and does nothing if there isn't one.
   */
  private updateMessage(payload: any, mode: "repost" | "edit") {
    this.messageChain = this.messageChain.then(async () => {
      const old = this.nowPlayingMessage;
      try {
        if (mode === "edit") {
          if (old) await old.edit(payload);
          return;
        }
        if (old) {
          this.nowPlayingMessage = null;
          old.delete().catch(() => {});
        }
        this.nowPlayingMessage = await this.textChannel.send({
          ...payload,
          allowedMentions: { parse: [] },
        });
      } catch (err) {
        log.warn(`Couldn't update the now-playing message: ${(err as Error)?.message ?? err}`);
      }
    });
  }

  /** Posts a short notice in the channel the now-playing message lives in. */
  announce(content: string) {
    this.textChannel
      .send({ content, allowedMentions: { parse: [] } })
      .catch((err) => log.warn(`Couldn't send music notice: ${err?.message ?? err}`));
  }

  /** Stops following when the followed member is no longer in the bot's channel. */
  private checkFollowedListening() {
    const follow = this.follow;
    if (!follow) return;
    const guild = global.client.guilds.cache.get(this.guildId);
    const channelId = guild?.members.cache.get(follow.userId)?.voice.channelId ?? null;
    if (channelId && channelId === this.channelId) return;
    this.stopFollowing(`👋 ${escapeMarkdown(follow.name)} left the voice channel, so I stopped following their Spotify.`);
  }

  private checkAlone() {
    const channelId = this.channelId;
    const channel = channelId ? global.client.channels.cache.get(channelId) : null;
    const listeners =
      channel && "members" in channel
        ? (channel as VoiceBasedChannel).members.filter((m) => !m.user.bot).size
        : 0;
    if (listeners > 0) {
      this.clearAloneTimer();
    } else if (!this.aloneTimer) {
      this.aloneTimer = setTimeout(
        () => this.destroy("Everyone left, so I left the voice channel too."),
        ALONE_LEAVE_MS
      );
    }
  }

  private startIdleTimer() {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(
      () => this.destroy("Nothing has been playing for a while, so I left the voice channel."),
      IDLE_LEAVE_MS
    );
  }

  private clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private clearAloneTimer() {
    if (this.aloneTimer) clearTimeout(this.aloneTimer);
    this.aloneTimer = null;
  }
}
