import { Collection, Invite, GuildMember, Role } from "discord.js";
import { IEvent } from "../interfaces/IEvent";
import { createLogger } from "../utils/logger";
import { DISCORD_IDS } from "../utils/config";
import { baseEmbed, safeText, whenText } from "../utils/embedTheme";

const log = createLogger("GuildMemberAdd");

/**
 * Code of the invite a new member used: the only one whose use count went up,
 * or else the only one that disappeared (a single-use invite is deleted when
 * used). Both maps are invite code → uses. Undefined when that is ambiguous, or
 * without a `before` baseline: every invite ever used would then look as if it
 * was used just now.
 */
export function findUsedInviteCode(
  before: Map<string, number> | undefined,
  after: Map<string, number>
): string | undefined {
  if (!before) return undefined;
  const moreUses = [...after.keys()].filter((code) => (before.get(code) ?? 0) < after.get(code)!);
  if (moreUses.length === 1) return moreUses[0];
  const removed = [...before.keys()].filter((code) => !after.has(code));
  return removed.length === 1 ? removed[0] : undefined;
}

function countUses(invites: Collection<string, Invite>): Map<string, number> {
  return new Map(invites.map((invite) => [invite.code, invite.uses ?? 0]));
}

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

    // Both are missing until clientReady has fetched the invites.
    const cachedInvites: Collection<string, Invite> | undefined = global.client.invites?.get(GuildMember.guild.id);
    // Copy the counts now: fetch() updates the cached Invite objects in place.
    const usesBefore = cachedInvites && countUses(cachedInvites);
    let usedInvite: Invite | undefined;
    try {
      const newInvites = await GuildMember.guild.invites.fetch();
      const usedCode = findUsedInviteCode(usesBefore, countUses(newInvites));
      // A deleted single-use invite is only in the old collection.
      if (usedCode) usedInvite = newInvites.get(usedCode) ?? cachedInvites?.get(usedCode);
      global.client.invites?.set(GuildMember.guild.id, newInvites);
    } catch (error) {
      // Not knowing the invite must not cost us the member or the join log.
      log.error("Failed to fetch guild invites:", error);
    }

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
      await global.client.prisma.members.upsert({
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
    // logChannel is assigned in clientReady, like the invites.
    global.client.logChannel
      ?.send({ embeds: [embed] })
      .catch((error) => log.error("Failed to send log message:", error));
  }
}
