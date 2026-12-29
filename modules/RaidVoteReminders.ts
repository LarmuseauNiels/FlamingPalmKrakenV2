import type { RaidAttendees, RaidSchedulingOption } from "@prisma/client";
import { RaidEmbeds } from "./RaidEmbeds";
import { RaidRuleError, RaidScheduler } from "./RaidScheduler";
import { requiredEnv } from "../utils/config";
import { plural } from "../utils/embedTheme";
import { createLogger } from "../utils/logger";

const log = createLogger("RaidVoteReminders");

/** Each member is asked at most this often per raid, whoever presses the button. */
export const VOTE_REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;

type Votes = { RaidSchedulingOption: (Pick<RaidSchedulingOption, "Timestamp"> & { RaidAvailability: { MemberId: string }[] })[] };
type Attendees = { RaidAttendees: Pick<RaidAttendees, "MemberId" | "VoteReminderAt">[] };

/**
 * Attendees without a vote on any upcoming time, leaving out `requesterId`.
 * `due` are those who may be reminded now; the rest were reminded recently.
 */
export function membersToRemind(raid: Attendees & Votes, requesterId: string, now = new Date()) {
  const voted = new Set(
    raid.RaidSchedulingOption.filter((o) => o.Timestamp && o.Timestamp > now).flatMap((o) =>
      o.RaidAvailability.map((a) => a.MemberId)
    )
  );
  const waiting = raid.RaidAttendees.filter((a) => a.MemberId !== requesterId && !voted.has(a.MemberId));
  const cutoff = now.getTime() - VOTE_REMINDER_COOLDOWN_MS;
  const due = waiting.filter((a) => !a.VoteReminderAt || a.VoteReminderAt.getTime() <= cutoff);
  return { waiting: waiting.map((a) => a.MemberId), due: due.map((a) => a.MemberId) };
}

/** "Remind to vote" on the raid board: a player asks the others when they can play. */
export abstract class RaidVoteReminders {
  /**
   * Sends everyone who still has to vote their voting DM; those who can't be
   * DMed are pinged together in LFG. Returns who was reached, and a summary.
   */
  static async remind(raidId: number, requesterId: string): Promise<{ sent: string[]; message: string }> {
    const now = new Date();
    const raid = await global.client.prisma.raids.findUnique({
      where: { ID: raidId },
      include: { RaidAttendees: true, RaidSchedulingOption: { include: { RaidAvailability: true } } },
    });
    if (!raid) throw new RaidRuleError("Raid not found.");
    if (raid.Status !== 2) throw new RaidRuleError("This raid isn't picking a time anymore.");
    if (!raid.RaidAttendees.some((a) => a.MemberId === requesterId)) {
      throw new RaidRuleError("Only players signed up for this raid can remind others.");
    }
    const { waiting, due } = membersToRemind(raid, requesterId, now);
    if (waiting.length === 0) throw new RaidRuleError("Everyone else has already voted.");

    const guild = await global.client.guilds.fetch(requiredEnv("GUILD_ID"));
    const requester = await guild.members.fetch(requesterId);

    const claimed: string[] = [];
    for (const id of due) if (await this.claim(raidId, id, now)) claimed.push(id);
    if (claimed.length === 0) throw new RaidRuleError("They were already reminded in the last 24 hours.");

    const undelivered: string[] = [];
    await Promise.all(
      claimed.map(async (id) => {
        try {
          const dm = await RaidScheduler.buildSchedulingDM(raid, id);
          const user = await global.client.users.fetch(id);
          await user.send({ ...dm, content: RaidEmbeds.voteReminderText(raid, requester.displayName) });
        } catch (err) {
          log.warn(`Couldn't DM the vote reminder for raid ${raidId} to ${id}:`, (err as Error)?.message ?? err);
          undelivered.push(id);
        }
      })
    );

    let lost: string[] = [];
    if (undelivered.length > 0) {
      try {
        await global.client.lfg.send(RaidEmbeds.buildVoteReminderPing(raid, requester.displayName, undelivered));
      } catch (err) {
        log.error("Failed to post vote reminders in lfg:", err);
        lost = undelivered;
        // They never heard about it, so they may be reminded again.
        await global.client.prisma.raidAttendees.updateMany({
          where: { RaidId: raidId, MemberId: { in: lost } },
          data: { VoteReminderAt: null },
        });
      }
    }

    const sent = claimed.filter((id) => !lost.includes(id));
    if (sent.length === 0) throw new RaidRuleError("None of them could be reached. Try again later.");
    log.info(`${requesterId} reminded ${sent.length} member(s) to vote on raid ${raidId}`);
    const failed = lost.length > 0 ? ` ${lost.length} couldn't be reached.` : "";
    return { sent, message: `Asked ${plural(sent.length, "player")} to vote.${failed}` };
  }

  /** False when they were reminded a moment earlier, or left the raid. */
  private static async claim(raidId: number, memberId: string, now: Date): Promise<boolean> {
    const { count } = await global.client.prisma.raidAttendees.updateMany({
      where: {
        RaidId: raidId,
        MemberId: memberId,
        OR: [{ VoteReminderAt: null }, { VoteReminderAt: { lte: new Date(now.getTime() - VOTE_REMINDER_COOLDOWN_MS) } }],
      },
      data: { VoteReminderAt: now },
    });
    return count > 0;
  }
}
