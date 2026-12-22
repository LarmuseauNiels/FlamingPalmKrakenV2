import {
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  CommandInteraction,
} from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { LOGO_URL, baseEmbed, websiteLoginButton } from "../../utils/embedTheme";

export default class WebsiteHandler implements IHandler {
  name = "website";
  data = new SlashCommandBuilder()
    .setName("website")
    .setDescription(
      "get a direct link to log into the website?"
    ) as SlashCommandBuilder;

  async execute(interaction: CommandInteraction) {
    const embed = baseEmbed("brand")
      .setTitle("FlamingPalm website")
      .setURL("https://flamingpalm.com")
      .setThumbnail(LOGO_URL)
      .setDescription("Log in with your Discord account to redeem your points, see your points history and customise your profile.");

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(websiteLoginButton("Log in with Discord"));

    await interaction.reply({
      embeds: [embed],
      components: [row],
      ephemeral: true,
    });
  }
}
