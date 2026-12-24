import { ChannelUpdates } from "./ChannelUpdates";
import { RaidEmbeds } from "./RaidEmbeds";
import { RaidScheduler } from "./RaidScheduler";
import { createLogger } from "../utils/logger";
import type { Raids } from "@prisma/client";

const log = createLogger("RaidModule");

/** RaidInvites.Status */
export const InviteStatus = { Pending: 1, Joined: 2, Declined: 3 } as const;

export type JoinOutcome =
  /** Signed up. Check `raid.Status` for whether the raid is already picking a time. */
  | "joined"
  | "already"
  /** Picking a time: only invited members can still join. */
  | "inviteOnly"
  /** Booked or over. */
  | "closed"
  | "notFound";

/** Who can join: anyone while a raid is open, invited members while it picks a time. */
export function joinOutcome(status: number | null, attending: boolean, invited: boolean): Exclude<JoinOutcome, "notFound"> {
  if (attending) return "already";
  if (status === 1) return "joined";
  if (status === 2) return invited ? "joined" : "inviteOnly";
  return "closed";
}

/** Raids.Title is VARCHAR(100). */
const MAX_TITLE_LENGTH = 100;
/** The raid board's limit; the admin page allows more. */
const MAX_MIN_PLAYERS = 50;
export const ADMIN_MAX_MIN_PLAYERS = 100;

/** What is wrong with a raid title from the web API, or null when it's fine. */
export function titleProblem(title: unknown): string | null {
  return typeof title === "string" && title.trim() && title.length <= MAX_TITLE_LENGTH
    ? null
    : `Give the raid a name of up to ${MAX_TITLE_LENGTH} characters`;
}

/** What is wrong with a player minimum from the web API, or null when it's fine. */
export function minPlayersProblem(minPlayers: number, max = MAX_MIN_PLAYERS): string | null {
  return Number.isInteger(minPlayers) && minPlayers >= 1 && minPlayers <= max
    ? null
    : `Minimum players must be between 1 and ${max}`;
}

/**
 * RaidModule handles raid attendance and builds the public-facing raid list UI.
 * Scheduling lifecycle lives in RaidScheduler; embed construction in RaidEmbeds.
 */
export abstract class RaidModule {
  /**
   * Creates a raid with its creator as the first participant, posts it to the
   * raid channel and runs the scheduling check (so a 1-player raid advances
   * straight away). Shared by /create-raid and the Activity's raid board.
   */
  static async CreateRaid(title: string, minPlayers: number, creatorId: string) {
    const raid = await global.client.prisma.raids.create({
      data: {
        Title: title,
        MinPlayers: minPlayers,
        Creator: creatorId,
      },
    });

    // Use the silent low-level helper (not AddUserToRaid) to avoid a redundant
    // "has joined the raid" message on top of the "New raid created" update.
    try {
      await RaidModule.AddAttendeeToRaid(raid.ID, creatorId);
      await RaidScheduler.SchedulingCreationCheck(raid.ID);
    } catch (err) {
      log.error("Failed to auto-enlist raid creator:", err);
    }

    ChannelUpdates.MessageWithRaid(`New raid created: **${RaidEmbeds.safeTitle(raid)}**`).catch((err) =>
      log.error("Failed to send raid channel update:", err)
    );
    return raid;
  }

  /**
   * The one way for a member to sign themselves up: checks the rules, adds
   * them and answers their invite. `raid` is the raid as it was before joining.
   */
  static async joinRaid(raidId: number, memberId: string): Promise<{ outcome: JoinOutcome; raid: Raids | null }> {
    const raid = await global.client.prisma.raids.findUnique({
      where: { ID: raidId },
      include: {
        RaidAttendees: { where: { MemberId: memberId } },
        RaidInvites: { where: { MemberId: memberId } },
      },
    });
    if (!raid) return { outcome: "notFound", raid: null };

    const invited = raid.RaidInvites.length > 0;
    const outcome = joinOutcome(raid.Status, raid.RaidAttendees.length > 0, invited);
    if (outcome !== "joined") return { outcome, raid };

    try {
      if (raid.Status === 1) {
        await RaidModule.AddUserToRaid(memberId, raidId);
      } else {
        await RaidModule.AddAttendeeToRaid(raidId, memberId);
        global.client.lfg
          .send({
            content: `<@${memberId}> joined **${RaidEmbeds.safeTitle(raid)}**, which is picking a time.`,
            allowedMentions: { parse: [] },
          })
          .catch((err) => log.error("Failed to announce the late sign-up in lfg:", err));
      }
    } catch (err: any) {
      // Two clicks at once: the primary key keeps the second one out.
      if (err?.code === "P2002") return { outcome: "already", raid };
      throw err;
    }
    if (invited) {
      await global.client.prisma.raidInvites.updateMany({
        where: { RaidId: raidId, MemberId: memberId },
        data: { Status: InviteStatus.Joined },
      });
    }
    return { outcome, raid };
  }

  /**
   * Takes a member off a raid together with their votes: a vote left behind
   * used to count towards booking a time they won't be there for.
   * Returns false when they weren't signed up.
   */
  static async leaveRaid(raidId: number, memberId: string): Promise<boolean> {
    // Sign-up row first, the same order as RaidScheduler.changeVotes():
    // locking in opposite orders could deadlock a vote and a leave.
    const [removed] = await global.client.prisma.$transaction([
      global.client.prisma.raidAttendees.deleteMany({ where: { RaidId: raidId, MemberId: memberId } }),
      global.client.prisma.raidAvailability.deleteMany({
        where: { MemberId: memberId, RaidSchedulingOption: { RaidId: raidId } },
      }),
    ]);
    if (removed.count > 0) await RaidModule.touchRaid(raidId);
    return removed.count > 0;
  }

  static async AddUserToRaid(userId: string, raidId: number) {
    log.info("Adding user to raid");
    await global.client.prisma.raidAttendees.create({
      data: {
        MemberId: userId,
        RaidId: raidId,
      },
    });
    await RaidModule.touchRaid(raidId);
    let raid = await global.client.prisma.raids.findFirst({
      where: { ID: raidId },
    });
    // The raid can be deleted between the sign-up and this announcement.
    if (raid) {
      await ChannelUpdates.MessageWithRaid(
        `<@${userId}> has joined the raid: **${RaidEmbeds.safeTitle(raid)}**`
      );
    }
    await RaidScheduler.SchedulingCreationCheck(raidId);
  }

  static async AddAttendeeToRaid(raidId: number, id: string) {
    const attendee = await global.client.prisma.raidAttendees.create({
      data: {
        RaidId: raidId,
        MemberId: id,
      },
    });
    await RaidModule.touchRaid(raidId);
    return attendee;
  }

  /**
   * Records activity on a raid (sign-up, leave, vote, suggested time) so it
   * isn't expired by RaidScheduler.expireStaleRaids. Never throws: a failed
   * timestamp must not fail the action that triggered it.
   */
  static async touchRaid(raidId: number) {
    try {
      await global.client.prisma.raids.updateMany({
        where: { ID: raidId },
        data: { LastActivity: new Date() },
      });
    } catch (err) {
      log.error("Failed to record activity on raid " + raidId + ":", err);
    }
  }

  static async getRaidMessage() {
    const raids = await globalThis.client.prisma.raids.findMany({
      include: { RaidAttendees: true },
      where: { Status: 1 },
    });
    return RaidEmbeds.buildRaidListMessage(raids);
  }

  static async showVotes(raidId: number) {
    let raid = await global.client.prisma.raids.findFirst({
      include: {
        RaidAttendees: true,
        RaidSchedulingOption: true,
      },
      where: { ID: raidId },
    });
    if (raid == null) {
      return null;
    }
    return RaidEmbeds.buildVotesMessage(raid, await RaidScheduler.CollectSchedulingVotes(raid));
  }
}
