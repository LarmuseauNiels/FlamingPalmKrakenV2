import { GuildMember, Role } from "discord.js";
import { IEvent } from "../interfaces/IEvent";
import { createLogger } from "../utils/logger";
import { baseEmbed, safeText, whenText } from "../utils/embedTheme";

const log = createLogger("GuildMemberUpdate");

export default class guildMemberUpdate implements IEvent {
  name = "guildMemberUpdate";
  async execute(oldMember: GuildMember, newMember: GuildMember) {
    try {
      // If the role(s) are present on the new member object but are not on the old one (i.e role(s) were added)
      const addedRoles = newMember.roles.cache.filter(
        (role: Role) => !oldMember.roles.cache.has(role.id)
      );
      if (addedRoles.size > 0) {
        log.info(`Roles changed! Added roles: ${addedRoles.map((r: Role) => r.name)}`);
        if (addedRoles.find((r: Role) => r.name === "Community Regular")) {
          await sendReferralMessage(newMember, false);
        }
        if (addedRoles.find((r: Role) => r.name === "Community Member")) {
          await sendReferralMessage(newMember, true);
        }
      }
    } catch (error) {
      log.error("Error in guildMemberUpdate:", error);
    }
  }
}

async function sendReferralMessage(member: GuildMember, isMember: boolean) {
  let referrer = await global.client.prisma.refferals.findFirst({
    where: {
      userid: member.id,
    },
    include: {
      Members_MembersToRefferals_refferer: true,
    },
  });

  if (!referrer) {
    log.error(`No referral found for user ${member.id}.`);
    return;
  }

  const embed = baseEmbed("success", "FlamingPalm Referrals")
    .setTitle(`🎉 ${safeText(member.user.username, 200)} is now a ${isMember ? "Member" : "Regular"}`)
    .setThumbnail(member.user.displayAvatarURL())
    .addFields(
      {
        name: "Referred by",
        // Embed field values must be non-empty strings, or discord.js throws.
        value: safeText(referrer.Members_MembersToRefferals_refferer.DisplayName, 200) || "Unknown",
        inline: false,
      },
      { name: "Joined", value: whenText(referrer.CreatedTimestamp), inline: false }
    );

  global.client.logChannel
    .send({ embeds: [embed] })
    .catch((error) => log.error("Failed to send referral log message:", error));
}
