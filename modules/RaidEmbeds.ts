import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
} from "discord.js";
import { RaidAttendees, Raids, RaidSchedulingOption } from "@prisma/client";
import {
  LIMITS,
  baseEmbed,
  clip,
  joinCapped,
  mentions,
  plural,
  progressBar,
  safeText,
  timeTag,
  whenText,
} from "../utils/embedTheme";

/** Raids.MinPlayers is nullable; this is the column's database default. */
export const DEFAULT_MIN_PLAYERS = 4;

const RAIDS_FOOTER = "FlamingPalm Raids";
/** Leaves room for a heading in front of the title within Discord's 256. */
const MAX_TITLE_CHARS = 220;
/** Select menus hold at most 25 options, and so do an embed's fields. */
const MAX_LISTED_RAIDS = 25;
const MAX_LISTED_PLAYERS = 8;
/** Characters all fields of a list may use together (Discord allows 6000 per message). */
const LIST_FIELD_CHARS = 5200;

const RAID_STATUS_LABELS: Record<number, string> = {
  1: "🟢 Open for sign-ups",
  2: "🗓️ Picking a time",
  3: "✅ Scheduled",
  4: "⚪ Closed",
};

export abstract class RaidEmbeds {
  /**
   * Raids.Title is nullable. Embed field names and select labels must be
   * non-empty, so one untitled raid made discord.js throw for the whole list.
   */
  static title(raid: Pick<Raids, "Title">): string {
    return raid.Title?.trim() || "Untitled raid";
  }

  /** The title as embed text: markdown escaped and cut to fit. */
  static safeTitle(raid: Pick<Raids, "Title">, max = MAX_TITLE_CHARS): string {
    return safeText(this.title(raid), max);
  }

  static minPlayers(raid: Pick<Raids, "MinPlayers">): number {
    return raid.MinPlayers ?? DEFAULT_MIN_PLAYERS;
  }

  static statusLabel(status: number | null): string {
    return (status !== null && RAID_STATUS_LABELS[status]) || "Unknown";
  }

  /** "A" → 🇦. */
  static getUniCodeEmoji(char: string | null) {
    if (char === null) return "?";
    if (!/^[A-Z]$/.test(char)) return char;
    return String.fromCodePoint(0x1f1e6 + char.charCodeAt(0) - 65);
  }

  /** "2 more players needed", or that the raid has enough. */
  private static spotsText(signedUp: number, needed: number): string {
    const missing = needed - signedUp;
    return missing > 0 ? `${plural(missing, "more player")} needed` : "enough players";
  }

  private static playersField(raid: Pick<Raids, "MinPlayers"> & { RaidAttendees: Pick<RaidAttendees, "MemberId">[] }) {
    return {
      name: `Players (${raid.RaidAttendees.length})`,
      value: mentions(raid.RaidAttendees.map((a) => a.MemberId)) || "Nobody yet",
    };
  }

  static buildSchedulingMessage(
    raid: Raids & {
      RaidAttendees: RaidAttendees[];
      RaidSchedulingOption: RaidSchedulingOption[];
    }
  ) {
    // Scheduling stays open until every proposed slot has passed — the raid is
    // only cancelled once no upcoming slot remains (see RaidScheduler.scheduleRaid),
    // so the close time is the latest option, not the earliest.
    const times = raid.RaidSchedulingOption.flatMap((o) => (o.Timestamp ? [o.Timestamp.getTime()] : []));
    // Math.max() of nothing is -Infinity: an Invalid Date discord.js rejects.
    const finishTime = times.length > 0 ? new Date(Math.max(...times)) : null;

    const instructions =
      raid.RaidSchedulingOption.length > 0
        ? "Pick **every** time you can make in the menu below, or press **Suggest Custom Time** to add one."
        : "No times suggested yet. Press **Suggest Custom Time** to propose when you can play; everyone gets a message to vote on it.";

    const options = raid.RaidSchedulingOption.map(
      (o) =>
        `${this.getUniCodeEmoji(o.Option)} ${o.Timestamp ? `${timeTag(o.Timestamp)} · ${timeTag(o.Timestamp, "R")}` : "No time set"}`
    );

    // The ID is what /raid-votes asks for.
    const footer = `${RAIDS_FOOTER} · Raid #${raid.ID}`;
    return (
      baseEmbed("info", finishTime ? `${footer} · Voting closes` : footer)
        .setTitle(`🗓️ Pick a time: ${this.safeTitle(raid)}`)
        .setDescription(
          [
            instructions,
            ...(options.length > 0 ? [joinCapped(options, { max: 3000, separator: "\n" })] : []),
            `The raid is booked for the first time that suits **${plural(this.minPlayers(raid), "player")}**.`,
          ].join("\n\n")
        )
        .addFields(this.playersField(raid))
        // Without any time there is no close time to show yet.
        .setTimestamp(finishTime)
    );
  }

  static buildRaidListMessage(
    raids: (Raids & { RaidAttendees: RaidAttendees[] })[]
  ) {
    const embed = baseEmbed("brand", RAIDS_FOOTER).setTitle("⚔️ Open raids").setTimestamp();

    if (raids.length === 0) {
      embed.setDescription(
        "No raids are looking for players right now.\n\n" +
          "Fancy one? Start it with `/create-raid` and you're signed up as the first player."
      );
      return { embeds: [embed], components: [] };
    }

    const shown = raids.slice(0, MAX_LISTED_RAIDS);
    embed.setDescription(
      "Pick a raid in the menu below to sign up. Once enough players have joined, everyone gets a DM to choose a time.\n" +
        "Nothing you like? Start your own with `/create-raid`." +
        (raids.length > shown.length ? `\n\nShowing ${shown.length} of ${raids.length} open raids.` : "")
    );

    const select = new StringSelectMenuBuilder().setCustomId("raidsignup").setPlaceholder("Choose a raid to join…");
    // All fields share the embed's 6000 characters, so a long list gets shorter entries.
    const budget = Math.min(600, Math.floor(LIST_FIELD_CHARS / shown.length));

    for (const raid of shown) {
      const signedUp = raid.RaidAttendees.length;
      const needed = this.minPlayers(raid);
      const spots = this.spotsText(signedUp, needed);
      const opened = timeTag(raid.CreationTime, "R");

      const name = this.safeTitle(raid, Math.min(MAX_TITLE_CHARS, Math.floor(budget / 3)));
      const status = `${progressBar(signedUp, needed)} **${signedUp}/${needed}** · ${spots}${opened ? ` · opened ${opened}` : ""}`;
      const players = mentions(
        raid.RaidAttendees.map((a) => a.MemberId),
        { max: budget - name.length - status.length - 1, limit: MAX_LISTED_PLAYERS }
      );
      embed.addFields({ name, value: players ? `${status}\n${players}` : status, inline: false });
      select.addOptions({
        label: clip(this.title(raid), LIMITS.selectText),
        description: `${signedUp}/${needed} signed up · ${spots}`,
        // One sign-up away from starting: worth pointing out.
        emoji: needed - signedUp === 1 ? "🔥" : "⚔️",
        value: raid.ID.toString(),
      });
    }

    return { embeds: [embed], components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)] };
  }

  /** LFG post when a raid has enough players and starts picking a time. */
  static buildSchedulingStarted(raid: Raids & { RaidAttendees: RaidAttendees[] }) {
    const board = this.buildRaidBoardButton(raid.ID);
    return {
      embeds: [
        baseEmbed("info", `${RAIDS_FOOTER} · Raid #${raid.ID}`)
          .setTitle(`🗓️ Picking a time: ${this.safeTitle(raid)}`)
          .setDescription(
            "Enough players signed up! Suggest the times you can play from your DM or the raid board; " +
              "the raid is booked as soon as enough people can make one."
          )
          .addFields(this.playersField(raid)),
      ],
      components: board ? [new ActionRowBuilder<ButtonBuilder>().addComponents(board)] : [],
    };
  }

  /** Confirmation (DMs and LFG) once a time has enough votes. */
  static buildScheduledMessage(raid: Raids & { RaidAttendees: RaidAttendees[] }, start: Date) {
    return baseEmbed("success", RAIDS_FOOTER)
      .setTitle(`✅ Raid booked: ${this.safeTitle(raid)}`)
      .setDescription(`**${timeTag(start)}**\nStarts ${timeTag(start, "R")}`)
      .addFields(this.playersField(raid));
  }

  /** DM when a raid ends without being played (expired, closed or no time found). */
  static buildClosedMessage(heading: string, raid: Pick<Raids, "Title">, description: string) {
    return baseEmbed("neutral", RAIDS_FOOTER)
      .setTitle(`${heading}: ${this.safeTitle(raid)}`)
      .setDescription(description);
  }

  /** Who voted for which time, one field per suggested time. */
  static buildVotesMessage(
    raid: Raids & { RaidSchedulingOption: RaidSchedulingOption[] },
    votes: Map<RaidSchedulingOption, string[]>
  ) {
    const embed = baseEmbed("info", `${RAIDS_FOOTER} · Raid #${raid.ID}`).setTitle(`📊 Votes: ${this.safeTitle(raid)}`);
    if (raid.RaidSchedulingOption.length === 0) {
      return embed.setDescription("No times have been suggested yet.");
    }
    const needed = this.minPlayers(raid);
    embed.setDescription(`A time needs **${plural(needed, "vote")}** to be booked.`);

    const entries = [...votes].slice(0, LIMITS.fields);
    const budget = Math.min(LIMITS.fieldValue, Math.floor(LIST_FIELD_CHARS / Math.max(1, entries.length)) - 40);
    for (const [option, voters] of entries) {
      const time = whenText(option.Timestamp, "No time set");
      embed.addFields({
        name: `${this.getUniCodeEmoji(option.Option)} ${progressBar(voters.length, needed)} ${voters.length}/${needed}`,
        value: `${time}\n${mentions(voters, { max: budget - time.length - 1 }) || "No votes yet"}`,
        inline: false,
      });
    }
    return embed;
  }

  /**
   * The reminder DM. `channelId` is where to meet: the raid voice channel when
   * `isVoice`, else LFG. `early` is the heads-up a day or hours ahead, instead
   * of the final "starts soon".
   */
  static buildReminderMessage(input: {
    raid: Pick<Raids, "Title">;
    start: Date;
    memberIds: string[];
    channelId?: string;
    isVoice: boolean;
    early?: boolean;
  }) {
    const { raid, start, memberIds, channelId, isVoice, early = false } = input;
    const embed = baseEmbed("warning", RAIDS_FOOTER)
      .setTitle(`${early ? "📅 Upcoming raid" : "⏰ Starting soon"}: ${this.safeTitle(raid)}`)
      .setDescription(
        `Your raid starts **${timeTag(start, "R")}**, ${early ? `on ${timeTag(start)}` : `at ${timeTag(start, "t")}`}.` +
          (channelId && !early ? `\nMeet up in <#${channelId}>.` : "") +
          "\n\nCan't make it anymore? Let the group know in LFG."
      )
      .addFields({ name: `Players (${memberIds.length})`, value: mentions(memberIds) || "—" });

    // Plain text up top: it's what the push notification shows, and timestamp
    // tags don't render there.
    const minutes = Math.max(1, Math.round((start.getTime() - Date.now()) / 60000));
    const hours = Math.round(minutes / 60);
    const wait = minutes < 90 ? plural(minutes, "minute") : hours < 24 ? plural(hours, "hour") : plural(Math.round(hours / 24), "day");
    const content = `${early ? "📅" : "⏰"} **${this.safeTitle(raid)}** starts in ${wait}!`;

    const components: ActionRowBuilder<ButtonBuilder>[] = [];
    if (channelId) {
      components.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setStyle(ButtonStyle.Link)
            .setLabel(isVoice ? "Join voice" : "Open LFG")
            .setEmoji(isVoice ? "🔊" : "💬")
            .setURL(`https://discord.com/channels/${process.env.GUILD_ID}/${channelId}`)
        )
      );
    }
    return { content, embeds: [embed], components };
  }

  /**
   * Activity link that opens straight onto this raid's scheduling board (the
   * Activity reads custom_id via discordSdk.customId). Null when Activities
   * are off, so callers fall back to the DM voting menu.
   */
  static raidBoardUrl(raidId: number): string | null {
    if (process.env.ACTIVITY_ENABLED !== "true" || !process.env.CLIENT_ID) return null;
    return `https://discord.com/activities/${process.env.CLIENT_ID}?custom_id=raid-${raidId}`;
  }

  static buildRaidBoardButton(raidId: number, label = "Open raid board"): ButtonBuilder | null {
    const url = this.raidBoardUrl(raidId);
    return url ? new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setEmoji("🗓️").setURL(url) : null;
  }

  static buildSchedulingActionRow(raidId: number) {
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`raidSuggestTime_${raidId}`)
        .setLabel("Suggest Custom Time")
        .setEmoji("➕")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`raidVotes_${raidId}`)
        .setLabel("View votes")
        .setEmoji("📊")
        .setStyle(ButtonStyle.Secondary)
    );
    const board = this.buildRaidBoardButton(raidId);
    if (board) row.addComponents(board);
    return row.addComponents(this.buildInviteButton(raidId));
  }

  /** Opens the member picker (buttons/raidInvitePick.ts). */
  static buildInviteButton(raidId: number): ButtonBuilder {
    return new ButtonBuilder()
      .setCustomId(`raidInvitePick_${raidId}`)
      .setLabel("Invite players")
      .setEmoji("📨")
      .setStyle(ButtonStyle.Secondary);
  }

  static buildInviteRow(raidId: number) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(this.buildInviteButton(raidId));
  }

  /** The personal invite, sent as a DM (or in LFG to members with closed DMs). */
  static buildInviteMessage(
    raid: Raids & { RaidAttendees: Pick<RaidAttendees, "MemberId">[]; RaidSchedulingOption: Pick<RaidSchedulingOption, "Timestamp">[] },
    inviter: { id: string; name: string }
  ) {
    const needed = this.minPlayers(raid);
    const signedUp = raid.RaidAttendees.length;
    const lines = [`<@${inviter.id}> would like you to join this raid.`];
    if (raid.Status === 2) {
      const now = Date.now();
      const times = raid.RaidSchedulingOption.flatMap((o) => (o.Timestamp && o.Timestamp.getTime() > now ? [o.Timestamp] : []))
        .sort((a, b) => a.getTime() - b.getTime())
        .map((time) => `• ${timeTag(time)}`);
      lines.push(
        times.length > 0
          ? `The group is picking a time. Suggested so far:\n${joinCapped(times, { limit: 5, separator: "\n" })}`
          : "The group is picking a time. Join to suggest when you can play."
      );
    } else {
      lines.push(
        `${progressBar(signedUp, needed)} **${signedUp}/${needed}** · ${this.spotsText(signedUp, needed)}\n` +
          "Once enough players have joined, everyone gets a DM to choose a time."
      );
    }

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`raidInvite_join_${raid.ID}`).setLabel("Join").setEmoji("⚔️").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`raidInvite_decline_${raid.ID}`).setLabel("Can't make it").setStyle(ButtonStyle.Secondary)
    );
    return {
      // Plain text up top: it's what the push notification shows.
      content: `📨 ${safeText(inviter.name, 100)} invited you to **${this.safeTitle(raid)}**`,
      embeds: [
        baseEmbed("info", `${RAIDS_FOOTER} · Raid #${raid.ID}`)
          .setTitle(`📨 Raid invite: ${this.safeTitle(raid)}`)
          .setDescription(lines.join("\n\n"))
          .addFields(this.playersField(raid)),
      ],
      components: [row],
    };
  }

  /** What an invite turns into once it's answered. */
  static buildInviteAnswer(raid: Pick<Raids, "Title">, joined: boolean) {
    return joined
      ? baseEmbed("success", RAIDS_FOOTER)
          .setTitle(`✅ You're in: ${this.safeTitle(raid)}`)
          .setDescription("Once enough players have joined, you'll get a DM to choose a time.")
      : baseEmbed("neutral", RAIDS_FOOTER)
          .setTitle(`Invite declined: ${this.safeTitle(raid)}`)
          .setDescription("No problem, maybe next time. `/raids` lists everything that's looking for players.");
  }

  /**
   * Short DM for a newly suggested time when the raid board is available:
   * a one-click yes and the live board instead of re-sending every attendee a full
   * voting menu (Discord can't update menus in DMs that were already sent).
   */
  static buildNewTimeNotice(raid: Raids, optionId: number, timestamp: Date, suggesterId: string) {
    const embed = baseEmbed("info", `${RAIDS_FOOTER} · Raid #${raid.ID}`)
      .setTitle(`🗓️ New time suggested: ${this.safeTitle(raid)}`)
      .setDescription(`**${timeTag(timestamp)}** (${timeTag(timestamp, "R")})\nSuggested by <@${suggesterId}>. Can you make it?`);
    return { embeds: [embed], components: [this.buildVoteRow(raid.ID, optionId)] };
  }

  /**
   * "Yes" to one time (buttons/raidVoteYes.ts; only when the message is about a
   * single time), the full voting menu as a reply (buttons/raidResendMenu.ts),
   * and the raid board when there is one.
   */
  private static buildVoteRow(raidId: number, optionId?: number) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    if (optionId !== undefined) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`raidVoteYes_${raidId}_${optionId}`)
          .setLabel("Yes")
          .setEmoji("✅")
          .setStyle(ButtonStyle.Success)
      );
    }
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`raidResendMenu_${raidId}`)
        .setLabel("Show all times")
        .setEmoji("🗳️")
        .setStyle(ButtonStyle.Secondary)
    );
    const board = this.buildRaidBoardButton(raidId);
    return board ? row.addComponents(board) : row;
  }

  /** Plain text above the voting DM: it's what the push notification shows. */
  static voteReminderText(raid: Pick<Raids, "Title">, requesterName: string): string {
    return `🗳️ ${safeText(requesterName, 100)} would like to know when you can play **${this.safeTitle(raid)}**`;
  }

  /** The vote reminder in LFG, for members with closed DMs. */
  static buildVoteReminderPing(raid: Pick<Raids, "ID" | "Title">, requesterName: string, memberIds: string[]) {
    return {
      content: `${memberIds.map((id) => `<@${id}>`).join(" ")} ${this.voteReminderText(raid, requesterName)}`,
      components: [this.buildVoteRow(raid.ID)],
      allowedMentions: { users: memberIds },
    };
  }

  static buildSchedulingSelectMenu(
    raidId: number,
    options: RaidSchedulingOption[],
    userSelectedOptions: number[] = []
  ) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`raidVote_${raidId}`)
      .setPlaceholder("Which times can you make? (A, B, C…)")
      .setMinValues(0)
      .setMaxValues(Math.min(options.length, 25));

    options.slice(0, 25).forEach((option) => {
      // Select menus don't support Discord timestamps in labels, so any time
      // we render here would be fixed to the server's timezone and conflict
      // with the per-viewer localized times shown in the message above.
      // We therefore label options by their letter only and let users read
      // the localized times from the message.
      select.addOptions({
        label: `Time ${option.Option ?? "?"}`,
        value: option.ID.toString(),
        default: userSelectedOptions.includes(option.ID),
      });
    });

    return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
  }
}
