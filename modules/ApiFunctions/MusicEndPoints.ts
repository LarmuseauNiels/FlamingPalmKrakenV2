import crypto from "crypto";
import type { Express, Request, RequestHandler } from "express";
import { GuildMember, PermissionFlagsBits, VoiceBasedChannel } from "discord.js";
import { authenticateToken, authUser } from "./Helpers";
import { DEFAULT_VOLUME, GuildMusicPlayer, LoopMode, MAX_QUEUE } from "../Music/MusicPlayer";
import { MAX_PLAYLIST_TRACKS, MusicSourceError, Track } from "../Music/MusicSource";
import {
  SearchBusyError,
  findTrack,
  joinableChannel,
  playerControlledBy,
  requeueable,
  searchForMember,
  startFollow,
} from "../Music/MusicService";
import { artistNames, spotifySong } from "../Music/SpotifyFollow";
import { hasTrackId, trackId } from "../Music/TrackRegistry";
import { escapeMarkdown } from "../Music/MusicEmbeds";
import { clip, plural } from "../../utils/embedTheme";
import { requiredEnv } from "../../utils/config";
import { createLogger } from "../../utils/logger";

const log = createLogger("MusicEndPoints");

const MAX_QUERY_CHARS = 500;
/** One request can add at most a whole playlist. */
const MAX_TRACKS_PER_ADD = MAX_PLAYLIST_TRACKS;
const MAX_ID_CHARS = 64;
const MAX_LISTENERS_SHOWN = 20;
const MAX_TITLE_CHARS = 80;
const MIN_VOLUME = 1;
const MAX_VOLUME = 150;
const DISCORD_UNKNOWN_MEMBER = 10007;

const PLACEMENTS = ["end", "next", "now"] as const;
type Placement = (typeof PLACEMENTS)[number];
const LOOP_MODES: readonly LoopMode[] = ["off", "track", "queue"];

interface Person {
  id: string;
  name: string;
  avatar: string | null;
}

/** A request that is refused; the message is shown to the member as-is, so plain text without Discord markup. */
class Refusal extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, message: string) {
    super(message);
  }
}

/** The Activity's Music tab. The rules are the ones /play and /music follow (MusicService); the wording is its own. */
export function musicEndPoints(app: Express) {
  const apiPrefix = "/members/music";

  // GET /members/music — the player as it is now. ?queueRev= leaves out an unchanged queue.
  app.get(apiPrefix, authenticateToken, forMember(async (member, req) => musicState(member, req.query.queueRev)));

  // GET /members/music/search — ?q= words or a link.
  app.get(apiPrefix + "/search", authenticateToken, forMember(async (member, req) => {
    const query = req.query.q;
    if (typeof query !== "string" || !query.trim()) throw new Refusal(400, "Type a song name or paste a link.");
    if (query.length > MAX_QUERY_CHARS) {
      throw new Refusal(400, `That search is too long; keep it under ${MAX_QUERY_CHARS} characters.`);
    }
    const { tracks, playlistTitle } = await searchForMember(member.id, query);
    return { results: tracks.map(musicTrack), playlistTitle };
  }));

  // POST /members/music/queue — { trackIds, placement }
  app.post(apiPrefix + "/queue", authenticateToken, forMember(async (member, req) => {
    const { trackIds, placement } = req.body ?? {};
    if (!Array.isArray(trackIds) || trackIds.length < 1 || trackIds.length > MAX_TRACKS_PER_ADD || !trackIds.every(isId)) {
      throw new Refusal(400, `Pick between 1 and ${MAX_TRACKS_PER_ADD} songs to add.`);
    }
    if (!PLACEMENTS.includes(placement)) throw new Refusal(400, "Songs can be added at the end, next or now.");
    return { message: await addTracks(member, trackIds, placement), state: musicState(member) };
  }));

  // POST /members/music/queue/move — { id, beforeId }
  app.post(apiPrefix + "/queue/move", authenticateToken, forMember(async (member, req) => {
    const id = bodyId(req);
    const beforeId = req.body.beforeId;
    if (beforeId !== null && !isId(beforeId)) throw new Refusal(400, "Say which song to move it before.");
    if (!controlledPlayer(member).move(id, beforeId)) throw goneFromQueue();
    return { message: null, state: musicState(member) };
  }));

  // POST /members/music/queue/remove — { id }
  app.post(apiPrefix + "/queue/remove", authenticateToken, forMember(async (member, req) => {
    const id = bodyId(req);
    const removed = controlledPlayer(member).removeById(id);
    if (!removed) throw goneFromQueue();
    return { message: `Removed ${quoted(removed.title)} from the queue.`, state: musicState(member) };
  }));

  // POST /members/music/queue/play — { id }: skip to that song.
  app.post(apiPrefix + "/queue/play", authenticateToken, forMember(async (member, req) => {
    const id = bodyId(req);
    const music = controlledPlayer(member);
    refuseWhileFollowing(music);
    const track = music.jumpTo(id);
    if (!track) throw goneFromQueue();
    announce(music, member, `⏭️ Skipped to **${escapedTitle(track)}**`);
    return { message: `Playing ${quoted(track.title)} now.`, state: musicState(member) };
  }));

  // POST /members/music/control — { action, value? }
  app.post(apiPrefix + "/control", authenticateToken, forMember(async (member, req) => {
    const { action, value } = req.body ?? {};
    const run = CONTROLS.get(action);
    if (!run) throw new Refusal(400, "The music player doesn't know that action.");
    const message = await run(member, value);
    return { message, state: musicState(member) };
  }));
}

/** Runs a route for the signed-in server member, and answers its refusals in plain text. */
function forMember(handler: (member: GuildMember, req: Request) => Promise<unknown>): RequestHandler {
  return async (req, res) => {
    try {
      const member = await serverMember(authUser(req).id);
      const reply = await handler(member, req);
      if (req.method === "POST") log.info(`${member.displayName} (${member.id}) used ${req.path} from the Activity: ${JSON.stringify(req.body).slice(0, 200)}`);
      res.json(reply);
    } catch (err) {
      const status =
        err instanceof Refusal ? err.status : err instanceof SearchBusyError ? 429 : err instanceof MusicSourceError ? 409 : null;
      // Anything else is a bug: the shared error handler reports it and answers 500.
      if (status === null) throw err;
      res.status(status).type("text/plain").send((err as Error).message);
    }
  };
}

async function serverMember(userId: string): Promise<GuildMember> {
  const guild = global.client.guilds.cache.get(requiredEnv("GUILD_ID"));
  if (!guild) throw new Refusal(503, "I can't reach the server right now. Try again in a moment.");
  const cached = guild.members.cache.get(userId);
  if (cached) return cached;
  try {
    return await guild.members.fetch(userId);
  } catch (err) {
    if ((err as { code?: unknown }).code === DISCORD_UNKNOWN_MEMBER) {
      throw new Refusal(403, "Only members of the FlamingPalm server can use the music player.");
    }
    log.warn(`Couldn't look up member ${userId}: ${(err as Error)?.message}`);
    throw new Refusal(503, "I can't reach the server right now. Try again in a moment.");
  }
}

// --- checks -----------------------------------------------------------------

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS;
}

function bodyId(req: Request): string {
  const id = req.body?.id;
  if (!isId(id)) throw new Refusal(400, "Pick a song from the queue.");
  return id;
}

function goneFromQueue() {
  return new Refusal(409, "That song isn't in the queue anymore.");
}

/** The player, when `member` may change playback right now. */
function controlledPlayer(member: GuildMember): GuildMusicPlayer {
  const result = playerControlledBy(member);
  if ("music" in result) return result.music;
  if (result.reason === "not-running") throw new Refusal(409, "No music is playing right now.");
  throw new Refusal(403, `Join ${channelLabel(result.channelId, member)} to control the music.`);
}

/** Why `member` can't start or add music, or null. */
function addProblem(member: GuildMember): Refusal | null {
  const running = GuildMusicPlayer.get(member.guild.id);
  // Already playing there, so it doesn't matter whether the bot could join (a full channel).
  if (running?.isListening(member)) return null;
  const result = joinableChannel(member);
  if ("channel" in result) return null;
  switch (result.reason) {
    case "not-in-voice":
      return new Refusal(
        403,
        running ? `Join ${channelLabel(running.channelId, member)} to add songs.` : "Join a voice channel on the server to play music."
      );
    case "elsewhere":
      return new Refusal(403, `Music is already playing in ${channelLabel(result.channelId, member)}. Join that channel to add songs.`);
    case "no-permission":
      return new Refusal(409, "I'm not allowed to join and speak in your voice channel. Try another one.");
  }
}

/** Joins `member`'s voice channel, or returns the player that is already there. */
async function joinFor(member: GuildMember): Promise<GuildMusicPlayer> {
  const before = addProblem(member);
  if (before) throw before;
  const channel = member.voice.channel!; // addProblem() refuses members without one
  const music = await GuildMusicPlayer.connect(channel, channel);
  // Joining takes a while: they may have left, or someone else started it in another channel.
  const after = addProblem(member);
  if (after) throw after;
  return music;
}

function refuseWhileFollowing(music: GuildMusicPlayer) {
  if (!music.follow) return;
  throw new Refusal(
    409,
    `I'm following ${music.follow.name}'s Spotify, so the next song is whatever they play. Stop following first.`
  );
}

// --- actions ----------------------------------------------------------------

async function addTracks(member: GuildMember, trackIds: string[], placement: Placement): Promise<string> {
  const tracks = trackIds.map((id) => {
    const track = findTrack(id);
    if (!track) throw new Refusal(404, "I don't remember that song anymore. Search again and add it from there.");
    return requeueable(track, member.id);
  });
  const music = await joinFor(member);
  if (placement === "now") refuseWhileFollowing(music);
  const interrupted = music.current;
  const count =
    placement === "now" ? music.enqueueNow(tracks) : placement === "next" ? music.enqueueNext(tracks) : music.enqueue(tracks);
  if (count === 0) throw new Refusal(409, "The queue is full. Remove some songs first.");

  const first = tracks[0];
  if (placement === "now" && interrupted) announce(music, member, `▶️ Playing **${escapedTitle(first)}** now`);

  const plays = music.current === first;
  let message: string;
  if (tracks.length === 1) {
    if (plays) message = `Playing ${quoted(first.title)}.`;
    else if (placement === "next" && !music.follow) message = `${quoted(first.title)} plays next.`;
    else message = `Added ${quoted(first.title)} to the queue.`;
  } else if (count < tracks.length) {
    message = `Added ${count} of ${tracks.length} songs; the queue is full now.`;
  } else {
    message = `Added ${count} songs to the queue.`;
  }
  if (music.follow) message += ` The queue waits while I follow ${music.follow.name}'s Spotify.`;
  return message;
}

/** Each control: does it, and returns the confirmation (null when the page shows it well enough). */
const CONTROLS = new Map<unknown, (member: GuildMember, value: unknown) => string | null | Promise<string | null>>(Object.entries({
  pause(member) {
    const music = playingPlayer(member);
    if (!music.paused && !music.pause()) throw new Refusal(409, "I couldn't pause just now. Try again in a moment.");
    return null;
  },
  resume(member) {
    const music = playingPlayer(member);
    if (music.paused) music.resume();
    return null;
  },
  skip(member, value) {
    if (value !== undefined && !isId(value)) throw new Refusal(400, "Say which song to skip.");
    const music = playingPlayer(member);
    refuseWhileFollowing(music);
    const skipped = music.current!; // checked by playingPlayer()
    // Someone else skipped it a moment ago; don't take the next song down with it.
    if (value !== undefined && !hasTrackId(skipped, value)) return null;
    music.skip();
    announce(music, member, `⏭️ Skipped **${escapedTitle(skipped)}**`);
    return `Skipped ${quoted(skipped.title)}.`;
  },
  stop(member) {
    controlledPlayer(member).destroy(`Music stopped by ${escapeMarkdown(member.displayName)} via the Activity.`);
    return "Stopped the music.";
  },
  shuffle(member) {
    const music = controlledPlayer(member);
    if (music.queue.length < 2) throw new Refusal(409, "There aren't enough songs in the queue to shuffle.");
    music.shuffle();
    return "Shuffled the queue.";
  },
  clear(member) {
    const music = controlledPlayer(member);
    const count = music.clearQueue();
    if (count === 0) return "The queue was already empty.";
    announce(music, member, `🧹 Cleared ${plural(count, "song")} from the queue`);
    return `Removed ${plural(count, "song")} from the queue.`;
  },
  async follow(member) {
    const notListening = () =>
      new Refusal(
        409,
        "I can't see you listening to Spotify. Start a song, and check that Spotify is connected in your Discord settings and shown as your status."
      );
    const problem = addProblem(member);
    if (problem) throw problem;
    // Before joining, so the bot doesn't join just to sit there.
    if (!spotifySong(member.presence)) throw notListening();
    const music = await joinFor(member);
    const song = spotifySong(member.presence);
    if (!song) throw notListening();
    if (startFollow(music, member, song).already) return "I'm already following your Spotify.";
    announce(music, member, `🟢 Following **${escapeMarkdown(member.displayName)}**'s Spotify`);
    return `Following your Spotify, starting with ${quoted(song.title)}.`;
  },
  unfollow(member) {
    const music = controlledPlayer(member);
    const follow = music.stopFollowing();
    if (!follow) throw new Refusal(409, "I'm not following anyone's Spotify.");
    announce(music, member, `🚫 Stopped following **${escapeMarkdown(follow.name)}**'s Spotify`);
    return `Stopped following ${follow.name}'s Spotify.`;
  },
  volume(member, value) {
    if (!Number.isInteger(value) || (value as number) < MIN_VOLUME || (value as number) > MAX_VOLUME) {
      throw new Refusal(400, `The volume must be a whole number from ${MIN_VOLUME} to ${MAX_VOLUME}.`);
    }
    controlledPlayer(member).setVolume(value as number);
    return null;
  },
  loop(member, value) {
    if (!LOOP_MODES.includes(value as LoopMode)) throw new Refusal(400, "Loop can be off, track or queue.");
    controlledPlayer(member).setLoop(value as LoopMode);
    return null;
  },
}));

/** controlledPlayer(), when it is on a song. */
function playingPlayer(member: GuildMember): GuildMusicPlayer {
  const music = controlledPlayer(member);
  if (!music.current) throw new Refusal(409, "No music is playing right now.");
  return music;
}

/** Tells the listeners in Discord who did something that affects all of them. */
function announce(music: GuildMusicPlayer, member: GuildMember, text: string) {
  music.announce(`${text} — <@${member.id}> via the Activity`);
}

// --- what the page gets --------------------------------------------------------

function musicState(member: GuildMember, knownQueueRev?: unknown) {
  const guildId = member.guild.id;
  const music = GuildMusicPlayer.get(guildId);
  const channel = music ? visibleChannel(music.channelId, member) : null;
  const listeners = [...(channel?.members?.values() ?? [])].filter((m) => !m.user.bot);
  const queue = (music?.queue ?? []).map(queuedTrack);
  const queueRev = crypto.createHash("sha1").update(JSON.stringify(queue)).digest("base64url").slice(0, 16);
  const song = spotifySong(member.presence);
  const own = member.voice.channel;

  return {
    channel: music ? { id: music.channelId ?? "", name: channel?.name ?? "a private channel" } : null,
    listeners: listeners.slice(0, MAX_LISTENERS_SHOWN).map((m) => person(m.id)),
    listenerCount: listeners.length,
    current: music?.current ? queuedTrack(music.current) : null,
    positionMs: music?.current ? Math.round(music.position) : 0,
    paused: music?.paused ?? false,
    loading: !!music?.current && music.loading,
    volume: music?.volume ?? DEFAULT_VOLUME,
    loop: music?.loop ?? "off",
    follow: music?.follow ? person(music.follow.userId, music.follow.name) : null,
    queue: queueRev === knownQueueRev ? null : queue,
    queueRev,
    queueLength: queue.length,
    queueSeconds: queue.reduce((sum, t) => sum + (t.duration ?? 0), 0),
    maxQueue: MAX_QUEUE,
    recent: GuildMusicPlayer.recent(guildId).map(musicTrack),
    you: {
      channel: own ? { id: own.id, name: own.name } : null,
      canControl: !!music?.isListening(member),
      ...canAdd(member),
      spotify: song ? { title: song.title, artists: artistNames(song) } : null,
    },
  };
}

function canAdd(member: GuildMember): { canAdd: boolean; hint: string | null } {
  const problem = addProblem(member);
  return { canAdd: !problem, hint: problem?.message ?? null };
}

function musicTrack(track: Track) {
  return {
    id: trackId(track),
    title: track.title,
    author: track.author,
    url: track.url,
    duration: track.isLive ? null : track.duration,
    isLive: track.isLive,
    hasArt: !!track.thumbnail,
  };
}

function queuedTrack(track: Track) {
  return { ...musicTrack(track), requestedBy: person(track.requestedBy) };
}

/** From the cache only: this runs for every queued song on every poll. */
function person(id: string, fallbackName?: string): Person {
  const member = global.client.guilds.cache.get(requiredEnv("GUILD_ID"))?.members.cache.get(id);
  const user = member?.user ?? global.client.users.cache.get(id);
  return { id, name: member?.displayName ?? fallbackName ?? user?.displayName ?? "A member", avatar: user?.avatar ?? null };
}

function channelById(id: string | null) {
  const channel = id ? global.client.channels.cache.get(id) : undefined;
  return channel?.isVoiceBased() ? channel : null;
}

/** The channel, unless it's hidden from `member` in Discord: then its name and who is in it stay private here too. */
function visibleChannel(id: string | null, member: GuildMember): VoiceBasedChannel | null {
  const channel = channelById(id);
  if (!channel || member.voice.channelId === channel.id) return channel;
  return channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel) ? channel : null;
}

function channelLabel(id: string | null, member: GuildMember): string {
  const name = visibleChannel(id, member)?.name;
  return name ? quoted(name) : "the bot's voice channel";
}

function quoted(text: string): string {
  return `“${clip(text.replace(/\s+/g, " ").trim(), MAX_TITLE_CHARS)}”`;
}

function escapedTitle(track: Track): string {
  return escapeMarkdown(clip(track.title, MAX_TITLE_CHARS));
}
