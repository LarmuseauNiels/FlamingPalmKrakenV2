import { Invite, GuildMember, Role } from "discord.js";
import { IEvent } from "../interfaces/IEvent";
import { createLogger } from "../utils/logger";
import { DISCORD_IDS } from "../utils/config";
import { baseEmbed, safeText, whenText } from "../utils/embedTheme";

const log = createLogger("GuildMemberAdd");

export default class guildMemberAdd implements IEvent {
  name = "guildMemberAdd";
  async execute(GuildMember: GuildMember) {
    //give member role
    try {
      const memberRole: Role | undefined = GuildMember.guild.roles.cache.find(
        (role) => role.name === "Guest"
      );
      if (memberRole) {
        await GuildMember.roles.add(memberRole);
      }
    } catch (error) {
      log.error("Failed to assign Guest role:", error);
    }

    const cachedInvites = global.client.invites.get(GuildMember.guild.id);
    const oldinvites = cachedInvites.map((i: Invite) => {
      return { code: i.code, uses: i.uses };
    });
    log.debug("Cached invites:", oldinvites);
    GuildMember.guild.invites.fetch().then(async (newInvites) => {
      const invitemap = newInvites.map((i: Invite) => {
        return { code: i.code, uses: i.uses };
      });
      log.debug("New invites:", invitemap);
      const moreUses = invitemap.filter(
        (a) => (oldinvites.find((b: { code: string }) => b.code === a.code)?.uses ?? 0) < (a.uses ?? 0)
      );
      log.debug("Invites with more uses:", moreUses);
      const removed = oldinvites.filter(
        (a: { code: string }) => newInvites.find((b) => b.code === a.code) === undefined
      );
      log.debug("Removed invites:", removed);
      let usedInvite: Invite | undefined;
      if (moreUses.length === 1) usedInvite = newInvites.get(moreUses[0].code);
      else if (removed.length === 1)
        usedInvite = cachedInvites.get(removed[0].code);
      global.client.invites.set(GuildMember.guild.id, newInvites);

      const inviteText = usedInvite
        ? `\`${usedInvite.code}\`${usedInvite.inviter ? ` by <@${usedInvite.inviter.id}> (${safeText(usedInvite.inviter.username, 100)})` : ""}`
        : "Unknown";
      const embed = baseEmbed("success", `ID ${GuildMember.id}`)
        .setTitle(`👋 ${safeText(GuildMember.user.username, 200)} joined`)
        .setThumbnail(GuildMember.user.displayAvatarURL())
        .setDescription(`<@${GuildMember.id}>`)
        .addFields(
          { name: "Account created", value: whenText(GuildMember.user.createdAt), inline: false },
          { name: "Invite", value: inviteText, inline: false }
        )
        .setTimestamp();
      try {
        const user = await global.client.prisma.members.upsert({
          where: { ID: GuildMember.id },
          update: {
            DisplayName: GuildMember.user.username,
            avatar: GuildMember.user.avatar,
          },
          create: {
            ID: GuildMember.id,
            DisplayName: GuildMember.user.username,
            avatar: GuildMember.user.avatar,
          },
        });
        if (usedInvite?.inviter) {
          await global.client.prisma.members.upsert({
            where: { ID: usedInvite.inviter.id },
            update: {
              DisplayName: usedInvite.inviter.username,
              avatar: usedInvite.inviter.avatar,
            },
            create: {
              ID: usedInvite.inviter.id,
              DisplayName: usedInvite.inviter.username,
              avatar: usedInvite.inviter.avatar,
            },
          });

          await global.client.prisma.refferals.create({
            data: {
              userid: GuildMember.id,
              refferer: usedInvite.inviter.id,
            },
          });

          await global.client.achievementsModule.GiveAchievement(
            usedInvite.inviter.id,
            14,
            DISCORD_IDS.achievementGranter,
            GuildMember.user.username
          );
        }
      } catch (error) {
        log.error("Error in guildMemberAdd:", error);
      }
      global.client.logChannel
        .send({ embeds: [embed] })
        .catch((error) => log.error("Failed to send log message:", error));
    }).catch((error) => log.error("Failed to fetch guild invites:", error));
  }
}
