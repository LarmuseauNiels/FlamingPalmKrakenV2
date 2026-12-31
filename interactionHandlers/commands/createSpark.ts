import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventEntityType,
  ForumChannel,
  PermissionFlagsBits,
} from "discord.js";
import moment from "moment-timezone";
import { IHandler } from "../../interfaces/IHandler";
import { createLogger } from "../../utils/logger";
import { DISCORD_IDS } from "../../utils/config";
import { decodeHtmlEntities } from "../../utils/htmlEntities";
import { PublicUrlError, fetchPublic } from "../../utils/publicUrl";

const log = createLogger("CreateSparkCommand");

const SPARK_TIMEZONE = "Europe/Brussels";
const SPARK_DAY = 6; // Saturday
const SPARK_START_HOUR = 20;

/** For the page and for its banner image. */
const DOWNLOAD_TIMEOUT_MS = 15_000;
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

export default class CreateSparkCommand implements IHandler {
  name: string = "create-spark";
  data = new SlashCommandBuilder()
    .setName("create-spark")
    .setDescription("Create a Saturday Spark event")
    .addStringOption((option) =>
      option
        .setName("steamurl")
        .setDescription("Steam URL to extract the banner image")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(
      PermissionFlagsBits.Administrator
    ) as SlashCommandBuilder;
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    // Ensure the command is run in a guild
    if (!interaction.guild) {
      await interaction.reply({
        content: "This command can only be used in a guild.",
        ephemeral: true,
      });
      return;
    }

    // Discord drops an interaction that isn't answered within 3 seconds, and
    // the Steam fetches, image upload and event creation below take longer.
    // Deferring buys 15 minutes; every answer after this goes via editReply.
    await interaction.deferReply();

    try {

      // Retrieve the Steam URL from command options
      const steamUrl = interaction.options.getString("steamurl", true);

      // Fetch the HTML content from the provided Steam URL
      const page = await fetchPublic(steamUrl, DOWNLOAD_TIMEOUT_MS, MAX_DOWNLOAD_BYTES);
      const html = page.body.toString("utf8");

      // Extract the banner image URL from the Steam page using the og:image meta tag
      const bannerRegex = /<meta property="og:image" content="(.*?)"/;
      const match = html.match(bannerRegex);
      if (!match) {
        await this.fail(interaction, "Could not extract a banner image from the provided Steam URL.");
        return;
      }
      const bannerUrl = decodeHtmlEntities(match[1]);

      // Extract game name from Steam page
      const titleRegex = /<meta property="og:title" content="(.*?)"/;
      const titleMatch = html.match(titleRegex);
      if (!titleMatch) {
        await this.fail(interaction, "Could not extract the game name from the provided Steam URL.");
        return;
      }
      // Steam's og:title is "<game> on Steam"; keep just the game name.
      // During a sale the title is "Save 20% on Valheim on Steam".
      const gameName = decodeHtmlEntities(titleMatch[1]).replace(/\s+on Steam$/i, "").replace(/^Save \d+% on\s+/i, "").trim();

      // Fetch the banner image and convert it to a base64 string
      const image = await fetchPublic(bannerUrl, DOWNLOAD_TIMEOUT_MS, MAX_DOWNLOAD_BYTES);
      const contentType = image.contentType || "image/png";
      const base64Image = `data:${contentType};base64,${image.body.toString(
        "base64"
      )}`;

      const eventDate = this.getNextSparkStart();

      // Optionally, set an end time (here, 2 hours after the start)
      const eventEndDate = new Date(eventDate.getTime() + 2 * 60 * 60 * 1000);

      // Create a post in the forum channel
      const forumChannelId = DISCORD_IDS.sparkForumChannel;
      const forumChannel = await interaction.guild.channels.fetch(
        forumChannelId
      );
      if (!forumChannel || !(forumChannel instanceof ForumChannel)) {
        await this.fail(interaction, "The specified channel is not a forum channel.");
        return;
      }

      const post = await (forumChannel as ForumChannel).threads.create({
        name: `W${this.getWeekNumber(eventDate)} ${gameName}`,
        autoArchiveDuration: 10080, // 1 week
        message: {
          content: steamUrl,
        },
      });

      const postLink = `https://discord.com/channels/${interaction.guild.id}/${forumChannelId}/${post.id}`;

      // Create the scheduled event on the guild
      const scheduledEvent = await interaction.guild.scheduledEvents.create({
        name: `Spark: ${gameName}`,
        scheduledStartTime: eventDate,
        scheduledEndTime: eventEndDate,
        privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
        entityType: GuildScheduledEventEntityType.External,
        // For external events, entityMetadata is required (set location as desired)
        entityMetadata: { location: "Online" },
        description: `${gameName}\nJoin the discussion here:\n ${postLink}`,
        image: base64Image,
      });

      await interaction.editReply({
        content: `Scheduled event "${scheduledEvent.name}" created for <t:${Math.floor(
          eventDate.getTime() / 1000
        )}:F>.`,
      });
    } catch (error) {
      if (error instanceof PublicUrlError) {
        await this.fail(interaction, error.message);
        return;
      }
      log.error("Error creating scheduled event:", error);
      await this.fail(
        interaction,
        "An error occurred while creating the scheduled event."
      );
    }
  }
  isGuild?: boolean = true;

  // The deferred "thinking…" reply is public, so swap it for an ephemeral
  // message only the invoker sees. Never throws: the interaction may be gone.
  private async fail(
    interaction: ChatInputCommandInteraction,
    content: string
  ): Promise<void> {
    try {
      await interaction.deleteReply();
      await interaction.followUp({ content, ephemeral: true });
    } catch (error) {
      log.error("Could not report Spark failure to the user:", error);
    }
  }

  // The upcoming Spark slot in Brussels time, so it stays at the same wall-clock
  // hour across DST changes whatever timezone the server runs in. Once this
  // week's start has passed, it rolls over to next week.
  private getNextSparkStart(now: Date = new Date()): Date {
    const current = moment.tz(now, SPARK_TIMEZONE);
    const start = current
      .clone()
      .day(SPARK_DAY)
      .hour(SPARK_START_HOUR)
      .startOf("hour");
    if (!start.isAfter(current)) {
      start.add(7, "days");
    }
    return start.toDate();
  }

  private getWeekNumber(date: Date = new Date()): number {
    // Copy date to prevent modification
    const target = new Date(date.valueOf());

    // ISO week date weeks start on Monday, so correct the day number
    const dayNr = (date.getDay() + 6) % 7;

    // Set the target to the Thursday of the current week
    target.setDate(target.getDate() - dayNr + 3);

    // Get first Thursday of the year
    const firstThursday = new Date(target.getFullYear(), 0, 1);
    if (firstThursday.getDay() !== 4) {
      firstThursday.setMonth(0, 1 + ((4 - firstThursday.getDay() + 7) % 7));
    }

    // Get week number: Calculate full weeks to Thursday
    const weekNumber =
      1 +
      Math.ceil((target.getTime() - firstThursday.getTime()) / 86400000 / 7);

    return weekNumber - 1;
  }
}
