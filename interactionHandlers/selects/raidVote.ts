import { StringSelectMenuInteraction } from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { RaidScheduler } from "../../modules/RaidScheduler";
import { RaidModule } from "../../modules/RaidModule";
import { createLogger } from "../../utils/logger";
import { offerTimezoneOnce } from "../../modules/TimezonePrompt";

const log = createLogger("RaidVoteHandler");

export default class RaidVoteHandler implements IHandler {
  name = "raidVote";

  async execute(interaction: StringSelectMenuInteraction) {
    if (!interaction.isStringSelectMenu()) return;

    const customId = interaction.customId;
    const raidId = parseInt(customId.split("_")[1]);

    if (isNaN(raidId)) {
      await interaction.reply({ content: "Invalid raid ID.", ephemeral: true });
      return;
    }

    const selectedOptionIds = interaction.values.map((v) => parseInt(v));

    try {
      // An old DM still has its menu after someone leaves the raid.
      const attending = await global.client.prisma.raidAttendees.count({
        where: { RaidId: raidId, MemberId: interaction.user.id },
      });
      if (attending === 0) {
        await interaction.reply({ content: "You're not signed up for this raid anymore.", ephemeral: true });
        return;
      }

      // 1. Get all options for this raid to clear only this raid's availability for the user
      const raidOptions = await global.client.prisma.raidSchedulingOption.findMany({
        where: { RaidId: raidId },
        select: { ID: true },
      });
      const optionIds = raidOptions.map((o) => o.ID);

      await global.client.prisma.raidAvailability.deleteMany({
        where: {
          MemberId: interaction.user.id,
          SchedulingOptionId: { in: optionIds },
        },
      });

      // 2. Add new availability
      if (selectedOptionIds.length > 0) {
        await global.client.prisma.raidAvailability.createMany({
          data: selectedOptionIds.map((optionId) => ({
            MemberId: interaction.user.id,
            SchedulingOptionId: optionId,
          })),
        });
      }
      await RaidModule.touchRaid(raidId);

      await interaction.reply({
        content:
          "Your availability has been updated! The bot will notify everyone once a consensus is reached.",
        ephemeral: true,
      });

      // 3. Trigger a re-check of consensus
      await RaidScheduler.recheckRaid(raidId);
      await offerTimezoneOnce(interaction);
    } catch (error) {
      log.error("Error handling raid vote:", error);
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({
          content: "An error occurred while saving your vote.",
          ephemeral: true,
        });
      } else {
        await interaction.reply({
          content: "An error occurred while saving your vote.",
          ephemeral: true,
        });
      }
    }
  }
}
