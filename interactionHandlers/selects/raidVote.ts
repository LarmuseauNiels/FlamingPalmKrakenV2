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

  return global.client.prisma.$transaction(async (tx) => {
    // Locking the sign-up row makes overlapping submissions by one member take
    // turns, so the result is one whole selection and never a mix of two. It
    // also stops the member leaving the raid halfway through.
    const attending = await tx.$queryRaw<unknown[]>`
      SELECT MemberId FROM RaidAttendees WHERE RaidId = ${raidId} AND MemberId = ${memberId} FOR UPDATE`;
    if (attending.length === 0) return "notAttending";
    if (selectedOptionIds.length > 0 && validOptionIds.length === 0) return "staleOptions";

    await tx.raidAvailability.deleteMany({
      where: { MemberId: memberId, SchedulingOptionId: { in: optionIds } },
    });
    if (validOptionIds.length > 0) {
      await tx.raidAvailability.createMany({
        data: validOptionIds.map((optionId) => ({ MemberId: memberId, SchedulingOptionId: optionId })),
        // The raid board can add the same vote without taking the lock above.
        skipDuplicates: true,
      });
    }
    return "saved";
  });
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
    await interaction.editReply({ content: VOTE_REPLIES[result] });
    if (result !== "saved") return;

    // The vote is saved and confirmed, so a failure here is ours to log, not
    // the member's to retry. RaidScheduler.checkSchedules also re-checks later.
    try {
      await RaidScheduler.recheckRaid(raidId);
    } catch (error) {
      log.error(`Failed to re-check raid ${raidId} after a vote:`, error);
    }
    await offerTimezoneOnce(interaction);
  }
}
