import { ButtonInteraction } from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { RaidModule } from "../../modules/RaidModule";

export default class RaidUnsub implements IHandler {
  name = "raidunsub";
  async execute(interaction: ButtonInteraction) {
    const raidId = parseInt(interaction.customId.split("_")[1], 10);
    if (!Number.isInteger(raidId)) throw new Error(`raidunsub: bad custom id "${interaction.customId}"`);

    // Pressing the button twice (or after leaving some other way) is not an
    // error, just nothing left to remove.
    const left = await RaidModule.leaveRaid(raidId, interaction.user.id);

    await interaction.reply({
      content: left ? "Successfully unsubscribed from the raid!" : "You weren't signed up for this raid.",
      ephemeral: true,
    });
  }
}
