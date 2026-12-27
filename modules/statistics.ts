import { ActivityType, Collection, Events, Guild, GuildMember, Status, TextChannel } from "discord.js";
import { RAID_EVENT_DESCRIPTION, RaidScheduler } from "./RaidScheduler";
import { FpgClient } from "../components/FpgClient";
import { createLogger } from "../utils/logger";
import { scheduleJob } from "../utils/scheduleJob";
import { DISCORD_IDS } from "../utils/config";
import { baseEmbed, safeText, userAuthor, whenText } from "../utils/embedTheme";
import { startStatsRetention } from "./StatsRetention";

const log = createLogger("Statistics");

// Event text → role to tag, for events whose name doesn't contain the role
// name itself. Checked before the generic "role name appears in the event"
// match. /create-spark names events "Spark: <game>" (older ones
// "Saturday Spark: <game>"), but the role is called "Sparks".
const EVENT_ROLE_ALIASES: { text: string; roleName: string }[] = [
  { text: "Spark:", roleName: "Sparks" },
];

interface VoiceConnected {
  ID: string;
  ChannelID: string;
  ChannelName: string;
  deaf: boolean | null;
  mute: boolean | null;
  streaming: boolean | null;
}

interface PresenceData {
  userID: string;
  applicationID: string | null;
  name: string;
  details: string | null;
  url: string | null;
  state: string | null;
  type: string;
  status: string;
}

/** The job runs every 15 minutes; the announcement window below depends on it. */
const STATISTICS_CRON = "30 0,15,30,45 * * * *";
const STATISTICS_INTERVAL_MINUTES = 15;

/**
 * Events are announced "starting in 30 min" when a tick sees them in
 * (30 - 7.5, 30 + 7.5] minutes. The window is exactly one interval wide and
 * half-open, so every event is announced by exactly one tick. (It used to be
 * 25–35 minutes: narrower than the interval, so events starting 8–12 minutes
 * past a quarter hour fell between two ticks and were never announced.)
 */
const ANNOUNCE_LEAD_MINUTES = 30;
const ANNOUNCE_WINDOW_MIN_MINUTES = ANNOUNCE_LEAD_MINUTES - STATISTICS_INTERVAL_MINUTES / 2;
const ANNOUNCE_WINDOW_MAX_MINUTES = ANNOUNCE_LEAD_MINUTES + STATISTICS_INTERVAL_MINUTES / 2;

/** Voice channel excluded from voice tracking (AFK channel). */
const UNTRACKED_VOICE_CHANNEL_ID = DISCORD_IDS.afkVoiceChannel;
const ANNOUNCEMENTS_CHANNEL_ID = DISCORD_IDS.announcementsChannel;

/** Safety net: the full member list is downloaded again after this long even if nothing went wrong. */
const FULL_MEMBER_FETCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface MemberCacheState {
  /** When the last complete download started; null when there was none, or the last attempt failed. */
  lastFullFetchAt: number | null;
  /** discord.js may have emptied or missed updates to the member cache since that download started. */
  cacheReset: boolean;
}

module.exports = async function (client: FpgClient) {
  log.info("Loading statistics module");
  const memberCache: MemberCacheState = { lastFullFetchAt: null, cacheReset: false };
  watchMemberCacheResets(client, memberCache);
  const knownMemberIds = new Set<string>();
  try {
    const members = await client.prisma.members.findMany({ select: { ID: true } });
    for (const member of members) knownMemberIds.add(member.ID);
  } catch (error) {
    log.error("Failed to load known member ids:", error);
  }

  scheduleJob("Statistics", STATISTICS_CRON, () => runStatistics(client, knownMemberIds, memberCache));
  // Rolls up and prunes the raw rows this module writes every 15 minutes.
  startStatsRetention(client.prisma);
};

/**
 * One statistics tick. Every step is independent and isolated, so a failing
 * Discord call (say, invites) never stops stats, announcements or raid upkeep.
 */
async function runStatistics(
  client: FpgClient,
  knownMemberIds: Set<string>,
  memberCache: MemberCacheState
): Promise<void> {
  log.info("Running statistics tracking");
  const guild = await runStep("fetch guild", () => client.guilds.fetch(process.env.GUILD_ID!));

  if (guild && !isLive(guild)) {
    log.warn("Not connected to the server's gateway, skipping member, voice and presence tracking this tick");
  } else if (guild) {
    const members = await runStep("load guild members", () => loadMembers(guild, memberCache, Date.now()));
    // Again: the connection can drop during a download, which then falls back to the cache.
    if (members && isLive(guild)) {
      await runStep("register new members", () => registerNewMembers(client, members, knownMemberIds));
      await runStep("track voice", () => trackVoice(client, members));
      await runStep("track presence", () => trackPresence(client, members));
      await runStep("check achievements", () => client.achievementsModule.checkAchievements(members));
    }
  }
  if (guild) {
    await runStep("announce events", () => announceUpcomingEvents(client, guild));
    await runStep("refresh invites", async () => {
      client.invites.set(guild.id, await guild.invites.fetch());
    });
  }

  await runStep("expire stale raids", () => RaidScheduler.expireStaleRaids());
  await runStep("check raid schedules", () => RaidScheduler.checkSchedules());
}

async function runStep<T>(name: string, step: () => Promise<T>): Promise<T | null> {
  try {
    return await step();
  } catch (error) {
    log.error(`Statistics step "${name}" failed:`, error);
    return null;
  }
}

/**
 * Whether the guild's cached members and voice states are being kept current.
 * During a disconnect or a Discord outage they are frozen, and counting them
 * would record voice time and daily logins that never happened. The shard's
 * status, not client.isReady(): that stays true after the first login.
 */
function isLive(guild: Guild): boolean {
  return guild.available && guild.shard?.status === Status.Ready;
}
module.exports.isLive = isLive;

/**
 * Notes when the member cache can no longer be trusted to be complete:
 *
 * - `shardReady` follows the gateway's READY, so a new session: events sent
 *   while disconnected are lost. A resumed session replays them and only emits
 *   `shardResume`, which needs no download.
 * - `guildAvailable` follows a GUILD_CREATE for a known guild, after a new
 *   session or a Discord outage within the same one. discord.js then clears the
 *   guild's member cache and refills it with only the members Discord included.
 */
function watchMemberCacheResets(client: FpgClient, memberCache: MemberCacheState): void {
  const markReset = () => {
    memberCache.cacheReset = true;
  };
  client.on(Events.ShardReady, markReset);
  client.on(Events.GuildAvailable, markReset);
}
module.exports.watchMemberCacheResets = watchMemberCacheResets;

/** Whether this tick should download the full member list instead of using the cache. */
function needsFullMemberFetch(state: MemberCacheState, now: number): boolean {
  return (
    state.lastFullFetchAt === null || state.cacheReset || now - state.lastFullFetchAt >= FULL_MEMBER_FETCH_INTERVAL_MS
  );
}
module.exports.needsFullMemberFetch = needsFullMemberFetch;

/**
 * The server's members, from discord.js's cache. One full download fills the
 * cache and the GuildMembers events keep it current, so the download is only
 * repeated when needed. RaidInvites relies on this keeping the cache complete.
 * After a failed download the next tick tries again and this one uses what is
 * cached; it throws only when nothing is.
 */
async function loadMembers(
  guild: Guild,
  state: MemberCacheState,
  now: number
): Promise<Collection<string, GuildMember>> {
  if (needsFullMemberFetch(state, now)) {
    // Cleared before the download, so a reset during it still causes another one.
    state.cacheReset = false;
    try {
      await guild.members.fetch();
      state.lastFullFetchAt = now;
    } catch (error) {
      state.lastFullFetchAt = null;
      if (guild.members.cache.size === 0) throw error;
      log.error(`Full member download failed, using the ${guild.members.cache.size} cached members:`, error);
    }
  }
  return guild.members.cache;
}
module.exports.loadMembers = loadMembers;

/** Creates a Members row for anyone not seen before. Sequential, to keep DB load flat. */
async function registerNewMembers(
  client: FpgClient,
  members: Collection<string, GuildMember>,
  knownMemberIds: Set<string>
): Promise<void> {
  for (const member of members.values()) {
    if (knownMemberIds.has(member.user.id)) continue;
    try {
      await client.prisma.members.upsert({
        where: { ID: member.user.id },
        select: { ID: true },
        update: { DisplayName: member.user.username, avatar: member.user.avatar },
        create: { ID: member.user.id, DisplayName: member.user.username, avatar: member.user.avatar },
      });
      knownMemberIds.add(member.user.id);
    } catch (error) {
      log.error(`Failed to upsert member ${member.user.id}:`, error);
    }
  }
}

async function trackVoice(client: FpgClient, members: Collection<string, GuildMember>): Promise<void> {
  const data: VoiceConnected[] = members
    .filter((m) => m.voice.channel != null && m.voice.channelId !== UNTRACKED_VOICE_CHANNEL_ID)
    .map((m) => ({
      ID: m.id,
      ChannelID: m.voice.channelId!,
      ChannelName: cleanString(m.voice.channel!.name),
      deaf: m.voice.deaf,
      mute: m.voice.mute,
      streaming: m.voice.streaming,
    }));
  const result = await client.prisma.voiceConnected.createMany({ data });
  log.info(`Tracked ${result.count} members in voice channels`);
}

/** One Presence row per activity (game, Spotify, stream…) of every member; custom statuses and bots don't count. */
async function trackPresence(client: FpgClient, members: Collection<string, GuildMember>): Promise<void> {
  const data: PresenceData[] = [...members.values()]
    .filter((m) => !m.user.bot && m.presence && m.presence.status !== "offline")
    .flatMap((m) =>
      m.presence!.activities
        .filter((a) => a.type !== ActivityType.Custom)
        .map((a) => ({
          userID: m.id,
          applicationID: a.applicationId,
          name: cleanString(a.name),
          details: cleanString(a.details),
          url: cleanString(a.url),
          state: cleanString(a.state),
          type: a.type.toString(),
          status: m.presence!.status,
        }))
    );
  if (data.length === 0) return;
  const result = await client.prisma.presence.createMany({ data });
  log.debug(`Tracked ${result.count} presence records`);
}
module.exports.trackPresence = trackPresence;

/** Refreshes the event cache for the website and announces events starting in ~30 min, except raids: their attendees get a DM. */
async function announceUpcomingEvents(client: FpgClient, guild: Guild): Promise<void> {
  const events = await guild.scheduledEvents.fetch();
  client.events = events;

  const now = Date.now();
  const dueEvents = [...events.values()].filter(
    (event) =>
      !event.description?.startsWith(RAID_EVENT_DESCRIPTION) &&
      event.scheduledStartTimestamp !== null && isDueForAnnouncement((event.scheduledStartTimestamp - now) / 60_000)
  );
  if (dueEvents.length === 0) return;

  const roles = await guild.roles.fetch();
  const announcements = (await client.channels.fetch(ANNOUNCEMENTS_CHANNEL_ID)) as TextChannel;
  for (const event of dueEvents) {
    const embed = baseEmbed("info", "FlamingPalm Events")
      .setTitle(`Starting in ${ANNOUNCE_LEAD_MINUTES} min: ${safeText(event.name, 200)}`)
      .setURL(event.url)
      // Events created by an integration have no creator.
      .setAuthor(event.creator ? userAuthor(event.creator) : null)
      .setDescription(event.description || null)
      .addFields({ name: "When", value: whenText(event.scheduledStartAt) })
      .setImage(event.coverImageURL({ size: 512 }));

    const eventText = event.name + (event.description ?? "");
    const alias = EVENT_ROLE_ALIASES.find((a) => eventText.includes(a.text));
    const role =
      (alias && roles.find((r) => r.name === alias.roleName)) || roles.find((r) => eventText.includes(r.name));

    try {
      await announcements.send(role ? { content: `<@&${role.id}>`, embeds: [embed] } : { embeds: [embed] });
    } catch (error) {
      log.error(`Failed to announce event ${event.id}:`, error);
    }
  }
}

/** Whether a tick that sees an event `minutesToGo` minutes out should announce it. */
function isDueForAnnouncement(minutesToGo: number): boolean {
  return minutesToGo > ANNOUNCE_WINDOW_MIN_MINUTES && minutesToGo <= ANNOUNCE_WINDOW_MAX_MINUTES;
}
module.exports.isDueForAnnouncement = isDueForAnnouncement;
module.exports.STATISTICS_INTERVAL_MINUTES = STATISTICS_INTERVAL_MINUTES;

function cleanString(input: string | null | undefined): string {
  if (input === null || input === undefined) return "";
  let output = "";
  input = input.toString();
  for (let i = 0; i < input.length; i++) {
    if (input.charCodeAt(i) <= 127) {
      output += input.charAt(i);
    }
  }
  return output;
}
