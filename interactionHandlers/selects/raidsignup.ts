import { RaidModule } from "../../modules/RaidModule";
import { RaidEmbeds } from "../../modules/RaidEmbeds";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuInteraction,
} from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { offerTimezoneOnce } from "../../modules/TimezonePrompt";

export default class RaidSignupHandler implements IHandler {
  name = "raidsignup";

  async execute(interaction: StringSelectMenuInteraction) {
    if (!interaction.isStringSelectMenu()) return;

    const raidId = parseInt(interaction.values[0], 10);
    await interaction.deferReply({ ephemeral: true });
    const { outcome } = await RaidModule.joinRaid(raidId, interaction.user.id);

    if (outcome === "already") {
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`raidunsub_${raidId}`)
          .setLabel("Unsubscribe")
          .setStyle(ButtonStyle.Secondary),
        RaidEmbeds.buildInviteButton(raidId)
      );
      await interaction.editReply({
        content:
          "You've previously enlisted for the raid! Should you wish to opt out, simply hit the button below to withdraw your participation.",
        components: [row],
      });
      return;
    }
    if (outcome !== "joined") {
      await interaction.editReply({ content: "This raid is no longer accepting signups." });
      return;
    }

    await interaction.editReply({
      content:
        "You've successfully enlisted for the raid! Type /raids again to view any updates or changes.",
      components: [RaidEmbeds.buildInviteRow(raidId)],
    });
    await offerTimezoneOnce(interaction);
  }
}
