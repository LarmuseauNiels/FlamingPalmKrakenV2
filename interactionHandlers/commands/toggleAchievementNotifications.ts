import { SlashCommandBuilder, CommandInteraction } from "discord.js";
import { IHandler } from "../../interfaces/IHandler";

export default class ToggleAchievementNotificationsHandler implements IHandler {
  name = "toggle-achievement-notifications";
  data = new SlashCommandBuilder()
    .setName("toggle-achievement-notifications")
    .setDescription(
      "toggle if you receive notifications for achievements"
    ) as SlashCommandBuilder;

  async execute(interaction: CommandInteraction) {
    const member = await global.client.prisma.members.findUnique({
      where: { ID: interaction.user.id },
      select: { AchievementNotifications: true },
    });

    if (!member) {
      await interaction.reply({
        content: "You don't have a profile yet — it's created within 15 minutes of joining.",
        ephemeral: true,
      });
      return;
    }
    const isEnabling = !member.AchievementNotifications;

    await global.client.prisma.members.update({
      where: { ID: interaction.user.id },
      data: { AchievementNotifications: isEnabling },
    });

    await interaction.reply({
      content: `You have ${
        isEnabling ? "enabled" : "disabled"
      } achievement notifications`,
      ephemeral: true,
    });
  }
}
