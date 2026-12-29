import type { Express } from "express";
import { authenticateAdmin, authenticateToken, isAdminId, jsonify, authUser } from "./Helpers";
import {
  MAX_SCHEDULING_OPTIONS,
  RaidRuleError,
  RaidScheduler,
} from "../RaidScheduler";
import { InviteStatus, minPlayersProblem, RaidModule, titleProblem } from "../RaidModule";
import { describeInvites, MAX_INVITES_PER_SEND, RaidInvites } from "../RaidInvites";
import { membersToRemind, RaidVoteReminders } from "../RaidVoteReminders";
import { createLogger } from "../../utils/logger";

const log = createLogger("RaidBoardEndPoints");

const NOT_ATTENDING = "Only members signed up for this raid can vote";

/**
 * Member-facing raid endpoints behind the Activity's live scheduling board.
 * The board polls GET /members/raids/:id/board; votes and suggestions go
 * through the same RaidScheduler paths as the DM select menu and modal, so
 * consensus, DMs and LFG announcements behave identically either way.
 */
export function raidBoardEndPoints(app: Express) {
  const apiPrefix = "/members/raids";

  // GET /members/raids — open and scheduling raids, for the board's picker.
  app.get(apiPrefix, authenticateToken, async function (req, res) {
    try {
      const raids = await global.client.prisma.raids.findMany({
        where: { Status: { in: [1, 2] } },
        include: { RaidAttendees: { select: { MemberId: true } }, RaidInvites: pendingInviteFor(authUser(req).id) },
        orderBy: { CreationTime: "desc" } as any,
      });

      const canClose = isAdminId(authUser(req).id);
      res.send(
        jsonify(
          raids.map((raid) => ({
            id: raid.ID,
            title: raid.Title,
            minPlayers: raid.MinPlayers,
            status: raid.Status,
            attendeeCount: raid.RaidAttendees.length,
            attending: raid.RaidAttendees.some((a) => a.MemberId === authUser(req).id),
            invitedBy: inviterName(raid),
            canClose,
          }))
        )
      );
    } catch (err) {
      log.error("Failed to list raids:", err);
      res.status(500).send("Failed to load raids");
    }
  });

  // POST /members/raids — { title, minPlayers } creates a raid, creator joined.
  app.post(apiPrefix, authenticateToken, async function (req, res) {
    try {
      const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
      const minPlayers = Number(req.body?.minPlayers);

      const problem = titleProblem(title) ?? minPlayersProblem(minPlayers);
      if (problem) return res.status(400).send(problem);

      const raid = await RaidModule.CreateRaid(title, minPlayers, authUser(req).id);
      res.status(201).send(jsonify({ id: raid.ID }));
    } catch (err) {
      log.error("Failed to create raid:", err);
      res.status(500).send("Failed to create the raid");
    }
  });

  // GET /members/raids/:id/board — everything one board view needs.
  app.get(apiPrefix + "/:id/board", authenticateToken, async function (req, res) {
    try {
      const raidId = parseInt(req.params.id, 10);
      const raid = await global.client.prisma.raids.findUnique({
        where: { ID: raidId },
        include: {
          RaidInvites: pendingInviteFor(authUser(req).id),
          RaidAttendees: {
            include: { Members: { select: { DisplayName: true, avatar: true } } },
            orderBy: { CreationTime: "asc" } as any,
          },
          RaidSchedulingOption: {
            include: { RaidAvailability: { select: { MemberId: true } } },
            orderBy: { Timestamp: "asc" } as any,
          },
        },
      });

      if (!raid) return res.status(404).send("Raid not found");

      const attending = new Set(raid.RaidAttendees.map((a) => a.MemberId));
      const callerId = authUser(req).id;
      const remindable = new Set(
        raid.Status === 2 && attending.has(callerId) ? membersToRemind(raid, callerId).due : []
      );
      res.send(
        jsonify({
          id: raid.ID,
          title: raid.Title,
          minPlayers: raid.MinPlayers,
          status: raid.Status,
          maxOptions: MAX_SCHEDULING_OPTIONS,
          // Admins may close raids that are still open or picking a time.
          canClose: isAdminId(authUser(req).id) && (raid.Status === 1 || raid.Status === 2),
          attending: attending.has(authUser(req).id),
          invitedBy: inviterName(raid),
          attendees: raid.RaidAttendees.map((a) => ({
            id: a.MemberId,
            name: a.Members?.DisplayName ?? "Unknown",
            avatar: a.Members?.avatar ?? null,
            // Hasn't voted yet, and the caller may ask them to now.
            canRemind: remindable.has(a.MemberId),
          })),
          options: raid.RaidSchedulingOption.map((o) => ({
            id: o.ID,
            time: o.Timestamp,
            selected: !!o.IsSelected,
            voters: o.RaidAvailability.map((a) => a.MemberId).filter((id) => attending.has(id)),
          })),
        })
      );
    } catch (err) {
      log.error("Failed to load raid board:", err);
      res.status(500).send("Failed to load the raid board");
    }
  });

  // POST /members/raids/:id/availability — { optionId, available }
  app.post(
    apiPrefix + "/:id/availability",
    authenticateToken,
    async function (req, res) {
      try {
        const raidId = parseInt(req.params.id, 10);
        const optionId = Number(req.body?.optionId);
        const available = req.body?.available;

        if (!Number.isInteger(optionId) || typeof available !== "boolean") {
          return res.status(400).send("Expected { optionId, available }");
        }

        const denied = await checkSchedulingAttendee(raidId, authUser(req).id);
        if (denied) return res.status(denied.status).send(denied.message);

        const option = await global.client.prisma.raidSchedulingOption.findFirst({
          where: { ID: optionId, RaidId: raidId },
        });
        if (!option) return res.status(404).send("That time is not part of this raid");

        const saved = await RaidScheduler.setAvailability(raidId, authUser(req).id, optionId, available);
        // They left while this request was running.
        if (!saved) return res.status(403).send(NOT_ATTENDING);
        res.status(204).send();
      } catch (err) {
        log.error("Failed to set raid availability:", err);
        res.status(500).send("Failed to save your availability");
      }
    }
  );

  // POST /members/raids/:id/options — { time: ISO-8601 } suggests a new slot
  app.post(apiPrefix + "/:id/options", authenticateToken, async function (req, res) {
    try {
      const raidId = parseInt(req.params.id, 10);
      const time = new Date(req.body?.time);

      if (typeof req.body?.time !== "string" || isNaN(time.getTime())) {
        return res.status(400).send("Expected { time } as an ISO date");
      }
      // Slots are whole minutes, matching the DB's DATETIME(0) and the
      // (RaidId, Timestamp) uniqueness used to spot duplicate suggestions.
      time.setSeconds(0, 0);

      const denied = await checkSchedulingAttendee(raidId, authUser(req).id);
      if (denied) return res.status(denied.status).send(denied.message);

      const option = await RaidScheduler.suggestTime(raidId, authUser(req).id, time);
      res.status(201).send(jsonify({ id: option.ID }));
    } catch (err) {
      if (err instanceof RaidRuleError) return res.status(400).send(err.message);
      log.error("Failed to suggest raid time:", err);
      res.status(500).send("Failed to add that time");
    }
  });

  // POST /members/raids/:id/vote-reminders — DM everyone who still has to vote.
  app.post(apiPrefix + "/:id/vote-reminders", authenticateToken, async function (req, res) {
    try {
      const raidId = parseInt(req.params.id, 10);
      if (isNaN(raidId)) return res.status(400).send("Invalid raid ID");
      res.send(jsonify(await RaidVoteReminders.remind(raidId, authUser(req).id)));
    } catch (err) {
      if (err instanceof RaidRuleError) return res.status(409).send(err.message);
      log.error("Failed to send vote reminders:", err);
      res.status(500).send("Failed to send the reminders");
    }
  });

  // GET /members/raids/:id/invites — who the caller can invite, likely players first.
  app.get(apiPrefix + "/:id/invites", authenticateToken, async function (req, res) {
    try {
      const raidId = parseInt(req.params.id, 10);
      if (isNaN(raidId)) return res.status(400).send("Invalid raid ID");
      const { candidates, remaining } = await RaidInvites.candidates(raidId, authUser(req).id);
      res.send(
        jsonify({
          maxPerSend: MAX_INVITES_PER_SEND,
          remaining,
          members: candidates.map(({ id, name, avatar, raidsTogether, invited }) => ({ id, name, avatar, raidsTogether, invited })),
        })
      );
    } catch (err) {
      if (err instanceof RaidRuleError) return res.status(409).send(err.message);
      log.error("Failed to load invite candidates:", err);
      res.status(500).send("Failed to load the member list");
    }
  });

  // POST /members/raids/:id/invites — { memberIds } sends each of them an invite.
  app.post(apiPrefix + "/:id/invites", authenticateToken, async function (req, res) {
    try {
      const raidId = parseInt(req.params.id, 10);
      const memberIds = req.body?.memberIds;
      if (
        isNaN(raidId) ||
        !Array.isArray(memberIds) ||
        memberIds.length < 1 ||
        memberIds.length > MAX_INVITES_PER_SEND ||
        !memberIds.every((id) => typeof id === "string" && /^\d{17,20}$/.test(id))
      ) {
        return res.status(400).send(`Pick 1 to ${MAX_INVITES_PER_SEND} members to invite`);
      }
      const result = await RaidInvites.invite(raidId, authUser(req).id, memberIds);
      res.send(jsonify({ sent: result.sent.map((m) => m.id), message: describeInvites(result, (m) => m.name) }));
    } catch (err) {
      if (err instanceof RaidRuleError) return res.status(409).send(err.message);
      log.error("Failed to send raid invites:", err);
      res.status(500).send("Failed to send the invites");
    }
  });

  // POST /members/raids/:id/invites/decline — the caller turns down their own invite.
  app.post(apiPrefix + "/:id/invites/decline", authenticateToken, async function (req, res) {
    try {
      const raidId = parseInt(req.params.id, 10);
      if (isNaN(raidId)) return res.status(400).send("Invalid raid ID");
      const { outcome } = await RaidInvites.decline(raidId, authUser(req).id);
      if (outcome === "notInvited") return res.status(404).send("You don't have an invite for this raid");
      if (outcome === "attending") return res.status(409).send("You've already joined this raid");
      res.status(204).send();
    } catch (err) {
      log.error("Failed to decline raid invite:", err);
      res.status(500).send("Failed to decline the invite");
    }
  });

  // POST /members/raids/:id/close — admins only: cancel an open/scheduling raid.
  app.post(apiPrefix + "/:id/close", authenticateAdmin, async function (req, res) {
    try {
      const raidId = parseInt(req.params.id, 10);
      if (isNaN(raidId)) return res.status(400).send("Invalid raid ID");

      await RaidScheduler.closeRaid(raidId, authUser(req).id);
      res.status(204).send();
    } catch (err) {
      if (err instanceof RaidRuleError) {
        const status = err.message === "Raid not found." ? 404 : 409;
        return res.status(status).send(err.message);
      }
      log.error("Failed to close raid:", err);
      res.status(500).send("Failed to close the raid");
    }
  });
}

/** Prisma include: the member's own unanswered invite, with who sent it. */
function pendingInviteFor(memberId: string) {
  return {
    where: { MemberId: memberId, Status: InviteStatus.Pending },
    include: { Inviter: { select: { DisplayName: true } } },
  };
}

/** Who invited the caller, or null without an unanswered invite. */
function inviterName(raid: { RaidInvites: { Inviter: { DisplayName: string | null } }[] }): string | null {
  const invite = raid.RaidInvites[0];
  return invite ? invite.Inviter.DisplayName ?? "Someone" : null;
}

/** Voting is for signed-up members of a raid that is still in scheduling. */
async function checkSchedulingAttendee(
  raidId: number,
  memberId: string
): Promise<{ status: number; message: string } | null> {
  const raid = await global.client.prisma.raids.findUnique({
    where: { ID: raidId },
    include: { RaidAttendees: { where: { MemberId: memberId } } },
  });
  if (!raid) return { status: 404, message: "Raid not found" };
  if (raid.Status !== 2) return { status: 409, message: "This raid is not in scheduling" };
  if (raid.RaidAttendees.length === 0) {
    return { status: 403, message: NOT_ATTENDING };
  }
  return null;
}
