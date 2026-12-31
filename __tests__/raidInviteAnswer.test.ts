import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { send, withHandlers } from "./helpers/bot";
import { componentsOf, textOf } from "./helpers/discord";
import { raidWorld } from "./helpers/raids";

afterEach(() => mock.timers.reset());

/** m1's open raid, with an invite for m2. */
function invited() {
  const w = withHandlers(raidWorld([{ status: 1, min: 4, players: ["m1"] }]));
  w.db.add("RaidInvites", { RaidId: 7, MemberId: "m2", InvitedBy: "m1" });
  return w;
}

test("accepting an invite in a DM signs up, confirms it and offers to invite others", async () => {
  const w = invited();
  const click = await send("button", { user: "m2", customId: "raidInvite_join_7", guildId: null });
  assert.deepEqual(w.players(), ["m1", "m2"]);
  assert.match(textOf(click.answers[0]), /You're in: Deep Dungeon/);
  assert.ok(componentsOf(click.answers[0]).some((c) => c.custom_id === "raidInvitePick_7"));
});

test("declining replaces the invite, so it can't be answered again", async () => {
  const w = invited();
  const click = await send("button", { user: "m2", customId: "raidInvite_decline_7", guildId: null });
  assert.deepEqual(w.players(), ["m1"]);
  assert.match(click.shown(), /Invite declined: Deep Dungeon/);
  assert.deepEqual(componentsOf(click.answers[0]), []);
});
