# FlamingPalmKrakenV2 — Web API Reference

This document describes every HTTP endpoint exposed by the Express server
(`modules/WebApi.ts`) and every Prisma data model in `prisma/schema.prisma`.
It is intended as a complete reference for frontend developers building the
companion website.

---

## Base URL

The API server listens on **port 3000** internally and is exposed on port 80
via the CapRover / Docker setup. All paths below are relative to that base.

---

## Authentication

### Overview

Authentication uses **Discord OAuth2** to identify users and **JWT** (JSON Web
Token) to secure subsequent requests.

**Flow:**

1. Redirect the user to `GET /auth` — initiates the Discord OAuth2 consent
   screen (scope: `identify`, `guilds`).
2. Discord redirects back to `CALLBACK_URL`; the server validates guild
   membership and issues a JWT.
3. Store the JWT and include it in every protected request via the
   `Authorization` header:

```
Authorization: Bearer <token>
```

JWT payload:

```json
{
  "id": "<discord-user-id>",
  "username": "<discord-username>",
  "avatar": "<avatar-hash>",
  "isAdmin": false
}
```

Both the website's `/login` token and the Activity's `/api/activity/token`
token are built by `buildAuthPayload()` (`ApiFunctions/Helpers.ts`), so they
carry the same fields. `isAdmin` says whether the member was in `ADMIN_IDS`
**when the token was signed**. It is a UI hint only: it can be up to 30 days
stale, and tokens signed before it was added don't have it. The server never
authorizes on it (see [Admin Access](#admin-access)); clients that need the
current answer call [`GET /members/me`](#get-membersme).

Only users who are members of the configured Discord guild (`GUILD_ID`) can
log in. Non-members receive a `null` profile and are denied a token.

Tokens expire **30 days** after they are issued (`exp`; Activity tokens after 7
days). The server also rejects any token whose `iat` is older than 30 days, which
covers tokens issued before expiry was added. Expired or invalid tokens get `401`.

### CORS

Browsers may only call the API from the origins in `CORS_ORIGINS` (comma-separated;
default `https://flamingpalm.com`, `https://www.flamingpalm.com`,
`http://localhost:4200`). The Discord Activity is served from the API's own origin
through Discord's proxy, so it needs no entry.

### Admin Access

Admin endpoints require the authenticated user's Discord ID to appear in the
`ADMIN_IDS` environment variable (a comma-separated list of Discord snowflake
IDs). The list is read on every request (`isAdminId()`), so removing an ID takes
effect immediately, whatever the member's token claims. Requests that pass JWT
validation but fail the admin check receive `403 Forbidden`.

Admin-only routes: every route under `/admin/`, plus `POST /members/raids/:id/close`
and `GET /profileTester`. `__tests__/adminRoutes.test.ts` registers the real route
table and fails if any of them doesn't run `authenticateAdmin`, or if another route
starts using it without being added to that list. Game server power
(`POST /members/servers/:id/power`) is not an `ADMIN_IDS` check: it uses Discord
permissions/roles (see that endpoint).

---

## Endpoint Reference

### Authentication

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/auth` | None | Redirect to Discord OAuth2 consent screen |
| `GET` | `/login` | OAuth callback | Exchange Discord OAuth code for a JWT; returns `"<jwt-string>"` |
| `GET` | `/api/activity/config` | None | Bootstrap values for the Discord Activity SPA |
| `POST` | `/api/activity/token` | None | Exchange a Discord Activity OAuth code for a JWT |

---

### Health

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/health` | None | Health check — returns `{ uptime: <seconds> }` |
| `GET` | `/` | None | Serves the Discord Activity SPA; falls back to `{ uptime: <seconds> }` when `activity/dist` is missing |

---

### Members

Base prefix: `/members/`

#### `GET /members/me`

Who the token belongs to, and whether they are an admin **now**. `isAdmin` is
computed from `ADMIN_IDS` at request time, not read from the token, so it is
right for old tokens without the claim and for members added to or removed from
`ADMIN_IDS` since they signed in. The website calls this to show or hide its
admin area.

- **Auth:** Required
- **Response:**

```json
{
  "id": "534686392589221898",
  "username": "Kraken",
  "avatar": "cb24eca24fbf24e075d2eca04102e070",
  "isAdmin": true
}
```

`username` and `avatar` come from the token (as they were at sign-in); `avatar`
is `null` when the member has none.

- **Error responses:** `401` — missing, invalid or expired token

---

#### `POST /members/profile`

Returns the authenticated user's JWT payload (their basic Discord identity),
including `iat`/`exp`. `isAdmin` is replaced by the live `ADMIN_IDS` answer, as
in `GET /members/me`.

- **Auth:** Required
- **Body:** _(none)_
- **Response:** `User` object encoded in JWT

```json
{
  "id": "534686392589221898",
  "username": "Kraken",
  "avatar": "cb24eca24fbf24e075d2eca04102e070",
  "isAdmin": false,
  "iat": 1765000000,
  "exp": 1767592000
}
```

---

#### `GET /members/dashboard`

Returns the authenticated user's dashboard aggregate — their current points,
recent point history, and upcoming raids they can join.

- **Auth:** Required
- **Response:** `DashBoardModel`

```json
{
  "dashboardPoints": 1200,
  "raids": [
    {
      "ID": 42,
      "Title": "Saturday Night Raid",
      "MinPlayers": 4,
      "CreationTime": "2026-03-07T18:00:00.000Z",
      "Status": 1,
      "Attending": 3
    }
  ],
  "pointHistory": [
    {
      "ID": 1,
      "userid": "534686392589221898",
      "TimeStamp": "2026-03-05T14:23:00.000Z",
      "points": 50,
      "comment": "Raid attendance"
    }
  ]
}
```

Raids are filtered to `Status = 1` (open), limited to the 5 most recently
created, newest first. Point history is the 5 most recent entries for the current
user; the bot itself adds none (see [PointHistory](#pointhistory)).

---

#### `GET /members/referrals`

Returns the list of members that the authenticated user has referred, along
with their reward status.

- **Auth:** Required
- **Response:** `ReferralItem[]`

```json
[
  {
    "userId": "123456789012345678",
    "displayName": "SomePlayer",
    "avatar": "abc123",
    "createdTimestamp": "2026-01-10T12:00:00.000Z",
    "isValid": "2026-01-12T08:30:00.000Z",
    "regularRewarded": "2026-01-15T09:00:00.000Z",
    "memberRewarded": null
  }
]
```

Fields:
- `userId` — Discord snowflake ID of the referred member. Use with `avatar` to build the CDN URL: `https://cdn.discordapp.com/avatars/{userId}/{avatar}.png`.
- `displayName` — Discord display name of the referred member.
- `avatar` — Discord avatar hash of the referred member (may be `null`).
- `createdTimestamp` — When the referral record was created.
- `isValid` — Timestamp when the referral was validated, or `null` if not yet valid.
- `regularRewarded` — Timestamp when the referrer received their regular reward points, or `null` if not yet rewarded.
- `memberRewarded` — Timestamp when the referrer received their member-tier reward points, or `null` if not yet rewarded.

Results are ordered by `createdTimestamp` descending (newest first).

---

#### `GET /members/library`

Returns the list of shop items the authenticated user has previously redeemed.

- **Auth:** Required
- **Response:** `LibraryItem[]`

```json
[
  {
    "orderId": 7,
    "game": "Elden Ring",
    "redemptionText": "XXXX-YYYY-ZZZZ",
    "timestamp": "2026-02-14T10:00:00.000Z"
  }
]
```

---

#### `POST /members/raids/:id/join`

Joins the authenticated user to the specified raid: any open raid (Status 1), or one
picking a time (Status 2) that they were invited to. Answers their invite, if any.

- **Auth:** Required
- **URL param:** `id` — numeric raid ID
- **Response:** `200 OK` with plain text `"Joined raid successfully"`
- **Errors:**
  - `404` — raid not found, or not open to this member
  - `409` — user has already joined this raid
  - `500` — unexpected server error

---

### Raid Board

Base prefix: `/members/raids`

Backs the live scheduling board in the Discord Activity. Votes and suggestions
go through the same `RaidScheduler` paths as the DM select menu and the
"Suggest Custom Time" modal, so consensus checks, DMs and LFG announcements are
identical either way.

#### `GET /members/raids`

Raids that are open for sign-ups (Status 1) or picking a time (Status 2), newest first.

- **Auth:** Required
- **Response:**

```json
[
  { "id": 12, "title": "Deep Rock", "minPlayers": 4, "status": 2, "attendeeCount": 5, "attending": true, "invitedBy": null, "canClose": false }
]
```

`canClose` is `true` when the caller is in `ADMIN_IDS` (see `POST /members/raids/:id/close`).
`invitedBy` is the name of who invited the caller while that invite is unanswered, else `null`.

#### `POST /members/raids`

Creates a raid, exactly like `/create-raid`: the caller is signed up as the first
player, the raid channel gets a "New raid created" update, and the scheduling
check runs (so a 1-player raid goes straight to scheduling).

- **Auth:** Required
- **Body:** `{ "title": "Minecraft Hardcore", "minPlayers": 4 }`
- **Response (201):** `{ "id": 13 }`
- **Errors:** `400` — title empty or over 100 characters, or `minPlayers` not an integer from 1 to 50

#### `GET /members/raids/:id/board`

Everything one board needs. Any member may read it (non-attendees watch); the
Activity polls it every few seconds.

- **Auth:** Required
- **Response:**

```json
{
  "id": 12,
  "title": "Deep Rock",
  "minPlayers": 4,
  "status": 2,
  "maxOptions": 25,
  "canClose": false,
  "attending": true,
  "invitedBy": null,
  "attendees": [{ "id": "1234", "name": "Niels", "avatar": "a_abc123", "canRemind": false }],
  "options": [
    { "id": 88, "time": "2026-10-14T17:00:00.000Z", "selected": false, "voters": ["1234"] }
  ]
}
```

`avatar` is the Discord avatar hash (or `null`); `selected` marks the slot the raid was locked in on.
`canClose` is `true` when the caller is in `ADMIN_IDS` and the raid is Open or Scheduling.
`invitedBy` is as in `GET /members/raids`. `voters` only lists members still signed up.
`canRemind` is `true` for players the caller can ask to vote now (see `POST /members/raids/:id/vote-reminders`).

- **Errors:** `404` — raid not found

#### `POST /members/raids/:id/availability`

Marks the caller available (or not) for one slot, then re-checks consensus — the
raid can lock in as a result of this call.

- **Auth:** Required — caller must be signed up for the raid
- **Body:** `{ "optionId": 88, "available": true }`
- **Response:** `204 No Content`
- **Errors:**
  - `400` — malformed body
  - `403` — caller isn't signed up for this raid
  - `404` — raid not found, or the option isn't part of it
  - `409` — raid isn't in scheduling (Status ≠ 2)

#### `POST /members/raids/:id/options`

Suggests a new slot. The caller is counted in on it, every attendee gets a fresh
DM voting menu, LFG is notified, and consensus is re-checked. Suggesting a time
that already exists just counts the caller in (no DMs or announcement).

- **Auth:** Required — caller must be signed up for the raid
- **Body:** `{ "time": "2026-10-15T18:30:00.000Z" }` (seconds are dropped)
- **Response (201):** `{ "id": 89 }`
- **Errors:**
  - `400` — malformed time, time in the past, or the raid already has 25 slots (the DM select-menu limit)
  - `403` / `404` / `409` — as above

#### `POST /members/raids/:id/vote-reminders`

Sends the voting DM (times to pick from, **Suggest Custom Time**) to every other player without a
vote on an upcoming time, or pings them in LFG when their DMs are closed. Each player is reminded
at most once per 24 hours per raid, whoever asks.

- **Auth:** Required — caller must be signed up for the raid
- **Response:** `{ "sent": ["123456789012345678"], "message": "Asked 1 player to vote." }`
- **Errors:**
  - `400 Invalid raid ID`
  - `409` — raid not found or not in scheduling, caller not signed up, everyone voted or was already reminded, or nobody could be reached (plain-text reason)

#### `GET /members/raids/:id/invites`

Who the caller can invite: server members (no bots) who aren't in the raid, those they
raided with most first.

- **Auth:** Required — caller must be signed up for the raid
- **Response:**

```json
{
  "maxPerSend": 10,
  "remaining": 23,
  "members": [{ "id": "1234", "name": "Niels", "avatar": "a_abc123", "raidsTogether": 3, "invited": false }]
}
```

`remaining` is how many invites the caller can still send in the current 24 hours (25 a day).

- **Errors:**
  - `400 Invalid raid ID`
  - `409` — raid not found or no longer taking players, or the caller isn't signed up (plain-text reason)

#### `POST /members/raids/:id/invites`

DMs each member an invite with Join / Can't make it buttons, or pings them in LFG when
their DMs are closed. Same rules as `/raid-invite`: one invite per member per raid.

- **Auth:** Required — caller must be signed up for the raid
- **Body:** `{ "memberIds": ["123456789012345678"] }` (1 to 10)
- **Response:** `{ "sent": ["123456789012345678"], "message": "Invited Ava. Already signed up: Bram." }`
- **Errors:**
  - `400` — invalid raid ID, or `memberIds` missing, empty, too long or malformed
  - `409` — as for `GET`, or the caller's previous invites are still being sent

#### `POST /members/raids/:id/invites/decline`

Turns down the caller's own invite; only the inviter is told.

- **Auth:** Required
- **Response:** `204`
- **Errors:** `400 Invalid raid ID`; `404` — no invite for this raid; `409` — caller already joined

#### `POST /members/raids/:id/close`

Admin-only. Closes an Open or Scheduling raid: it moves to Status 4 (Cancelled),
drops out of `/raids`, the board and the scheduling check, and every attendee
gets a DM. Closing an open raid also posts a fresh sign-up list in the raid
channel. Unlike `DELETE /admin/raids/:id`, the raid's rows are kept. The
raid's Google Calendar event, if any, is removed in the background.

- **Auth:** Admin required (`ADMIN_IDS`)
- **Body:** none
- **Response:** `204 No Content`
- **Errors:**
  - `400 Invalid raid ID`
  - `403` — caller isn't an admin
  - `404` — raid not found
  - `409` — raid is already scheduled, cancelled or expired

---

### Game Servers

Base prefix: `/members/servers`

Backs the Activity's Servers tab, built on the same Pelican data as the status
channel (`modules/PelicanStatusMonitor.ts`).

#### `GET /members/servers`

Live status of every Pelican server, plus what the caller may do. Results are
cached for 8 seconds across all callers. Server **variables are not included**
(they can hold passwords).

- **Auth:** Required
- **Response:**

```json
{
  "canStart": true,
  "canManage": false,
  "servers": [
    {
      "id": "a1b2c3d4", "name": "Valheim", "state": "running", "suspended": false,
      "address": "server.flamingpalm.com:2456", "uptimeMs": 7260000,
      "cpuPercent": 12.4, "memoryBytes": 3221225472, "memoryLimitMb": 8192,
      "diskBytes": 2147483648, "diskLimitMb": 0,
      "players": { "online": 2, "max": 10, "names": ["A", "B"] },
      "tracksPlayers": true,
      "lastBackup": { "age": "3h ago", "size": "1.4GB" }
    }
  ]
}
```

`state` is `running`, `starting`, `stopping`, `offline`, `missing` or `unknown`. Limits of `0` mean unlimited. `players` is `null` unless the server is running, has a `gamedig` tag and answered the query.

- **Errors:** `503` — Pelican not configured · `502` — panel unreachable

`canStart` / `canManage` are the union of the existing controls: **Manage
Messages** (status-channel buttons) or `PELICAN_MANAGE_ROLE_ID` → both;
`PELICAN_START_ROLE_ID` → start only.

#### `POST /members/servers/:id/power`

- **Auth:** Required — `start` needs `canStart`, `restart`/`stop` need `canManage`
- **Body:** `{ "signal": "start" | "restart" | "stop" }`
- **Response:** `{ "message": "Valheim is starting. It may take a minute or two before it is joinable. Address: …" }`
- **Errors:**
  - `400` — unknown signal
  - `403` — missing permission
  - `409` — refused: wrong state (e.g. start while running), suspended, machine offline, busy, or unknown server
  - `502` — Pelican request failed

---

### Music

Base prefix: `/members/music`

Backs the Activity's Music tab: the same per-server player as `/play` and
`/music` (`modules/Music/`), with the same rules. Anyone on the server can look
and search; changing something requires being in the bot's voice channel. Refusals
are short plain text, meant to be shown as-is.

Songs are referred to by `id`: opaque, random, and only valid while the bot
remembers them (search results until ~2000 newer songs came by; queued, current and
recent songs always). A restart forgets all of them, and the queue.

#### `GET /members/music`

The player as it is now. Cheap enough to poll.

- **Auth:** Required
- **Query:** `queueRev` (optional) — the one from an earlier answer; `queue` is `null` when it is still the same
- **Response:**

```json
{
  "channel": { "id": "123456789012345678", "name": "General" },
  "listeners": [{ "id": "234567890123456789", "name": "Niels", "avatar": "a1b2…" }],
  "listenerCount": 1,
  "current": {
    "id": "k3J…", "title": "Song", "author": "Band", "url": "https://www.youtube.com/watch?v=…",
    "duration": 214, "isLive": false, "hasArt": true,
    "requestedBy": { "id": "234567890123456789", "name": "Niels", "avatar": "a1b2…" }
  },
  "positionMs": 61500,
  "paused": false,
  "loading": false,
  "volume": 50,
  "loop": "off",
  "follow": null,
  "queue": [],
  "queueRev": "q0f…",
  "queueLength": 0,
  "queueSeconds": 0,
  "maxQueue": 500,
  "recent": [],
  "you": {
    "channel": { "id": "123456789012345678", "name": "General" },
    "canControl": true,
    "canAdd": true,
    "hint": null,
    "spotify": { "title": "Song", "artists": "Artist A, Artist B" }
  }
}
```

| Field | Meaning |
|---|---|
| `channel` | The bot's voice channel; `null` when no player is running. If you can't see it in Discord, its name is "a private channel" and `listeners` stays empty |
| `listeners` / `listenerCount` | Members in it, without bots; the list stops at 20 |
| `current` | `null` when connected but idle, or no player |
| `loading` | The song's stream is still starting (~4–9 s); `positionMs` isn't moving |
| `loop` | `off`, `track` or `queue` |
| `follow` | Whose Spotify the player follows. The queue waits, and skip / play now are refused meanwhile |
| `queue` | Like `current`, in order. `duration` is in seconds, `null` for live streams or when unknown |
| `queueSeconds` | Sum of the known durations |
| `recent` | Last played, newest first, without `requestedBy`; at most 12, each link once. Includes the current song once it has started, and survives the bot leaving but not a restart |
| `you.hint` | What to do when `canAdd` is false, else `null` |
| `you.spotify` | What the caller's Discord presence shows; needed for the `follow` action |

- **Errors:** `403` — not a member of the server · `503` — Discord unreachable (both also apply to the routes below)

#### `GET /members/music/search`

Typically takes 2–6 s. Word searches are remembered for 5 minutes.

- **Auth:** Required
- **Query:** `q` — words (up to 10 YouTube results) or a link (that song, or a playlist's first 100), at most 500 characters
- **Response:** `{ "results": [ …songs without requestedBy… ], "playlistTitle": "Mix" }` — `playlistTitle` is `null` unless the link is a playlist; no results is an empty list
- **Errors:** `400` empty or too long · `409` the lookup failed or the link is refused (private network, unsupported site) · `429` the caller already has a search running, or 4 members do

#### `POST /members/music/queue`

Adds songs from search results, `recent`, the queue or the current song. Each becomes
a new entry with a new id, requested by the caller. Joins the caller's voice channel
when no player runs, which can take several seconds.

- **Auth:** Required
- **Body:** `{ "trackIds": ["k3J…"], "placement": "end" | "next" | "now" }` — 1–100 ids. `now` skips to the first and puts the rest right after it
- **Response:** `{ "message": "Added “Song” to the queue.", "state": { …as GET /members/music, always with the queue… } }`. All POST routes here answer like this; `message` is `null` when the change speaks for itself. When the queue is nearly full, what fits is added and `message` says so
- **Errors:** `400` malformed · `403` not in a voice channel, or not the bot's · `404` an id expired (nothing is added) · `409` queue full, following Spotify (`now`), or the bot can't join

#### `POST /members/music/queue/move`

- **Auth:** Required
- **Body:** `{ "id": "k3J…", "beforeId": "x9Q…" | null }` — `null` moves it to the end
- **Errors:** `400` · `403` not in the bot's channel · `409` either song isn't in the queue anymore, or no player

#### `POST /members/music/queue/remove`

- **Auth:** Required
- **Body:** `{ "id": "k3J…" }`
- **Errors:** as for `move`

#### `POST /members/music/queue/play`

Skips to a queued song; the other entries keep their place.

- **Auth:** Required
- **Body:** `{ "id": "k3J…" }`
- **Errors:** as for `move`, and `409` while following Spotify

#### `POST /members/music/control`

- **Auth:** Required
- **Body:** `{ "action": … }` with one of:
  - `pause`, `resume`, `skip`, `shuffle`, `clear` (keeps the current song), `stop` (also leaves the channel)
  - `skip` takes the current song's `id` as an optional `value`: if that song is no longer playing (someone else just skipped it), nothing happens
  - `follow` — play along with the caller's Spotify; joins their channel if needed · `unfollow`
  - `volume` with `"value"`: a whole number, 1–150
  - `loop` with `"value"`: `off`, `track` or `queue`
- **Errors:** `400` unknown action or value · `403` not in the bot's channel · `409` not possible now (nothing playing, following Spotify, no Spotify song visible, …)

Skipping, playing now, clearing, following and unfollowing post a notice with the
member's name in the player's Discord channel.

---

### Shop / Points

Base prefix: `/members/`

#### `GET /members/points`

Returns the authenticated user's current point balance.

- **Auth:** Required
- **Response:** `number` — returns `0` if the user is blocked.

```json
1200
```

---

#### `GET /members/pointHistory`

Returns the full point history for the authenticated user, most recent first.
Purchases, achievements and referral rewards are not in it: the bot adds no
entries itself (see [PointHistory](#pointhistory)).

- **Auth:** Required
- **Response:** `PointHistoryItem[]`

```json
[
  {
    "points": 50,
    "timestamp": "2026-03-05T14:23:00.000Z",
    "comment": "Raid attendance"
  }
]
```

---

#### `GET /members/shopItems`

Returns all visible shop items and their current stock levels.

- **Auth:** Required
- **Response:** `ShopItem[]`

```json
[
  {
    "id": 3,
    "title": "Elden Ring",
    "description": "Soulslike game key",
    "price": 1000,
    "image": "https://example.com/elden-ring.jpg",
    "stock": 2,
    "nonSalePrice": null
  }
]
```

`stock` is the number of unredeemed keys remaining. `nonSalePrice` is `null`
when the item is not on sale, or the original price when a sale is active.

---

#### `POST /members/redeemItem`

Redeems one unit of a shop item for the authenticated user. Deducts the item's
price from the user's point balance (`Points` only, no `PointHistory` entry). Also sends a purchase notification to a
Discord channel.

- **Auth:** Required
- **Body:**

```json
{ "rewardId": 3 }
```

- **Response (success):** The redeemed `RewardItem` record (includes
  `RedemptionText` — e.g. a game key).

```json
{
  "RewardItemID": 12,
  "RewardID": 3,
  "CreationTimeStamp": "2026-01-01T00:00:00.000Z",
  "RedemptionTimeStamp": "2026-03-08T09:00:00.000Z",
  "RedemptionText": "XXXX-YYYY-ZZZZ",
  "RedeemedBy": "534686392589221898"
}
```

- **Error responses:**
  - `400 No rewardId` — missing body field, or not a positive integer
  - `400 No items left` — out of stock, hidden from the shop, or an unknown item
  - `400 No points account found` — the member has no `Points` row
  - `400 You are blocked from redeeming items` — user is blocked
  - `400 Not enough points` — insufficient balance
  - `400 That item was just taken — please try again` — another redemption claimed the
    same key at the same moment; nothing was charged
  - `500 Failed to process redemption` — database error; nothing was charged

Claiming the key and deducting the points happen in one database transaction, so a
redemption either completes fully or not at all. The Discord purchase notification is
sent after the response and never affects it.

---

### Profile / Customisation

Base prefix: `/members/`

#### `GET /members/profileImage`

Returns the authenticated user's generated profile card as a **PNG image**.

- **Auth:** Required
- **Response:** `image/png` binary

---

#### `POST /members/setProfileImage`

Updates the full profile customisation record for the authenticated user in one
call.

- **Auth:** Required
- **Body:**

```json
{
  "profile": {
    "StatusColor": "#FF0000",
    "BackgroundImage": "jungle",
    "ProgressBarColor": "#00FF00",
    "Achievement1": "party5",
    "Achievement2": "raid5",
    "Achievement3": null,
    "Achievement4": null,
    "Achievement5": null
  }
}
```

All fields are optional strings/null. `BackgroundImage` is a filename stem
(without extension) of an asset in `assets/`. Badge fields are filename stems
under `assets/badges/`. Set to `null` to clear a slot. The allowed names are
`VALID_BACKGROUNDS` and `VALID_BADGES` in `modules/profile.ts`.

- **Response:** `"ok"` (plain text)
- **Error responses:** nothing is saved
  - `400 No profile data` — missing `profile`
  - `400 Unknown background`
  - `400 Unknown badge`

---

#### `POST /members/setBackground`

Updates only the background image for the authenticated user's profile.

- **Auth:** Required
- **Body:**

```json
{ "fileName": "jungle" }
```

Send `"fileName": null` for no background image.

- **Response:** `true`
- **Error responses:** `400 Unknown background` — not in `VALID_BACKGROUNDS`

---

#### `POST /members/setBadge`

Updates a single badge slot on the authenticated user's profile.

- **Auth:** Required
- **Body:**

```json
{ "slot": 1, "fileName": "party5" }
```

Valid `slot` values: `1` – `5`. Send `"fileName": ""` to clear the slot.

- **Response:** `true`
- **Error responses:** `400 Unknown badge` — not in `VALID_BADGES`

---

#### `GET /members/getLevel`

Returns the authenticated user's current level, `Math.floor(0.2 * sqrt(XP))`.

- **Auth:** Required
- **Response:** `number`

```json
12
```

- **Error responses:** `404 Member not found` — no `Members` row for the caller

---

#### `GET /members/getBadgeUnlocks`

Returns the list of badge filename stems the authenticated user has unlocked
through achievements.

- **Auth:** Required
- **Response:** `string[]` — badge slugs the user may equip

Each badge unlocks after more than 5 grants of its achievement: `party5`
(Party Night, ID 1), `spark5` (the achievement named "Saturday Spark"),
`arma5` (ID 16), `raid5` (ID 18) and `refReg1` (ID 11).

```json
["party5", "raid5"]
```

- **Error responses:** `404 Member not found` — no `Members` row for the caller

---

### Admin

Base prefix: `/admin/`

> **Admin auth:** every endpoint under `/admin/` uses `authenticateAdmin`.
> This requires a valid JWT **and** the authenticated user's Discord ID must be
> present in the `ADMIN_IDS` environment variable (comma-separated list of
> snowflake IDs), checked at request time. Non-admin authenticated users
> receive `403`. (`/admin/yearOverview` used to accept any member's token.)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/admin/yearOverview` | Admin | Voice-activity overview for the current year |
| `GET` | `/admin/stats` | Admin | Dashboard summary counts |
| `GET` | `/admin/shopItems` | Admin | List all shop items with stock |
| `POST` | `/admin/shopItems` | Admin | Create a new shop item |
| `PUT` | `/admin/shopItems/:id` | Admin | Update an existing shop item |
| `DELETE` | `/admin/shopItems/:id` | Admin | Delete a shop item |
| `POST` | `/admin/shopItems/:id/stock` | Admin | Add a single stock item to an existing shop item |
| `GET` | `/admin/members` | Admin | List all members with stats |
| `GET` | `/admin/referrals` | Admin | List all referrals with user info and reward status |
| `POST` | `/admin/referrals/:userId/:referrerId/validate` | Admin | Mark a referral as valid |
| `POST` | `/admin/referrals/:userId/:referrerId/reward-regular` | Admin | Award regular reward points to referrer |
| `POST` | `/admin/referrals/:userId/:referrerId/reward-member` | Admin | Award member reward points (100 pts) to the referrer |
| `GET` | `/admin/raids` | Admin | List all raids with attendee counts |
| `POST` | `/admin/raids` | Admin | Create a new raid |
| `PUT` | `/admin/raids/:id` | Admin | Update an existing raid |
| `DELETE` | `/admin/raids/:id` | Admin | Delete a raid and all its attendees, invites and scheduling data |

---

#### `GET /admin/yearOverview`

Returns daily voice-channel activity counts for the current calendar year.
Intended for admin dashboards / activity graphs.

- **Auth:** Admin required
- **Response:** `yearOverviewItem[]`

```json
[
  { "date": "2026-01-15T00:00:00.000Z", "activity": 47 },
  { "date": "2026-01-16T00:00:00.000Z", "activity": 12 }
]
```

`activity` is the number of 15-minute voice samples for that day, ordered by
date. Raw `VoiceConnected` rows are pruned after `STATS_RETENTION_DAYS`; the count
comes from the `VoiceDailyActivity` rollup plus the raw rows not rolled up yet,
so it covers the whole year whatever the retention.
`date` is the MySQL `DATE` as Prisma returns it from `$queryRaw`: a `Date`,
serialised as an ISO timestamp at UTC midnight of that (database-session) day.
Read the day with `toISOString().slice(0, 10)`, not local-time getters.

---

#### `GET /admin/stats`

Returns high-level dashboard summary counts for the admin panel.

- **Auth:** Admin required
- **Response:**

```json
{
  "totalMembers": 142,
  "totalPointsAwarded": 358200,
  "activeShopItems": 8,
  "totalRedemptions": 34
}
```

| Field | Description |
|-------|-------------|
| `totalMembers` | Total `Members` rows |
| `totalPointsAwarded` | Sum of all positive `PointHistory.points` entries; the bot adds none, so points it awards are not counted |
| `activeShopItems` | `Reward` rows that are visible and have at least one unredeemed item |
| `totalRedemptions` | Total `RewardItem` rows that have been redeemed |

---

#### `GET /admin/shopItems`

Returns all shop items (including hidden ones) with current stock levels. Uses
the same `ShopItem` shape as the member-facing endpoint.

- **Auth:** Admin required
- **Response:** `ShopItem[]`

```json
[
  {
    "id": 3,
    "title": "Elden Ring",
    "description": "Soulslike game key",
    "price": 1000,
    "image": "https://example.com/elden-ring.jpg",
    "stock": 2,
    "nonSalePrice": null,
    "visible": true
  }
]
```

`stock` is the count of unredeemed `RewardItem` rows for that reward. `visible` indicates whether the item is shown in the member-facing shop.

> **Frontend display note — `/admin/shop` page:** Reward images (`image` URL)
> must be rendered at a **2:1 aspect ratio** (width : height) in every context
> where they appear — both in the main shop-item grid/list and inside the
> edit-item modal. Apply `aspect-ratio: 2 / 1; object-fit: cover;` (or
> equivalent) to the `<img>` element so that all images are uniformly cropped
> to this ratio regardless of their original dimensions.

---

#### `POST /admin/shopItems`

Creates a new shop item. Optionally pre-populates it with empty stock
placeholder rows.

- **Auth:** Admin required
- **Body:**

```json
{
  "title": "Elden Ring",
  "description": "Soulslike game key",
  "price": 1000,
  "image": "https://example.com/elden-ring.jpg",
  "nonSalePrice": null,
  "stock": 5,
  "visible": true
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `title` | Yes | Display name |
| `description` | Yes | Short description |
| `price` | Yes | Cost in points |
| `image` | Yes | URL to cover image (displayed at 2:1 aspect ratio in the admin UI) |
| `nonSalePrice` | No | Original price when on sale; `null` otherwise |
| `stock` | No | Number of empty `RewardItem` placeholders to create (default `0`) |
| `visible` | No | Whether shown in the member-facing shop (default `true`) |

- **Response (201):** The created `ShopItem` (same shape as `GET /admin/shopItems`)
- **Error responses:**
  - `400 Missing required fields` — `title`, `description`, `price`, or `image` absent

---

#### `PUT /admin/shopItems/:id`

Updates one or more fields on an existing shop item. All body fields are
optional — only supplied fields are updated.

- **Auth:** Admin required
- **Path parameter:** `id` — the `RewardID` of the shop item
- **Body (all fields optional):**

```json
{
  "title": "Elden Ring GOTY",
  "description": "Updated description",
  "price": 900,
  "nonSalePrice": 1000,
  "image": "https://example.com/elden-ring-goty.jpg",
  "visible": false
}
```

- **Response:** The updated `ShopItem`
- **Error responses:**
  - `404 Shop item not found` — no `Reward` with that ID

---

#### `DELETE /admin/shopItems/:id`

Permanently deletes a shop item and all its associated `RewardItem` rows.

- **Auth:** Admin required
- **Path parameter:** `id` — the `RewardID` of the shop item to delete
- **Response (204):** No content
- **Error responses:**
  - `404 Shop item not found` — no `Reward` with that ID

---

#### `POST /admin/shopItems/:id/stock`

Adds a single redeemable stock item (a `RewardItem`) to an existing shop item. Only `redemptionText` is required — the `rewardId` is taken from the URL path parameter.

- **Auth:** Admin required
- **Path parameter:** `id` — the `RewardID` of the shop item to stock
- **Body:**

```json
{ "redemptionText": "XXXX-YYYY-ZZZZ" }
```

| Field | Required | Description |
|-------|----------|-------------|
| `redemptionText` | Yes | The redeemable value (e.g. a game key or voucher code) |

- **Response (201):** The updated `ShopItem` with the new stock count reflected
- **Error responses:**
  - `400 Missing required field: redemptionText` — body field absent or empty
  - `404 Shop item not found` — no `Reward` with that ID

---

#### `GET /admin/members`

Returns all guild members with their current point balance, last seen
timestamp, and join date.

- **Auth:** Admin required
- **Response:**

```json
[
  {
    "userid": "534686392589221898",
    "username": "Kraken",
    "avatar": "cb24eca24fbf24e075d2eca04102e070",
    "points": 1200,
    "lastSeen": "2026-03-08T21:00:00.000Z",
    "joinDate": "2024-11-01T10:30:00.000Z"
  }
]
```

| Field | Description |
|-------|-------------|
| `userid` | Discord snowflake ID |
| `username` | Server display name (falls back to Discord ID if unset) |
| `avatar` | Discord avatar hash (empty string if not set) |
| `points` | Current `Points.TotalPoints` balance |
| `lastSeen` | Timestamp of the most recent voice sample, including history whose raw `VoiceConnected` rows were pruned (kept per day in `VoiceDailyActivity`); `null` if never seen |
| `joinDate` | Timestamp of earliest `PointHistory` entry; `null` if no history |

---

#### `GET /admin/referrals`

Returns all referrals across the entire community, including display names and
avatars for both the referred user and the referrer.

- **Auth:** Admin required
- **Response:** `AdminReferral[]`

```json
[
  {
    "userId": "123456789012345678",
    "userDisplayName": "NewPlayer",
    "userAvatar": "abc123",
    "userLevel": 12,
    "referrerId": "534686392589221898",
    "referrerDisplayName": "Kraken",
    "referrerAvatar": "cb24eca24fbf24e075d2eca04102e070",
    "createdTimestamp": "2026-01-10T12:00:00.000Z",
    "isValid": "2026-01-12T08:30:00.000Z",
    "regularRewarded": null,
    "memberRewarded": null
  }
]
```

| Field | Description |
|-------|-------------|
| `userId` | Discord snowflake ID of the referred member |
| `userDisplayName` | Display name of the referred member (falls back to ID) |
| `userAvatar` | Discord avatar hash of the referred member (`null` if not set) |
| `userLevel` | XP level of the referred member (`Math.floor(0.2 * sqrt(xp))`); `null` if member record not found |
| `referrerId` | Discord snowflake ID of the referring member |
| `referrerDisplayName` | Display name of the referring member (falls back to ID) |
| `referrerAvatar` | Discord avatar hash of the referring member (`null` if not set) |
| `createdTimestamp` | When the referral was created |
| `isValid` | Timestamp when validated, or `null` |
| `regularRewarded` | Timestamp when regular reward was given, or `null` |
| `memberRewarded` | Timestamp when member reward was given, or `null` |

Results ordered by `createdTimestamp` descending.

---

#### `POST /admin/referrals/:userId/:referrerId/validate`

Marks a referral as valid by setting its `IsValid` timestamp to now.

- **Auth:** Admin required
- **Path parameters:** `userId` — referred member's Discord ID; `referrerId` — referrer's Discord ID
- **Body:** _(none)_
- **Response (200):** `{ "success": true }`
- **Error responses:**
  - `404 Referral not found`

---

#### `POST /admin/referrals/:userId/:referrerId/reward-regular`

Awards **50 points** to the **referrer** as their regular referral reward.
Atomically updates `Points` for the referrer and marks `RegularRewarded` on the
referral record, so it is paid once even when requested twice at the same moment.
Creates no `PointHistory` entry. Requires the referral to already be validated.

- **Auth:** Admin required
- **Path parameters:** `userId` — referred member's Discord ID; `referrerId` — referrer's Discord ID
- **Body:** _(none)_
- **Response (200):** `{ "success": true, "pointsAwarded": 50 }`
- **Error responses:**
  - `400 Referral has not been validated yet`
  - `400 Regular reward already given`
  - `404 Referral not found`

---

#### `POST /admin/referrals/:userId/:referrerId/reward-member`

Awards **100 points** to the **referrer** as their member reward. Atomically
updates `Points` for the referrer and marks `MemberRewarded` on the referral
record, once, like the regular reward. Creates no `PointHistory` entry. Requires the referral to already be validated.

- **Auth:** Admin required
- **Path parameters:** `userId` — referred member's Discord ID; `referrerId` — referrer's Discord ID
- **Body:** _(none)_
- **Response (200):** `{ "success": true, "pointsAwarded": 100 }`
- **Error responses:**
  - `400 Referral has not been validated yet`
  - `400 Member reward already given`
  - `404 Referral not found`

---

#### `GET /admin/raids`

Returns all raids ordered by creation time descending, including attendee count and creator display name.

- **Auth:** Admin required
- **Response:** `AdminRaid[]`

```json
[
  {
    "id": 42,
    "title": "Saturday Night Raid",
    "minPlayers": 5,
    "creationTime": "2026-03-07T18:00:00.000Z",
    "status": 1,
    "lastActivity": "2026-03-09T20:15:00.000Z",
    "creatorId": "534686392589221898",
    "creatorName": "Kraken",
    "attending": 3
  }
]
```

| Field | Description |
|-------|-------------|
| `id` | Raid primary key |
| `title` | Raid display name |
| `minPlayers` | Minimum player target |
| `creationTime` | When the raid was created |
| `status` | `1` = open, `2` = scheduling (picking a time), `3` = scheduled, `4` = closed, cancelled or expired. The bot never sets anything else; `0` (sent by the website's admin page to close a raid) and `5` (old custom raids) count as closed |
| `lastActivity` | Last sign-up, leave, vote, time suggestion or admin edit. Open/Scheduling raids idle for `RAID_EXPIRY_DAYS` (default 21) are moved to status `4` |
| `creatorId` | Discord snowflake ID of the creator |
| `creatorName` | Display name of the creator (falls back to `creatorId` if not found) |
| `attending` | Number of signed-up attendees |

---

#### `POST /admin/raids`

Creates a new raid. The authenticated admin becomes the creator.

- **Auth:** Admin required
- **Body:**

```json
{
  "title": "Saturday Night Raid",
  "minPlayers": 5
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `title` | Yes | Raid display name, up to 100 characters |
| `minPlayers` | Yes | Minimum player target, a whole number from 1 to 100 |

- **Response (201):** The created `AdminRaid` (same shape as `GET /admin/raids`)
- **Error responses:**
  - `400 Missing required fields: title, minPlayers`
  - `400` — title or `minPlayers` outside the limits above (plain-text reason)

---

#### `PUT /admin/raids/:id`

Updates one or more fields on an existing raid. All body fields are optional.

- **Auth:** Admin required
- **Path parameter:** `id` — the `Raids.ID`
- **Body (all fields optional):**

```json
{
  "title": "Updated Raid Title",
  "minPlayers": 8,
  "status": 4
}
```

`title` and `minPlayers` have the same limits as for `POST`; `status` is a value
from `GET /admin/raids`. Setting it only changes the raid: nobody gets a DM.

Any update also resets `lastActivity` to now, so reopening an expired raid
(`"status": 1`) gives it a fresh `RAID_EXPIRY_DAYS` before it can expire again.

When `status` or `title` is sent, the raid's Google Calendar event is brought in
line in the background (after the response): added or updated while the raid is
Scheduled (3) at a selected time, removed in any other status. Calendar errors
are only logged.

- **Response:** The updated `AdminRaid`
- **Error responses:**
  - `400` — a field outside its limits (plain-text reason)
  - `404 Raid not found`

---

#### `DELETE /admin/raids/:id`

Permanently deletes a raid and cascades the delete to all related data:
`RaidAttendees` → `RaidAvailability` → `RaidSchedulingOption` → `RaidInvites` → `Raids`.
All deletes happen in a single transaction. Afterwards the raid's Google
Calendar event, if any, is removed in the background.

- **Auth:** Admin required
- **Path parameter:** `id` — the `Raids.ID`
- **Response (204):** No content
- **Error responses:**
  - `404 Raid not found`

---

### Legacy / Public

#### `GET /events`

Returns Discord guild scheduled events. No authentication required.

Uses an in-memory cache (`client.cachedEvents`) populated at startup; falls
back to a live Discord API fetch if the cache is empty.

- **Auth:** None
- **Response:** Discord `GuildScheduledEvent` collection (raw Discord.js
  object, serialised to JSON)

---

### Activity

Base prefix: `/api/activity/`

Endpoints for the Discord Activity (the tabbed store / raid board that runs inside Discord).
See `docs/ACTIVITY_SETUP.md` for the developer-portal configuration.

An Activity runs in a sandboxed iframe and cannot use the redirect-based
`/auth` → `/login` flow, so it authenticates with a code exchange instead. Both
paths mint the same JWT, so every `/members/*` endpoint works unchanged from
inside the Activity.

#### `GET /api/activity/config`

Values the SPA needs before it can construct the Embedded App SDK. Served at
runtime so the client id never has to be baked into the bundle.

- **Auth:** None
- **Response:**

```json
{ "clientId": "123456789012345678" }
```

#### `POST /api/activity/token`

Exchanges the OAuth code returned by `discordSdk.commands.authorize()` for a
Discord access token and a FlamingPalm JWT.

Guild membership is verified against the bot's guild cache
(`guild.members.fetch`) rather than the `guilds` OAuth scope, so the Activity
only requests `identify`. Non-members are rejected with `403`.

Logs to `Login_History` and refreshes the member's cached avatar, best-effort —
a missing `Members` row does not fail the request.

- **Auth:** None (the code itself is the credential)
- **Request body:**

| Field | Type | Description |
|-------|------|-------------|
| `code` | `string` | OAuth authorization code from the Embedded App SDK |

- **Response:**

```json
{
  "access_token": "<discord-access-token>",
  "token": "<jwt-string>"
}
```

`access_token` is needed by `discordSdk.commands.authenticate()`; `token` is the
bearer token for every other endpoint. The JWT expires after **7 days** (the
website's `/login` JWT after 30). Its payload is the same as the website's,
`isAdmin` included (see [Authentication](#overview)).

- **Errors:**

| Status | Meaning |
|--------|---------|
| `400` | Missing `code` |
| `401` | Invalid or expired authorization code |
| `403` | Authenticated user is not a member of `GUILD_ID` |
| `502` | Discord returned no access token or no user |

#### `GET /api/activity/images/reward/:id`

The reward's `imageurl`, fetched and relayed by the API, because the Activity's
CSP blocks every host but its own. Looked up by reward ID — the endpoint never
takes a URL, so it can only fetch images an admin put on a (visible) reward.

- **Auth:** None (an `<img>` can't send a bearer token; the images are public)
- **Response:** the image bytes with the upstream `Content-Type`, `Cache-Control: public, max-age=86400`
- **Errors:** `400` bad id · `404` reward missing/hidden, upstream failed, not an image, SVG, or over 5 MB

#### `GET /api/activity/images/avatar/:userId/:hash`

A Discord avatar (`cdn.discordapp.com/avatars/:userId/:hash.png?size=64`) relayed
the same way, for the raid board. Both path parts are validated.

- **Auth:** None
- **Errors:** `400` malformed id or hash · `404` avatar not found

#### `GET /api/activity/images/track/:id`

A song's thumbnail, by the `id` the music endpoints gave it (`hasArt` says whether
there is one). The link comes from whatever site the song is on, so it and every
redirect are checked to be public (`utils/publicUrl.ts`).

- **Auth:** None
- **Response:** as for reward images
- **Errors:** `404` unknown or expired id, no art, private address, upstream failed, not an image, SVG, or over 5 MB

#### `GET /` and `GET /activity/*`

Static hosting for the built SPA (`activity/dist`).

The SPA is served at **`/`** because Discord loads an Activity from the root of
the domain named in the root URL mapping. A single root mapping therefore covers
the page, its assets and every API call it makes. `/activity/*` is kept as a
debug alias for opening the app in a normal browser.

When `activity/dist` is missing, `/` falls back to the uptime payload so a build
without the SPA doesn't turn the root into a 404. Asset paths 404 rather than
returning `index.html` under a `.js` content type.

- **Auth:** None

---

### Developer / Testing

#### `GET /profileTester`

Renders a sample profile card PNG with query-parameter overrides. Intended for
UI development only: answers `404 Not available` when `NODE_ENV=production`.
Query values are checked against allowlists (hex colours, known badge and
background names).

- **Auth:** Admin required (checked before the `NODE_ENV` check, so non-admins get `401`/`403`)
- **Query parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `statusColor` | `string` | Hex colour for the status ring (default `#FF0000`) |
| `progressBarColor` | `string` | Hex colour for the XP bar (default `#FF0000`) |
| `backgroundColor` | `string` | Hex fill colour (default `#2b2f35`) |
| `backgroundImage` | `string` | Asset filename stem — uses image mode if provided |
| `achievement1`–`achievement5` | `string` | Badge filename stems |

- **Response:** `image/png` binary

---

## Data Models

All models are defined in `prisma/schema.prisma` with MySQL as the backing
database.

---

### Members

The central user record. One row per Discord guild member.

| Field | Type | Notes |
|-------|------|-------|
| `ID` | `String` PK | Discord user snowflake ID |
| `DisplayName` | `String?` | Server display name |
| `avatar` | `String?` | Discord avatar hash |
| `LastWebLogon` | `DateTime?` | Last web login timestamp |
| `XP` | `Int` | Lifetime XP (used for level calculation) |
| `AchievementNotifications` | `Boolean?` | Whether to DM achievement unlocks |
| `Blocked` | `Boolean?` | Blocked from shop/points (default `false`) |
| `NotifyLevel` | `Int?` | Notification preference level (default `0`) |

Relations: `Points`, `PointHistory[]`, `Achievement_History[]`,
`RaidAttendees[]`, `RaidAvailability[]`, `Raids[]`, `Presence[]`,
`Profile?`, `VoiceConnected[]`,
`Refferals[]`.

---

### Points

Current point balance per member.

| Field | Type | Notes |
|-------|------|-------|
| `userid` | `String` PK | FK → `Members.ID` |
| `TotalPoints` | `Int` | Current balance |
| `lastComment` | `String` | Description of last transaction |
| `Blocked` | `Boolean?` | Blocks shop redemption if `true` |

---

### PointHistory

Log of point changes. The bot only reads it: achievements, purchases and referral
rewards change `Points` (balance and `lastComment`) without adding a row here.

| Field | Type | Notes |
|-------|------|-------|
| `ID` | `Int` PK | Auto-increment |
| `userid` | `String` | FK → `Members.ID` |
| `TimeStamp` | `DateTime` | Transaction time (default: now) |
| `points` | `Int` | Points awarded (positive) or deducted (negative) |
| `comment` | `String` | Human-readable reason |

---

### Reward

A shop item available for purchase with points.

| Field | Type | Notes |
|-------|------|-------|
| `RewardID` | `Int` PK | Auto-increment |
| `Title` | `String` | Display name |
| `Description` | `String` | Short description |
| `Price` | `Int` | Cost in points |
| `imageurl` | `String` | URL to cover image |
| `nonSalePrice` | `Int?` | Original price when on sale; `null` otherwise |
| `visible` | `Boolean` | Whether shown in shop (default `true`) |

---

### RewardItem

An individual redeemable unit (e.g. a game key) associated with a `Reward`.

| Field | Type | Notes |
|-------|------|-------|
| `RewardItemID` | `Int` PK | Auto-increment |
| `RewardID` | `Int` | FK → `Reward.RewardID` |
| `CreationTimeStamp` | `DateTime` | When the item was added |
| `RedemptionTimeStamp` | `DateTime?` | When it was redeemed; `null` if not yet |
| `RedemptionText` | `String` | The actual secret value (e.g. a game key) |
| `RedeemedBy` | `String?` | Discord user ID of redeemer; `""` = available |

Stock = number of rows where `RedeemedBy = ""`.

---

### Profile

Per-member profile card customisation settings.

| Field | Type | Notes |
|-------|------|-------|
| `userid` | `String` PK | FK → `Members.ID` |
| `StatusColor` | `String?` | Hex colour for avatar ring |
| `BackgroundImage` | `String?` | Background asset filename stem |
| `ProgressBarColor` | `String?` | Hex colour for XP progress bar |
| `Achievement1`–`Achievement5` | `String?` | Equipped badge filename stems (slots 1–5) |

---

### Achievements

Achievement definitions (the catalogue).

| Field | Type | Notes |
|-------|------|-------|
| `ID` | `Int` PK | Auto-increment |
| `Type` | `String?` | Category (e.g. `"raid"`, `"presence"`) |
| `Name` | `String?` | Display name |
| `Description` | `String?` | Description of how to earn it |
| `Minimum` | `Int?` | Threshold value to unlock |
| `XpIncrease` | `Int?` | XP awarded on unlock (default `0`) |
| `points` | `Int?` | Points awarded on unlock (default `0`) |
| `NotifyLevel` | `Int?` | Minimum `NotifyLevel` for DM notification |

---

### Achievement_History

Record of each achievement a member has earned.

| Field | Type | Notes |
|-------|------|-------|
| `ID` | `Int` PK | Auto-increment |
| `AchievementID` | `Int` | FK → `Achievements.ID` |
| `UserID` | `String?` | FK → `Members.ID` |
| `TimeStamp` | `DateTime?` | When it was granted |
| `GrantedBy` | `String?` | Discord user ID of granting mod (if manual) |
| `Description` | `String?` | Optional context note |

---

### Raids

A community raid / event.

| Field | Type | Notes |
|-------|------|-------|
| `ID` | `Int` PK | Auto-increment |
| `Title` | `String?` | Event name |
| `MinPlayers` | `Int?` | Minimum attendance target (default `4`) |
| `Creator` | `String` | FK → `Members.ID` |
| `CreationTime` | `DateTime?` | Creation timestamp |
| `Status` | `Int?` | `1` = open, `2` = scheduling, `3` = scheduled, `4` = closed, cancelled or expired |
| `DayReminderSent` | `Boolean` | Set once the reminder DM 1 day ahead went out, or was skipped because the raid was booked later than that |
| `HoursReminderSent` | `Boolean` | Unused: the reminder 2 hours ahead was removed |
| `ReminderSent` | `Boolean` | Set once the "starts soon" DM went out |
| `LastActivity` | `DateTime` | Last sign-up, leave, vote or time suggestion; drives expiry after `RAID_EXPIRY_DAYS` |

---

### RaidAttendees

Join table: which members are signed up for a raid.

| Field | Type | Notes |
|-------|------|-------|
| `RaidId` | `Int` | FK → `Raids.ID` (part of composite PK) |
| `MemberId` | `String` | FK → `Members.ID` (part of composite PK) |
| `CreationTime` | `DateTime?` | When they signed up |

---

### RaidSchedulingOption

Time-slot options presented during raid scheduling polls.

| Field | Type | Notes |
|-------|------|-------|
| `ID` | `Int` PK | Auto-increment |
| `RaidId` | `Int?` | FK → `Raids.ID` |
| `Timestamp` | `DateTime?` | The proposed date/time |
| `Option` | `String?` | Single-character label (e.g. `"A"`, `"B"`) |
| `IsSelected` | `Boolean?` | Whether this slot was chosen |

---

### RaidAvailability

Members' votes on scheduling options.

| Field | Type | Notes |
|-------|------|-------|
| `SchedulingOptionId` | `Int` | FK → `RaidSchedulingOption.ID` (part of PK) |
| `MemberId` | `String` | FK → `Members.ID` (part of PK) |

---

### Presence

Game activity (Rich Presence) samples per member, every 15 minutes. Rows are deleted after `STATS_RETENTION_DAYS`.

| Field | Type | Notes |
|-------|------|-------|
| `Id` | `Int` unique | Auto-increment |
| `userID` | `String?` | FK → `Members.ID` |
| `TimeStamp` | `DateTime?` | When the presence was recorded |
| `applicationID` | `String?` | Discord application ID of the game |
| `name` | `String?` | Game or application name |
| `details` | `String?` | Activity detail string |
| `url` | `String?` | Stream URL (if streaming) |
| `state` | `String?` | Activity state string |
| `type` | `String?` | Activity type (e.g. `"PLAYING"`) |
| `status` | `String?` | Discord online status |

---

### VoiceConnected

Log of voice channel join/leave events (used for activity statistics).

| Field | Type | Notes |
|-------|------|-------|
| `ID` | `String` | FK → `Members.ID` (part of composite PK) |
| `TimeStamp` | `DateTime` | Event timestamp (part of composite PK) |
| `ChannelID` | `String` | Discord channel ID (part of composite PK) |
| `ChannelName` | `String?` | Human-readable channel name |
| `deaf` | `Boolean?` | Whether the member was deafened |
| `mute` | `Boolean?` | Whether the member was muted |
| `streaming` | `Boolean?` | Whether the member was streaming |

---

### Channel

Tracked Discord channels (used for bot features like logging).

| Field | Type | Notes |
|-------|------|-------|
| `ID` | `String` PK | Discord channel snowflake ID |
| `ChannelName` | `String` | Human-readable name |

---

### Login_History

Audit log of web logins via Discord OAuth.

| Field | Type | Notes |
|-------|------|-------|
| `Id` | `Int` PK | Auto-increment |
| `UserID` | `String?` | Discord user ID |
| `TimeStamp` | `DateTime?` | Login timestamp |
| `DiscordProfile` | `Json?` | Full Discord profile snapshot at login time |

---

### FreeKeys

Holds miscellaneous redeemable keys (not tied to the shop system).

| Field | Type | Notes |
|-------|------|-------|
| `Id` | `Int` PK | Auto-increment |
| `Redeemer` | `String?` | Discord username of redeemer |
| `Description` | `String?` | What the key is for |
| `Key` | `String?` | The key value |

---

### Refferals

Tracks member referrals.

| Field | Type | Notes |
|-------|------|-------|
| `userid` | `String` | FK → `Members.ID` (referred member; part of PK) |
| `refferer` | `String` | FK → `Members.ID` (referring member; part of PK) |
| `IsValid` | `DateTime?` | When the referral was validated |
| `RegularRewarded` | `DateTime?` | When the regular reward was granted |
| `MemberRewarded` | `DateTime?` | When the member reward was granted |
| `CreatedTimestamp` | `DateTime?` | When the referral was created |

---

## Response Format

All JSON responses are serialised with a custom replacer that converts
`BigInt` values to `Number`. Content-Type is `application/json` (via
`res.send(jsonify(...))` — Express infers the type from the stringified
content).

Profile image endpoints return `Content-Type: image/png`.

---

## Error Handling

| Status | Meaning |
|--------|---------|
| `400` | Bad request (missing fields, out of stock, insufficient points, blocked) |
| `401` | Missing, invalid or expired JWT — sign in again |
| `403` | Signed in, but not allowed (e.g. not an admin) |
| `409` | Valid, but not possible right now (e.g. the song left the queue) |
| `429` | Already busy with a search for you |
| `500` | Unhandled server error — every route answers it, including async handlers that throw (they used to leave the request hanging) |
