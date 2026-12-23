import { SlashCommandBuilder } from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { RaidModule } from "../../modules/RaidModule";
import { RaidEmbeds } from "../../modules/RaidEmbeds";
import { createLogger } from "../../utils/logger";

const log = createLogger("CreateRaid");

export default class CreateRaidCommand implements IHandler {
  name = "create-raid";
  isGuild = false;
  data = new SlashCommandBuilder()
    .setName("create-raid")
    .setDescription("Initiate a new raid and add it to the list!")
    .addStringOption((option) =>
      option
        .setName("title")
        .setDescription("Name of the game/raid")
        .setRequired(true)
    )
    .addIntegerOption((option) =>
      option
        .setName("minplayers")
        .setDescription(
          "The minimum players needed to start scheduling the raid"
        )
        .setRequired(true)
    ) as SlashCommandBuilder;
  async execute(interaction: any) {
    const title = interaction.options.getString("title");
    const minPlayers = interaction.options.getInteger("minplayers");

    const raid = await RaidModule.CreateRaid(title, minPlayers, interaction.user.id);

    interaction
      .reply({
        content:
          "Successfully created a new raid! Check out the updated list by typing /raids, or invite the people you want along.",
        components: [RaidEmbeds.buildInviteRow(raid.ID)],
        ephemeral: true,
      })
      .catch((err: unknown) => log.error("Failed to reply:", err));
  }
}
