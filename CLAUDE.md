# CLAUDE.md — FlamingPalmKrakenV2

AI assistant guide for the FlamingPalm Discord bot codebase.

---

## Project Overview

**FlamingPalmKrakenV2** is a Discord bot for the FlamingPalm gaming community. It provides:
- Raid/event scheduling and management
- Achievement and points system
- Member profiles with custom image generation
- Reward shop
- Ollama-powered community assistant (gemma4:cloud)
- Web API with Discord OAuth for a companion website
- Game server monitoring (Vintage Story + Pelican-managed servers)
- Voice-channel music player (`/play`, `/music`, the Activity's Music tab) backed by yt-dlp + ffmpeg, which can follow a member's Spotify

**Stack:** TypeScript 7 · Node.js 24 · Discord.js 14 · Prisma 6 + MySQL · Express · Ollama (gemma4:cloud, OpenAI-compatible API) · CapRover Docker deployment

---

## Repository Structure

```
FlamingPalmKrakenV2/
├── index.ts                  # Bot entry point
├── deploy-commands.ts        # Manual command registration (the bot also registers on every start)
├── captain-definition        # CapRover Docker config (port 80, node:24-alpine)
├── tsconfig.json             # TypeScript config (ES2020, Node16, strict)
├── prisma/
│   ├── schema.prisma         # MySQL schema (21 models)
│   └── migrations/           # Prisma migration history
├── components/
│   ├── FpgClient.ts          # Extended Discord.js Client — core hub class
│   ├── OllamaAI.ts           # Ollama AI wrapper (OpenAI-compatible API): ask() loop, rewriteDate(), tool dispatch
│   ├── ai/                   # Kraken AI tools — see "Kraken AI Assistant" below
│   │   ├── toolDefinitions.ts # System prompt + tool definitions sent to the model
│   │   ├── toolRegistry.ts   # Tool name → handler; checks definitions and handlers match at load
│   │   ├── confirmation.ts   # CONFIRMED_TOOLS, pre-checks (checkConfirmable) and Confirm-button queueing
│   │   ├── raidTools.ts / gameServerTools.ts / musicTools.ts / memberTools.ts  # Tool implementations by area
│   │   ├── toolHelpers.ts    # parseArgs, formatTime, member/timezone lookups, role checks
│   │   ├── timePrompt.ts     # Prompt that rewrites loose date wording for TimeParser
│   │   └── types.ts          # ToolContext, ToolHandler
│   └── AiConversationStore.ts # Persists AI conversations + pending Confirm buttons (AiConversation table)
├── events/                   # Discord.js event handlers (10 files)
├── interactionHandlers/
│   ├── commands/             # 20 slash command handlers
│   ├── buttons/              # 13 button interaction handlers
│   ├── selects/              # 4 select menu handlers
│   └── contextmenus/         # 3 right-click context menu handlers
├── activity/                 # Discord Activity SPA (Vite + TS) — see docs/ACTIVITY_SETUP.md
│   └── src/                  # shell.ts (tab bar) + features/<name>.ts per tab; builds to activity/dist
├── modules/
│   ├── RaidModule.ts         # Raid CRUD, attendance, subscriptions
│   ├── RaidScheduler.ts      # Automatic scheduling lifecycle
│   ├── RaidInvites.ts        # Personal raid invites: who may send them, DM/LFG delivery, declining
│   ├── RaidEmbeds.ts         # Discord embed builders for raids
│   ├── AchievementsModule.ts # Achievement tracking, profile image generation
│   ├── WebApi.ts             # Express server with Passport Discord OAuth
│   ├── statistics.ts         # Cron-based stat collection
│   ├── VintageStoryStatus.ts # Vintage Story server status monitoring
│   ├── PelicanStatusMonitor.ts # Pelican panel game server monitoring
│   ├── ValheimPlayerLog.ts   # Valheim online-player tracking from the Pelican console websocket
│   ├── ChannelUpdates.ts     # Update-channel helper (profile/raid messages)
│   ├── SparkReminder.ts      # Weekly DM reminder to admins about Saturday Spark points
│   ├── RaidReminders.ts      # Raid reminder DMs to attendees: 1 day and 30 min ahead (cron, each once per raid)
│   ├── RaidVoteReminders.ts  # "Remind to vote" on the raid board: voting DM to attendees who haven't voted
│   ├── YearReview.ts         # A member's year in numbers, for the AI's "review my year"
│   ├── TimezonePrompt.ts     # One-click timezone picker (locale-hinted select menu)
│   ├── Music/                # Voice music player — see "Music Player" below
│   │   ├── MusicPlayer.ts    # GuildMusicPlayer: voice connection, queue, loop, prefetch, auto-leave
│   │   ├── MusicSource.ts    # yt-dlp lookups (search/URL/playlist) + yt-dlp → ffmpeg PCM stream
│   │   ├── MusicService.ts   # playForMember() / followForMember() / controllablePlayer() / searchForMember() — checks shared by /play, /music, the AI tools and the Activity
│   │   ├── TrackRegistry.ts  # Random ids for tracks, for the web API
│   │   ├── SpotifyFollow.ts  # Plays along with a member's Spotify, read from their Discord presence
│   │   └── MusicEmbeds.ts    # Now-playing embed + control buttons, queue embed
│   ├── profile.ts            # Profile card rendering, allowed badges and backgrounds
│   └── ApiFunctions/         # Organized Express route handlers
│       ├── AdminEndPoints.ts
│       ├── MemberEndPoints.ts
│       ├── ProfileEndPoints.ts
│       ├── ShopEndPoints.ts
│       ├── LegacyEndPoints.ts
│       ├── ActivityEndPoints.ts
│       ├── RaidBoardEndPoints.ts
│       ├── GameServerEndPoints.ts
│       ├── MusicEndPoints.ts # The Activity's Music tab
│       ├── Routes.ts         # registerApiEndPoints(): the whole route table (used by WebApi.ts and the admin-route test)
│       ├── Helpers.ts        # JWT payload/signing, authenticateToken / authenticateAdmin, isAdminId
│       └── ViewModels/       # DTOs (DashBoardModel, ShopItem, User, etc.)
├── interfaces/
│   ├── IHandler.ts           # Interface for all interaction handlers
│   └── IEvent.ts             # Interface for all event handlers
├── utils/
│   ├── logger.ts             # Color-coded logger with Bugsnag integration
│   ├── embedTheme.ts         # Shared embed look: colours by meaning, baseEmbed(), progress bars, safe truncation
│   ├── scheduleJob.ts        # cron wrapper: no overlapping runs, errors always logged
│   ├── htmlEntities.ts       # decodeHtmlEntities() for text taken from web pages (Steam)
│   ├── publicUrl.ts          # parsePublicUrl() / fetchPublic(): refuses links into private networks (music and its art, /create-spark)
│   └── config.ts             # assertRequiredEnv() at boot, envInt() for bounded numeric env vars, DISCORD_IDS
├── assets/                   # Images and badge files for profile generation
├── fonts/                    # TTF fonts used by @napi-rs/canvas
└── .github/workflows/
    ├── codeql.yml            # CodeQL security scanning (push/PR to master)
    └── claude.yml            # Claude Code on @claude mentions in issues/PRs
```

---

## Key Architectural Patterns

### Handler Pattern
Every slash command, button, select menu, and context menu implements `IHandler`:
```typescript
interface IHandler {
  name: string;
  data: SlashCommandBuilder | ...; // Discord.js builder
  execute(interaction: Interaction, client: FpgClient): Promise<void>;
  autocomplete?(interaction: AutocompleteInteraction, client: FpgClient): Promise<void>;
}
```
Handlers are **dynamically loaded** by `FpgClient` from their directories at startup. To add a new command, create a file in `interactionHandlers/commands/` that exports a default object implementing `IHandler`.

### Event Pattern
Every event implements `IEvent`:
```typescript
interface IEvent {
  name: string;  // Discord.js event name
  once?: boolean;
  execute(...args: any[]): Promise<void>;
}
```
Events are dynamically loaded from `events/`. Use `once: true` for one-shot events like `clientReady`.

### Module Pattern
Business logic lives in static classes inside `modules/`. The Prisma client is accessed via `global.client.prisma` (set in `FpgClient`). Example:
```typescript
// Access the global client inside modules/events
const raids = await global.client.prisma.raids.findMany(...);
```

### Global Client
`global.client` is the `FpgClient` singleton (extends `Client`). It holds:
- `client.prisma` — Prisma client instance
- `client.commands` — Map of slash commands
- `client.buttons` — Map of button handlers
- `client.selects` — Map of select menu handlers
- `client.contextMenus` — Map of context menu handlers
- `client.loggingChannels` — Mod log channel references
- `client.cachedEvents` — Events cache for website API

---

## Development Workflow

### Prerequisites
- Node.js 24 (what the Docker image runs; openai 7 needs at least Node 22)
- MySQL database
- Create a `.env` with the required variables below (there is no `.env.example`)

### Required Environment Variables
| Variable | Purpose |
|---|---|
| `TOKEN` | Discord bot token |
| `CLIENT_ID` | Discord application ID |
| `GUILD_ID` | Discord server (guild) ID |
| `DATABASE_URL` | MySQL connection string |
| `OAUTHSECRET` | Discord OAuth client secret |
| `ADMIN_IDS` | Comma-separated Discord IDs — admin web API access + Saturday Spark reminder DMs. Read on every request, so a change applies without new tokens (see "Admin rights" below) |
| `CALLBACK_URL` | OAuth redirect URL |
| `JWT_SECRET` | JWT signing secret. Tokens are valid for 30 days (`JWT_MAX_AGE` in `ApiFunctions/Helpers.ts`) |
| `CORS_ORIGINS` | Comma-separated browser origins allowed to call the API (optional; defaults to flamingpalm.com, www.flamingpalm.com and localhost:4200) |
| `OLLAMA_AI_KEY` | Ollama cloud API key |
| `OLLAMA_MODEL` | Ollama model name (optional, defaults to gemma4:cloud) |
| `OLLAMA_BASE_URL` | Ollama OpenAI-compatible endpoint (optional, defaults to https://ollama.com/v1) |
| `PELICAN_START_ROLE_ID` | Discord role ID allowed to start game servers through the AI assistant (optional; tool disabled when unset) |
| `PELICAN_MANAGE_ROLE_ID` | Discord role ID allowed to start, restart and stop game servers through the AI assistant (optional; restart/stop disabled when unset) |
| `BUGSNAG_API_KEY` | Bugsnag error tracking key (optional; errors are only logged when unset) |
| `LOG_LEVEL` | Logger level: DEBUG, INFO, WARN, ERROR |
| `DISABLE` | Set to skip startup (optional) |
| `REGISTER_COMMANDS_ON_START` | `false` to stop the bot overwriting Discord's commands on start, e.g. a local test bot sharing the production app (optional, default on) |
| `ACTIVITY_ENABLED` | `true` to register the Activity entry point command and show the in-Discord store button (optional, default off). Also adds "Open raid board" links to scheduling DMs/LFG and replaces full menu re-sends on new time suggestions with a short notice |
| `RAID_REMINDER_MINUTES` | Minutes before a scheduled raid that attendees get the "starts soon" DM, after the fixed one 1 day ahead (optional, default 30) |
| `RAID_EXPIRY_DAYS` | Days without activity (sign-up, leave, vote, time suggestion) after which an Open/Scheduling raid expires to Status 4 (optional, default 21) |
| `RAID_VOICE_CHANNEL_ID` | Voice channel linked in raid reminders (optional; falls back to the LFG channel) |
| `GOOGLE_CALENDAR_ID` | Google Calendar that confirmed raids are added to — the "Flaming Palm" calendar is `3k8144vff7vu2rt7bh3redcn4c@group.calendar.google.com` (optional; off when unset) |
| `STATS_RETENTION_DAYS` | Days raw `Presence` and `VoiceConnected` rows are kept before the daily job deletes them (optional, default 400, min 30). Voice history is rolled up per day into `VoiceDailyActivity` first, so last seen, the info chart and the year overview keep all of it; only `/give-event`'s hour-precise lookup is limited to this window |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Service account JSON key, **base64-encoded** (raw also accepted). Share the calendar with the account's `client_email` with "Make changes to events" (optional; off when unset) |
| `YTDLP_PATH` / `FFMPEG_PATH` | Music player binaries (optional, default `yt-dlp` / `ffmpeg` on `PATH`) |
| `YTDLP_COOKIES` | YouTube cookies.txt (Netscape format) for yt-dlp, **base64-encoded** (raw also accepted). Needed on datacenter IPs, see "YouTube bot check" below (optional) |
| `YTDLP_COOKIES_FILE` | Path to a cookies.txt instead of `YTDLP_COOKIES`, e.g. on a CapRover persistent directory (optional) |
| `YTDLP_PROXY` | Proxy for all yt-dlp traffic, e.g. `http://user:pass@host:3128` or `socks5://…` — a residential IP avoids the bot check (optional) |
| `CAPROVER_GIT_COMMIT_SHA` | Version tracking (optional) |

Discord channel/user IDs (all optional; the defaults are the FlamingPalm server's, so production needs none of them — set them to run against a test server). Read once at boot through `DISCORD_IDS` in `utils/config.ts`; a value that isn't a 17–20 digit ID stops the boot:

| Variable | Purpose |
|---|---|
| `LOG_CHANNEL_ID` | Bot log channel (`client.log`) (optional, default `1126413976155205713`) |
| `UPDATE_CHANNEL_ID` | Raid sign-up list and member updates (`client.updateChannel`) (optional, default `1194590523277725716`) |
| `LFG_CHANNEL_ID` | Looking-for-group channel: raid scheduling/confirmation posts (`client.lfg`) (optional, default `1221531160568659968`) |
| `ANNOUNCEMENTS_CHANNEL_ID` | "Starting in 30 min" event announcements, raids excluded (optional, default `1128266086119374848`) |
| `PURCHASES_CHANNEL_ID` | Shop purchases posted for admins (optional, default `1128264366182125664`) |
| `SPARK_FORUM_CHANNEL_ID` | Forum channel `/create-spark` posts in (optional, default `1128667504428994641`) |
| `VINTAGE_STORY_CHANNEL_ID` | Channel renamed with the Vintage Story player count (optional, default `1423193044567462009`) |
| `AFK_VOICE_CHANNEL_ID` | AFK voice channel, left out of voice statistics (optional, default `1128264365854961766`) |
| `DAILY_LOGIN_VOICE_CHANNEL_ID` | Voice channel that earns the daily login achievement (optional, default `530537522921734178`) |
| `ACHIEVEMENT_GRANTER_ID` | Member recorded as granter of automatic achievements (daily login, invites) (optional, default `178435947816419328`) |

### Scripts
```bash
npm run build    # Compile TypeScript → ./bin/
npm test         # Compile, then run __tests__/*.test.ts with Node's built-in test runner
npm start        # Apply pending DB migrations (prisma migrate deploy) + run the bot
npm run migrate  # Apply pending DB migrations only (prisma migrate deploy)
npm run deploy   # Build + register slash commands by hand (the bot also does it on every start)

# Activity SPA (separate build, own package.json)
npm --prefix activity install
npm --prefix activity run build   # -> activity/dist, served at /activity
npm --prefix activity test        # logic tests, separate from the root npm test
```

> **Note:** `npm start` runs `prisma/migrate-deploy.js` before launching the bot,
> so pending migrations are applied on every (re)start — including CapRover
> deploys, whose `CMD` is `npm start`. The `discordstats` DB predates Prisma's
> migration history (introspected, no `_prisma_migrations` table, legacy
> `Timezone` column already present), so the script first **baselines** the
> legacy migration(s) listed in `LEGACY_MIGRATIONS` as already-applied, then runs
> `migrate deploy`. Both steps are idempotent. When you add a migration that is
> already reflected in the live schema, append its name to `LEGACY_MIGRATIONS`.

> **Tests** live in `__tests__/*.test.ts` and use `node:test` + `node:assert` (no
> extra dependencies). They compile with the rest of the bot and run from `bin/`.
> Keep tested logic pure and exported — e.g. `createExclusiveRunner()` is split
> out of `scheduleJob()` so the overlap guard is testable without a cron clock.
>
> Shared fakes (in-memory Prisma, Discord, the API on a local port) are in
> `__tests__/helpers/`. A test marked `todo` describes correct behaviour the bot
> doesn't have yet: a confirmed bug. Remove the marker when you fix it.
>
> `database.test.ts` checks transactions, locks and raw SQL on a real database.
> It is skipped unless `TEST_DATABASE_URL` is set, **empties every table**, and
> only accepts localhost/127.0.0.1 with "test" in the database name. Create the
> schema there with `npx prisma db push`, then run
> `node --test bin/__tests__/database.test.js`.

### Database
```bash
npx prisma migrate dev    # Run migrations in development
npx prisma generate       # Regenerate Prisma client after schema changes
npx prisma studio         # Open Prisma Studio GUI
```

Always run `npx prisma generate` after editing `prisma/schema.prisma`.

> Never run `prisma db push` on the live database.

Prisma is on **6.x** with the classic `prisma-client-js` generator and the
`linux-musl-openssl-3.0.x` binary target for the Alpine image. Prisma 7 is not
adopted: it removes `url` from the schema's `datasource` (moves it to
`prisma.config.ts`) and requires a driver adapter (`@prisma/adapter-mariadb`)
passed to `new PrismaClient()`. Raw queries (`$queryRaw`) return typed values:
`COUNT(*)` as `bigint`, `DECIMAL` as `Prisma.Decimal`, `DATE`/`DATETIME` as
`Date` — serialise with `jsonify()` (`ApiFunctions/Helpers.ts`), not `res.json`.

### Deployment
The project deploys via **CapRover** using the `captain-definition` file. The Docker image:
1. Uses `node:24-alpine`
2. Installs Manrope fonts
3. Runs `npx prisma generate`, compiles TypeScript and builds the Activity SPA
4. Installs ffmpeg, the runtime npm packages (before the commit-SHA `ARG`, so the layer is cached) and the latest yt-dlp (after it, so every deploy updates it)
5. Exposes port 80 for the Express web API
6. Starts with `npm start`, which runs `prisma migrate deploy` (applying any
   pending DB migrations against `DATABASE_URL`) before launching the bot

---

## Game Server Player Counts

`modules/PelicanStatusMonitor.ts` queries live player counts with [GameDig](https://github.com/gamedig/node-gamedig) for running servers that opt in through their **Pelican server description**:

```
gamedig: valheim          # GameDig game ID (see node_modules/gamedig/GAMES_LIST.md)
gamedig_port: 27016       # optional — query port, when it differs from the primary allocation port
```

Use `protocol-valve` for Steam games GameDig doesn't list (generic A2S query). Servers without a tag show no player count; a failed query shows as "Unknown". Counts appear in the status channel embeds and in the AI's `getGameServerStatus` tool.

```
discord_channel: 1234567890   # optional — text channel to mirror the server into
```

With `discord_channel`, the channel name gets the player count as a suffix (`valheim` → `valheim-3`, base name restored when the server is offline) and the first line of the channel topic shows who is online (`🟢 3 online: A, B, C`). The rest of the topic is kept. Discord allows only 2 name/topic edits per channel per 10 minutes, so edits are spaced 5 minutes apart and only sent on change.

**Valheim player names:** Valheim's A2S reply has a correct count but blank names, so for `gamedig: valheim` servers `modules/ValheimPlayerLog.ts` streams the console over the Pelican/Wings websocket and tracks `Got character ZDOID from <name> : <owner>:<n>` (join, keyed by the owner/peer ID) and `Destroying abandoned non persistent zdo … owner <owner>` (leave). Crossplay servers log no `Closing socket <steamid>` line, so that's only a fallback for Steam players. Names are only shown when the tracked list matches the A2S count; otherwise only the count is shown.

---

## Music Player

`/play <query>` joins the caller's voice channel and plays a YouTube search result or a link (YouTube video/playlist, SoundCloud, Bandcamp, anything yt-dlp supports). `/music` has `skip`, `pause`, `resume`, `stop`, `queue`, `nowplaying`, `volume`, `shuffle`, `loop`, `remove`, `clear`, `follow` and `unfollow`. The now-playing message carries `music_<action>` buttons (`buttons/music.ts`).

- **One player per guild**, in memory only (`GuildMusicPlayer` in `modules/Music/MusicPlayer.ts`) — a restart drops the queue. Only members in the bot's voice channel can change playback; `queue`/`nowplaying` work from anywhere.
- **Audio path:** `yt-dlp -o -` piped into `ffmpeg` → 48 kHz s16le PCM → `@discordjs/voice` with inline volume, Opus-encoded by `opusscript` (pure JS; no native build on Alpine). Voice E2EE (DAVE) comes from `@snazzah/davey`, bundled with `@discordjs/voice` 0.19+. ffmpeg reading the googlevideo URL directly gets a 403, so keep yt-dlp doing the download.
- **yt-dlp needs a JS runtime** for YouTube's player challenges; it is run with `--js-runtimes node`. It breaks whenever YouTube changes, so the Docker image installs it from PyPI *after* the commit-SHA `ARG` — every deploy pulls the latest. If music stops working, a redeploy is the first fix.
- **Gaps between songs:** starting a stream takes yt-dlp ~4–9 s, so the next track's pipeline is started 20 s before the current one ends and parked by pipe backpressure. A track that stops within 3 s without a skip is retried once, then announced as failed and skipped.
- **Auto-leave:** 5 min after the queue runs out, or 2 min after the last listener leaves (`events/voiceStateUpdate.ts`).
- **Following Spotify** (`/music follow`, `modules/Music/SpotifyFollow.ts`): the player plays whatever the caller is playing on Spotify. No Spotify API or keys: the song comes from the member's Discord presence (the "Listening to Spotify" activity: `syncId`, title, artists, start/end timestamps, album art) via the `GuildPresences` intent and `events/presenceUpdate.ts`. The member must have Spotify connected to Discord with "Display Spotify as your status" on; `/music follow` refuses if no song is visible, so the bot doesn't join to sit idle.
  - Each new `syncId` is looked up on YouTube (`findSong()`: `ytsearch5` for "first artist - title", then `pickSong()` picks the closest length, penalising live/remix/cover/… versions unless the Spotify title is one) and started with `playNow()`. The embed shows the Spotify title, artists and album art; the link goes to the YouTube source.
  - **Joining mid-song:** `Track.startedAt` is Spotify's start time; `createTrackStream()` seeks to `now − startedAt + lead` with an output-side ffmpeg `-ss` (the input is a pipe, so ffmpeg decodes and drops up to there). The lead makes up for the stream's start-up delay (~5–10 s): it starts at 5 s and is replaced by the delay measured on the last followed song. `position` includes the offset.
  - **Mirroring:** Discord drops the activity when Spotify is paused, so an absence lasting 3 s pauses the bot and its return resumes it. A presence for the same song that is more than 12 s from the bot's position (a seek in Spotify) restarts it at Spotify's position. A listener's own pause is left alone. A song with under 5 s left isn't started.
  - **The queue waits:** while following, `playNext()` takes only what `playNow()` handed it; loop modes are ignored and a queued song that gets cut off goes back to the front. `/play` still queues (the reply says so). Skip is refused (skip in Spotify instead) and the Skip button becomes "Unfollow Spotify" (`music_unfollow`). `/music unfollow` lets the current song play out, then the queue carries on.
  - Following stops when the followed member leaves the bot's voice channel. Another listener running `/music follow` switches the follow to themselves. One follower per guild, like the player.
- **Kraken AI tools:** `playMusic`, `getMusicQueue`, `controlMusic` (skip/pause/resume/stop/shuffle/clear/remove), `setMusicVolume`, `setMusicLoop`, `followSpotify` (start/stop). They act immediately (not in `CONFIRMED_TOOLS`) and go through `MusicService`, so the same voice-channel rules apply — they also work from DMs, using the member's voice state on `GUILD_ID`. When asked from a channel other than the player's (e.g. a DM), the player posts a "… — @member via Kraken" notice so listeners see who changed it. Tool output names members by display name, never `<@id>`, because AI replies allow user pings.
- **Activity Music tab** (`ApiFunctions/MusicEndPoints.ts`, see API_DOCS.md): shows the player, searches, and does all that `/music` does plus reordering, jumping to a queued song and "play now".
  - **The rules live in `MusicService`** (`joinableChannel()`, `playerControlledBy()`), which return a reason; the slash commands and the Activity each word it themselves. Activity messages are plain text: no `<#id>`, backticks or slash commands.
  - **Ids, not positions:** `trackId()` gives a `Track` *object* a random id, so a queue change can't make a request hit the wrong song. Songs are always added as a new object (`requeueable()`: new requester, no `startedAt`). The registry keeps 2000 tracks; `findTrack()` also finds anything still queued, playing or recent.
  - **Play now and jump** put the song at the head of the queue and `skip()`, so loop modes treat the interrupted song as skipped. (Following Spotify uses `playNow()` instead, which puts it back.) They're refused while following, like skip.
  - Anything that changes the queue must call `queueChanged()`, which drops a prefetched stream that isn't next anymore.
  - **Recently played** (`GuildMusicPlayer.recent()`): 12 per guild, in memory, added when a song's first audio arrives.
  - **Searches:** one per member and 4 in total at a time, since each is a yt-dlp process; word searches are cached for 5 min.
  - Skip, play now, clear, follow and unfollow post a "… — @member via the Activity" notice; the rest would spam the channel.
- **Pause while loading:** pausing during the first seconds (player still `Buffering`) sets `pendingPause`, applied when playback starts.
- **YouTube bot check:** from datacenter IPs (the CapRover server) YouTube answers playback with "Sign in to confirm you're not a bot"; searches still work. Fix with `YTDLP_COOKIES` or `YTDLP_PROXY`. The first time it happens in a process, a hint is posted to the bot log channel. Each yt-dlp run gets its own temp copy of the cookies (yt-dlp rewrites the file on exit), so the exported cookies are never rotated by the bot.
  To export cookies: use a **throwaway** Google account (YouTube may flag it). Open a private/incognito window, log in to YouTube, navigate to `https://www.youtube.com/robots.txt` in that same tab, export the youtube.com cookies with a cookies.txt extension (e.g. "Get cookies.txt LOCALLY"), then close the private window immediately so the browser never rotates that session. Base64 it (`base64 -w0 cookies.txt`, or PowerShell `[Convert]::ToBase64String([IO.File]::ReadAllBytes("cookies.txt"))`) and set it as `YTDLP_COOKIES` in CapRover. Pasting raw cookies into a web form usually turns tabs into spaces; the loader rejects that with an error log. Cookies typically last weeks to months; when the log-channel hint says they expired, export fresh ones.
- **URL guard:** links must be `http(s)` to a public host; localhost, single-label hosts, private IPs and names that resolve to one are refused (`utils/publicUrl.ts`), so members can't point yt-dlp's generic extractor at the host's network. Tracks a link leads to are checked the same way. Not covered: yt-dlp does its own DNS lookup and follows redirects itself, so a public site that redirects to a private address, or whose DNS answer changes right after the check, still gets through.

## Kraken AI Assistant

`events/messageCreate.ts` answers DMs, @-mentions and replies to an earlier AI answer via `OllamaAI.ask()`.

- **Context:** each turn rebuilds the system prompt plus a context message (current date/time in the member's timezone, their name, DM vs. channel). Only the conversation after those is stored, in `AiConversation`, under every message the answer was sent as. Replying to one continues it for 24h; in DMs a plain message continues the latest conversation for 30 min.
- **Long answers** are split into ≤2000-char messages (`utils/DiscordText.ts`).
- **Confirm buttons:** `createRaid`, `joinRaid`, `leaveRaid`, `manageGameServer` and `suggestRaidTime` (`CONFIRMED_TOOLS`) never act when the model calls them. They are pre-checked, queued as `PendingAction`s and shown as buttons (`aiConfirm_<index>` / `aiConfirm_cancel`, handled in `interactionHandlers/buttons/aiConfirm.ts`). Only the requesting member can press them; the tool runs (and re-validates) on press. To make a new tool need confirmation, add it to `CONFIRMED_TOOLS` and give it a case in `checkConfirmable` (both in `components/ai/confirmation.ts`); a test fails if a confirmed tool has no case.
- **Adding a tool:** add its definition to `components/ai/toolDefinitions.ts`, implement it in the matching `components/ai/*Tools.ts` file, and map it in `TOOL_HANDLERS` (`components/ai/toolRegistry.ts`). A definition without a handler (or the reverse) stops the bot at startup.
- **Times** in tool output use `formatTime()` (`components/ai/toolHelpers.ts`): member-local time plus a `<t:…:F>` Discord tag.
- **Finding a raid by name:** `getRaids` lists every current raid (open, in scheduling, upcoming) with its status, and the system prompt tells the model to pick the closest title. Keep all three in that list: a raid missing from it is "not found" to the model, however it is spelled.
- **Typed dates** go through `TimeParser.parse()` (`utils/TimeParser.ts`). Code always works out the date: `parseLocal()` uses fixed formats, then chrono-node to read the words. Only wording it can't read goes to the model, which rewrites it as a plain phrase (`components/ai/timePrompt.ts`) that goes through the same rules. Never let a model return a date: they get weekdays wrong. Add new wording to `__tests__/helpers/timeScenarios.ts`; compare models with `scripts/benchmarkTimeParsing.ts`.
- **Year review** ("review my year"): the `getYearReview` tool hands the model `buildYearReview()` (`modules/YearReview.ts`), only ever for the member who asks. It covers the last 12 months, or in January the calendar year that just ended, so keep `STATS_RETENTION_DAYS` at 396 or more. Points come from `PointHistory` when it looks complete, otherwise they are estimated from achievements and purchases.
- **Music tools** act without a Confirm button; see [Music Player](#music-player).

---

## Code Conventions

### Naming
- **Files/commands:** kebab-case (`create-raid.ts`, `add-attendee.ts`)
- **Classes:** PascalCase (`FpgClient`, `RaidModule`, `CreateRaidCommand`)
- **Methods/variables:** camelCase
- **Handler `name` property:** must exactly match the Discord command/button/select custom ID

### TypeScript
- `strict: true` — the whole project compiles in strict mode (adopted Nov 2026). Type new
  parameters, handle `null` from Prisma's nullable columns, and type route handlers through
  `app: Express` so `req`/`res` are inferred.
- **Admin rights:** `ADMIN_IDS` is the only source. Guard admin routes with `authenticateAdmin`
  (it calls `isAdminId()` on every request); never authorize on the JWT's `isAdmin` claim, which
  is a UI hint that can be 30 days stale. Mint tokens only with `signAuthToken()` /
  `buildAuthPayload()` so `/login` and the Activity issue the same payload. Clients ask
  `GET /members/me` for the live answer. A new route under `/admin/` must use
  `authenticateAdmin`; an admin route elsewhere must be added to `ADMIN_ROUTES_OUTSIDE_PREFIX`
  in `__tests__/adminRoutes.test.ts` (the test fails otherwise). Game server power is
  role-based (`getPowerAccess()`), not `ADMIN_IDS`.
- On authenticated routes read the member with `authUser(req)` (`ApiFunctions/Helpers.ts`), not
  `req.user` — it throws if the route is missing `authenticateToken`.
- Async Express handlers don't need their own try/catch for unexpected errors:
  `forwardAsyncErrors` (`modules/WebApiAsyncErrors.ts`) sends rejections to the error handler
  (Bugsnag + 500). Express 4 would otherwise leave the request hanging.
- Prefer a real check over `!`: e.g. `client.requireUser()` instead of `client.user!`. Use `!`
  only right after code that guarantees the value, with a comment saying why.
- Target: ES2020, module resolution: Node16
- Global declarations for `client` and `bugsnag` are in `index.ts`; `Express.User` (the JWT payload, `AuthUser`, incl. the optional `isAdmin` claim) is declared in `ApiFunctions/Helpers.ts`
- `allowJs` + `checkJs` are on, but the only live plain-JS file is `prisma/migrate-deploy.js` (run with `node` directly, before the build)

### Error Handling
Always use the custom logger, not `console.log`:
```typescript
import { createLogger } from '../utils/logger';
const log = createLogger('MyModule');

try {
  // ...
} catch (error) {
  log.error('Context description', error);
  // Error instances are reported to Bugsnag automatically
}
```
All async operations must be wrapped in try/catch. Never let promises fail silently:
```typescript
someAsyncOp().catch(err => log.error('op failed', err));
```

### Recurring Jobs
Schedule recurring work with `scheduleJob(name, cronExpression, asyncJob)` from
`utils/scheduleJob.ts`, never `cron.schedule` directly. A tick that arrives while
the previous run is still going is skipped, so a slow Discord/panel API can't stack
overlapping runs (duplicate status messages, races), and a failing run is logged
instead of becoming an unhandled rejection.

### Configuration
- Required variables (`TOKEN`, `CLIENT_ID`, `GUILD_ID`, `DATABASE_URL`, `JWT_SECRET`,
  `OLLAMA_AI_KEY`) are checked by `assertRequiredEnv()` at boot; the bot refuses to start without them.
- Read numeric variables with `envInt(name, fallback, min, max)`: an invalid value
  fails the boot instead of turning into `NaN` deep inside a query.
- Discord channel/user IDs come from `DISCORD_IDS` (`utils/config.ts`), never a string
  literal: add a field there with `envSnowflake("MY_CHANNEL_ID", "<production id>")` and a
  row in the ID table above. `__tests__/config.test.ts` pins the production defaults.
- Read a required variable with `requiredEnv("JWT_SECRET")` to get a definite `string`
  (strict mode won't accept `process.env.X` where a string is needed).

### Limits
Put an explicit bound on anything that can grow: timeouts on every outbound call,
caps on loops over external input (e.g. `MAX_TOOL_CALLS_PER_ROUND`, one in-flight AI
answer per member), and name the limit as a constant with its unit (`_MS`, `_MINUTES`).

### Embeds
Start every embed from `baseEmbed(color, footer)` in `utils/embedTheme.ts` and pick the
colour by meaning (`info` = planning, `success` = it's on, …), never a hex literal. Put
member-written text through `safeText()` (escapes markdown, caps the length) and lists of
mentions or lines through `mentions()` / `joinCapped()`, so Discord's limits can't be hit.
The game server status messages are found again by their footer; keep it starting with the
server identifier.

### Interaction Replies
Always reply to interactions — Discord requires a response within 3 seconds:
```typescript
await interaction.deferReply({ ephemeral: true }); // for long operations
// ... do work ...
await interaction.editReply({ content: '...' });
```

### Adding a New Slash Command
1. Create `interactionHandlers/commands/my-command.ts`
2. Export a default object implementing `IHandler` with `data` built using `SlashCommandBuilder`
3. Restart the bot: on start, `events/clientReady.ts` calls `registerCommands()` (`utils/commandRegistration.ts`), which bulk-overwrites Discord's commands with the handler files' `data`. `npm run deploy` does the same by hand.

### Adding a New Button Handler
1. Create `interactionHandlers/buttons/my-button.ts`
2. Export a default object implementing `IHandler` where `name` matches the button's `customId`
3. No deploy step needed — buttons are matched by `customId` at runtime

Handler names must be unique per directory: a duplicate or missing `name` stops the
bot at boot (it used to silently replace the earlier handler). Errors thrown by any
handler are reported and answered with an ephemeral error message by `interactionCreate.ts`.

---

## Key Files Reference

| File | Purpose |
|---|---|
| `index.ts` | Bot startup, Bugsnag init, loads FpgClient |
| `deploy-commands.ts` | Manual run of `registerCommands()` (`utils/commandRegistration.ts`), which the bot also runs on every start |
| `components/FpgClient.ts` | Core client: loads all handlers, holds all collections |
| `components/OllamaAI.ts` | Ollama AI wrapper: ask loop, retries, tool dispatch |
| `components/ai/toolRegistry.ts` | Every AI tool's handler, checked against the definitions at load |
| `events/interactionCreate.ts` | Routes all interactions to the correct handler |
| `events/clientReady.ts` | Post-login setup: channels, invites, event cache |
| `modules/RaidModule.ts` | All raid database operations |
| `modules/RaidScheduler.ts` | Scheduling lifecycle (polls → scheduling → confirmation); `expireStaleRaids()` closes raids idle for `RAID_EXPIRY_DAYS` (runs every 15 min from `statistics.ts`). Anything that changes a raid's attendees or votes must call `RaidModule.touchRaid()` |
| `modules/RaidInvites.ts` | Personal invites (`RaidInvites` table, one per raid and member), shared by `/raid-invite`, the `raidInvitePick_<id>` button and the Activity. `MAX_INVITES_PER_SEND` / `MAX_INVITES_PER_DAY` bound them. Members join only through `RaidModule.joinRaid()` (invited ones also while Scheduling) and leave only through `RaidModule.leaveRaid()`, which removes their votes too |
| `modules/RaidEmbeds.ts` | All raid-related Discord embeds |
| `modules/GoogleCalendar.ts` | Keeps confirmed raids in the Google Calendar (service-account JWT via `jsonwebtoken` + axios, no googleapis dependency). Event ID `fpgraid<raidId>`: `addRaid` inserts or (409) updates, `removeRaid` deletes (404/410 = already gone). Anything that moves a raid out of Status 3 or deletes it must call `RaidScheduler.removeFromGoogleCalendar()`; admin edits call `RaidScheduler.syncGoogleCalendar()`. Calendar calls are fire-and-forget and never block the Discord flow |
| `modules/statistics.ts` | 15-minute tick: voice and presence samples, daily login achievements, event announcements, raid upkeep. Keeps `guild.members.cache` complete, so read members from there: the full member download only runs on the first tick, every 24 h, and after a new gateway session or guild outage |
| `modules/StatsRetention.ts` | Daily 04:40 job (started from `statistics.ts`): rolls finished days of `VoiceConnected` into `VoiceDailyActivity`, then deletes raw `Presence`/`VoiceConnected` rows older than `STATS_RETENTION_DAYS` in 10k-row batches (≤100 batches per table per run). Raw voice rows are only deleted once their day is rolled up |
| `modules/VoiceActivity.ts` | Voice history readers (last seen, hours per day, year overview) over rollup + not-yet-rolled raw rows. Read voice history through these, not `VoiceConnected` directly, unless you only need the last `STATS_RETENTION_DAYS` |
| `modules/AchievementsModule.ts` | Achievement logic + canvas profile image generation |
| `modules/WebApi.ts` | Express app, Passport OAuth, JWT auth middleware |
| `modules/PelicanStatusMonitor.ts` | Pelican panel game server status + Discord embeds. Last backups are cached for 10 minutes per server (`BACKUP_CACHE_TTL_MS`) |
| `modules/SparkReminder.ts` | Saturday 21:00 Europe/Brussels DM reminder to `ADMIN_IDS` |
| `modules/RaidReminders.ts` | Every minute: DMs attendees 1 day and `RAID_REMINDER_MINUTES` before a raid (`utils/raidReminderTiers.ts`), each claimed via its own flag on `Raids`; DM failures are pinged in LFG |
| `modules/RaidVoteReminders.ts` | "Remind to vote" on the raid board: sends the voting DM (LFG ping when DMs are closed) to attendees without a vote on an upcoming time, at most once per 24 h each (`RaidAttendees.VoteReminderAt`, claimed before sending) |
| `modules/TimezonePrompt.ts` | Timezone picker shown once after a first sign-up/vote (`Members.TimezonePromptedAt`) and before "Suggest Custom Time" when no timezone is set; handled by `selects/timezonePick.ts`. Zone names must be in `Intl.supportedValuesOf("timeZone")` (Node uses legacy names like `Europe/Kiev`) |
| `modules/Music/MusicPlayer.ts` | Per-guild music player (queue, playback, now-playing message, auto-leave) |
| `modules/ApiFunctions/` | Route handlers organized by domain |
| `modules/ApiFunctions/ActivityEndPoints.ts` | Discord Activity OAuth code exchange + static hosting of `activity/dist` |
| `activity/` | Discord Activity SPA — separate Vite build, excluded from the bot's `tsc` |
| `utils/logger.ts` | All logging — use this everywhere |
| `prisma/schema.prisma` | Source of truth for all database models |

---

## Database Models (Prisma)

Key models and their purpose:

| Model | Purpose |
|---|---|
| `Members` | Discord member profiles |
| `Points` | Current point balances |
| `PointHistory` | Log of point changes; only read, the bot never adds rows |
| `Achievements` | Achievement definitions |
| `Achievement_History` | Member achievement records |
| `Raids` | Raid events |
| `RaidAttendees` | Raid sign-ups |
| `RaidAvailability` | Time availability votes |
| `RaidInvites` | Personal raid invites and their answer (no foreign keys in the database; delete them with the raid) |
| `RaidSchedulingOption` | Time options for scheduling polls |
| `Reward` / `RewardItem` | Shop rewards and redemptions |
| `Channel` | Tracked Discord channels |
| `Presence` | Game activity samples every 15 min (read by the year review; pruned after `STATS_RETENTION_DAYS`) |
| `VoiceConnected` | Voice channel samples every 15 min (pruned after `STATS_RETENTION_DAYS`) |
| `VoiceDailyActivity` | `VoiceConnected` rolled up per member per day; kept forever |
| `Login_History` | Web login audit trail |
| `AiConversation` | Kraken AI chat history + pending Confirm-button actions, keyed by bot message ID (pruned after 24h) |

---

## CI/CD

- **CodeQL** runs automatically on push/PR to `master` (`.github/workflows/codeql.yml`)
- **No CI test workflow, by choice** — run `npm test` locally before pushing. Don't add one.
- **A push to `master` deploys the live bot** (CapRover builds `captain-definition` and
  restarts with `npm start`, which applies pending migrations). Work on a branch and only
  merge to `master` what is ready for production.

---

## Common Pitfalls

1. **Command changes appear on restart, not on save** — commands are registered when the bot starts (unless `REGISTER_COMMANDS_ON_START=false`, then `npm run deploy` is needed). A local bot run with the production `TOKEN` overwrites production's commands with the local branch's, so set `REGISTER_COMMANDS_ON_START=false` there. Global command changes can take a moment to show in Discord clients.
2. **Editing `schema.prisma` without `npx prisma generate`** — the Prisma client won't reflect changes.
3. **Not deferring long interactions** — Discord times out after 3 seconds; always `deferReply` before async DB work.
4. **Using `console.log` instead of `logger`** — errors won't reach Bugsnag in production.
5. **Handler `name` mismatches** — the `name` in a handler must exactly match the Discord command name or button `customId`.
6. **Forgetting the Activity is a separate build** — `activity/` has its own
   `package.json` and is excluded from the bot's `tsconfig.json`. `npm run build`
   at the root does not build it; `captain-definition` builds it separately.
7. **Editing API endpoints without updating `API_DOCS.md`** — whenever you add, remove, or change a field or behaviour in any endpoint under `modules/ApiFunctions/`, update the corresponding section in `API_DOCS.md` to keep the docs in sync.
8. **Registering an API route outside `registerApiEndPoints()`** (`ApiFunctions/Routes.ts`) — `__tests__/adminRoutes.test.ts` only sees routes registered there, so an admin route added elsewhere escapes its check.
