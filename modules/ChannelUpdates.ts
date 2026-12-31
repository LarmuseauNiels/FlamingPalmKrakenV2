import { MessageCreateOptions } from "discord.js";
import { RaidModule } from "./RaidModule";
import { createLogger } from "../utils/logger";

const log = createLogger("ChannelUpdates");

export abstract class ChannelUpdates {
  static async MessageWithProfile(message: string, userId: string) {
    let attachment = await global.client.achievementsModule.GetProfile(userId);
    global.client.updateChannel
      .send({
        content: message,
        files: [attachment],
      })
      .catch((error) => log.error("Failed to send profile update message:", error));
  }

  static async MessageWithRaid(message: string) {
    let embed = await RaidModule.getRaidMessage();
    global.client.updateChannel
      .send({
        content: message,
        embeds: embed.embeds,
        components: embed.components,
        // The message can hold a member-written raid title: no @everyone or roles.
        allowedMentions: { parse: ["users"] },
      } as MessageCreateOptions)
      .catch((error) => log.error("Failed to send raid update message:", error));
  }
}
