import {
  ContextMenuCommandBuilder,
  ApplicationCommandType,
  PermissionFlagsBits,
  Interaction,
} from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { LIMITS, baseEmbed, clip, safeText } from "../../utils/embedTheme";
import { createLogger } from "../../utils/logger";

const log = createLogger("RemoveHandler");

export default class RemoveHandler implements IHandler {
  name = "remove";
  isGuild = true;
  data = new ContextMenuCommandBuilder()
    .setName("remove")
    .setType(ApplicationCommandType.Message)
    .setDefaultMemberPermissions(
      PermissionFlagsBits.Administrator
    ) as ContextMenuCommandBuilder;

  async execute(interaction: Interaction) {
    if (!interaction.isMessageContextMenuCommand()) return;

    const message = interaction.targetMessage;
    const { author, channel } = message;
    const { user: interactionUser } = interaction;
    // Embed field values must be 1–1024 characters, or discord.js throws and
    // the message was never removed: long messages and image-only posts.
    const content = message.content ? clip(message.content, LIMITS.fieldValue) : "(no text)";
    const channelName = "name" in channel && channel.name ? channel.name : "unknown channel";

    const removedMessageEmbed = baseEmbed("danger")
      .setTitle("🗑️ Message removed")
      .setDescription(`${safeText(author.username, 100)}'s message was removed by ${safeText(interactionUser.username, 100)}`)
      .addFields(
        { name: "Message", value: content, inline: false },
        { name: "Channel", value: channelName, inline: false }
      )
      .setTimestamp();

    const userMessageEmbed = baseEmbed("danger")
      .setTitle("🗑️ Your message was removed")
      .setDescription(`Your message was removed by ${safeText(interactionUser.username, 100)}.`)
      .addFields(
        { name: "Message", value: content, inline: false },
        { name: "Channel", value: channelName, inline: false }
      )
      .setTimestamp();

    await message.delete();
    await interaction.reply({ content: "Message removed", ephemeral: true });

    // Best effort: the removal already happened. Members with closed DMs
    // still get removed; the log channel may be unset during startup.
    global.client.logChannel
      ?.send({ embeds: [removedMessageEmbed] })
      .catch((err) => log.error("Failed to log removed message:", err));
    author
      .send({ embeds: [userMessageEmbed] })
      .catch((err) => log.warn(`Couldn't DM ${author.username} about the removed message:`, err?.message ?? err));
  }
}
