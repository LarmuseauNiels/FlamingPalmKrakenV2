import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  AutocompleteInteraction,
} from "discord.js";
import { RaidModule } from "../../modules/RaidModule";
import { IHandler } from "../../interfaces/IHandler";
import { CUSTOM_RAID_STATUS, respondWithOwnCustomRaids } from "../../modules/RaidAutocomplete";

export default class CrAddAttendeeHandler implements IHandler {
  name = "cr-add-attendee";
  data = new SlashCommandBuilder()
    .setName("cr-add-attendee")
    .setDescription("add a attendee to the raid")
    .addIntegerOption((option) =>
      option
        .setName("raid")
        .setDescription("The raid to add attendee to")
        .setAutocomplete(true)
        .setRequired(true)
    )
    .addUserOption((option) =>
      option
        .setName("attendee")
        .setDescription("Attendee to add to the raid")
        .setRequired(true)
    ) as SlashCommandBuilder;

  async execute(interaction: ChatInputCommandInteraction) {
    const raidId = interaction.options.getInteger("raid", true);
    const user = interaction.options.getUser("attendee", true);

    // Autocomplete only suggests the caller's own custom raids, but Discord
    // accepts any number typed in by hand.
    const raid = await global.client.prisma.raids.findUnique({
      where: { ID: raidId },
      select: { Creator: true, Status: true },
    });
    if (!raid || raid.Status !== CUSTOM_RAID_STATUS || raid.Creator !== interaction.user.id) {
      await interaction.reply({
        content: "You can only add people to a custom raid you created that isn't scheduling yet. For other raids, use `/raid-invite`.",
        ephemeral: true,
      });
      return;
    }

    try {
      await RaidModule.AddAttendeeToRaid(raidId, user.id);
    } catch (err: any) {
      if (err?.code !== "P2002") throw err;
      await interaction.reply({ content: `${user.username} is already in raid ${raidId}.`, ephemeral: true });
      return;
    }

    await interaction.reply({
      content: `Successfully added ${user.username} to raid ${raidId}!`,
      ephemeral: true,
    });
  }

  async autocomplete(interaction: AutocompleteInteraction) {
    await respondWithOwnCustomRaids(interaction);
  }
}
