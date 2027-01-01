import { flagsPassedAtBooking } from "../utils/raidReminderTiers";
import {
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  MessageCreateOptions,
  User,
} from "discord.js";
import { RaidAttendees, Raids, RaidSchedulingOption } from "@prisma/client";
import { RaidEmbeds } from "./RaidEmbeds";
import { RaidModule } from "./RaidModule";
import { ChannelUpdates } from "./ChannelUpdates";
import { createLogger } from "../utils/logger";
import { envInt, requiredEnv } from "../utils/config";
import { GoogleCalendar } from "./GoogleCalendar";

const log = createLogger("RaidScheduler");

/**
 * Discord select menus hold at most 25 options, and the DM voting menu lists
 * every option of a raid — so that's the cap on suggestions per raid.
 */
export const MAX_SCHEDULING_OPTIONS = 25;

/**
 * Starts the description of every Discord event made for a booked raid.
 * statistics.ts recognises raids by it, so it doesn't announce them.
 */
export const RAID_EVENT_DESCRIPTION = "Raid scheduled via FlamingPalm.";

/** Open/Scheduling raids with no activity for this many days are expired. */
export const RAID_EXPIRY_DAYS = envInt("RAID_EXPIRY_DAYS", 21, 1, 365);

/**
 * What the Google Calendar should hold for a raid: its event while it is
 * Scheduled (3) at a selected time, nothing in any other state. Pure, for tests.
 */
export function calendarActionFor(
  raid: Pick<Raids, "Status"> & { RaidSchedulingOption: Pick<RaidSchedulingOption, "IsSelected" | "Timestamp">[] }
): { action: "add"; start: Date } | { action: "remove" } {
  const start = raid.RaidSchedulingOption.find((o) => o.IsSelected)?.Timestamp;
  return raid.Status === 3 && start ? { action: "add", start } : { action: "remove" };
}

/** A rule the caller broke (not a server fault) — safe to show to the user. */
export class RaidRuleError extends Error {}

export abstract class RaidScheduler {
  static async getRaid(raidId: number) {
    return global.client.prisma.raids.findFirst({
      include: {
        RaidAttendees: true,
        RaidSchedulingOption: true,
      },
      where: {
        ID: raidId,
        Status: 2,
      },
    });
  }

  static async SchedulingCreationCheck(raidId: number) {
    log.info("Checking if raid is ready for scheduling");
    let raid = await global.client.prisma.raids.findFirst({
      include: {
        RaidAttendees: true,
      },
      where: {
        ID: raidId,
        Status: 1,
      },
    });

    if (raid == null) {
      log.warn("Raid not found");
      return;
    }

    log.info(
      "Raid found with " +
        raid.RaidAttendees.length +
        " attendees out of " +
        RaidEmbeds.minPlayers(raid) +
        " required"
    );
    // A null MinPlayers used to compare as 0, starting scheduling at one sign-up.
    if (raid.RaidAttendees.length >= RaidEmbeds.minPlayers(raid)) {
      log.info("Raid is starting scheduling");

      // No default slots: members suggest their own times (DM button, raid
      // board or the AI). Each new suggestion is sent to every attendee
      // (see suggestTime), so the first one is what opens the vote.
      // Claimed with a conditional update: two people joining at the same moment
      // both get here, and only one of them may send everyone the DMs.
      const claimed = await global.client.prisma.raids.updateMany({
        where: { ID: raidId, Status: 1 },
        data: { Status: 2 },
      });
      if (claimed.count > 0) await this.SendSchedulingMessage(raidId);
    }
  }

  static async AddSingleSchedulingOptionToRaid(raidId: number, timestamp: Date) {
    // Guard against duplicates: if this raid already has an option at the exact
    // same time, return it instead of creating a second identical row. Without
    // this, a double-submit (retry after an error, double-click, or suggesting
    // a time that already exists) creates duplicate "No votes" entries.
    const existing =
      await global.client.prisma.raidSchedulingOption.findFirst({
        where: { RaidId: raidId, Timestamp: timestamp },
      });
    if (existing) {
      log.info(
        "Scheduling option already exists for raid " +
          raidId +
          " at " +
          timestamp.toISOString() +
          "; skipping duplicate"
      );
      return existing;
    }

    const lastSchedulingOption =
      await global.client.prisma.raidSchedulingOption.findFirst({
        where: { RaidId: raidId },
        orderBy: { ID: "desc" },
      });

    let lastOption = lastSchedulingOption?.Option ?? "@"; // '@' is ASCII before 'A'
    let nextOption = String.fromCharCode(lastOption.charCodeAt(0) + 1);

    try {
      return await global.client.prisma.raidSchedulingOption.create({
        data: {
          RaidId: raidId,
          Timestamp: timestamp,
          Option: nextOption,
        },
      });
    } catch (error: any) {
      // P2002 = unique constraint violation on (RaidId, Timestamp). This closes
      // the race the findFirst check above can't: two concurrent executions
      // (e.g. a replayed gateway interaction) both passing the check and racing
      // to insert. The DB rejects the second; return the row that won.
      if (error?.code === "P2002") {
        log.info(
          "Duplicate scheduling option rejected by DB for raid " +
            raidId +
            " at " +
            timestamp.toISOString() +
            "; returning existing"
        );
        const winner = await global.client.prisma.raidSchedulingOption.findFirst({
          where: { RaidId: raidId, Timestamp: timestamp },
        });
        // Gone again (deleted in between): surface the original error rather
        // than return null to callers that use the option straight away.
        if (winner) return winner;
      }
      throw error;
    }
  }

  /**
   * Adds a member-suggested time to a scheduling raid and counts the suggester
   * in on it. Shared by the DM "Suggest Custom Time" modal and the Activity
   * board. Everyone gets a fresh DM menu (Discord won't update menus that were
   * already sent) and LFG hears about it; then consensus is re-checked, since
   * the suggester's own vote may have been the last one a slot needed.
   */
  static async suggestTime(raidId: number, memberId: string, timestamp: Date) {
    const raid = await this.getRaid(raidId);
    if (raid == null) {
      throw new RaidRuleError("This raid is not in scheduling.");
    }
    if (!raid.RaidAttendees.some((a) => a.MemberId === memberId)) {
      throw new RaidRuleError("You're not signed up for this raid anymore.");
    }
    if (timestamp.getTime() <= Date.now()) {
      throw new RaidRuleError("That time is in the past.");
    }
    const exists = raid.RaidSchedulingOption.some(
      (o) => o.Timestamp?.getTime() === timestamp.getTime()
    );
    if (!exists && raid.RaidSchedulingOption.length >= MAX_SCHEDULING_OPTIONS) {
      throw new RaidRuleError(
        `This raid already has ${MAX_SCHEDULING_OPTIONS} times to pick from.`
      );
    }

    const option = await this.AddSingleSchedulingOptionToRaid(raidId, timestamp);

    if (!(await this.changeVotes(raidId, memberId, { add: [option.ID] }))) {
      throw new RaidRuleError("You're not signed up for this raid anymore.");
    }
    await RaidModule.touchRaid(raidId);

    if (!exists) {
      if (RaidEmbeds.raidBoardUrl(raidId)) {
        await this.SendNewTimeDMs(raid, option.ID, timestamp, memberId);
      } else {
        await this.SendSchedulingDMs(raidId);
      }
      const unix = Math.floor(timestamp.getTime() / 1000);
      global.client.lfg
        .send({
          content: `<@${memberId}> suggested a new time for **${RaidEmbeds.safeTitle(raid)}**: <t:${unix}:F> (<t:${unix}:R>)! Check your DMs or the raid board to update your vote.`,
        })
        .catch((e) => log.error("Failed to send custom time suggestion to lfg:", e));
    }

    await this.recheckRaid(raidId);
    return option;
  }

  /**
   * The one way to write votes: removes, then adds, a member's votes on options
   * of this raid. Returns false, changing nothing, when they aren't signed up.
   *
   * Locking the sign-up row makes overlapping votes by one member take turns,
   * so the result is never a mix of two, and stops the member leaving halfway,
   * which would leave their vote behind. Always lock that row before the votes,
   * as RaidModule.leaveRaid() and the raid delete do: the opposite order could
   * deadlock with them.
   */
  static async changeVotes(
    raidId: number,
    memberId: string,
    { remove = [], add = [] }: { remove?: number[]; add?: number[] }
  ): Promise<boolean> {
    // Read committed: the default level also locks the gaps next to deleted
    // votes, so members voting at the same moment would deadlock on each other's.
    return global.client.prisma.$transaction(async (tx) => {
      const attending = await tx.$queryRaw<unknown[]>`
        SELECT MemberId FROM RaidAttendees WHERE RaidId = ${raidId} AND MemberId = ${memberId} FOR UPDATE`;
      if (attending.length === 0) return false;
      if (remove.length > 0) {
        await tx.raidAvailability.deleteMany({
          where: { MemberId: memberId, SchedulingOptionId: { in: remove } },
        });
      }
      if (add.length > 0) {
        await tx.raidAvailability.createMany({
          data: add.map((optionId) => ({ MemberId: memberId, SchedulingOptionId: optionId })),
          // Already voted for it: keep that vote.
          skipDuplicates: true,
        });
      }
      return true;
    }, { isolationLevel: "ReadCommitted" });
  }

  /**
   * Marks one member available (or not) for one option, then re-checks consensus.
   * Returns false when they aren't signed up (anymore).
   */
  static async setAvailability(
    raidId: number,
    memberId: string,
    optionId: number,
    available: boolean
  ): Promise<boolean> {
    const saved = await this.changeVotes(raidId, memberId, available ? { add: [optionId] } : { remove: [optionId] });
    if (!saved) return false;
    await RaidModule.touchRaid(raidId);
    await this.recheckRaid(raidId);
    return true;
  }

  /** Runs the consensus check for one raid right away, if it is still scheduling. */
  static async recheckRaid(raidId: number) {
    const raid = await this.getRaid(raidId);
    if (raid) await this.scheduleRaid(raid);
  }

  static async SendSchedulingMessage(raidId: number) {
    let raid = await this.getRaid(raidId);
    if (raid == null) {
      log.warn("Raid not found for scheduling message: " + raidId);
      return;
    }

    await this.SendSchedulingDMs(raidId);

    global.client.lfg
      .send(RaidEmbeds.buildSchedulingStarted(raid))
      .catch((err) => log.error("Failed to send scheduling update to lfg:", err));
  }

  /**
   * Returns the scheduling-option IDs a member previously marked themselves
   * available for, restricted to the given raid's options. Used to pre-select
   * those options when (re)building the member's voting select menu so an
   * existing vote isn't visually lost — and, on resend, not accidentally wiped
   * when the member re-submits.
   */
  static async getMemberSelectedOptionIds(
    memberId: string,
    optionIds: number[]
  ): Promise<number[]> {
    if (optionIds.length === 0) return [];
    const rows = await global.client.prisma.raidAvailability.findMany({
      where: { MemberId: memberId, SchedulingOptionId: { in: optionIds } },
      select: { SchedulingOptionId: true },
    });
    return rows.map((r) => r.SchedulingOptionId);
  }

  /**
   * (Re)sends the scheduling DM — embed + fresh select menu of all current
   * options — to every attendee of a raid. Used both when scheduling first
   * opens and when a new option (e.g. a custom suggested time) is added, since
   * Discord does not retroactively update select menus in already-sent DMs.
   * The select menu is built per-attendee so each person's existing votes come
   * back pre-selected.
   */
  static async SendSchedulingDMs(raidId: number) {
    // const, so the callbacks below see it as non-null after the check.
    const raid = await this.getRaid(raidId);
    if (raid == null) {
      log.warn("Raid not found for scheduling DMs: " + raidId);
      return;
    }

    raid.RaidAttendees.forEach((attendee) => {
      this.buildSchedulingDM(raid, attendee.MemberId)
        .then((dm) => {
          return global.client.users
            .fetch(attendee.MemberId)
            .then((user) => {
              user
                .send(dm)
                .catch((err) => {
                  global.client.log(
                    "Error sending scheduling message for raid " +
                      raid.ID +
                      "  to <@" +
                      user.id +
                      ">"
                  );
                  global.client.lfg.send({
                    content: `<@${user.id}>, I couldn't DM you the scheduling options for **${RaidEmbeds.safeTitle(raid)}**! Please allow DMs from this server in your privacy settings, then ask an admin to run \`/raid-resend raid:${raid.ID}\` for you.`
                  }).catch(e => log.error("Failed to send DM failure notification to lfg:", e));
                  log.error("Error sending scheduling message:", err);
                });
            });
        })
        .catch((err) =>
          log.error(
            "Failed to prepare scheduling DM for user " +
              attendee.MemberId +
              ":",
            err
          )
        );
    });
  }

  /**
   * The full scheduling DM for one member: embed, voting menu with their
   * existing votes pre-selected, and the action row (incl. raid board link).
   */
  static async buildSchedulingDM(
    raid: Raids & { RaidSchedulingOption: RaidSchedulingOption[]; RaidAttendees: RaidAttendees[] },
    memberId: string
  ): Promise<MessageCreateOptions> {
    const optionIds = raid.RaidSchedulingOption.map((o) => o.ID);
    const selected = await this.getMemberSelectedOptionIds(memberId, optionIds);
    // Until someone suggests a time there is nothing to vote on, and Discord
    // rejects a select menu without options: send only the buttons.
    const components =
      optionIds.length > 0
        ? [
            RaidEmbeds.buildSchedulingSelectMenu(raid.ID, raid.RaidSchedulingOption, selected),
            RaidEmbeds.buildSchedulingActionRow(raid.ID),
          ]
        : [RaidEmbeds.buildSchedulingActionRow(raid.ID)];
    return {
      embeds: [RaidEmbeds.buildSchedulingMessage(raid)],
      components,
    } as MessageCreateOptions;
  }

  /**
   * Tells every attendee (except the suggester) about a new time with a Yes
   * button and a link to the raid board, instead of re-sending each of them a full voting menu.
   */
  static async SendNewTimeDMs(
    raid: Raids & { RaidAttendees: RaidAttendees[] },
    optionId: number,
    timestamp: Date,
    suggesterId: string
  ) {
    const notice = RaidEmbeds.buildNewTimeNotice(raid, optionId, timestamp, suggesterId);
    for (const attendee of raid.RaidAttendees) {
      if (attendee.MemberId === suggesterId) continue;
      global.client.users
        .fetch(attendee.MemberId)
        .then((user) => user.send(notice))
        .catch((err) => log.error("Failed to send new-time notice to " + attendee.MemberId + ":", err));
    }
  }

  /** Resends one member's voting DM. Returns "success", or why it didn't arrive. */
  static async resendRaid(raidID: number, user: User) {
    let raid = await this.getRaid(raidID);
    if (raid == null) {
      log.warn("Raid not found for resend: " + raidID);
      return "Raid not found";
    }

    const dm = await this.buildSchedulingDM(raid, user.id);
    try {
      await user.send(dm);
    } catch (err) {
      log.error("Failed to resend scheduling message:", err);
      return `Couldn't send the DM: ${err}`;
    }
    return "success";
  }

  static async checkSchedules() {
    log.info("Collecting scheduling raids");
    let raids = await global.client.prisma.raids.findMany({
      include: {
        RaidAttendees: true,
        RaidSchedulingOption: true,
      },
      where: { Status: 2 },
    });

    for (const raid of raids) {
      await this.scheduleRaid(raid);
    }
  }

  static async scheduleRaid(
    raid: Raids & {
      RaidAttendees: RaidAttendees[];
      RaidSchedulingOption: RaidSchedulingOption[];
    }
  ) {
    log.info("Collecting raid " + raid.ID);
    let votes = await this.CollectSchedulingVotes(raid);
    let consensusVotes = new Map<RaidSchedulingOption, string[]>();
    const now = new Date().getTime();
    votes.forEach((value, key) => {
      // Only schedule a slot that is still in the future — a slot whose time has
      // already passed can't be played even if it reached enough votes. (Slots
      // can outlive their time now that raids stay open until every slot passes.)
      if (value.length >= RaidEmbeds.minPlayers(raid) && key.Timestamp !== null && key.Timestamp.getTime() > now) {
        consensusVotes.set(key, value);
      }
    });
    if (consensusVotes.size > 0) {
      for (const key of consensusVotes.keys()) {
        let existingRaid =
          await global.client.prisma.raidSchedulingOption.findFirst({
            where: {
              Timestamp: key.Timestamp,
              IsSelected: true,
              // A cancelled or reopened raid keeps its selected option, but no longer takes the slot.
              Raids: { Status: 3 },
            },
          });
        if (existingRaid == null) {
          log.info("Creating raid for " + key.Timestamp);
          await this.CreateRaid(key, raid);
          return;
        } else {
          log.info("Raid already exists for " + key.Timestamp);
        }
      }
    } else {
      log.info("No consensus reached for raid " + raid.ID);
      // Only cancel once every proposed timeslot is in the past. As long as any
      // slot (seeded or custom-suggested) is still upcoming, keep the raid open
      // so people can still reach consensus on it — otherwise suggesting a later
      // time would be pointless if the original earliest-slot deadline had passed.
      // Options without a time can never be played, so they don't keep it open.
      const latestTimestamp = Math.max(
        ...raid.RaidSchedulingOption.flatMap((o) => (o.Timestamp ? [o.Timestamp.getTime()] : []))
      );
      if (
        raid.RaidSchedulingOption.length > 0 &&
        new Date().getTime() > latestTimestamp
      ) {
        log.info("Cancelling raid " + raid.ID);
        await this.cancelRaid(raid);
      }
    }
  }

  static async CollectSchedulingVotes(
    raid: Raids & {
      RaidAttendees: { MemberId: string }[];
      RaidSchedulingOption: RaidSchedulingOption[];
    }
  ) {
    let votes = new Map<RaidSchedulingOption, string[]>();
    // Votes of people who left before leaveRaid() cleaned them up don't count.
    const attending = new Set(raid.RaidAttendees.map((a) => a.MemberId));

    // Fetch all availability for all options of this raid
    const optionsWithAvailability = await global.client.prisma.raidSchedulingOption.findMany({
      where: { RaidId: raid.ID },
      include: { RaidAvailability: true }
    });

    optionsWithAvailability.forEach(option => {
      // Find the original option object to use as key
      const originalOption = raid.RaidSchedulingOption.find(o => o.ID === option.ID);
      if (originalOption) {
        votes.set(originalOption, option.RaidAvailability.map(a => a.MemberId).filter(id => attending.has(id)));
      }
    });

    return votes;
  }

  static async CreateRaid(
    key: RaidSchedulingOption,
    raid: Raids & {
      RaidAttendees: RaidAttendees[];
      RaidSchedulingOption: RaidSchedulingOption[];
    }
  ) {
    // Consensus only picks options with a time (see checkSchedules); assert it
    // before claiming, so a bad call can't leave a raid "scheduled" at no time.
    const startTime = key.Timestamp;
    if (!startTime) throw new Error(`CreateRaid: option ${key.ID} of raid ${raid.ID} has no time`);
    const title = RaidEmbeds.title(raid);

    // Claim the raid atomically: votes now arrive from the DM menu, the board
    // and the periodic check, and two of those can reach consensus at the same
    // moment. Only the caller that flips 2 → 3 sends the confirmations.
    // One transaction, so a failure can't leave it Scheduled without a time:
    // it stays in Status 2 and the next check tries again.
    const claimed = await global.client.prisma.$transaction(async (tx) => {
      const { count } = await tx.raids.updateMany({
        where: { ID: raid.ID, Status: 2 },
        data: { Status: 3, ...flagsPassedAtBooking(startTime, new Date()) },
      });
      if (count === 0) return false;
      await tx.raidSchedulingOption.update({
        where: { ID: key.ID },
        data: { IsSelected: true },
      });
      return true;
    });
    if (!claimed) {
      log.info("Raid " + raid.ID + " was already scheduled by another check");
      return;
    }

    // Surface the confirmed raid on the server's Events tab. External events
    // require both an end time and a location; we run 2h from the chosen start
    // and point at the LFG channel. Non-fatal: a failure here must not block the
    // confirmation DMs/announcement below.
    try {
      const guild = await global.client.guilds.fetch(process.env.GUILD_ID!);
      const start = startTime;
      const end = new Date(start.getTime() + 2 * 60 * 60 * 1000);
      await guild.scheduledEvents.create({
        name: title,
        scheduledStartTime: start,
        scheduledEndTime: end,
        privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
        entityType: GuildScheduledEventEntityType.External,
        entityMetadata: { location: `#${global.client.lfg?.name ?? "lfg"}` },
        description: `${RAID_EVENT_DESCRIPTION} Participants: ${raid.RaidAttendees.length}`,
      });
    } catch (err) {
      log.error(
        "Failed to create Discord scheduled event for raid " + raid.ID + ":",
        err
      );
    }

    // Also add it to the FlamingPalm Google Calendar (off unless configured).
    // Fire-and-forget: the API round trips must not delay the confirmations.
    if (GoogleCalendar.isEnabled()) {
      this.addToGoogleCalendar(raid, title, startTime).catch((err) =>
        log.error("Failed to add raid " + raid.ID + " to Google Calendar:", err)
      );
    }

    const embed = RaidEmbeds.buildScheduledMessage(raid, startTime);

    raid.RaidAttendees.forEach((attendee) => {
      global.client.users
        .fetch(attendee.MemberId)
        .then((user) => {
          user
            .send({ embeds: [embed] })
            .catch((err) =>
              log.error(
                "Failed to send raid scheduled DM to " + attendee.MemberId + ":",
                err
              )
            );
        })
        .catch((err) =>
          log.error(
            "Failed to fetch user " + attendee.MemberId + " for raid DM:",
            err
          )
        );
    });
    global.client.log(
      "Raid scheduled: " +
        raid.Title +
        " at <t:" +
        Math.floor(startTime.getTime() / 1000) +
        ":F>"
    );
    global.client.lfg
      .send({ embeds: [embed] })
      .catch((err) => log.error("Failed to send raid scheduled embed to lfg:", err));
  }

  /** Names the attendees by server display name (falling back to username). */
  private static async addToGoogleCalendar(
    raid: Raids & { RaidAttendees: RaidAttendees[] },
    title: string,
    start: Date
  ) {
    const guild = await global.client.guilds.fetch(requiredEnv("GUILD_ID"));
    const participants = await Promise.all(
      raid.RaidAttendees.map((a) =>
        guild.members
          .fetch(a.MemberId)
          .then((m) => m.displayName)
          .catch(() => "unknown member")
      )
    );
    await GoogleCalendar.addRaid({
      raidId: raid.ID,
      title,
      start,
      participants,
      location: `Discord #${global.client.lfg?.name ?? "lfg"}`,
    });
  }

  /**
   * Takes a raid off the Google Calendar after it left the Scheduled state
   * (cancelled, closed, expired, deleted). Fire-and-forget and never throws:
   * the Discord flow must not wait on, or fail because of, the calendar.
   * Raids that never got an event are a harmless 404.
   */
  static removeFromGoogleCalendar(raidId: number): void {
    if (!GoogleCalendar.isEnabled()) return;
    GoogleCalendar.removeRaid(raidId).catch((err) =>
      log.error("Failed to remove raid " + raidId + " from Google Calendar:", err)
    );
  }

  /**
   * Brings a raid's calendar event in line with the database after an edit
   * that may change its state, title or time (the admin API): adds or updates
   * the event while it is Scheduled, removes it otherwise. Never throws.
   */
  static async syncGoogleCalendar(raidId: number): Promise<void> {
    if (!GoogleCalendar.isEnabled()) return;
    try {
      const raid = await global.client.prisma.raids.findUnique({
        where: { ID: raidId },
        include: { RaidAttendees: true, RaidSchedulingOption: { where: { IsSelected: true } } },
      });
      const plan = raid ? calendarActionFor(raid) : { action: "remove" as const };
      if (raid && plan.action === "add") {
        await this.addToGoogleCalendar(raid, RaidEmbeds.title(raid), plan.start);
      } else {
        await GoogleCalendar.removeRaid(raidId);
      }
    } catch (err) {
      log.error("Failed to sync raid " + raidId + " to Google Calendar:", err);
    }
  }

  /**
   * Expires Open (1) and Scheduling (2) raids with no activity for
   * RAID_EXPIRY_DAYS: they move to Status 4, which drops them from /raids,
   * the raid board and the scheduling check. Each raid is claimed with a
   * conditional update, so a vote landing mid-run (or an overlapping instance
   * during a deploy) keeps the raid alive and nobody is notified twice.
   */
  static async expireStaleRaids() {
    const cutoff = new Date(Date.now() - RAID_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    const stale = await global.client.prisma.raids.findMany({
      include: { RaidAttendees: true },
      where: { Status: { in: [1, 2] }, LastActivity: { lt: cutoff } },
    });

    let expiredOpen = false;
    for (const raid of stale) {
      const claimed = await global.client.prisma.raids.updateMany({
        where: { ID: raid.ID, Status: raid.Status, LastActivity: { lt: cutoff } },
        data: { Status: 4 },
      });
      if (claimed.count === 0) continue;
      if (raid.Status === 1) expiredOpen = true;
      this.removeFromGoogleCalendar(raid.ID);

      log.info(`Expired raid ${raid.ID} (${raid.Title}): no activity since ${raid.LastActivity.toISOString()}`);
      global.client.log(
        `Raid ${raid.ID} expired after ${RAID_EXPIRY_DAYS} days without activity: ${raid.Title}`
      );

      const phase = raid.Status === 1 ? "sign-ups" : "time picking";
      this.notifyClosed(
        raid,
        "Raid expired",
        `Nothing happened on this raid (${phase}) for ${RAID_EXPIRY_DAYS} days, so it has been closed. ` +
          "To try again, create a new raid with `/create-raid`."
      );
    }

    // The raid channel's sign-up list is a snapshot; post a fresh one so the
    // dropdown stops offering raids that are gone.
    if (expiredOpen) {
      ChannelUpdates.MessageWithRaid("Raids without activity for " + RAID_EXPIRY_DAYS + " days have been closed.").catch(
        (err) => log.error("Failed to send raid channel update after expiry:", err)
      );
    }
  }

  /**
   * An admin closes an Open or Scheduling raid from the raid board: it moves
   * to Status 4 (gone from /raids, the board and the scheduling check) and
   * everyone signed up is told. Claimed with a conditional update, so two
   * admins pressing at once, or consensus landing first, close it at most once.
   */
  static async closeRaid(raidId: number, adminId: string) {
    const raid = await global.client.prisma.raids.findUnique({
      where: { ID: raidId },
      include: { RaidAttendees: true },
    });
    if (!raid) throw new RaidRuleError("Raid not found.");

    const claimed = await global.client.prisma.raids.updateMany({
      where: { ID: raidId, Status: { in: [1, 2] } },
      data: { Status: 4 },
    });
    if (claimed.count === 0) {
      throw new RaidRuleError("This raid is no longer open or picking a time.");
    }

    this.removeFromGoogleCalendar(raid.ID);
    log.info(`Raid ${raid.ID} (${raid.Title}) closed by admin ${adminId}`);
    global.client.log(`Raid ${raid.ID} closed by <@${adminId}>: ${raid.Title}`);
    this.notifyClosed(
      raid,
      "Raid closed",
      "An admin has closed this raid. To try again, create a new raid with `/create-raid`."
    );
    if (raid.Status === 1) {
      ChannelUpdates.MessageWithRaid(`Raid closed: **${RaidEmbeds.safeTitle(raid)}**`).catch((err) =>
        log.error("Failed to send raid channel update after closing:", err)
      );
    }
  }

  /** DMs every attendee of a raid that was expired or closed. Fire-and-forget. */
  private static notifyClosed(
    raid: Raids & { RaidAttendees: RaidAttendees[] },
    heading: string,
    description: string
  ) {
    const embed = RaidEmbeds.buildClosedMessage(heading, raid, description);
    for (const attendee of raid.RaidAttendees) {
      global.client.users
        .fetch(attendee.MemberId)
        .then((user) => user.send({ embeds: [embed] }))
        .catch((err) =>
          log.error("Failed to send raid closed DM to " + attendee.MemberId + ":", err)
        );
    }
  }

  static async cancelRaid(
    raid: Raids & {
      RaidAttendees: RaidAttendees[];
      RaidSchedulingOption: RaidSchedulingOption[];
    }
  ) {
    // Claimed with a conditional update: overlapping checks can both get here,
    // and only one of them may send everyone the DMs.
    const claimed = await global.client.prisma.raids.updateMany({
      where: { ID: raid.ID, Status: 2 },
      data: { Status: 4 },
    });
    if (claimed.count === 0) return;

    const embed = RaidEmbeds.buildClosedMessage(
      "No time found",
      raid,
      "None of the suggested times suited enough players, so this raid is cancelled. To try again, join or create a new raid."
    );
    raid.RaidAttendees.forEach((attendee) => {
      global.client.users
        .fetch(attendee.MemberId)
        .then((user) => {
          user
            .send({ embeds: [embed] })
            .catch((err) =>
              log.error(
                "Failed to send raid cancelled DM to " + attendee.MemberId + ":",
                err
              )
            );
        })
        .catch((err) =>
          log.error(
            "Failed to fetch user " + attendee.MemberId + " for cancellation DM:",
            err
          )
        );
    });
    this.removeFromGoogleCalendar(raid.ID);
    global.client.log("Raid " + raid.ID + " failed scheduling: " + raid.Title);
  }
}
