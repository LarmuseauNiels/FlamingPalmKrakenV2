import {
  ContextMenuCommandBuilder,
  ApplicationCommandType,
  PermissionFlagsBits,
  Interaction,
} from "discord.js";
import { IHandler } from "../../interfaces/IHandler";
import { createLogger } from "../../utils/logger";
import { baseEmbed, palmPoints, safeText, whenText } from "../../utils/embedTheme";
import { voiceHoursByDay } from "../../modules/VoiceActivity";

const log = createLogger("InfoHandler");

export default class InfoHandler implements IHandler {
  name = "info";
  isGuild = true;
  data = new ContextMenuCommandBuilder()
    .setName("info")
    .setType(ApplicationCommandType.User)
    .setDefaultMemberPermissions(
      PermissionFlagsBits.Administrator
    ) as ContextMenuCommandBuilder;

  async execute(interaction: Interaction) {
    if (!interaction.isUserContextMenuCommand()) return;

    await interaction.deferReply({ ephemeral: true });
    const dbinfo = await global.client.prisma.members.findUnique({
      where: { ID: interaction.targetId },
      include: {
        Points: true,
        PointHistory: {
          orderBy: { TimeStamp: "desc" },
          take: 1,
        },
      },
    });

    // Last 10 days with voice activity, from the daily rollup and recent raw rows.
    const lastOnline = await voiceHoursByDay(global.client.prisma, interaction.targetId, 10);

    lastOnline.reverse();
    const labels = lastOnline.map((x) => x.date).join(",");
    const data = lastOnline.map((x) => x.hours).join(",");
    const chart = `https://quickchart.io/chart/render/zm-45881e0a-49bc-4498-8b62-d64ff3adb44a?labels=${labels}&data1=${data}`;
    log.debug("Chart URL generated:", chart);

    if (!interaction.guild) throw new Error("info context menu used outside a server");
    const member = await interaction.guild.members.fetch(interaction.targetId);
    const last = dbinfo?.PointHistory[0];
    const embed = baseEmbed("info", `ID ${member.id}`)
      .setTitle(safeText(member.user.username, 200))
      .setDescription(`<@${member.id}>`)
      .setThumbnail(member.user.displayAvatarURL())
      .addFields(
        { name: "Joined", value: whenText(member.joinedAt), inline: false },
        { name: "Account created", value: whenText(member.user.createdAt), inline: false },
        { name: "Points", value: palmPoints(dbinfo?.Points?.TotalPoints ?? 0), inline: true },
        {
          name: "Last transaction",
          value: last
            ? `**${last.points > 0 ? "+" : ""}${palmPoints(last.points)}** ${safeText(last.comment, 255) || "No comment"}`
            : "None yet",
          inline: true,
        }
      )
      .setImage(chart)
      .setTimestamp();

    // The embed used to be built but never sent.
    await interaction.editReply({ embeds: [embed] });
  }
}
