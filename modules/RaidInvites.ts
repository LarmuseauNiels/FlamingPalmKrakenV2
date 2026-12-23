import { Collection, GuildMember } from "discord.js";
import { RaidEmbeds } from "./RaidEmbeds";
import { InviteStatus } from "./RaidModule";
import { RaidRuleError } from "./RaidScheduler";
import { createLogger } from "../utils/logger";
import { requiredEnv } from "../utils/config";

const log = createLogger("RaidInvites");

export const MAX_INVITES_PER_SEND = 10;
/** Per inviter, across all raids, in any 24 hours. */
export const MAX_INVITES_PER_DAY = 25;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Most recent sign-ups looked at to put likely players first. */
const RANKING_SIGNUPS = 2000;

export interface Invitee {
  id: string;
  name: string;
}

/** Why someone picked didn't get an invite, with the wording shown for it. */
const SKIP_TEXT = {
  self: "That's you",
  bot: "Bots can't raid",
  notMember: "Not in the server",
  attending: "Already signed up",
  invited: "Already invited",
  limit: `Over your limit of ${MAX_INVITES_PER_DAY} invites a day`,
  unreachable: "Couldn't be reached",
} as const;

export type SkipReason = keyof typeof SKIP_TEXT;

export interface InviteResult {
  sent: Invitee[];
  skipped: { member: Invitee; reason: SkipReason }[];
}

export interface Candidate extends Invitee {
  avatar: string | null;
  /** Raids both this member and the inviter signed up for. */
  raidsTogether: number;
  invited: boolean;
}

/** "Invited A, B. Already signed up: C." — `show` turns a member into a name or mention. */
export function describeInvites(result: InviteResult, show: (member: Invitee) => string): string {
  const parts = [result.sent.length > 0 ? `Invited ${result.sent.map(show).join(", ")}.` : "No invites sent."];
  for (const reason of Object.keys(SKIP_TEXT) as SkipReason[]) {
    const members = result.skipped.filter((s) => s.reason === reason).map((s) => show(s.member));
    if (members.length > 0) parts.push(`${SKIP_TEXT[reason]}: ${members.join(", ")}.`);
  }
  return parts.join(" ");
}

/** Likely players first: raided with you, then raids at all, then by name. Pure, for tests. */
export function rankCandidates(
  members: Omit<Candidate, "raidsTogether">[],
  signups: { RaidId: number; MemberId: string }[],
  inviterId: string
): Candidate[] {
  const mine = new Set(signups.filter((s) => s.MemberId === inviterId).map((s) => s.RaidId));
  const total = new Map<string, number>();
  const together = new Map<string, number>();
  for (const { RaidId, MemberId } of signups) {
    total.set(MemberId, (total.get(MemberId) ?? 0) + 1);
    if (mine.has(RaidId)) together.set(MemberId, (together.get(MemberId) ?? 0) + 1);
  }
  return members
    .map((m) => ({ ...m, raidsTogether: together.get(m.id) ?? 0 }))
    .sort(
      (a, b) =>
        b.raidsTogether - a.raidsTogether ||
        (total.get(b.id) ?? 0) - (total.get(a.id) ?? 0) ||
        a.name.localeCompare(b.name)
    );
}

/** Personal raid invites: who may send them, delivering them, and turning one down. Joining is RaidModule.joinRaid(). */
export abstract class RaidInvites {
  /** Inviters with a send in progress, so parallel requests can't slip past the daily limit. */
  private static readonly sending = new Set<string>();

  private static guild() {
    return global.client.guilds.fetch(requiredEnv("GUILD_ID"));
  }

  /** The raid, if this member may invite people to it; otherwise a RaidRuleError saying why not. */
  static async raidForInviter(raidId: number, inviterId: string) {
    const raid = await global.client.prisma.raids.findUnique({
      where: { ID: raidId },
      include: { RaidAttendees: true, RaidSchedulingOption: true, RaidInvites: true },
    });
    if (!raid) throw new RaidRuleError("Raid not found.");
    if (raid.Status !== 1 && raid.Status !== 2) throw new RaidRuleError("This raid is no longer taking players.");
    if (!raid.RaidAttendees.some((a) => a.MemberId === inviterId)) {
      throw new RaidRuleError("Only players signed up for this raid can invite others.");
    }
    return raid;
  }

  static async remainingToday(inviterId: string): Promise<number> {
    const used = await global.client.prisma.raidInvites.count({
      where: { InvitedBy: inviterId, CreationTime: { gt: new Date(Date.now() - DAY_MS) } },
    });
    return Math.max(0, MAX_INVITES_PER_DAY - used);
  }

  /** Server members who aren't in the raid yet, likely players first. */
  static async candidates(raidId: number, inviterId: string): Promise<{ candidates: Candidate[]; remaining: number }> {
    const raid = await this.raidForInviter(raidId, inviterId);
    const guild = await this.guild();
    // The cache is kept complete by the statistics job's full member fetch.
    const members = guild.members.cache;
    if (!members.has(inviterId)) throw new RaidRuleError("Only members of the server can invite others.");

    const attending = new Set(raid.RaidAttendees.map((a) => a.MemberId));
    const invited = new Set(raid.RaidInvites.map((i) => i.MemberId));
    const [signups, remaining] = await Promise.all([
      global.client.prisma.raidAttendees.findMany({
        select: { RaidId: true, MemberId: true },
        orderBy: { RaidId: "desc" },
        take: RANKING_SIGNUPS,
      }),
      this.remainingToday(inviterId),
    ]);
    const people = [...members.values()]
      .filter((m) => !m.user.bot && !attending.has(m.id))
      .map((m) => ({ id: m.id, name: m.displayName, avatar: m.user.avatar, invited: invited.has(m.id) }));
    return { candidates: rankCandidates(people, signups, inviterId), remaining };
  }

  /**
   * Invites members to a raid. Each gets a DM with Join / Can't make it; those
   * who can't be DMed are pinged together in LFG with the same buttons.
   */
  static async invite(raidId: number, inviterId: string, memberIds: string[]): Promise<InviteResult> {
    if (this.sending.has(inviterId)) throw new RaidRuleError("Your previous invites are still being sent. Try again in a moment.");
    this.sending.add(inviterId);
    try {
      return await this.send(raidId, inviterId, [...new Set(memberIds)].slice(0, MAX_INVITES_PER_SEND));
    } finally {
      this.sending.delete(inviterId);
    }
  }

  private static async send(raidId: number, inviterId: string, memberIds: string[]): Promise<InviteResult> {
    const raid = await this.raidForInviter(raidId, inviterId);
    const guild = await this.guild();
    const members: Collection<string, GuildMember> = await guild.members.fetch({ user: [...memberIds, inviterId] });
    const inviter = members.get(inviterId);
    if (!inviter) throw new RaidRuleError("Only members of the server can invite others.");

    const attending = new Set(raid.RaidAttendees.map((a) => a.MemberId));
    const invited = new Set(raid.RaidInvites.map((i) => i.MemberId));
    let remaining = await this.remainingToday(inviterId);
    const result: InviteResult = { sent: [], skipped: [] };
    const claimed: GuildMember[] = [];

    for (const id of memberIds) {
      const member = members.get(id);
      const skip = (reason: SkipReason) =>
        result.skipped.push({ member: { id, name: member?.displayName ?? "Unknown member" }, reason });
      if (id === inviterId) skip("self");
      else if (!member) skip("notMember");
      else if (member.user.bot) skip("bot");
      else if (attending.has(id)) skip("attending");
      else if (invited.has(id)) skip("invited");
      else if (remaining <= 0) skip("limit");
      else if (!(await this.claim(raidId, inviterId, member))) skip("invited");
      else {
        remaining--;
        claimed.push(member);
      }
    }

    const message = RaidEmbeds.buildInviteMessage(raid, { id: inviterId, name: inviter.displayName });
    const undelivered: GuildMember[] = [];
    await Promise.all(
      claimed.map(async (member) => {
        try {
          await member.send(message);
        } catch (err) {
          log.warn(`Couldn't DM the invite for raid ${raidId} to ${member.id}:`, (err as Error)?.message ?? err);
          undelivered.push(member);
        }
      })
    );

    const lost = undelivered.length > 0 && !(await this.pingInLfg(message, undelivered)) ? undelivered : [];
    if (lost.length > 0) {
      // They never heard about it, so they may be invited again.
      await global.client.prisma.raidInvites.deleteMany({
        where: { RaidId: raidId, MemberId: { in: lost.map((m) => m.id) }, Status: InviteStatus.Pending },
      });
    }
    for (const member of claimed) {
      const invitee = { id: member.id, name: member.displayName };
      if (lost.includes(member)) result.skipped.push({ member: invitee, reason: "unreachable" });
      else result.sent.push(invitee);
    }
    log.info(`${inviterId} invited ${result.sent.length} member(s) to raid ${raidId}`);
    return result;
  }

  /** Records the invite. False when someone else invited this member a moment earlier. */
  private static async claim(raidId: number, inviterId: string, member: GuildMember): Promise<boolean> {
    // New members only get a Members row every 15 minutes, and the invite points at one.
    await global.client.prisma.members.upsert({
      where: { ID: member.id },
      update: {},
      create: { ID: member.id, DisplayName: member.user.username, avatar: member.user.avatar },
    });
    try {
      await global.client.prisma.raidInvites.create({ data: { RaidId: raidId, MemberId: member.id, InvitedBy: inviterId } });
      return true;
    } catch (err: any) {
      if (err?.code === "P2002") return false;
      throw err;
    }
  }

  private static async pingInLfg(
    message: ReturnType<typeof RaidEmbeds.buildInviteMessage>,
    members: GuildMember[]
  ): Promise<boolean> {
    const ids = members.map((m) => m.id);
    try {
      await global.client.lfg.send({
        ...message,
        content: `${ids.map((id) => `<@${id}>`).join(" ")} ${message.content}`,
        allowedMentions: { users: ids },
      });
      return true;
    } catch (err) {
      log.error("Failed to post raid invites in lfg:", err);
      return false;
    }
  }

  /** Turns down an invite and tells only the inviter. Declining twice does nothing. */
  static async decline(raidId: number, memberId: string) {
    const invite = await global.client.prisma.raidInvites.findUnique({
      where: { RaidId_MemberId: { RaidId: raidId, MemberId: memberId } },
      include: { Raids: { include: { RaidAttendees: { where: { MemberId: memberId } } } } },
    });
    if (!invite) return { outcome: "notInvited" as const, raid: null };
    if (invite.Raids.RaidAttendees.length > 0) return { outcome: "attending" as const, raid: invite.Raids };

    const claimed = await global.client.prisma.raidInvites.updateMany({
      where: { RaidId: raidId, MemberId: memberId, Status: InviteStatus.Pending },
      data: { Status: InviteStatus.Declined },
    });
    if (claimed.count > 0 && (invite.Raids.Status === 1 || invite.Raids.Status === 2)) {
      global.client.users
        .fetch(invite.InvitedBy)
        .then((user) => user.send({ content: `<@${memberId}> can't make it to **${RaidEmbeds.safeTitle(invite.Raids)}**.` }))
        .catch((err) => log.warn(`Couldn't tell ${invite.InvitedBy} about a declined invite:`, err?.message ?? err));
    }
    return { outcome: "declined" as const, raid: invite.Raids };
  }
}
