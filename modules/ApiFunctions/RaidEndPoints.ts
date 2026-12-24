import type { Express } from "express";
import { authenticateAdmin, jsonify, authUser } from "./Helpers";
import { createLogger } from "../../utils/logger";
import { ADMIN_MAX_MIN_PLAYERS, minPlayersProblem, titleProblem } from "../RaidModule";
import { RaidScheduler } from "../RaidScheduler";

const log = createLogger("RaidEndPoints");

function toRaidDto(raid: any) {
  return {
    id: raid.ID,
    title: raid.Title,
    minPlayers: raid.MinPlayers,
    creationTime: raid.CreationTime,
    status: raid.Status,
    lastActivity: raid.LastActivity,
    creatorId: raid.Creator,
    creatorName: raid.Members?.DisplayName ?? raid.Creator,
    attending: raid._count?.RaidAttendees ?? 0,
  };
}

export function raidEndPoints(app: Express) {
  const apiPrefix = "/admin/";

  // GET /admin/raids — list all raids
  app.get(apiPrefix + "raids", authenticateAdmin, async function (req, res) {
    try {
      const raids = await global.client.prisma.raids.findMany({
        include: {
          Members: { select: { DisplayName: true } },
          _count: { select: { RaidAttendees: true } },
        },
        orderBy: { CreationTime: "desc" } as any,
      });

      res.send(jsonify(raids.map(toRaidDto)));
    } catch (err) {
      log.error("Failed to fetch raids:", err);
      res.status(500).send("Failed to load raids");
    }
  });

  // POST /admin/raids — create a new raid
  app.post(apiPrefix + "raids", authenticateAdmin, async function (req, res) {
    try {
      const { title, minPlayers } = req.body;

      if (!title || minPlayers == null) {
        return res.status(400).send("Missing required fields: title, minPlayers");
      }
      const problem = titleProblem(title) ?? minPlayersProblem(Number(minPlayers), ADMIN_MAX_MIN_PLAYERS);
      if (problem) return res.status(400).send(problem);

      const user = authUser(req);
      const creatorId: string = user?.id ?? "admin";

      const raid = await global.client.prisma.raids.create({
        data: {
          Title: title,
          MinPlayers: Number(minPlayers),
          Creator: creatorId,
          CreationTime: new Date(),
          Status: 1,
        },
        include: {
          Members: { select: { DisplayName: true } },
          _count: { select: { RaidAttendees: true } },
        },
      });

      res.status(201).send(jsonify(toRaidDto(raid)));
    } catch (err) {
      log.error("Failed to create raid:", err);
      res.status(500).send("Failed to create raid");
    }
  });

  // PUT /admin/raids/:id — update a raid
  app.put(apiPrefix + "raids/:id", authenticateAdmin, async function (req, res) {
    try {
      const raidId = parseInt(req.params.id, 10);
      const { title, minPlayers, status } = req.body;

      const problem =
        (title !== undefined ? titleProblem(title) : null) ??
        (minPlayers !== undefined ? minPlayersProblem(Number(minPlayers), ADMIN_MAX_MIN_PLAYERS) : null) ??
        // 0 is the website's "closed", 5 an old custom raid.
        (status !== undefined && !/^[0-5]$/.test(String(status)) ? "Invalid status" : null);
      if (problem) return res.status(400).send(problem);

      const updateData: any = {};
      if (title !== undefined) updateData.Title = title;
      if (minPlayers !== undefined) updateData.MinPlayers = Number(minPlayers);
      if (status !== undefined) updateData.Status = Number(status);
      // An admin edit (e.g. reopening an expired raid) counts as activity, so
      // the raid gets a fresh RAID_EXPIRY_DAYS instead of re-expiring at once.
      updateData.LastActivity = new Date();

      const raid = await global.client.prisma.raids.update({
        where: { ID: raidId },
        data: updateData,
        include: {
          Members: { select: { DisplayName: true } },
          _count: { select: { RaidAttendees: true } },
        },
      });

      // A status change can take a confirmed raid off the calendar (or put it
      // back), and a new title renames its event. Not awaited: the admin
      // answer must not wait on Google.
      if (status !== undefined || title !== undefined) void RaidScheduler.syncGoogleCalendar(raidId);

      res.send(jsonify(toRaidDto(raid)));
    } catch (err) {
      if ((err as any)?.code === "P2025") return res.status(404).send("Raid not found");
      log.error("Failed to update raid:", err);
      res.status(500).send("Failed to update raid");
    }
  });

  // DELETE /admin/raids/:id — delete a raid and its attendees
  app.delete(apiPrefix + "raids/:id", authenticateAdmin, async function (req, res) {
    try {
      const raidId = parseInt(req.params.id, 10);

      // Attendees first, the lock order of voting and RaidModule.leaveRaid():
      // the opposite order could deadlock with them.
      await global.client.prisma.$transaction([
        global.client.prisma.raidAttendees.deleteMany({ where: { RaidId: raidId } }),
        global.client.prisma.raidAvailability.deleteMany({
          where: {
            RaidSchedulingOption: { RaidId: raidId },
          },
        }),
        global.client.prisma.raidSchedulingOption.deleteMany({ where: { RaidId: raidId } }),
        global.client.prisma.raidInvites.deleteMany({ where: { RaidId: raidId } }),
        global.client.prisma.raids.delete({ where: { ID: raidId } }),
      ]);
      RaidScheduler.removeFromGoogleCalendar(raidId);

      res.status(204).send();
    } catch (err) {
      if ((err as any)?.code === "P2025") return res.status(404).send("Raid not found");
      log.error("Failed to delete raid:", err);
      res.status(500).send("Failed to delete raid");
    }
  });
}
