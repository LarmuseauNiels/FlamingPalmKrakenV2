import { test } from "node:test";
import assert from "node:assert/strict";
import { assertRequiredEnv, envInt, envSnowflake, loadDiscordIds, requiredEnv } from "../utils/config";

function withEnv(values: Record<string, string | undefined>, body: () => void): void {
  const saved = { ...process.env };
  try {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    body();
  } finally {
    process.env = saved;
  }
}

test("envInt returns the fallback when unset or blank", () => {
  withEnv({ TEST_INT: undefined }, () => assert.equal(envInt("TEST_INT", 30, 1, 100), 30));
  withEnv({ TEST_INT: "  " }, () => assert.equal(envInt("TEST_INT", 30, 1, 100), 30));
});

test("envInt accepts integers within bounds, including the bounds", () => {
  for (const [raw, expected] of [["1", 1], ["45", 45], ["100", 100], [" 7 ", 7]] as const) {
    withEnv({ TEST_INT: raw }, () => assert.equal(envInt("TEST_INT", 30, 1, 100), expected));
  }
});

test("envInt rejects values that are not integers or out of bounds", () => {
  for (const raw of ["21d", "1.5", "abc", "0", "101", "-5"]) {
    withEnv({ TEST_INT: raw }, () => assert.throws(() => envInt("TEST_INT", 30, 1, 100), /TEST_INT/));
  }
});

test("envInt rejects a fallback outside its own bounds", () => {
  assert.throws(() => envInt("TEST_INT", 0, 1, 10), /fallback/);
});

test("assertRequiredEnv names every missing variable", () => {
  const complete = { TOKEN: "t", CLIENT_ID: "c", GUILD_ID: "g", DATABASE_URL: "d", JWT_SECRET: "j", OLLAMA_AI_KEY: "o" };
  withEnv(complete, () => assertRequiredEnv());
  withEnv({ ...complete, TOKEN: undefined, JWT_SECRET: " " }, () =>
    assert.throws(() => assertRequiredEnv(), /TOKEN, JWT_SECRET/)
  );
  withEnv({ ...complete, OLLAMA_AI_KEY: undefined }, () => assert.throws(() => assertRequiredEnv(), /: OLLAMA_AI_KEY$/));
});

test("requiredEnv returns the trimmed value or throws", () => {
  withEnv({ JWT_SECRET: " secret " }, () => assert.equal(requiredEnv("JWT_SECRET"), "secret"));
  withEnv({ JWT_SECRET: undefined }, () => assert.throws(() => requiredEnv("JWT_SECRET"), /JWT_SECRET/));
});

test("envSnowflake returns the fallback when unset and an override when set", () => {
  assert.equal(envSnowflake("TEST_ID", "1126413976155205713", {}), "1126413976155205713");
  assert.equal(envSnowflake("TEST_ID", "1126413976155205713", { TEST_ID: "  " }), "1126413976155205713");
  assert.equal(envSnowflake("TEST_ID", "1126413976155205713", { TEST_ID: " 123456789012345678 " }), "123456789012345678");
});

test("envSnowflake rejects values that are not Discord IDs", () => {
  for (const raw of ["abc", "12345", "<#1126413976155205713>", "1126413976155205713x", "123456789012345678901"]) {
    assert.throws(() => envSnowflake("TEST_ID", "1126413976155205713", { TEST_ID: raw }), /TEST_ID must be a Discord ID/);
  }
  assert.throws(() => envSnowflake("TEST_ID", "nope"), /fallback/);
});

test("without configuration every Discord ID keeps its production value", () => {
  assert.deepEqual(loadDiscordIds({}), {
    logChannel: "1126413976155205713",
    updateChannel: "1194590523277725716",
    lfgChannel: "1221531160568659968",
    announcementsChannel: "1128266086119374848",
    purchasesChannel: "1128264366182125664",
    sparkForumChannel: "1128667504428994641",
    vintageStoryChannel: "1423193044567462009",
    afkVoiceChannel: "1128264365854961766",
    dailyLoginVoiceChannel: "530537522921734178",
    achievementGranter: "178435947816419328",
  });
  assert.equal(loadDiscordIds({ LFG_CHANNEL_ID: "123456789012345678" }).lfgChannel, "123456789012345678");
});
