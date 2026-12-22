import { Raids } from "@prisma/client";
import { FpgClient } from "../components/FpgClient";
import { createLogger } from "../utils/logger";
import { envInt } from "../utils/config";
import { RaidEmbeds } from "./RaidEmbeds";
import { scheduleJob } from "../utils/scheduleJob";

const log = createLogger("RaidReminders");

/** How long before a scheduled raid its attendees get the "starts soon" DM. */
const REMINDER_MINUTES = envInt("RAID_REMINDER_MINUTES", 30, 1, 24 * 60);

/**
 * DMs every attendee shortly before a scheduled raid starts, with a link to
 * the raid voice channel (RAID_VOICE_CHANNEL_ID, else the LFG channel).
 * Each raid is claimed via Raids.ReminderSent before sending, so restarts and
 * overlapping instances during a deploy never send it twice. A raid scheduled
 * less than REMINDER_MINUTES ahead (or missed while the bot was down) is
 * still reminded, as long as it hasn't started yet.
 */
async function sendDueReminders(): Promise<void> {
  const now = new Date();
  const horizon = new Date(now.getTime() + REMINDER_MINUTES * 60 * 1000);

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
    const claimed = await global.client.prisma.raids.updateMany({
      where: { ID: raid.ID, ReminderSent: false },
      data: { ReminderSent: true },
    });
    if (claimed.count === 0) continue;

    // The query only matches selected options with a future Timestamp.
    const start = raid.RaidSchedulingOption[0].Timestamp!;
    await remindRaid(raid, start, raid.RaidAttendees.map((a) => a.MemberId));
  }
}

async function remindRaid(raid: Pick<Raids, "ID" | "Title">, start: Date, memberIds: string[]): Promise<void> {
  const unix = Math.floor(start.getTime() / 1000);
  const voiceId = process.env.RAID_VOICE_CHANNEL_ID;
  const channelId = voiceId || global.client.lfg?.id;

  const message = RaidEmbeds.buildReminderMessage({ raid, start, memberIds, channelId, isVoice: !!voiceId });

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
  log.info(`Loading raid reminder module (${REMINDER_MINUTES} min before start)`);
  scheduleJob("Raid reminders", "15 * * * * *", sendDueReminders);
};
