import { ButtonInteraction } from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { RaidModule } from "../../modules/RaidModule";
import { RaidScheduler } from "../../modules/RaidScheduler";
import { offerTimezoneOnce } from "../../modules/TimezonePrompt";
import { createLogger } from "../../utils/logger";

const log = createLogger("RaidVoteYesHandler");

/**
 * "Yes" on a new-time notice (raidVoteYes_<raid>_<option>): votes for that one
 * time and leaves the member's other votes alone.
 */
export default class RaidVoteYesHandler implements IHandler {
  name = "raidVoteYes";

  async execute(interaction: ButtonInteraction) {
    // Acknowledge first: the database work can outlast Discord's 3 seconds.
    await interaction.deferReply({ ephemeral: true });

    const [raidId, optionId] = interaction.customId.split("_").slice(1).map(Number);
    const raid = raidId ? await RaidScheduler.getRaid(raidId) : null;
    if (raid == null) {
      await interaction.editReply({ content: "This raid isn't picking a time anymore." });
      return;
    }
    const time = raid.RaidSchedulingOption.find((o) => o.ID === optionId)?.Timestamp;
    if (!time || time.getTime() <= Date.now()) {
      await interaction.editReply({ content: "That time isn't up for voting anymore." });
      return;
    }
    if (!(await RaidScheduler.changeVotes(raidId, interaction.user.id, { add: [optionId] }))) {
      await interaction.editReply({ content: "You're not signed up for this raid anymore." });
      return;
    }

    await RaidModule.touchRaid(raidId);
    try {
      await interaction.editReply({
        content: `You're in for <t:${Math.floor(time.getTime() / 1000)}:F>! Changed your mind? Use **Show all times** to update your votes.`,
      });
    } finally {
      // Also when the reply failed: this may be the vote that settles the time.
      // The vote is saved by now, so a failure is ours to log, not theirs to retry.
      await RaidScheduler.recheckRaid(raidId).catch((error) =>
        log.error(`Failed to re-check raid ${raidId} after a vote:`, error)
      );
    }
    await offerTimezoneOnce(interaction);
  }
}
