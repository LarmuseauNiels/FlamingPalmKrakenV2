import { test } from "node:test";
import assert from "node:assert/strict";
import { collectCommands } from "../utils/commandRegistration";

test("collectCommands picks up every slash command and context menu", () => {
  const { commands, guildCommands } = collectCommands() as { commands: any[]; guildCommands: any[] };
  const names = commands.map((c) => c.name);
  assert.ok(names.includes("play"));
  const music = commands.find((c) => c.name === "music");
  const subs = music.options.map((o: any) => o.name);
  assert.ok(subs.includes("follow") && subs.includes("unfollow"));
  assert.equal(new Set(names).size, names.length, "duplicate command names would fail the whole PUT");
  assert.ok(guildCommands.length > 0);
});

test("collectCommands adds the Activity entry point only when enabled", () => {
  const before = process.env.ACTIVITY_ENABLED;
  try {
    delete process.env.ACTIVITY_ENABLED;
    assert.ok(!collectCommands().commands.some((c: any) => c.type === 4));
    process.env.ACTIVITY_ENABLED = "true";
    assert.ok(collectCommands().commands.some((c: any) => c.type === 4 && c.name === "shop"));
  } finally {
    if (before === undefined) delete process.env.ACTIVITY_ENABLED;
    else process.env.ACTIVITY_ENABLED = before;
  }
});
