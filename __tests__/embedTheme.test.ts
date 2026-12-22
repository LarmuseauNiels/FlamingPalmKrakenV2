import { test } from "node:test";
import assert from "node:assert/strict";
import { baseEmbed, clip, joinCapped, mentions, progressBar, safeText, timeTag, userAuthor, whenText } from "../utils/embedTheme";

test("progress bars are clamped and only full when complete", () => {
  assert.equal(progressBar(0, 4, 4), "▱▱▱▱");
  assert.equal(progressBar(1, 100, 4), "▰▱▱▱");
  assert.equal(progressBar(99, 100, 4), "▰▰▰▱");
  assert.equal(progressBar(9, 4, 4), "▰▰▰▰");
  assert.equal(progressBar(-3, 4, 4), "▱▱▱▱");
  assert.equal(progressBar(2, 0, 4), "▰▰▰▰");
  assert.equal(progressBar(NaN, 4, 4), "▱▱▱▱");
});

test("clip never leaves half an emoji, mention or timestamp", () => {
  assert.equal(clip("short", 10), "short");
  assert.equal(clip("abcdef", 4), "abc…");
  assert.equal(clip("hi <@123456789> there", 10), "hi…");
  assert.equal(clip("at <t:1700000000:F> ok", 12), "at…");
  assert.equal(clip("ab🌴cd", 4), "ab…");
});

test("safeText escapes markdown and counts the escapes towards the limit", () => {
  assert.equal(safeText("**hi** _there_\n[x](y)", 100), "\\*\\*hi\\*\\* \\_there\\_ \\[x\\](y)");
  assert.equal(safeText(null, 10), "");
  for (const max of [1, 2, 9, 10, 50]) {
    const text = safeText("*".repeat(300), max);
    assert.ok(text.length <= max);
    assert.match(text, /^(\\\*)*…$/);
  }
});

test("joinCapped keeps whole items and counts the rest", () => {
  assert.equal(joinCapped([]), "");
  assert.equal(joinCapped(["a", "b", "c"]), "a b c");
  assert.equal(joinCapped(["a", "b", "c"], { limit: 2 }), "a b +1 more");
  // Exactly fits: no "+N more" space needed after the last item.
  assert.equal(joinCapped(["aaa", "bbb"], { max: 7 }), "aaa bbb");

  const ids = Array.from({ length: 200 }, (_, i) => String(100000000000000000n + BigInt(i)));
  const text = mentions(ids);
  assert.ok(text.length <= 1024);
  const shown = text.match(/<@\d{18}>/g)!.length;
  assert.ok(text.endsWith(` +${200 - shown} more`));
});

test("timestamps are null-safe", () => {
  assert.equal(timeTag(new Date(5000), "R"), "<t:5:R>");
  assert.equal(timeTag(null), null);
  assert.equal(timeTag(new Date(NaN)), null);
  assert.equal(whenText(undefined, "No time set"), "No time set");
});

test("base embed and author validate", () => {
  const user = { username: "x".repeat(32), displayAvatarURL: () => "https://cdn.discordapp.com/embed/avatars/0.png" };
  const json = baseEmbed("brand").setTitle("t").setAuthor(userAuthor(user)).toJSON();
  assert.equal(json.footer?.text, "FlamingPalm");
  assert.equal(json.author?.icon_url, user.displayAvatarURL());
});
