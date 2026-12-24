import { GuildMember, GuildTextBasedChannel, PermissionFlagsBits, VoiceBasedChannel } from "discord.js";
import { GuildMusicPlayer } from "./MusicPlayer";
import { MusicSourceError, ResolveResult, Track, isLink, resolveQuery, searchSongs } from "./MusicSource";
import { SpotifyFollow, SpotifySong, spotifySong } from "./SpotifyFollow";
import { hasTrackId, trackById } from "./TrackRegistry";
import { requiredEnv } from "../../utils/config";

/**
 * The checks and steps behind "play this for me", shared by /play, the Kraken
 * AI's playMusic tool and the Activity's Music tab. Everything that can go
 * wrong for the member throws a MusicSourceError with a message that can be
 * shown as-is. The Activity can't show Discord's markup, so it uses the parts
 * that return a reason instead (joinableChannel(), playerControlledBy()).
 */
export interface PlayResult {
  music: GuildMusicPlayer;
  /** Tracks actually added (the queue may have been too full for all). */
  added: Track[];
  /** How many the query resolved to. */
  found: number;
  playlistTitle: string | null;
  /** True when the first added track started straight away. */
  startedNow: boolean;
  /** Display name of the member whose Spotify the player follows; the queue waits for unfollow. */
  following: string | null;
  /** 1-based queue position of the first added track; 0 when it is playing. */
  position: number;
}

/**
 * Joins `member`'s voice channel if needed and queues `query`.
 * `textChannel` is where the now-playing message goes; when omitted, an
 * existing player keeps its channel and a new one uses the voice channel's chat.
 */
export async function playForMember(
  member: GuildMember,
  query: string,
  textChannel?: GuildTextBasedChannel | null
): Promise<PlayResult> {
  const voiceChannel = assertCanJoin(member);
  const { tracks, playlistTitle } = await resolveQuery(query, member.id);
  if (tracks.length === 0) throw new MusicSourceError(`No results for "${query}".`);

  const music = await GuildMusicPlayer.connect(voiceChannel, textChannel ?? (voiceChannel as any));
  const following = music.follow?.name ?? null;
  const startedNow = !music.current && !following;
  const before = music.queue.length;
  const count = music.enqueue(tracks, textChannel ?? undefined);
  if (count === 0) throw new MusicSourceError("The queue is full. Skip or remove some songs first.");

  return {
    music,
    added: tracks.slice(0, count),
    found: tracks.length,
    playlistTitle,
    startedNow,
    following,
    position: startedNow ? 0 : before + 1,
  };
}

/** Why the bot can't play in a member's voice channel. Callers word it for where it's shown. */
export type JoinProblem =
  | { reason: "not-in-voice" }
  /** The bot is playing in another channel. */
  | { reason: "elsewhere"; channelId: string }
  | { reason: "no-permission"; channelId: string };

/** `member`'s voice channel, if the bot may join it (or is already playing there). */
export function joinableChannel(member: GuildMember): { channel: VoiceBasedChannel } | JoinProblem {
  const channel = member.voice.channel;
  if (!channel) return { reason: "not-in-voice" };

  const existing = GuildMusicPlayer.get(member.guild.id);
  if (existing?.channelId && existing.channelId !== channel.id) {
    return { reason: "elsewhere", channelId: existing.channelId };
  }

  const me = member.guild.members.me;
  const perms = me ? channel.permissionsFor(me) : null;
  if (!perms?.has([PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]) || !channel.joinable) {
    return { reason: "no-permission", channelId: channel.id };
  }
  return { channel };
}

function assertCanJoin(member: GuildMember): VoiceBasedChannel {
  const result = joinableChannel(member);
  if ("channel" in result) return result.channel;
  switch (result.reason) {
    case "not-in-voice":
      throw new MusicSourceError("Join a voice channel first, then try again.");
    case "elsewhere":
      throw new MusicSourceError(
        `I'm already playing music in <#${result.channelId}>. Join that channel to add songs.`
      );
    case "no-permission":
      throw new MusicSourceError(`I don't have permission to join and speak in <#${result.channelId}>.`);
  }
}

export const NOT_ON_SPOTIFY =
  "I can't see you listening to Spotify. Start a song, and check that Spotify is connected to Discord " +
  "(User Settings → Connections → Spotify) with \"Display Spotify as your status\" turned on.";

export interface FollowResult {
  music: GuildMusicPlayer;
  song: SpotifySong;
  /** Display name of whoever was followed before, when that was someone else. */
  replaced: string | null;
  /** They were already being followed; nothing changed. */
  already: boolean;
}

/**
 * Joins `member`'s voice channel if needed and makes the player play along
 * with their Spotify. They must be listening right now, so the bot doesn't
 * join just to sit there.
 */
export async function followForMember(
  member: GuildMember,
  textChannel?: GuildTextBasedChannel | null
): Promise<FollowResult> {
  const voiceChannel = assertCanJoin(member);
  const song = spotifySong(member.presence);
  if (!song) throw new MusicSourceError(NOT_ON_SPOTIFY);

  const music = await GuildMusicPlayer.connect(voiceChannel, textChannel ?? (voiceChannel as any));
  return startFollow(music, member, song);
}

/** Makes `music` play along with `song`, what `member` is playing on Spotify. */
export function startFollow(music: GuildMusicPlayer, member: GuildMember, song: SpotifySong): FollowResult {
  const previous = music.follow;
  if (previous?.userId === member.id) return { music, song, replaced: null, already: true };

  const follow = new SpotifyFollow(music, member);
  music.startFollowing(follow);
  follow.update(song);
  return { music, song, replaced: previous?.name ?? null, already: false };
}

/** Why skipping makes no sense right now, or null. */
export function skipBlockedReason(music: GuildMusicPlayer): string | null {
  if (!music.follow) return null;
  return `I'm following ${music.follow.name}'s Spotify, so the next song is whatever they play. Skip it in Spotify, or use \`/music unfollow\`.`;
}

/** Why a member can't change playback. Callers word it for where it's shown. */
export type ControlProblem = { reason: "not-running" } | { reason: "not-listening"; channelId: string | null };

/** The guild's player, if `member` may change playback (they're in its voice channel). */
export function playerControlledBy(member: GuildMember): { music: GuildMusicPlayer } | ControlProblem {
  const music = GuildMusicPlayer.get(member.guild.id);
  if (!music) return { reason: "not-running" };
  if (!music.isListening(member)) return { reason: "not-listening", channelId: music.channelId };
  return { music };
}

/**
 * The guild's player if `member` may change playback (they're in its voice
 * channel), otherwise a reason they can't.
 */
export function controllablePlayer(
  member: GuildMember
): { music: GuildMusicPlayer } | { error: string } {
  const result = playerControlledBy(member);
  if ("music" in result) return result;
  if (result.reason === "not-running") return { error: "Nothing is playing. Use `/play` to start." };
  return { error: `Join <#${result.channelId}> to control the music.` };
}

/**
 * The track the web API gave out as `id`. Songs still queued, playing or
 * recently played are found even when the registry forgot them.
 */
export function findTrack(id: string): Track | undefined {
  const known = trackById(id);
  if (known) return known;
  const guildId = requiredEnv("GUILD_ID");
  const music = GuildMusicPlayer.get(guildId);
  const live = [...(music?.current ? [music.current] : []), ...(music?.queue ?? []), ...GuildMusicPlayer.recent(guildId)];
  return live.find((track) => hasTrackId(track, id));
}

/** A new queue entry for a track that was looked up or played before. */
export function requeueable(track: Track, requestedBy: string): Track {
  // `startedAt` marks a song played along with someone's Spotify; kept, it would start partway in.
  const { startedAt: _, ...rest } = track;
  return { ...rest, requestedBy };
}

/** How many songs a search for words offers to pick from. */
export const SEARCH_RESULTS = 10;
const SEARCH_CACHE_TTL_MS = 5 * 60_000;
const SEARCH_CACHE_MAX_ENTRIES = 100;
/** Each search runs a yt-dlp process next to the ones that play the music. */
const MAX_CONCURRENT_SEARCHES = 4;

/** Refused because of the limits on searching; the message can be shown as-is. */
export class SearchBusyError extends Error {}

const searching = new Set<string>();
const searchCache = new Map<string, { at: number; tracks: Track[] }>();

/**
 * Songs to pick from for `query`: YouTube results for words, or what a link
 * leads to. They aren't requested by anyone yet, as cached results are shared
 * between members; requeueable() fills that in.
 */
export async function searchForMember(userId: string, query: string): Promise<ResolveResult> {
  const link = isLink(query);
  const key = query.trim().replace(/\s+/g, " ").toLowerCase();
  const cached = link ? undefined : searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL_MS) return { tracks: cached.tracks, playlistTitle: null };

  if (searching.has(userId)) throw new SearchBusyError("Your previous search is still running. Give it a moment.");
  if (searching.size >= MAX_CONCURRENT_SEARCHES) {
    throw new SearchBusyError("A lot of people are searching right now. Try again in a few seconds.");
  }
  searching.add(userId);
  try {
    if (link) return await resolveQuery(query, "");
    const tracks = await searchSongs(query, SEARCH_RESULTS, "");
    if (tracks.length > 0) {
      searchCache.delete(key);
      searchCache.set(key, { at: Date.now(), tracks });
      // Entries are in the order they were stored, so the first is the oldest.
      if (searchCache.size > SEARCH_CACHE_MAX_ENTRIES) searchCache.delete([...searchCache.keys()][0]);
    }
    return { tracks, playlistTitle: null };
  } finally {
    searching.delete(userId);
  }
}
