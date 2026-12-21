import {
  ActivityOptions,
  ActivityType,
  Collection,
  Guild,
  GuildScheduledEvent,
  TextChannel,
} from "discord.js";
import { FpgClient } from "../components/FpgClient";
import { IEvent } from "../interfaces/IEvent";
import { createLogger } from "../utils/logger";
import { DISCORD_IDS } from "../utils/config";
import { registerCommands } from "../utils/commandRegistration";

const log = createLogger("ClientReady");

export default class ready implements IEvent {
  name = "clientReady";
  once = true;
  execute(client: FpgClient) {
    // Set up the client's log channel and update channel
    client.logChannel = client.channels.cache.get(DISCORD_IDS.logChannel) as TextChannel;
    client.updateChannel = client.channels.cache.get(DISCORD_IDS.updateChannel) as TextChannel;
    client.lfg = client.channels.cache.get(DISCORD_IDS.lfgChannel) as TextChannel;

    client.log(
      `Ready! Logged in as ${
        client.user!.tag
      }, version ${(process.env.CAPROVER_GIT_COMMIT_SHA ?? "unknown").slice(0, 7)}`
    );
    // Keeps Discord's slash commands in step with the code, so a deploy that
    // adds or changes a command needs no separate `npm run deploy`.
    if (process.env.REGISTER_COMMANDS_ON_START !== "false") {
      registerCommands().catch((error) => log.error("Failed to register commands:", error));
    } else {
      log.info("REGISTER_COMMANDS_ON_START=false: not registering commands; run `npm run deploy` after command changes.");
    }
    // Some of these are async (initial fetches before scheduling); a failed
    // start must be logged, not left as an unhandled rejection.
    for (const moduleName of ["statistics", "VintageStoryStatus", "PelicanStatusMonitor", "SparkReminder", "RaidReminders"]) {
      Promise.resolve()
        .then(() => require(`../modules/${moduleName}.js`)(client))
        .catch((error) => log.error(`Failed to start module ${moduleName}:`, error));
    }
    // Collection is an enhanced Map which we are going to save our invites to.
    const guildInvites: Collection<string, any> = new Collection();
    client.invites = guildInvites;

    client.requireUser().setActivity("flamingpalm.com", {
      type: ActivityType.Watching,
    } as ActivityOptions);

    // Next, we are going to fetch invites for every guild and add them to our map.
    for (const guild of client.guilds.cache.values()) {
      guild.invites
        .fetch()
        .then((invites) => client.invites.set(guild.id, invites))
        .catch((error) => log.error("Failed to fetch guild invites:", error));
    }
    client.guilds
      .fetch(process.env.GUILD_ID!)
      .then((guild: Guild) => {
        guild.scheduledEvents
          .fetch()
          .then((events: Collection<string, GuildScheduledEvent>) => {
            client.events = events;
          })
          .catch((error) =>
            log.error("Failed to fetch guild scheduled events:", error)
          );
      })
      .catch((error) => log.error("Failed to fetch guild:", error));
  }
}
