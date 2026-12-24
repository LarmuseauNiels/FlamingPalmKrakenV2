import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import RaidVoteHandler from "../interactionHandlers/selects/raidVote";

/** Raid 7 has options 1–3; option 99 belongs to another raid. */
const RAID_OPTIONS = [1, 2, 3];

let calls: string[];
let votes: number[];
let attending: boolean;
let prisma: any;

beforeEach(() => {
  calls = [];
  votes = [1, 99];
  attending = true;
  const db = <T>(name: string, fn: (args: any) => T) => async (args: any) => {
    calls.push(`db:${name}`);
    return fn(args);
  };
  const tx = {
    // Tagged template: (strings, raidId, memberId).
    $queryRaw: async (strings: TemplateStringsArray, raidId: number, memberId: string) => {
      calls.push("db:lock");
      assert.match(strings.join("?"), /FROM RaidAttendees WHERE RaidId = \? AND MemberId = \? FOR UPDATE/);
      assert.deepEqual([raidId, memberId], [7, "m1"]);
      return attending ? [{ MemberId: memberId }] : [];
    },
    raidAvailability: {
      deleteMany: db("deleteVotes", ({ where }) => {
        votes = votes.filter((id) => !where.SchedulingOptionId.in.includes(id));
      }),
      createMany: db("createVotes", ({ data, skipDuplicates }) => {
        assert.equal(skipDuplicates, true);
        votes.push(...data.map((d: any) => d.SchedulingOptionId));
      }),
    },
  };
  prisma = {
    raidSchedulingOption: { findMany: db("options", () => RAID_OPTIONS.map((ID) => ({ ID }))) },
    raids: { updateMany: db("touch", () => ({ count: 1 })), findFirst: db("recheck", () => null) },
    members: {
      findUnique: db("timezone", () => ({ Timezone: null, TimezonePromptedAt: null })),
      updateMany: db("claimPrompt", () => ({ count: 1 })),
    },
    $transaction: async (fn: (t: unknown) => Promise<unknown>) => {
      const snapshot = [...votes];
      try {
        return await fn(tx);
      } catch (err) {
        votes = snapshot;
        throw err;
      }
    },
    tx,
  };
  (global as any).client = { prisma };
});

/** Like discord.js, refuses a second reply() and an editReply() before any reply. */
function fakeInteraction(values: string[]) {
  const interaction = {
    customId: "raidVote_7",
    values,
    user: { id: "m1" },
    locale: "nl",
    deferred: false,
    text: "",
    followUps: [] as any[],
    isStringSelectMenu: () => true,
    reply: async () => assert.fail("must defer instead of reply"),
    deferReply: async (options: any) => {
      assert.equal(options.ephemeral, true);
      calls.push("defer");
      interaction.deferred = true;
    },
    editReply: async ({ content }: any) => {
      assert.ok(interaction.deferred, "editReply before deferReply");
      calls.push("edit");
      interaction.text = content;
    },
    followUp: async (message: any) => {
      assert.ok(calls.includes("edit"), "a followUp before editReply would replace the deferred reply");
      interaction.followUps.push(message);
    },
  };
  return interaction;
}

async function vote(...values: string[]) {
  const interaction = fakeInteraction(values);
  await new RaidVoteHandler().execute(interaction as any);
  return interaction;
}

test("a vote defers before the first database call, then replaces this raid's votes", async () => {
  const interaction = await vote("2", "3");
  assert.equal(calls[0], "defer");
  assert.deepEqual(votes, [99, 2, 3]);
  assert.match(interaction.text, /availability has been updated/);
  assert.ok(calls.indexOf("db:lock") < calls.indexOf("db:deleteVotes"), "locks before changing votes");
  assert.ok(calls.includes("db:recheck"));
});

test("the timezone picker still follows the edited reply", async () => {
  const interaction = await vote("2");
  assert.equal(interaction.followUps.length, 1);
  assert.equal(interaction.followUps[0].ephemeral, true);
});

test("options of another raid are dropped", async () => {
  votes = [];
  await vote("2", "99", "junk");
  assert.deepEqual(votes, [2]);
});

test("only unknown options keeps the earlier votes and says so", async () => {
  const interaction = await vote("99");
  assert.deepEqual(votes, [1, 99]);
  assert.match(interaction.text, /aren't up for voting/);
});

test("selecting nothing clears this raid's votes", async () => {
  await vote();
  assert.deepEqual(votes, [99]);
});

test("someone who left the raid can't vote", async () => {
  attending = false;
  const interaction = await vote("2");
  assert.deepEqual(votes, [1, 99]);
  assert.match(interaction.text, /not signed up/);
  assert.ok(!calls.includes("db:recheck"));
});

test("a failed save keeps the earlier votes and reports the error", async () => {
  prisma.tx.raidAvailability.createMany = async () => {
    throw new Error("deadlock");
  };
  const interaction = await vote("2");
  assert.deepEqual(votes, [1, 99]);
  assert.match(interaction.text, /error occurred while saving/);
  assert.ok(!calls.includes("db:recheck"));
});

test("a reply that fails still re-checks the raid, which this vote may have settled", async () => {
  const interaction = fakeInteraction(["2"]);
  interaction.editReply = async () => {
    throw new Error("Unknown Webhook");
  };
  await assert.rejects(new RaidVoteHandler().execute(interaction as any), /Unknown Webhook/);
  assert.deepEqual(votes, [99, 2]);
  assert.ok(calls.includes("db:recheck"));
});

test("a failing re-check doesn't tell the member their saved vote failed", async () => {
  prisma.raids.findFirst = async () => {
    throw new Error("db down");
  };
  const interaction = await vote("2");
  assert.deepEqual(votes, [99, 2]);
  assert.match(interaction.text, /availability has been updated/);
});
