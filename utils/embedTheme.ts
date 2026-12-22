import { ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";

/** Embed colours by meaning. Pick by what a message says, not by feature. */
export const COLORS = {
  /** Anything FlamingPalm in general: store, points, website, open raids. */
  brand: 0xfd8612,
  /** Something to plan or answer: picking times, upcoming events. */
  info: 0x3b9eff,
  /** It worked or it's on: confirmed raids, running servers, achievements. */
  success: 0x57f287,
  /** Needs attention soon: reminders, servers changing state. */
  warning: 0xfee75c,
  /** Failed, offline or removed. */
  danger: 0xed4245,
  /** Over, paused or unknown. */
  neutral: 0x95a5a6,
  music: 0x1db954,
} as const;

export const LOGO_URL = "https://flamingpalm.com/assets/images/logo/FlamingPalmLogoSmall.png";
export const PALM = "🌴";

/** Discord's embed limits (all 25 fields together also share 6000 characters). */
export const LIMITS = {
  title: 256,
  description: 4096,
  fields: 25,
  fieldName: 256,
  fieldValue: 1024,
  author: 256,
  selectText: 100,
} as const;

/** The starting point of every bot embed: a semantic colour and the FlamingPalm footer. */
export function baseEmbed(color: keyof typeof COLORS, footer = "FlamingPalm"): EmbedBuilder {
  return new EmbedBuilder().setColor(COLORS[color]).setFooter({ text: footer, iconURL: LOGO_URL });
}

/** Author line for a user. displayAvatarURL() also covers members without an avatar. */
export function userAuthor(user: { username: string; displayAvatarURL(): string }, name = user.username) {
  return { name: clip(name, LIMITS.author) || user.username, iconURL: user.displayAvatarURL() };
}

/**
 * Cuts text to `max` characters, ending in "…". Never leaves half an emoji or
 * half a <@mention> / <t:timestamp> behind.
 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const cut = text
    .slice(0, max - 1)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/<[@#:at/][^<>\s]*$/, "");
  return `${cut.trimEnd()}…`;
}

const MARKDOWN = /[\\*_`~|[\]<>]/g;

export function escapeMarkdown(text: string): string {
  return text.replace(MARKDOWN, "\\$&");
}

/**
 * Member-written text (raid titles, item names, comments) made safe for one
 * line of an embed: single-line, markdown escaped, and at most `max`
 * characters *after* escaping, without cutting an escape in half.
 */
export function safeText(text: string | null | undefined, max: number): string {
  const plain = (text ?? "").replace(/\s+/g, " ").trim();
  const escaped = escapeMarkdown(plain);
  if (escaped.length <= max) return escaped;
  let out = "";
  for (const char of plain) {
    const next = escapeMarkdown(char);
    if (out.length + next.length > max - 1) break;
    out += next;
  }
  return `${out.trimEnd()}…`;
}

/**
 * Joins whole items (mentions, lines) while they fit in `max` characters and
 * `limit` items, then says how many were left out: "@a @b +3 more".
 */
export function joinCapped(
  items: string[],
  { max = LIMITS.fieldValue, limit = Infinity, separator = " " }: { max?: number; limit?: number; separator?: string } = {}
): string {
  const all = items.join(separator);
  if (items.length <= limit && all.length <= max) return all;

  const more = (hidden: number) => `+${hidden} more`;
  const reserve = separator.length + more(items.length).length;
  let out = "";
  let shown = 0;
  for (const item of items) {
    const next = shown === 0 ? item : out + separator + item;
    if (shown >= limit || next.length + reserve > max) break;
    out = next;
    shown++;
  }
  const hidden = items.length - shown;
  return shown === 0 ? more(hidden) : out + separator + more(hidden);
}

export function mentions(userIds: string[], options: { max?: number; limit?: number } = {}): string {
  return joinCapped(userIds.map((id) => `<@${id}>`), options);
}

/** ▰▰▰▱▱ — any progress shows at least one block, and only a full bar is full. */
export function progressBar(value: number, total: number, blocks = 8): string {
  let filled = total > 0 ? Math.floor((value / total) * blocks) : blocks;
  if (!Number.isFinite(filled)) filled = 0;
  if (value > 0) filled = Math.max(1, filled);
  filled = Math.min(blocks, Math.max(0, filled));
  return "▰".repeat(filled) + "▱".repeat(blocks - filled);
}

/** A Discord timestamp tag, shown in each reader's own timezone; null without a valid date. */
export function timeTag(date: Date | null | undefined, style: "F" | "f" | "D" | "R" | "t" = "F"): string | null {
  const ms = date?.getTime() ?? NaN;
  return Number.isNaN(ms) ? null : `<t:${Math.floor(ms / 1000)}:${style}>`;
}

/** "Saturday 3 May 20:00 (in 2 days)" as timestamp tags. */
export function whenText(date: Date | null | undefined, fallback = "Unknown"): string {
  return timeTag(date) ? `${timeTag(date)} (${timeTag(date, "R")})` : fallback;
}

/** 12500 → "12,500 🌴" */
export function palmPoints(points: number): string {
  return `${points.toLocaleString("en-US")} ${PALM}`;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Link button that logs the member into flamingpalm.com through Discord. */
export function websiteLoginButton(label: string): ButtonBuilder {
  return new ButtonBuilder()
    .setURL(
      `https://discord.com/oauth2/authorize?scope=identify+guilds&response_type=code&approval_prompt=auto&client_id=${process.env.CLIENT_ID}&redirect_uri=${encodeURIComponent(process.env.CALLBACK_URL ?? "")}`
    )
    .setLabel(label)
    .setEmoji("🌐")
    .setStyle(ButtonStyle.Link);
}
