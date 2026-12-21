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
- **Music Player** — `/play` songs from YouTube, SoundCloud, Bandcamp and more in voice channels, with a queue and button controls — or just ask Kraken AI ("play some lofi", "skip this", "turn it down"). `/music follow` makes the bot play along with what you're listening to on Spotify (needs Spotify shown as your Discord status)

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

   Copy `.env.example` to `.env` and fill in the required values:

   ```bash
   cp .env.example .env
   ```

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
   | `RAID_REMINDER_MINUTES` | Minutes before a raid that attendees get a reminder DM (optional, default 30) |
   | `RAID_VOICE_CHANNEL_ID` | Voice channel linked in raid reminders (optional, defaults to LFG) |
   | `STATS_RETENTION_DAYS` | Days raw presence/voice samples are kept; older voice history stays as daily totals (optional, default 400) |
| `YTDLP_PATH` / `FFMPEG_PATH` | Music player binaries (optional, default `yt-dlp` / `ffmpeg` on `PATH`) |
| `CAPROVER_GIT_COMMIT_SHA` | Version tracking (optional) |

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
│   ├── commands/             # 23 slash command handlers
│   ├── buttons/              # 5 button interaction handlers
│   ├── selects/              # 1 select menu handler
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
│   ├── NotificationLevels.ts # User notification preferences
│   ├── statistics.ts         # Cron-based stat collection
│   ├── profile.js            # Profile image generation (legacy JS)
│   └── ApiFunctions/         # Route handlers by domain
├── islander/
│   └── ChannelUpdates.ts     # Island game mechanics module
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

The project deploys via **CapRover** using the `captain-definition` file. The Docker image uses `node:24-alpine`, installs Manrope fonts, generates the Prisma client, compiles TypeScript, and exposes port 80 for the web API.

## CI/CD

- **CodeQL** security scanning runs automatically on push and pull requests to `master`
- Deployment is manual via CapRover git push
