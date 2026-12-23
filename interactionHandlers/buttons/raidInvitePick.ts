import {
  ActionRowBuilder,
  ButtonInteraction,
  StringSelectMenuBuilder,
  UserSelectMenuBuilder,
} from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { Candidate, MAX_INVITES_PER_SEND, RaidInvites } from "../../modules/RaidInvites";
import { RaidRuleError } from "../../modules/RaidScheduler";
import { clip, LIMITS } from "../../utils/embedTheme";

/** Select menus hold at most 25 options. */
const MAX_SUGGESTED = 25;

/** The picker for DMs, where Discord's own member picker can't list the server's members. */
export function buildSuggestedPicker(raidId: number, candidates: Candidate[]) {
  const shown = candidates.filter((c) => !c.invited).slice(0, MAX_SUGGESTED);
  if (shown.length === 0) return null;
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`raidInviteSend_${raidId}`)
      .setPlaceholder("Who do you want along?")
      .setMinValues(1)
      .setMaxValues(Math.min(MAX_INVITES_PER_SEND, shown.length))
      .addOptions(
        shown.map((c) => ({
          label: clip(c.name, LIMITS.selectText),
          value: c.id,
          ...(c.raidsTogether > 0 && { description: `${c.raidsTogether} raid${c.raidsTogether === 1 ? "" : "s"} with you` }),
        }))
      )
  );
}

/** "Invite players": answers with a member picker, handled by selects/raidInviteSend.ts. */
export default class RaidInvitePickHandler implements IHandler {
  name = "raidInvitePick";

  async execute(interaction: ButtonInteraction) {
    const raidId = parseInt(interaction.customId.split("_")[1], 10);
    if (!Number.isInteger(raidId)) throw new Error(`raidInvitePick: bad custom id "${interaction.customId}"`);
    await interaction.deferReply({ ephemeral: true });

    try {
      if (interaction.inGuild()) {
        await RaidInvites.raidForInviter(raidId, interaction.user.id);
        const picker = new UserSelectMenuBuilder()
          .setCustomId(`raidInviteSend_${raidId}`)
          .setPlaceholder("Who do you want along?")
          .setMinValues(1)
          .setMaxValues(MAX_INVITES_PER_SEND);
        await interaction.editReply({
          content: `Pick up to ${MAX_INVITES_PER_SEND} people. Each gets a DM to join or decline.`,
          components: [new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(picker)],
        });
        return;
      }

      const { candidates } = await RaidInvites.candidates(raidId, interaction.user.id);
      const picker = buildSuggestedPicker(raidId, candidates);
      await interaction.editReply({
        content: picker
          ? "Pick who to invite; each gets a DM to join or decline. Someone not listed? Use `/raid-invite` in the server."
          : "There's nobody left to invite.",
        components: picker ? [picker] : [],
      });
    } catch (err) {
      if (!(err instanceof RaidRuleError)) throw err;
      await interaction.editReply({ content: err.message });
    }
  }
}
