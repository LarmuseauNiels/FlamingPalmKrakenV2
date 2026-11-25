import { GuildMember, GuildTextBasedChannel, PermissionFlagsBits } from "discord.js";
import { GuildMusicPlayer } from "./MusicPlayer";
import { MusicSourceError, Track, resolveQuery } from "./MusicSource";
import { SpotifyFollow, SpotifySong, spotifySong } from "./SpotifyFollow";

/**
 * The checks and steps behind "play this for me", shared by /play and the
 * Kraken AI's playMusic tool. Everything that can go wrong for the member
 * throws a MusicSourceError with a message that can be shown as-is.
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

/** `member`'s voice channel, if the bot may join it (or is already playing there). */
function assertCanJoin(member: GuildMember) {
  const voiceChannel = member.voice.channel;
  if (!voiceChannel) throw new MusicSourceError("Join a voice channel first, then try again.");

  const existing = GuildMusicPlayer.get(member.guild.id);
  if (existing?.channelId && existing.channelId !== voiceChannel.id) {
    throw new MusicSourceError(
      `I'm already playing music in <#${existing.channelId}>. Join that channel to add songs.`
    );
  }

  const me = member.guild.members.me;
  const perms = me ? voiceChannel.permissionsFor(me) : null;
  if (!perms?.has([PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]) || !voiceChannel.joinable) {
    throw new MusicSourceError(`I don't have permission to join and speak in <#${voiceChannel.id}>.`);
  }
  return voiceChannel;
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

/**
 * The guild's player if `member` may change playback (they're in its voice
 * channel), otherwise a reason they can't.
 */
export function controllablePlayer(
  member: GuildMember
): { music: GuildMusicPlayer } | { error: string } {
  const music = GuildMusicPlayer.get(member.guild.id);
  if (!music) return { error: "Nothing is playing. Use `/play` to start." };
  if (!music.isListening(member)) return { error: `Join <#${music.channelId}> to control the music.` };
  return { music };
}
