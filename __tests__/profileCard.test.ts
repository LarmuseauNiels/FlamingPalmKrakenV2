import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import Rank from "../modules/profile";
import { AchievementsModule } from "../modules/AchievementsModule";
import { raidWorld } from "./helpers/raids";

afterEach(() => mock.timers.reset());

/** A single-colour avatar. */
function avatar(color: string): Buffer {
  const canvas = createCanvas(8, 8);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 8, 8);
  return canvas.toBuffer("image/png");
}
const WHITE = avatar("#FFFFFF");

const card = () =>
  new Rank()
    .setUsername("Kraken")
    .setAvatar(WHITE)
    .setCurrentXP(50)
    .setRequiredXP(100)
    .setRank(1, "RANK", false)
    .setLevel(3)
    .setBackground("COLOR", "#0000FF")
    .setOverlay("#2b2f35", 0.4)
    .setAchievements([]);

/** The decoded card: throws when it isn't a valid image. */
async function decode(png: Buffer) {
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  const image = await loadImage(png);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const area = (x: number, y: number, w: number, h: number) => Buffer.from(ctx.getImageData(x, y, w, h).data);
  return {
    width: image.width,
    height: image.height,
    area,
    pixel: (x: number, y: number) => [...area(x, y, 1, 1).subarray(0, 3)],
    /** The right end of a pure red progress bar. */
    barEnd() {
      const row = area(0, 249, image.width, 1);
      let end = 0;
      for (let x = 0; x < image.width; x++) if (row[x * 4] > 200 && row[x * 4 + 1] < 50) end = x;
      return end;
    },
  };
}
const render = async (rank: Rank) => decode(await rank.build());

test("the card is a 934x282 PNG with the background around a tinted panel", async () => {
  const image = await render(card());
  assert.deepEqual([image.width, image.height], [934, 282]);
  assert.deepEqual(image.pixel(3, 3), [0, 0, 255]);
  const [r, , b] = image.pixel(500, 270);
  assert.ok(r > 0 && b > 100 && b < 255, "the panel lets the background through");
});

test("a background image fills the card, a missing one is an error", async () => {
  const green = avatar("#00FF00");
  const image = await render(card().setBackground("IMAGE", green));
  for (const [x, y] of [[3, 3], [930, 3], [3, 278], [930, 278]]) assert.deepEqual(image.pixel(x, y), [0, 255, 0]);
  await assert.rejects(card().setBackground("IMAGE", "assets/no-such-file.png").build());
});

test("the avatar and the status ring are drawn in their own colours", async () => {
  const image = await render(card().setAvatar(avatar("#FF00FF")).setCustomStatusColor("#00FF00"));
  assert.deepEqual(image.pixel(125, 145), [255, 0, 255], "avatar");
  assert.deepEqual(image.pixel(125, 45), [0, 255, 0], "ring");
});

test("the progress bar grows with XP and is never longer than full", async () => {
  const end = async (xp: number) => (await render(card().setProgressBar("#FF0000").setCurrentXP(xp))).barEnd();
  const [empty, half, full, over] = [await end(0), await end(50), await end(100), await end(5000)];
  assert.ok(empty < half && half < full, `${empty} ${half} ${full}`);
  // The track runs from 257 to about 880.
  assert.ok(Math.abs(half - (257 + 880) / 2) < 20, `half is at ${half}`);
  assert.ok(full > 860 && full <= 882, `full is at ${full}`);
  assert.equal(over, full);
});

test("a long name is cut at 20 characters", async () => {
  const named = async (name: string) => (await render(card().setUsername(name))).area(257, 10, 600, 60);
  const long = await named("abcdefghijklmnopqrst-one-tail");
  assert.ok(long.equals(await named("abcdefghijklmnopqrst-another")));
  assert.ok(!long.equals(await named("abcdefghijklmnopqrst")), "it shows that something was cut");
});

test("big levels are abbreviated and a hidden level leaves its corner empty", async () => {
  const corner = async (rank: Rank) => (await render(rank)).area(600, 15, 300, 45);
  const level = await corner(card().setLevel(1200));
  assert.ok(level.equals(await corner(card().setLevel(1201))), "both are 1.2K");
  assert.ok(!level.equals(await corner(card().setLevel(1300))));
  const hidden = await corner(card().setLevel(1200, "LEVEL", false));
  assert.ok(!hidden.equals(level));
  assert.equal(new Set(Array.from({ length: hidden.length / 4 }, (_, i) => hidden.readUInt32LE(i * 4))).size, 1, "one flat colour");
});

test("each badge has its own slot, left to right", async () => {
  const badge = { imagePath: "assets/badges/tank.png" };
  const plain = await render(card());
  const four = await render(card().setAchievements(Array(4).fill(badge)));
  for (let slot = 0; slot < 5; slot++) {
    const spot = [224 + slot * 150 + 40, 90, 80, 100] as const;
    assert.equal(four.area(...spot).equals(plain.area(...spot)), slot === 4, `slot ${slot + 1}`);
  }
});

test("a card can't be built without a name or a readable avatar", async () => {
  await assert.rejects(new Rank().setAvatar(WHITE).setAchievements([]).build(), /username/i);
  await assert.rejects(new Rank().setUsername("Kraken").setAchievements([]).build(), /Avatar/);
  await assert.rejects(card().setAvatar(Buffer.from("not an image")).build());
});

test("values of the wrong type are refused instead of drawn", () => {
  const bad: any = undefined;
  assert.throws(() => card().setUsername(bad), /username/);
  assert.throws(() => card().setAvatar(bad), /avatar/);
  assert.throws(() => card().setCurrentXP(bad), /number/);
  assert.throws(() => card().setRequiredXP(bad), /number/);
  assert.throws(() => card().setLevel(bad), /number/);
  assert.throws(() => card().setProgressBar(bad), /string/);
  assert.throws(() => card().setOverlay(bad), /string/);
  assert.throws(() => card().setCustomStatusColor(""), /color/i);
  assert.throws(() => card().setBackground("IMAGE", ""), /Missing/);
});

// --- a member's card ----------------------------------------------------------------

function member(xp: number, avatarURL: string | null = null) {
  const w = raidWorld();
  Object.assign(w.db.tables.Members.find((m) => m.ID === "m1")!, { XP: xp });
  const url = (color: string) => `data:image/png;base64,${avatar(color).toString("base64")}`;
  Object.assign(w.client.users.cache.get("m1"), {
    avatarURL: () => avatarURL && url(avatarURL),
    displayAvatarURL: () => url("#00FFFF"),
  });
  return w;
}
const profile = async () => decode(await new AchievementsModule().GetProfileBlob("m1"));

test("the bar shows progress within the level and starts over at the next one", async () => {
  const ends: number[] = [];
  // Level 3 runs from 225 to 400 XP.
  for (const xp of [225, 312, 399, 400]) {
    member(xp);
    ends.push((await profile()).barEnd());
  }
  assert.ok(ends[0] < ends[1] && ends[1] < ends[2], `${ends}`);
  assert.equal(ends[3], ends[0]);
});

test("a member's own avatar is used, or Discord's default without one", async () => {
  member(0, "#FF00FF");
  assert.deepEqual((await profile()).pixel(125, 145), [255, 0, 255]);
  member(0, null);
  assert.deepEqual((await profile()).pixel(125, 145), [0, 255, 255]);
});

test("the card is sent as an image file; an unknown member is an error", async () => {
  member(0);
  const file = await new AchievementsModule().GetProfile("m1");
  assert.equal(file.name, "profile-image.png");
  assert.equal((await decode(file.attachment as Buffer)).width, 934);
  await assert.rejects(new AchievementsModule().GetProfile("nobody"), /Member not found/);
});
