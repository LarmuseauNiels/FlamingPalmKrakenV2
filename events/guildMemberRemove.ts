import { GuildMember } from "discord.js";
import { FpgClient } from "../components/FpgClient";
import { IEvent } from "../interfaces/IEvent";
import { createLogger } from "../utils/logger";
import { baseEmbed, safeText, whenText } from "../utils/embedTheme";

const log = createLogger("GuildMemberRemove");

export default class guildMemberRemove implements IEvent {
  name = "guildMemberRemove";
  execute(GuildMember: GuildMember) {
    const embed = baseEmbed("neutral", `ID ${GuildMember.id}`)
      .setTitle(`${safeText(GuildMember.user.username, 200)} left`)
      .setThumbnail(GuildMember.user.displayAvatarURL())
      .setDescription(`<@${GuildMember.id}>`)
      .addFields(
        { name: "Joined", value: whenText(GuildMember.joinedAt), inline: false },
        { name: "Account created", value: whenText(GuildMember.user.createdAt), inline: false }
      )
      .setTimestamp();
    (global.client as FpgClient).logChannel
      .send({ embeds: [embed] })
      .catch((error) => log.error("Failed to send log message:", error));
  }
}
