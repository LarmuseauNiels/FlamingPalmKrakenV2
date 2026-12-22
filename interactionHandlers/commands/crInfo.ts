import {
  AutocompleteInteraction,
  SlashCommandBuilder,
  ChatInputCommandInteraction,
} from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { RaidEmbeds } from "../../modules/RaidEmbeds";

import { respondWithOwnCustomRaids } from "../../modules/RaidAutocomplete";
import { baseEmbed, joinCapped, progressBar, safeText, whenText } from "../../utils/embedTheme";

export default class CrInfoCommand implements IHandler {
  name = "cr-info";
  data = new SlashCommandBuilder()
    .setName("cr-info")
    .setDescription("Get information about a custom raid")
    .addIntegerOption((option) =>
      option
        .setName("raid")
        .setDescription("The raid to get information about")
        .setAutocomplete(true)
        .setRequired(true)
    ) as SlashCommandBuilder;
  async execute(interaction: ChatInputCommandInteraction) {
    const raidId = interaction.options.getInteger("raid", true);
    const raid = await global.client.prisma.raids.findUnique({
      where: {
        ID: raidId,
      },
      select: {
        ID: true,
        Title: true,
        MinPlayers: true,
        Status: true,
        Creator: true,
        RaidAttendees: {
          select: {
            MemberId: true,
            Members: {
              select: {
                DisplayName: true,
              },
            },
          },
        },
        RaidSchedulingOption: {
          select: {
            ID: true,
            Option: true,
            Timestamp: true,
          },
        },
      },
    });
    if (!raid) {
      await interaction.reply({ content: `Raid ${raidId} not found.`, ephemeral: true });
      return;
    }
    const attendees = joinCapped(
      raid.RaidAttendees.map((attendee) => safeText(attendee.Members.DisplayName, 100) || `<@${attendee.MemberId}>`),
      { separator: ", " }
    );
    const times = joinCapped(
      raid.RaidSchedulingOption.map(
        (option) => `${RaidEmbeds.getUniCodeEmoji(option.Option)} ${whenText(option.Timestamp, "No time set")}`
      ),
      { separator: "\n" }
    );
    const signedUp = raid.RaidAttendees.length;
    const needed = RaidEmbeds.minPlayers(raid);

    const embed = baseEmbed("brand", `FlamingPalm Raids · Raid #${raid.ID}`)
      .setTitle(RaidEmbeds.safeTitle(raid))
      .addFields(
        { name: "Status", value: RaidEmbeds.statusLabel(raid.Status), inline: true },
        { name: "Sign-ups", value: `${progressBar(signedUp, needed)} **${signedUp}/${needed}**`, inline: true },
        { name: "Players", value: attendees || "Nobody yet", inline: false },
        { name: "Suggested times", value: times || "None yet", inline: false }
      );
    await interaction.reply({ embeds: [embed], ephemeral: true });
  }

  async autocomplete(interaction: AutocompleteInteraction) {
    await respondWithOwnCustomRaids(interaction);
  }
}
