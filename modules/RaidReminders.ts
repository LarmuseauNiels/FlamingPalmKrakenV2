import { Raids } from "@prisma/client";
import { FpgClient } from "../components/FpgClient";
import { createLogger } from "../utils/logger";
import { currentTier, flagsCoveredBy, REMINDER_TIERS } from "../utils/raidReminderTiers";
import { RaidEmbeds } from "./RaidEmbeds";
import { scheduleJob } from "../utils/scheduleJob";

const log = createLogger("RaidReminders");

/**
 * DMs every attendee one day, two hours and RAID_REMINDER_MINUTES before a
 * scheduled raid starts (REMINDER_TIERS). The last one links to the raid voice
 * channel (RAID_VOICE_CHANNEL_ID, else the LFG channel).
 * Each reminder is claimed via its flag on Raids before sending, so restarts
 * and overlapping instances during a deploy never send it twice. Reminders
 * missed while the bot was down are caught up with a single DM, as long as the
 * raid hasn't started yet.
 */
async function sendDueReminders(): Promise<void> {
  const now = new Date();
  const horizon = new Date(now.getTime() + Math.max(...REMINDER_TIERS.map((t) => t.minutes)) * 60 * 1000);

  const raids = await global.client.prisma.raids.findMany({
    where: {
      Status: 3,
      ReminderSent: false,
      RaidSchedulingOption: { some: { IsSelected: true, Timestamp: { gt: now, lte: horizon } } },
    },
    include: {
      RaidAttendees: true,
      RaidSchedulingOption: { where: { IsSelected: true } },
    },
  });

  for (const raid of raids) {
    // The query only matches selected options with a future Timestamp.
    const start = raid.RaidSchedulingOption[0].Timestamp!;
    const tier = currentTier(start, now);
    if (!tier || raid[tier.flag]) continue;

    const claimed = await global.client.prisma.raids.updateMany({
      where: { ID: raid.ID, [tier.flag]: false },
      data: flagsCoveredBy(tier),
    });
    if (claimed.count === 0) continue;

    await remindRaid(raid, start, raid.RaidAttendees.map((a) => a.MemberId), tier.early);
  }
}

async function remindRaid(raid: Pick<Raids, "ID" | "Title">, start: Date, memberIds: string[], early: boolean): Promise<void> {
  const unix = Math.floor(start.getTime() / 1000);
  // Nobody joins voice hours ahead: early reminders link to LFG instead.
  const voiceId = early ? undefined : process.env.RAID_VOICE_CHANNEL_ID;
  const channelId = voiceId || global.client.lfg?.id;

  const message = RaidEmbeds.buildReminderMessage({ raid, start, memberIds, channelId, isVoice: !!voiceId, early });

  const failed: string[] = [];
  await Promise.all(
    memberIds.map(async (memberId) => {
      try {
        const user = await global.client.users.fetch(memberId);
        await user.send(message);
      } catch (err) {
        log.warn(`Couldn't DM raid reminder for raid ${raid.ID} to ${memberId}:`, err);
        failed.push(memberId);
      }
    })
  );

  // Members with DMs closed still deserve the heads-up.
  if (failed.length > 0 && global.client.lfg) {
    await global.client.lfg
      .send({ content: `${failed.map((id) => `<@${id}>`).join(" ")} — **${RaidEmbeds.safeTitle(raid)}** starts <t:${unix}:R>!` })
      .catch((err) => log.error("Failed to post raid reminder fallback in LFG:", err));
  }
  log.info(`Sent raid reminder for ${raid.ID} (${raid.Title}) to ${memberIds.length - failed.length}/${memberIds.length} attendees`);
}

module.exports = function (client: FpgClient) {
  log.info(`Loading raid reminder module (${REMINDER_TIERS.map((t) => t.minutes).join(", ")} min before start)`);
  scheduleJob("Raid reminders", "15 * * * * *", sendDueReminders);
};
