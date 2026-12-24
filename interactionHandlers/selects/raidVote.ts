import { StringSelectMenuInteraction } from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { RaidScheduler } from "../../modules/RaidScheduler";
import { RaidModule } from "../../modules/RaidModule";
import { createLogger } from "../../utils/logger";
import { offerTimezoneOnce } from "../../modules/TimezonePrompt";

const log = createLogger("RaidVoteHandler");

type VoteResult = "saved" | "notAttending" | "staleOptions";

const VOTE_REPLIES: Record<VoteResult, string> = {
  saved: "Your availability has been updated! The bot will notify everyone once a consensus is reached.",
  // An old DM still has its menu after someone leaves the raid.
  notAttending: "You're not signed up for this raid anymore.",
  staleOptions: "Those times aren't up for voting anymore. Your earlier votes were kept.",
};

/** Replaces the member's votes for this raid with the selected options (none selected clears them). */
async function saveVote(raidId: number, memberId: string, selectedOptionIds: number[]): Promise<VoteResult> {
  const raidOptions = await global.client.prisma.raidSchedulingOption.findMany({
    where: { RaidId: raidId },
    select: { ID: true },
  });
  const optionIds = raidOptions.map((o) => o.ID);
  const validOptionIds = optionIds.filter((id) => selectedOptionIds.includes(id));

  const stale = selectedOptionIds.length > 0 && validOptionIds.length === 0;
  const attending = await RaidScheduler.changeVotes(
    raidId,
    memberId,
    stale ? {} : { remove: optionIds, add: validOptionIds }
  );
  if (!attending) return "notAttending";
  return stale ? "staleOptions" : "saved";
}

/**
 * The vote is saved by now, so a failure here is ours to log, not the member's
 * to retry. RaidScheduler.checkSchedules also re-checks later.
 */
async function recheckAfterVote(raidId: number) {
  try {
    await RaidScheduler.recheckRaid(raidId);
  } catch (error) {
    log.error(`Failed to re-check raid ${raidId} after a vote:`, error);
  }
}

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

    // Acknowledge first: the database work can outlast Discord's 3 seconds.
    await interaction.deferReply({ ephemeral: true });

    let result: VoteResult;
    try {
      result = await saveVote(raidId, interaction.user.id, interaction.values.map(Number));
    } catch (error) {
      log.error("Error handling raid vote:", error);
      await interaction.editReply({ content: "An error occurred while saving your vote." });
      return;
    }
    // Before replying, so a failed reply can't lose it. touchRaid never throws.
    if (result === "saved") await RaidModule.touchRaid(raidId);
    try {
      await interaction.editReply({ content: VOTE_REPLIES[result] });
    } finally {
      // Also when the reply failed: this may be the vote that settles the time.
      if (result === "saved") await recheckAfterVote(raidId);
    }
    if (result !== "saved") return;

    await offerTimezoneOnce(interaction);
  }
}
