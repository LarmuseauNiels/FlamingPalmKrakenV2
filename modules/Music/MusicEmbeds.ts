import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} from "discord.js";
import type { GuildMusicPlayer, LoopMode } from "./MusicPlayer";
import type { Track } from "./MusicSource";
import { LIMITS, baseEmbed, clip, escapeMarkdown, joinCapped, plural, progressBar, safeText } from "../../utils/embedTheme";

export { escapeMarkdown };

/** Longer links are dropped so a few of them can't fill up an embed. */
const MAX_LINK_CHARS = 500;
const QUEUE_PAGE_SIZE = 10;

const LOOP_LABEL: Record<LoopMode, string> = {
  off: "Off",
  track: "Track",
  queue: "Queue",
};

/** 3:07, 1:02:45, or "Live". */
export function formatDuration(seconds: number | null, isLive = false): string {
  if (isLive) return "🔴 Live";
  if (seconds == null) return "?:??";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

/** "[Title](url)" with the title cut to fit Discord's limits. */
export function trackLink(track: Track, max = 80): string {
  const title = escapeMarkdown(clip(track.title.replace(/\s+/g, " ").trim() || "Untitled", max));
  // Parentheses in the URL would end the markdown link early.
  const url = track.url.replace(/\(/g, "%28").replace(/\)/g, "%29");
  return url.length > MAX_LINK_CHARS ? title : `[${title}](${url})`;
}

export function nowPlayingPayload(music: GuildMusicPlayer) {
  const track = music.current;
  if (!track) return endedPayload("Nothing is playing.");

  const next = music.queue[0];
  const follow = music.follow;
  const state = music.paused ? "⏸️ Paused" : "🎶 Now playing";
  const author = safeText(track.author, 200);
  const queued = `${plural(music.queue.length, "song")} queued for after`;
  // No position here: the message only changes when someone presses something.
  const embed = baseEmbed(
    music.paused ? "neutral" : "music",
    `Volume ${music.volume}% · Loop: ${LOOP_LABEL[music.loop]} · ${music.queue.length} in queue`
  )
    .setAuthor({ name: clip(follow ? `${state} · following ${follow.name}'s Spotify` : state, LIMITS.author) })
    .setDescription(`### ${trackLink(track, 200)}${author ? `\nby ${author}` : ""}`)
    .addFields(
      { name: "Length", value: formatDuration(track.duration, track.isLive), inline: true },
      follow
        ? { name: "Spotify of", value: `<@${follow.userId}>`, inline: true }
        : { name: "Requested by", value: `<@${track.requestedBy}>`, inline: true },
      follow
        ? {
            name: "Up next",
            value: `Whatever ${safeText(follow.name, 100)} plays next${music.queue.length ? ` · ${queued}` : ""}`,
            inline: false,
          }
        : {
            name: "Up next",
            value: next
              ? `${trackLink(next, 60)} · ${formatDuration(next.duration, next.isLive)}`
              : "Nothing yet. Add a song with `/play`.",
            inline: false,
          }
    );
  if (track.thumbnail) embed.setThumbnail(track.thumbnail);

  return { embeds: [embed], components: [controlsRow(music)] };
}

/** Following someone's Spotify, between songs or while their song is looked up. */
export function followWaitingPayload(music: GuildMusicPlayer) {
  const follow = music.follow;
  if (!follow) return endedPayload("Nothing is playing.");
  const embed = baseEmbed("music").setDescription(
    `🟢 Following <@${follow.userId}>'s Spotify — waiting for their next song.`
  );
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(unfollowButton(), stopButton());
  return { embeds: [embed], components: [row] };
}

export function endedPayload(message: string) {
  const embed = baseEmbed("neutral").setDescription(`⏹️ ${message}`);
  return { embeds: [embed], components: [] };
}

function controlsRow(music: GuildMusicPlayer) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("music_pause")
      .setEmoji(music.paused ? "▶️" : "⏸️")
      .setLabel(music.paused ? "Resume" : "Pause")
      .setStyle(music.paused ? ButtonStyle.Success : ButtonStyle.Secondary),
    // Spotify picks the songs while following, so Skip becomes Unfollow.
    music.follow
      ? unfollowButton()
      : new ButtonBuilder()
          .setCustomId("music_skip")
          .setEmoji("⏭️")
          .setLabel("Skip")
          // While paused, Resume is the button that stands out.
          .setStyle(music.paused ? ButtonStyle.Secondary : ButtonStyle.Primary),
    stopButton(),
    new ButtonBuilder()
      .setCustomId("music_shuffle")
      .setEmoji("🔀")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(music.queue.length < 2),
    new ButtonBuilder()
      .setCustomId("music_loop")
      .setEmoji(music.loop === "track" ? "🔂" : "🔁")
      .setStyle(music.loop === "off" ? ButtonStyle.Secondary : ButtonStyle.Success)
  );
}

function unfollowButton() {
  return new ButtonBuilder()
    .setCustomId("music_unfollow")
    .setEmoji("🚫")
    .setLabel("Unfollow Spotify")
    .setStyle(ButtonStyle.Primary);
}

function stopButton() {
  return new ButtonBuilder()
    .setCustomId("music_stop")
    .setEmoji("⏹️")
    .setLabel("Stop")
    .setStyle(ButtonStyle.Danger);
}

export function queueEmbed(music: GuildMusicPlayer, page: number) {
  const pages = Math.max(1, Math.ceil(music.queue.length / QUEUE_PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pages);
  const start = (current - 1) * QUEUE_PAGE_SIZE;
  const lines = music.queue
    .slice(start, start + QUEUE_PAGE_SIZE)
    .map((t, i) => `\`${start + i + 1}.\` ${trackLink(t, 60)} · ${formatDuration(t.duration, t.isLive)}`);

  const known = music.queue.filter((t) => t.duration != null);
  const total = known.reduce((sum, t) => sum + t.duration!, 0);
  const totalText =
    music.queue.length === 0
      ? "Queue is empty"
      : `${music.queue.length} track${music.queue.length === 1 ? "" : "s"} · ${formatDuration(total)}${
          known.length < music.queue.length ? "+" : ""
        } total`;

  let nowText = "Nothing is playing.";
  if (music.current) {
    const { duration, isLive } = music.current;
    const seconds = Math.floor(music.position / 1000);
    // A snapshot from when the command ran, like the rest of this reply.
    const bar = duration && !isLive ? `${progressBar(seconds, duration, 12)} ` : "";
    nowText =
      `${music.paused ? "⏸️" : "🎶"} ${trackLink(music.current, 80)}\n` +
      `${bar}${formatDuration(seconds)} / ${formatDuration(duration, isLive)}`;
  }

  return baseEmbed("music", `${totalText} · Loop: ${LOOP_LABEL[music.loop]} · Page ${current}/${pages}`)
    .setTitle("🎵 Music queue")
    .setDescription(
      (music.follow
        ? `🟢 Following <@${music.follow.userId}>'s Spotify; the queue plays after \`/music unfollow\`.\n\n`
        : "") +
        `**${music.paused ? "Paused" : "Now playing"}**\n${nowText}\n\n` +
        `**Up next**\n${joinCapped(lines, { max: 3000, separator: "\n" }) || "Nothing yet. Add a song with `/play`."}`
    );
}
