import { ButtonInteraction, InteractionEditReplyOptions } from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { RaidEmbeds } from "../../modules/RaidEmbeds";
import { RaidInvites } from "../../modules/RaidInvites";
import { RaidModule } from "../../modules/RaidModule";
import { RaidScheduler } from "../../modules/RaidScheduler";
import { offerTimezoneOnce } from "../../modules/TimezonePrompt";

const text = (content: string): InteractionEditReplyOptions => ({ content, embeds: [], components: [] });

/**
 * Answers a raid invite: customId raidInvite_join_<raidId> or
 * raidInvite_decline_<raidId>. In a DM the invite itself becomes the answer; in
 * LFG one message can hold several people's invites, so each gets a private reply.
 */
export default class RaidInviteHandler implements IHandler {
  name = "raidInvite";

  async execute(interaction: ButtonInteraction) {
    const [, action, id] = interaction.customId.split("_");
    const raidId = parseInt(id, 10);
    if (!Number.isInteger(raidId)) throw new Error(`raidInvite: bad custom id "${interaction.customId}"`);

    if (interaction.inGuild()) await interaction.deferReply({ ephemeral: true });
    else await interaction.deferUpdate();

    if (action === "decline") {
      await interaction.editReply(await this.decline(raidId, interaction.user.id));
      return;
    }
    const { reply, joined } = await this.join(raidId, interaction.user.id);
    await interaction.editReply(reply);
    if (joined) await offerTimezoneOnce(interaction);
  }

  private async decline(raidId: number, memberId: string): Promise<InteractionEditReplyOptions> {
    const { outcome, raid } = await RaidInvites.decline(raidId, memberId);
    if (outcome === "notInvited") return text("This invite isn't for you. See `/raids` for raids you can join.");
    if (outcome === "attending") return text(`You've already joined **${RaidEmbeds.safeTitle(raid)}**.`);
    return { content: "", embeds: [RaidEmbeds.buildInviteAnswer(raid, false)], components: [] };
  }

  private async join(raidId: number, memberId: string): Promise<{ reply: InteractionEditReplyOptions; joined: boolean }> {
    const { outcome, raid } = await RaidModule.joinRaid(raidId, memberId);
    switch (outcome) {
      case "already":
        return { reply: text(`You've already joined **${RaidEmbeds.safeTitle(raid!)}**.`), joined: false };
      case "inviteOnly":
        return { reply: text("This invite isn't for you. See `/raids` for raids you can join."), joined: false };
      case "notFound":
      case "closed":
        return { reply: text("This raid is no longer taking players. See `/raids` for others."), joined: false };
    }

    // Joining a raid that was picking a time: they missed the scheduling DM, so
    // the voting menu goes right here. When this sign-up is what started
    // scheduling, everyone (them included) was just sent it.
    const scheduling = raid!.Status === 2 ? await RaidScheduler.getRaid(raidId) : null;
    const reply = scheduling
      ? { content: "✅ You're in!", ...(await RaidScheduler.buildSchedulingDM(scheduling, memberId)) }
      : { content: "", embeds: [RaidEmbeds.buildInviteAnswer(raid!, true)], components: [RaidEmbeds.buildInviteRow(raidId)] };
    return { reply: reply as InteractionEditReplyOptions, joined: true };
  }
}
