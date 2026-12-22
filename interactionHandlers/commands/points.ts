import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
} from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import type { PointHistory } from "@prisma/client";
import { PALM, baseEmbed, palmPoints, safeText, timeTag, userAuthor } from "../../utils/embedTheme";
import { createLogger } from "../../utils/logger";

const log = createLogger("PointsCommand");

/** The /points message; `history` is the latest transactions, newest first. */
export function buildPointsEmbed(
  user: Parameters<typeof userAuthor>[0],
  displayName: string | null,
  total: number,
  history: Pick<PointHistory, "points" | "comment" | "TimeStamp">[]
) {
  const lines = history.map((h) => {
    const amount = `${h.points > 0 ? "+" : ""}${h.points.toLocaleString("en-US")}`;
    const when = timeTag(h.TimeStamp, "R");
    return `**${amount}** ${PALM} ${safeText(h.comment, 200) || "No comment"}${when ? ` · ${when}` : ""}`;
  });
  return baseEmbed("brand", "FlamingPalm Points")
    .setAuthor({ ...userAuthor(user, displayName || undefined), url: "https://flamingpalm.com" })
    .setTitle(`You have ${palmPoints(total)}`)
    .setDescription(
      (lines.length > 0 ? `**Latest transactions**\n${lines.join("\n")}` : "No transactions yet.") +
        "\n\nSee what you can get for them with `/store`."
    );
}

export default class PointsCommand implements IHandler {
  name = "points";
  isGuild = true;
  data = new SlashCommandBuilder()
    .setName("points")
    .setDescription("shows your flamingpalm points") as SlashCommandBuilder;
  async execute(interaction: ChatInputCommandInteraction) {
    const member = await global.client.prisma.members.findUnique({
      where: { ID: interaction.user.id },
      include: {
        Points: true,
        PointHistory: {
          orderBy: { TimeStamp: "desc" },
          take: 5,
        },
      },
    });

    if (!member || !member.Points) {
      await interaction.reply({ content: "You don't have any points on record yet.", ephemeral: true });
      return;
    }

    const embed = buildPointsEmbed(interaction.user, member.DisplayName, member.Points.TotalPoints, member.PointHistory);
    log.debug("Member points data:", member.Points.TotalPoints);
    await interaction.reply({ embeds: [embed], ephemeral: true });
  }
}
