import { AutocompleteInteraction, ChatInputCommandInteraction, SlashCommandBuilder } from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { respondWithJoinedRaids } from "../../modules/RaidAutocomplete";
import { describeInvites, RaidInvites } from "../../modules/RaidInvites";
import { RaidRuleError } from "../../modules/RaidScheduler";

export default class RaidInviteCommand implements IHandler {
  name = "raid-invite";
  data = new SlashCommandBuilder()
    .setName("raid-invite")
    .setDescription("Invite someone to a raid you're signed up for")
    .addIntegerOption((option) =>
      option.setName("raid").setDescription("The raid to invite them to").setAutocomplete(true).setRequired(true)
    )
    .addUserOption((option) =>
      option.setName("user").setDescription("Who to invite; they get a DM to join or decline").setRequired(true)
    ) as SlashCommandBuilder;

  async execute(interaction: ChatInputCommandInteraction) {
    const raidId = interaction.options.getInteger("raid", true);
    const user = interaction.options.getUser("user", true);
    await interaction.deferReply({ ephemeral: true });
    try {
      const result = await RaidInvites.invite(raidId, interaction.user.id, [user.id]);
      await interaction.editReply({ content: describeInvites(result, (m) => `<@${m.id}>`) });
    } catch (err) {
      if (!(err instanceof RaidRuleError)) throw err;
      await interaction.editReply({ content: err.message });
    }
  }

  async autocomplete(interaction: AutocompleteInteraction) {
    await respondWithJoinedRaids(interaction);
  }
}
