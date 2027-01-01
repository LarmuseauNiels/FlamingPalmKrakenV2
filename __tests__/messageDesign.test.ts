import { test } from "node:test";
import assert from "node:assert/strict";
import type { APIEmbed } from "discord.js";
import { RaidEmbeds } from "../modules/RaidEmbeds";
import { buildStoreMessage } from "../interactionHandlers/commands/store";
import { buildPointsEmbed } from "../interactionHandlers/commands/points";
import { buildReferralsEmbed } from "../interactionHandlers/commands/referrals";
import { buildAchievementEmbed } from "../modules/AchievementsModule";
import { followWaitingPayload, nowPlayingPayload, queueEmbed } from "../modules/Music/MusicEmbeds";
import type { GuildMusicPlayer } from "../modules/Music/MusicPlayer";
import type { Track } from "../modules/Music/MusicSource";

// Titles are VarChar(100); every character here needs escaping, the worst case.
const NASTY = "*_`|~[]<>\\".repeat(10);
const user = { username: "kraken_fan", displayAvatarURL: () => "https://cdn.discordapp.com/embed/avatars/0.png" };
const id = (i: number) => String(100000000000000000n + BigInt(i));
const attendees = (n: number) => Array.from({ length: n }, (_, i) => ({ RaidId: 1, MemberId: id(i), CreationTime: null }));

function raid(over: Record<string, unknown> = {}): any {
  return {
    ID: 7,
    Title: "Deep Rock",
    MinPlayers: 4,
    Creator: id(0),
    CreationTime: new Date(1_700_000_000_000),
    Status: 1,
    RaidAttendees: attendees(2),
    RaidSchedulingOption: [],
    ...over,
  };
}

function options(n: number): any[] {
  return Array.from({ length: n }, (_, i) => ({
    ID: i + 1,
    RaidId: 7,
    Option: String.fromCharCode(65 + i),
    Timestamp: new Date(1_800_000_000_000 + i * 3_600_000),
    IsSelected: false,
  }));
}

/** discord.js validates per-part limits in toJSON(); the 6000 total is ours to check. */
function check(embed: { toJSON(): APIEmbed }): APIEmbed {
  const json = embed.toJSON();
  const fields = json.fields ?? [];
  assert.ok(fields.length <= 25);
  assert.ok((json.title?.length ?? 0) <= 256);
  assert.ok((json.description?.length ?? 0) <= 4096);
  for (const f of fields) {
    assert.ok(f.name.length >= 1 && f.name.length <= 256, `name: ${f.name.length}`);
    assert.ok(f.value.length >= 1 && f.value.length <= 1024, `value: ${f.value.length}`);
  }
  const text = [json.title, json.description, json.footer?.text, json.author?.name, ...fields.flatMap((f) => [f.name, f.value])];
  const total = text.reduce((sum, t) => sum + (t?.length ?? 0), 0);
  assert.ok(total <= 6000, `total: ${total}`);
  for (const t of text) {
    assert.doesNotMatch(t ?? "", /undefined|null|NaN|Invalid Date/);
    // Every "<@" and "<t:" that isn't escaped user text must be a complete tag.
    assert.equal((t?.match(/(?<!\\)<(@|t:)/g) ?? []).length, (t?.match(/<@\d+>|<t:\d+:[FfDRt]>/g) ?? []).length);
  }
  return json;
}

function checkRows(rows: { toJSON(): any }[]): any[] {
  const json = rows.map((r) => r.toJSON());
  for (const row of json) {
    assert.ok(row.components.length >= 1 && row.components.length <= 5);
    assert.ok(row.components.filter((c: any) => c.type === 2 && c.style === 1).length <= 1, "one primary button per row");
  }
  return json;
}

test("raid list: empty", () => {
  const message = RaidEmbeds.buildRaidListMessage([]);
  assert.match(check(message.embeds[0]).description!, /\/create-raid/);
  assert.equal(message.components.length, 0);
});

test("raid list: 30 raids with nasty titles, 40 attendees and nulls", () => {
  const raids = Array.from({ length: 30 }, (_, i) =>
    raid({ ID: i + 1, Title: i % 5 === 0 ? null : NASTY, MinPlayers: i % 3 === 0 ? null : 40, CreationTime: i % 2 ? null : new Date(), RaidAttendees: attendees(40) })
  );
  const message = RaidEmbeds.buildRaidListMessage(raids);
  const embed = check(message.embeds[0]);
  assert.equal(embed.fields!.length, 25);
  assert.match(embed.description!, /Showing 25 of 30/);
  const [select] = checkRows(message.components)[0].components;
  assert.equal(select.custom_id, "raidsignup");
  assert.equal(select.options.length, 25);
  assert.equal(select.options[1].value, "2");
});

test("raid list: progress, missing players and capped mentions", () => {
  const message = RaidEmbeds.buildRaidListMessage([raid({ MinPlayers: 3 }), raid({ ID: 8, MinPlayers: 20, RaidAttendees: attendees(12) })]);
  const [first, second] = check(message.embeds[0]).fields!;
  assert.match(first.value, /^▰▰▰▰▰▱▱▱ \*\*2\/3\*\* · 1 more player needed · opened <t:1700000000:R>\n<@/);
  assert.match(second.value, /\+4 more$/);
});

test("scheduling message: no times, and 25 times with 40 attendees", () => {
  assert.equal(check(RaidEmbeds.buildSchedulingMessage(raid())).timestamp, undefined);

  const full = raid({ Title: NASTY, RaidAttendees: attendees(40), RaidSchedulingOption: options(25) });
  const embed = check(RaidEmbeds.buildSchedulingMessage(full));
  assert.match(embed.description!, /🇾 <t:/);
  assert.equal(embed.timestamp, full.RaidSchedulingOption[24].Timestamp.toISOString());
  const [select] = checkRows([RaidEmbeds.buildSchedulingSelectMenu(7, options(25), [3])])[0].components;
  assert.equal(select.custom_id, "raidVote_7");
  assert.equal(select.options[2].default, true);

  const untimed = [{ ...options(1)[0], Timestamp: null, Option: null }];
  check(RaidEmbeds.buildSchedulingMessage(raid({ RaidSchedulingOption: untimed })));
});

test("scheduling buttons keep their ids, with and without the raid board", () => {
  const before = { enabled: process.env.ACTIVITY_ENABLED, client: process.env.CLIENT_ID };
  try {
    process.env.CLIENT_ID = "123";
    for (const enabled of ["true", "false"]) {
      process.env.ACTIVITY_ENABLED = enabled;
      const [row] = checkRows([RaidEmbeds.buildSchedulingActionRow(7)]);
      const ids = row.components.flatMap((c: any) => c.custom_id ?? []);
      assert.deepEqual(ids, ["raidSuggestTime_7", "raidVotes_7", "raidInvitePick_7"]);
      assert.equal(row.components.length, enabled === "true" ? 4 : 3);
      const notice = RaidEmbeds.buildNewTimeNotice(raid({ Title: NASTY }), 3, new Date(), id(1));
      check(notice.embeds[0]);
      const [vote] = checkRows(notice.components);
      assert.deepEqual(
        vote.components.map((c: any) => c.label),
        ["Yes", "Show all times", ...(enabled === "true" ? ["Open raid board"] : [])]
      );
    }
  } finally {
    for (const [key, value] of [["ACTIVITY_ENABLED", before.enabled], ["CLIENT_ID", before.client]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("other raid messages survive 60 attendees, none, and nasty titles", () => {
  for (const r of [raid({ Title: NASTY, RaidAttendees: attendees(60) }), raid({ Title: null, RaidAttendees: [] })]) {
    check(RaidEmbeds.buildSchedulingStarted(r).embeds[0]);
    check(RaidEmbeds.buildScheduledMessage(r, new Date()));
    check(RaidEmbeds.buildClosedMessage("Raid expired", r, "Closed."));
    const memberIds = r.RaidAttendees.map((a: any) => a.MemberId);
    const reminder = RaidEmbeds.buildReminderMessage({ raid: r, start: new Date(), memberIds, channelId: id(9), isVoice: true });
    check(reminder.embeds[0]);
    checkRows(reminder.components);
    assert.ok(reminder.content.length <= 2000);
  }
});

test("votes: 25 times with 40 voters each, one without a time", () => {
  const opts = options(25);
  opts[24].Timestamp = null;
  const votes = new Map(opts.map((o, i) => [o, i === 0 ? [] : attendees(40).map((a) => a.MemberId)]));
  const embed = check(RaidEmbeds.buildVotesMessage(raid({ RaidSchedulingOption: opts }), votes));
  assert.match(embed.fields![0].value, /No votes yet/);
  assert.match(embed.fields![1].value, /\+\d+ more$/);
  check(RaidEmbeds.buildVotesMessage(raid(), new Map()));
});

test("store: empty, sold out, sale and overflow", () => {
  const reward = (over: object = {}) => ({ Title: "Game", Price: 1500, nonSalePrice: null, visible: true, _count: { RewardItem: 1 }, ...over });
  assert.match(check(buildStoreMessage([], user).embeds[0]).description!, /empty/);
  assert.match(check(buildStoreMessage([reward({ visible: false })], user).embeds[0]).description!, /empty/);
  assert.match(check(buildStoreMessage([reward({ _count: { RewardItem: 0 } })], user).embeds[0]).description!, /sold out/);

  const sale = check(buildStoreMessage([reward({ nonSalePrice: 2000 })], user).embeds[0]).fields![0];
  assert.equal(sale.value, "**1,500 🌴** ~~2,000~~\n1 in stock · 🏷️ Sale");

  const many = Array.from({ length: 70 }, (_, i) => reward({ Title: NASTY + NASTY.slice(0, 25), nonSalePrice: 99999, _count: { RewardItem: i < 40 ? 1 : 0 } }));
  const message = buildStoreMessage(many, user);
  const embed = check(message.embeds[0]);
  assert.equal(embed.fields!.length, 25);
  assert.equal(embed.fields![23].name, "+17 more rewards");
  checkRows(message.components);
});

test("points, referrals and achievements", () => {
  const history = [
    { points: 50, comment: "", TimeStamp: new Date() },
    { points: -1200, comment: NASTY + NASTY, TimeStamp: new Date() },
  ];
  assert.match(check(buildPointsEmbed(user, null, 12500, history)).description!, /\*\*\+50\*\* 🌴 No comment/);
  check(buildPointsEmbed(user, "Name", 0, []));

  const referral = { userid: id(1), CreatedTimestamp: null, RegularRewarded: new Date(), MemberRewarded: null, Members_MembersToRefferals_userid: { DisplayName: null } };
  assert.match(check(buildReferralsEmbed([referral])).description!, /✅ Regular reward given · ⏳ Member reward pending/);
  check(buildReferralsEmbed([]));
  check(buildReferralsEmbed(Array.from({ length: 100 }, () => referral)));

  check(buildAchievementEmbed(null, null, 0, 0));
  check(buildAchievementEmbed(NASTY, NASTY, 100, 20));
});

test("music: playing, paused, following and an awkward queue", () => {
  const track = (over: Partial<Track> = {}): Track => ({
    title: "Song", url: "https://youtu.be/x_(1)", duration: 200, author: null, thumbnail: null, isLive: false, requestedBy: id(1), ...over,
  });
  const awkward = track({ title: NASTY.repeat(3), url: `https://example.com/${"a".repeat(480)}`, duration: null, author: NASTY.repeat(4) });
  const player = (over: object = {}) =>
    ({ current: track(), queue: [], paused: false, volume: 50, loop: "off", follow: null, position: 60_000, ...over }) as unknown as GuildMusicPlayer;

  for (const music of [
    player(),
    player({ paused: true, queue: Array.from({ length: 30 }, () => awkward), current: awkward }),
    player({ current: track({ isLive: true, duration: null }), follow: { name: NASTY.repeat(4), userId: id(2) } }),
    player({ current: null }),
  ]) {
    const payload = nowPlayingPayload(music);
    check(payload.embeds[0]);
    checkRows(payload.components);
    check(queueEmbed(music, 99));
    check(followWaitingPayload(music).embeds[0]);
  }
  assert.match(check(queueEmbed(player(), 1)).description!, /▰▰▰▱▱▱▱▱▱▱▱▱ 1:00 \/ 3:20/);
});

test("game server status keeps the footer and title other code reads back", () => {
  const { buildServerEmbed } = require("../modules/PelicanStatusMonitor");
  const server = {
    identifier: "abc12345", name: "Valheim", node: "", playerQuery: { type: "valheim", port: 1 }, statusChannelId: null,
    limits: { memory: 8192, disk: 0, cpu: 0 }, allocation: { address: "server.flamingpalm.com:2456" },
    variables: Array.from({ length: 40 }, (_, i) => ({ name: `VAR_${i}`, server_value: i % 2 ? "" : "x`".repeat(150) })),
  };
  const res = (current_state: string, is_suspended = false) => ({
    current_state, is_suspended,
    resources: { memory_bytes: 4 * 1024 ** 3, cpu_absolute: 12.34, disk_bytes: 5e9, network_rx_bytes: 0, network_tx_bytes: 0, uptime: 90_000_000 },
  });
  const extra = { lastBackup: null, players: { online: 40, max: 64, names: Array.from({ length: 40 }, () => NASTY) } };
  for (const state of [undefined, res("running"), res("starting"), res("offline"), res("missing"), res("running", true)]) {
    const embed = check(buildServerEmbed(server, state, extra));
    assert.equal(embed.footer!.text.split(" · ")[0], "abc12345");
    assert.equal(embed.title!.replace(/^\S+ /, ""), "Valheim");
  }
  assert.match(check(buildServerEmbed(server, res("running"), extra)).fields![1].value, /RAM ▰▰▰▰▱▱▱▱ `4\.0GB \/ 8\.0GB`/);
});
