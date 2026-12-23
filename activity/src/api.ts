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
