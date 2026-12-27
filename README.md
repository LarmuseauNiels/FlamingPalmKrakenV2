# FlamingPalmKrakenV2

A Discord bot for the FlamingPalm gaming community, providing raid scheduling, achievement tracking, member profiles, a reward shop, an AI-powered assistant, and a companion web API.

## Features

- **Raid/Event Scheduling** — Create, manage, and automate raid events with attendance tracking and scheduling polls
- **Achievements & Points** — Track member achievements and point balances with a full audit trail
- **Member Profiles** — Custom profile image generation using canvas
- **Reward Shop** — Points-based reward redemption system
- **AI Assistant** — Ollama-powered community assistant (gemma4:cloud) with tool-calling
- **Web API** — Express server with Discord OAuth for a companion website
- **Game Server Status** — Vintage Story and Pelican-managed game server monitoring
- **Discord Activity** — in-Discord points storefront (see `docs/ACTIVITY_SETUP.md`)
- **Music Player** — `/play` songs from YouTube, SoundCloud, Bandcamp and more in voice channels, with a queue and button controls — or just ask Kraken AI ("play some lofi", "skip this", "turn it down"), or use the Music tab of the Discord Activity. `/music follow` makes the bot play along with what you're listening to on Spotify (needs Spotify shown as your Discord status)

## Stack

- **Runtime:** Node.js 24
- **Language:** TypeScript 7 (ES2020 target, strict)
- **Discord:** Discord.js 14
- **Database:** MySQL via Prisma ORM 6
- **Web:** Express + Passport (Discord OAuth) + JWT
- **AI:** Ollama (gemma4:cloud, OpenAI-compatible API)
- **Image Generation:** @napi-rs/canvas
- **Deployment:** CapRover (Docker, node:24-alpine)
- **Error Tracking:** Bugsnag

## Prerequisites

- Node.js 24 (what the Docker image runs; openai 7 needs at least Node 22)
- MySQL database
- `ffmpeg` and [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) on `PATH` for the music player (the Docker image installs both)

## Setup

1. **Clone the repository**

   ```bash
   git clone <repo-url>
   cd FlamingPalmKrakenV2
   ```

2. **Install dependencies**

   ```bash
   npm install
   ```

3. **Configure environment variables**

   Create a `.env` in the project root with the required values:

   | Variable | Purpose |
   |---|---|
   | `TOKEN` | Discord bot token |
   | `CLIENT_ID` | Discord application ID |
   | `GUILD_ID` | Discord server (guild) ID |
   | `DATABASE_URL` | MySQL connection string |
   | `OAUTHSECRET` | Discord OAuth client secret |
   | `CALLBACK_URL` | OAuth redirect URL |
   | `JWT_SECRET` | JWT signing secret |
   | `OLLAMA_AI_KEY` | Ollama cloud API key |
   | `OLLAMA_MODEL` | Ollama model name (optional, defaults to gemma4:cloud) |
   | `OLLAMA_BASE_URL` | Ollama OpenAI-compatible endpoint (optional, defaults to https://ollama.com/v1) |
   | `PELICAN_START_ROLE_ID` | Discord role ID allowed to start game servers through the AI assistant (optional) |
   | `PELICAN_MANAGE_ROLE_ID` | Discord role ID allowed to start, restart and stop game servers through the AI assistant (optional) |
   | `BUGSNAG_API_KEY` | Bugsnag error tracking key |
   | `LOG_LEVEL` | Logger verbosity: `DEBUG`, `INFO`, `WARN`, `ERROR` |
   | `DISABLE` | Set to skip startup (optional) |
   | `ACTIVITY_ENABLED` | `true` to enable the Discord Activity (store, raid board links in scheduling DMs) (optional) |
   | `RAID_REMINDER_MINUTES` | Minutes before a raid that attendees get the last reminder DM, after the ones 1 day and 2 hours ahead (optional, default 30) |
   | `RAID_VOICE_CHANNEL_ID` | Voice channel linked in raid reminders (optional, defaults to LFG) |
   | `STATS_RETENTION_DAYS` | Days raw presence/voice samples are kept; older voice history stays as daily totals (optional, default 400) |
   | `GOOGLE_CALENDAR_ID` | Google Calendar confirmed raids are added to (optional; off when unset) |
   | `GOOGLE_SERVICE_ACCOUNT_JSON` | Service account JSON key for that calendar, base64-encoded (optional; off when unset) |
   | `YTDLP_PATH` / `FFMPEG_PATH` | Music player binaries (optional, default `yt-dlp` / `ffmpeg` on `PATH`) |
   | `CAPROVER_GIT_COMMIT_SHA` | Version tracking (optional) |

   Discord channel and user IDs default to the FlamingPalm server's, so production
   needs none of these; set them to run the bot against a test server:

   | Variable | Purpose |
   |---|---|
   | `LOG_CHANNEL_ID` | Bot log channel (`client.log`) (optional, default `1126413976155205713`) |
   | `UPDATE_CHANNEL_ID` | Raid sign-up list and member updates (`client.updateChannel`) (optional, default `1194590523277725716`) |
   | `LFG_CHANNEL_ID` | Looking-for-group channel: raid scheduling/confirmation posts (`client.lfg`) (optional, default `1221531160568659968`) |
   | `ANNOUNCEMENTS_CHANNEL_ID` | "Starting in 30 min" event announcements (optional, default `1128266086119374848`) |
   | `PURCHASES_CHANNEL_ID` | Shop purchases posted for admins (optional, default `1128264366182125664`) |
   | `SPARK_FORUM_CHANNEL_ID` | Forum channel `/create-spark` posts in (optional, default `1128667504428994641`) |
   | `VINTAGE_STORY_CHANNEL_ID` | Channel renamed with the Vintage Story player count (optional, default `1423193044567462009`) |
   | `AFK_VOICE_CHANNEL_ID` | AFK voice channel, left out of voice statistics (optional, default `1128264365854961766`) |
   | `DAILY_LOGIN_VOICE_CHANNEL_ID` | Voice channel that earns the daily login achievement (optional, default `530537522921734178`) |
   | `ACHIEVEMENT_GRANTER_ID` | Member recorded as granter of automatic achievements (daily login, invites) (optional, default `178435947816419328`) |

4. **Run database migrations**

   ```bash
   npx prisma migrate dev
   npx prisma generate
   ```

5. **Slash commands** are registered with Discord each time the bot starts.
   To register without starting it (or with `REGISTER_COMMANDS_ON_START=false`), run:

   ```bash
   npm run deploy
   ```

6. **Start the bot**

   ```bash
   npm start
   ```

## Scripts

| Command | Description |
|---|---|
| `npm run build` | Compile TypeScript to `./bin/` |
| `npm start` | Run the compiled bot |
| `npm run deploy` | Build and register slash commands by hand (the bot also does this on start) |

## Project Structure

```
FlamingPalmKrakenV2/
├── index.ts                  # Bot entry point
├── deploy-commands.ts        # Manual command registration (the bot also registers on start)
├── prisma/
│   ├── schema.prisma         # MySQL schema
│   └── migrations/           # Prisma migration history
├── components/
│   ├── FpgClient.ts          # Extended Discord.js Client (core hub)
│   └── OllamaAI.ts           # Ollama AI wrapper with tool-calling
├── events/                   # Discord.js event handlers
├── interactionHandlers/
│   ├── commands/             # 21 slash command handlers
│   ├── buttons/              # 12 button interaction handlers
│   ├── selects/              # 4 select menu handlers
│   ├── contextmenus/         # 3 right-click context menu handlers
│   └── disabledCommands/     # Archived/disabled commands (not loaded)
├── modules/
│   ├── RaidModule.ts         # Raid CRUD and attendance
│   ├── RaidScheduler.ts      # Scheduling lifecycle
│   ├── RaidEmbeds.ts         # Discord embed builders
│   ├── AchievementsModule.ts # Achievement tracking and profile images
│   ├── WebApi.ts             # Express server and OAuth
│   ├── PelicanStatusMonitor.ts # Pelican panel game server monitoring
│   ├── VintageStoryStatus.ts # Vintage Story server monitoring
│   ├── ChannelUpdates.ts     # Update-channel helper (profile/raid messages)
│   ├── statistics.ts         # Cron-based stat collection
│   ├── profile.ts            # Profile card rendering, allowed badges and backgrounds
│   └── ApiFunctions/         # Route handlers by domain
├── utils/
│   └── logger.ts             # Colored logger with Bugsnag integration
├── assets/                   # Images and badge files
└── fonts/                    # TTF fonts used by @napi-rs/canvas
```

## Development

### Adding a Slash Command

1. Create `interactionHandlers/commands/my-command.ts`
2. Export a default object implementing `IHandler` with a `SlashCommandBuilder` in `data`
3. Restart the bot — it registers its commands with Discord on start

### Adding a Button Handler

1. Create `interactionHandlers/buttons/my-button.ts`
2. Export a default object implementing `IHandler` where `name` matches the button's `customId`
3. No deploy step needed — matched at runtime by `customId`

### Database Changes

After editing `prisma/schema.prisma`, always run:

```bash
npx prisma migrate dev
npx prisma generate
```

### Logging

Use the custom logger everywhere — do not use `console.log`:

```typescript
import logger from './utils/logger';

logger.info('Something happened');
logger.error('Something failed', error);
```

## Deployment

The project deploys via **CapRover** using the `captain-definition` file. The Docker image uses `node:24-alpine`, installs Manrope fonts, generates the Prisma client, compiles TypeScript, builds the Activity, and exposes port 80 for the web API. On start it applies pending database migrations.

## CI/CD

- **CodeQL** security scanning runs automatically on push and pull requests to `master`
- A push to `master` deploys the live bot automatically via CapRover
