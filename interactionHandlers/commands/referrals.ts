import {
  SlashCommandBuilder,
  CommandInteraction,
  InteractionEditReplyOptions,
} from "discord.js";
import type { Refferals } from "@prisma/client";
import { IHandler } from "../../interfaces/IHandler";
import { LIMITS, baseEmbed, joinCapped, plural, safeText, timeTag } from "../../utils/embedTheme";

type Referral = Pick<Refferals, "userid" | "CreatedTimestamp" | "RegularRewarded" | "MemberRewarded"> & {
  Members_MembersToRefferals_userid: { DisplayName: string | null };
};

function rewardText(name: string, given: Date | null): string {
  return given ? `✅ ${name} reward given` : `⏳ ${name} reward pending`;
}

export function buildReferralsEmbed(referrals: Referral[]) {
  const embed = baseEmbed("brand", "FlamingPalm Referrals").setTitle(
    referrals.length > 0 ? `You referred ${plural(referrals.length, "member")}` : "No referrals yet"
  );
  if (referrals.length === 0) {
    return embed.setDescription("When someone joins the server through an invite link you made, they show up here.");
  }
  const entries = referrals.map((r) => {
    const name = safeText(r.Members_MembersToRefferals_userid.DisplayName, 100) || `<@${r.userid}>`;
    const joined = timeTag(r.CreatedTimestamp, "R");
    return (
      `**${name}**${joined ? ` · joined ${joined}` : ""}\n` +
      `${rewardText("Regular", r.RegularRewarded)} · ${rewardText("Member", r.MemberRewarded)}`
    );
  });
  const help = "Missing a reward? Check with an administrator.";
  return embed.setDescription(
    `${joinCapped(entries, { max: LIMITS.description - help.length - 2, separator: "\n\n" })}\n\n${help}`
  );
}

export default class ReferralsHandler implements IHandler {
  name = "referrals";
  data = new SlashCommandBuilder()
    .setName("referrals")
    .setDescription("shows your referrals") as SlashCommandBuilder;

  async execute(interaction: CommandInteraction) {
    await interaction.deferReply({ ephemeral: true });

    const member = await global.client.prisma.members.findUnique({
      where: { ID: interaction.user.id },
      include: {
        Refferals_MembersToRefferals_refferer: {
          include: {
            Members_MembersToRefferals_userid: true,
          },
        },
      },
    });

    const embed = buildReferralsEmbed(member?.Refferals_MembersToRefferals_refferer ?? []);

    await interaction.editReply({
      embeds: [embed],
      ephemeral: true,
    } as InteractionEditReplyOptions);
  }
}
