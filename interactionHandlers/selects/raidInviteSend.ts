import { StringSelectMenuInteraction, UserSelectMenuInteraction } from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { describeInvites, RaidInvites } from "../../modules/RaidInvites";
import { RaidRuleError } from "../../modules/RaidScheduler";

/** Sends the invites picked in the menu from buttons/raidInvitePick.ts (values are member IDs). */
export default class RaidInviteSendHandler implements IHandler {
  name = "raidInviteSend";

  async execute(interaction: StringSelectMenuInteraction | UserSelectMenuInteraction) {
    const raidId = parseInt(interaction.customId.split("_")[1], 10);
    if (!Number.isInteger(raidId)) throw new Error(`raidInviteSend: bad custom id "${interaction.customId}"`);
    await interaction.deferUpdate();
    try {
      const result = await RaidInvites.invite(raidId, interaction.user.id, interaction.values);
      await interaction.editReply({ content: describeInvites(result, (m) => `<@${m.id}>`), components: [] });
    } catch (err) {
      if (!(err instanceof RaidRuleError)) throw err;
      await interaction.editReply({ content: err.message, components: [] });
    }
  }
}
