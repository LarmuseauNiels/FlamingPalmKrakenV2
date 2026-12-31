import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, json, stubFetch } from "./load.ts";

const api = await (await compile(["api.ts"]))("api.ts");
const TIME = new Date("2026-06-10T18:30:00Z");

/** Calls the bot's route table answers: function, arguments after the token, request. */
const requests: [name: string, args: unknown[], method: string, path: string, body?: unknown][] = [
  ["getPoints", [], "GET", "/members/points"],
  ["getShopItems", [], "GET", "/members/shopItems"],
  ["redeemItem", [5], "POST", "/members/redeemItem", { rewardId: 5 }],
  ["getRaids", [], "GET", "/members/raids"],
  ["createRaid", ["Deep Dungeon", 4], "POST", "/members/raids", { title: "Deep Dungeon", minPlayers: 4 }],
  ["joinRaid", [7], "POST", "/members/raids/7/join", {}],
  ["getRaidBoard", [7], "GET", "/members/raids/7/board"],
  ["setAvailability", [7, 3, false], "POST", "/members/raids/7/availability", { optionId: 3, available: false }],
  ["suggestTime", [7, TIME], "POST", "/members/raids/7/options", { time: "2026-06-10T18:30:00.000Z" }],
  ["getInviteList", [7], "GET", "/members/raids/7/invites"],
  ["sendInvites", [7, ["1", "2"]], "POST", "/members/raids/7/invites", { memberIds: ["1", "2"] }],
  ["declineInvite", [7], "POST", "/members/raids/7/invites/decline", {}],
  ["remindVoters", [7], "POST", "/members/raids/7/vote-reminders", {}],
  ["closeRaid", [7], "POST", "/members/raids/7/close", {}],
  ["getServers", [], "GET", "/members/servers"],
  ["powerServer", ["a/b", "stop"], "POST", "/members/servers/a%2Fb/power", { signal: "stop" }],
  ["getMusic", [], "GET", "/members/music"],
  ["getMusic", ["r&1"], "GET", "/members/music?queueRev=r%261"],
  ["searchMusic", ["a&b #1?"], "GET", "/members/music/search?q=a%26b%20%231%3F"],
  ["addMusic", [["t1", "t2"], "next"], "POST", "/members/music/queue", { trackIds: ["t1", "t2"], placement: "next" }],
  ["moveMusic", ["t1", null], "POST", "/members/music/queue/move", { id: "t1", beforeId: null }],
  ["removeMusic", ["t1"], "POST", "/members/music/queue/remove", { id: "t1" }],
  ["playQueued", ["t1"], "POST", "/members/music/queue/play", { id: "t1" }],
  ["controlMusic", [{ action: "volume", value: 80 }], "POST", "/members/music/control", { action: "volume", value: 80 }],
];

for (const [name, args, method, path, body] of requests) {
  test(`${name}(${JSON.stringify(args).slice(1, -1)}) is ${method} ${path}`, async () => {
    const calls = stubFetch(() => json({}));
    await api[name]("jwt", ...args);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, method);
    assert.equal(calls[0].url, `/.proxy${path}`);
    assert.deepEqual(calls[0].body, body);
    assert.equal(calls[0].headers.authorization, "Bearer jwt");
  });
}

test("every request the module makes is in the list above", () => {
  const exported = Object.keys(api).filter((name) => typeof api[name] === "function");
  assert.deepEqual(exported.sort(), [...new Set(requests.map(([name]) => name))].sort());
});

test("music requests can be aborted", async () => {
  const { signal } = new AbortController();
  const calls = stubFetch(() => json({}));
  await api.getMusic("jwt", undefined, signal);
  await api.searchMusic("jwt", "x", signal);
  await api.addMusic("jwt", ["t"], "end", signal);
  await api.moveMusic("jwt", "t", "u", signal);
  await api.removeMusic("jwt", "t", signal);
  await api.playQueued("jwt", "t", signal);
  await api.controlMusic("jwt", { action: "pause" }, signal);
  assert.equal(calls.length, 7);
  assert.ok(calls.every((call) => call.signal === signal));
});

test("answers with a body are returned, plain-text ones are not parsed", async () => {
  stubFetch(() => json(120));
  assert.equal(await api.getPoints("jwt"), 120);
  stubFetch(() => new Response("Joined"));
  assert.equal(await api.joinRaid("jwt", 7), undefined);
});
