import { getJson, post, postJson } from "./http";

export interface ShopItem {
  id: number;
  title: string;
  description: string;
  price: number;
  image: string | null;
  stock: number;
  nonSalePrice: number | null;
}

export interface Redemption {
  RewardItemID: number;
  RedemptionText: string | null;
}

/** GET /members/points — returns a bare number, 0 when blocked or unknown. */
export function getPoints(token: string): Promise<number> {
  return getJson<number>("/members/points", token);
}

/** GET /members/shopItems — visible rewards with live stock counts. */
export function getShopItems(token: string): Promise<ShopItem[]> {
  return getJson<ShopItem[]>("/members/shopItems", token);
}

/**
 * POST /members/redeemItem — spends points and claims the next free key.
 * Rejects with an ApiError carrying the API's plain-text reason
 * ("Not enough points", "No items left", …).
 */
export function redeemItem(token: string, rewardId: number): Promise<Redemption> {
  return postJson<Redemption>("/members/redeemItem", { rewardId }, token);
}

/** Raid status codes, as stored in Raids.Status. */
export const RaidStatus = { Open: 1, Scheduling: 2, Scheduled: 3, Cancelled: 4 } as const;

export interface RaidSummary {
  id: number;
  title: string;
  minPlayers: number;
  status: number;
  attendeeCount: number;
  attending: boolean;
  /** Who invited the viewer, while they haven't answered; null otherwise. */
  invitedBy: string | null;
  /** The viewer is an admin and may close this raid. */
  canClose: boolean;
}

export interface RaidAttendee {
  id: string;
  name: string;
  /** Discord avatar hash, null for the default avatar. */
  avatar: string | null;
  /** Hasn't voted yet, and the viewer may ask them to now. */
  canRemind: boolean;
}

export interface RaidOption {
  id: number;
  /** ISO timestamp. */
  time: string;
  /** The slot the raid was locked in on. */
  selected: boolean;
  voters: string[];
}

export interface RaidBoard {
  id: number;
  title: string;
  minPlayers: number;
  status: number;
  maxOptions: number;
  attending: boolean;
  /** Who invited the viewer, while they haven't answered; null otherwise. */
  invitedBy: string | null;
  /** The viewer is an admin and the raid is still open or picking a time. */
  canClose: boolean;
  attendees: RaidAttendee[];
  options: RaidOption[];
}

/** GET /members/raids — open and scheduling raids. */
export function getRaids(token: string): Promise<RaidSummary[]> {
  return getJson<RaidSummary[]>("/members/raids", token);
}

/** POST /members/raids — create a raid; you're signed up as its first player. */
export function createRaid(token: string, title: string, minPlayers: number): Promise<{ id: number }> {
  return postJson<{ id: number }>("/members/raids", { title, minPlayers }, token);
}

/** POST /members/raids/:id/join — sign up for an open raid, or one picking a time you were invited to. */
export function joinRaid(token: string, raidId: number): Promise<void> {
  return post(`/members/raids/${raidId}/join`, {}, token);
}

/** GET /members/raids/:id/board — options, voters and attendees. */
export function getRaidBoard(token: string, raidId: number): Promise<RaidBoard> {
  return getJson<RaidBoard>(`/members/raids/${raidId}/board`, token);
}

/** POST /members/raids/:id/availability — mark yourself in or out of one slot. */
export function setAvailability(
  token: string,
  raidId: number,
  optionId: number,
  available: boolean
): Promise<void> {
  return post(`/members/raids/${raidId}/availability`, { optionId, available }, token);
}

/** POST /members/raids/:id/options — suggest a new slot (you're counted in on it). */
export function suggestTime(token: string, raidId: number, time: Date): Promise<{ id: number }> {
  return postJson<{ id: number }>(`/members/raids/${raidId}/options`, { time: time.toISOString() }, token);
}

/** POST /members/raids/:id/vote-reminders — DMs everyone who still has to vote; `message` sums it up. */
export function remindVoters(token: string, raidId: number): Promise<{ sent: string[]; message: string }> {
  return postJson<{ sent: string[]; message: string }>(`/members/raids/${raidId}/vote-reminders`, {}, token);
}

export interface InviteCandidate {
  id: string;
  name: string;
  avatar: string | null;
  /** Raids you and this member both signed up for. */
  raidsTogether: number;
  invited: boolean;
}

export interface InviteList {
  maxPerSend: number;
  /** Invites you can still send today. */
  remaining: number;
  /** Members who aren't in the raid, likely players first. */
  members: InviteCandidate[];
}

/** GET /members/raids/:id/invites — who you can invite. */
export function getInviteList(token: string, raidId: number): Promise<InviteList> {
  return getJson<InviteList>(`/members/raids/${raidId}/invites`, token);
}

/** POST /members/raids/:id/invites — DMs each member an invite; `message` says who got one. */
export function sendInvites(token: string, raidId: number, memberIds: string[]): Promise<{ sent: string[]; message: string }> {
  return postJson<{ sent: string[]; message: string }>(`/members/raids/${raidId}/invites`, { memberIds }, token);
}

/** POST /members/raids/:id/invites/decline — turn down your own invite; only the inviter is told. */
export function declineInvite(token: string, raidId: number): Promise<void> {
  return post(`/members/raids/${raidId}/invites/decline`, {}, token);
}

/** POST /members/raids/:id/close — admins only: cancel the raid and tell its players. */
export function closeRaid(token: string, raidId: number): Promise<void> {
  return post(`/members/raids/${raidId}/close`, {}, token);
}

export interface GameServer {
  id: string;
  name: string;
  /** running | starting | stopping | offline | missing | unknown */
  state: string;
  suspended: boolean;
  address: string | null;
  uptimeMs: number;
  cpuPercent: number;
  memoryBytes: number;
  /** 0 = unlimited */
  memoryLimitMb: number;
  diskBytes: number;
  diskLimitMb: number;
  players: { online: number; max: number; names: string[] } | null;
  tracksPlayers: boolean;
  lastBackup: { age: string; size: string } | null;
}

export interface GameServerList {
  canStart: boolean;
  canManage: boolean;
  servers: GameServer[];
}

export type PowerSignal = "start" | "restart" | "stop";

/** GET /members/servers — live status of every game server. */
export function getServers(token: string): Promise<GameServerList> {
  return getJson<GameServerList>("/members/servers", token);
}

/** POST /members/servers/:id/power — needs the matching role. */
export function powerServer(token: string, serverId: string, signal: PowerSignal): Promise<{ message: string }> {
  return postJson<{ message: string }>(`/members/servers/${encodeURIComponent(serverId)}/power`, { signal }, token);
}

export type LoopMode = "off" | "track" | "queue";

export interface MusicPerson {
  id: string;
  name: string;
  /** Discord avatar hash, null for the default avatar. */
  avatar: string | null;
}

export interface MusicTrack {
  /** Opaque; stable for this queue entry or search result. */
  id: string;
  title: string;
  author: string | null;
  /** The page it was found on. */
  url: string;
  /** Seconds; null when unknown or live. */
  duration: number | null;
  isLive: boolean;
  /** Art is at /api/activity/images/track/:id. */
  hasArt: boolean;
}

export interface QueuedTrack extends MusicTrack {
  requestedBy: MusicPerson;
}

export interface MusicState {
  /** The bot's voice channel; null when no player is running. */
  channel: { id: string; name: string } | null;
  /** At most 20 of them; listenerCount has the total. */
  listeners: MusicPerson[];
  listenerCount: number;
  /** null = connected but idle, or no player. */
  current: QueuedTrack | null;
  /** Into `current`, when the response was made. */
  positionMs: number;
  paused: boolean;
  /** The song's stream is still starting; the position isn't moving yet. */
  loading: boolean;
  /** 1-150 */
  volume: number;
  loop: LoopMode;
  /** Whose Spotify the player follows. The queue waits, and skipping is refused meanwhile. */
  follow: MusicPerson | null;
  /** null = unchanged since the queueRev that was sent along. */
  queue: QueuedTrack[] | null;
  queueRev: string;
  queueLength: number;
  /** Sum of the known durations. */
  queueSeconds: number;
  maxQueue: number;
  /** Last played, newest first, unique by url. */
  recent: MusicTrack[];
  you: {
    /** The viewer's own voice channel. */
    channel: { id: string; name: string } | null;
    /** A player is running and the viewer is in its channel. */
    canControl: boolean;
    canAdd: boolean;
    /** What to do when canAdd is false, else null. */
    hint: string | null;
    /** What the viewer's Discord status shows them playing. */
    spotify: { title: string; artists: string } | null;
  };
}

/** `message` is a short confirmation, or null when the change speaks for itself. */
export interface MusicReply {
  message: string | null;
  state: MusicState;
}

export interface MusicSearch {
  results: MusicTrack[];
  /** Set when a playlist link was looked up. */
  playlistTitle: string | null;
}

export type MusicPlacement = "end" | "next" | "now";

export type MusicControl =
  /** `value`: the song meant to be skipped, so two people pressing it at once skip only one. */
  | { action: "skip"; value: string }
  | { action: "pause" | "resume" | "stop" | "shuffle" | "clear" | "follow" | "unfollow" }
  | { action: "volume"; value: number }
  | { action: "loop"; value: LoopMode };

/** GET /members/music — the player as it is now; send the last queueRev to skip an unchanged queue. */
export function getMusic(token: string, queueRev?: string, signal?: AbortSignal): Promise<MusicState> {
  const query = queueRev ? `?queueRev=${encodeURIComponent(queueRev)}` : "";
  return getJson<MusicState>(`/members/music${query}`, token, signal);
}

/** GET /members/music/search — words or a link; takes a few seconds. 429 while another search of yours runs. */
export function searchMusic(token: string, query: string, signal?: AbortSignal): Promise<MusicSearch> {
  return getJson<MusicSearch>(`/members/music/search?q=${encodeURIComponent(query)}`, token, signal);
}

function postMusic(token: string, path: string, body: unknown, signal?: AbortSignal): Promise<MusicReply> {
  return postJson<MusicReply>(`/members/music/${path}`, body, token, signal);
}

/** POST /members/music/queue — joins the viewer's channel when no player runs, which takes a few seconds. */
export function addMusic(
  token: string,
  trackIds: string[],
  placement: MusicPlacement,
  signal?: AbortSignal
): Promise<MusicReply> {
  return postMusic(token, "queue", { trackIds, placement }, signal);
}

/** POST /members/music/queue/move — in front of `beforeId`, or to the end when null. */
export function moveMusic(token: string, id: string, beforeId: string | null, signal?: AbortSignal): Promise<MusicReply> {
  return postMusic(token, "queue/move", { id, beforeId }, signal);
}

/** POST /members/music/queue/remove */
export function removeMusic(token: string, id: string, signal?: AbortSignal): Promise<MusicReply> {
  return postMusic(token, "queue/remove", { id }, signal);
}

/** POST /members/music/queue/play — jump to a queued song, skipping the current one. */
export function playQueued(token: string, id: string, signal?: AbortSignal): Promise<MusicReply> {
  return postMusic(token, "queue/play", { id }, signal);
}

/** POST /members/music/control — transport, volume, loop and following Spotify. */
export function controlMusic(token: string, control: MusicControl, signal?: AbortSignal): Promise<MusicReply> {
  return postMusic(token, "control", control, signal);
}
