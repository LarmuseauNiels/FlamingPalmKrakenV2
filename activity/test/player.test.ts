import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { compile, json, page, settle, stubFetch, toasts, type Call } from "./load.ts";

const load = await compile(["features/music/player.ts"]);
const { createPlayer, explain } = await load("features/music/player.ts");
const { ApiError } = await load("http.ts");

const ME = { id: "42", name: "Palm", avatar: null };
const SESSION = { token: "jwt", userId: ME.id, username: ME.name, avatar: ME.avatar };
const track = (id: string, duration: number | null = 100) => ({
  id, title: id, author: null, url: `https://songs.example/${id}`, duration, isLive: false, hasArt: false,
});
const queued = (id: string, duration?: number | null) => ({ ...track(id, duration), requestedBy: { id: "7", name: "Coco", avatar: null } });
const LOUNGE = { id: "1", name: "Lounge" };

function state(changes: Record<string, any> = {}) {
  const queue = changes.queue === undefined ? [queued("b"), queued("c")] : changes.queue;
  return {
    channel: LOUNGE, listeners: [ME], listenerCount: 1, current: queued("a"), positionMs: 0, paused: false, loading: false,
    volume: 50, loop: "off", follow: null, queueRev: "r1", queueLength: queue?.length ?? 2, queueSeconds: 200,
    maxQueue: 100, recent: [], you: { channel: LOUNGE, canControl: true, canAdd: true, hint: null, spotify: null },
    ...changes, queue,
  };
}

let now: number;
let alive: boolean;
let calls: Call[];
/** Requests waiting for an answer, oldest first. */
let waiting: { answer(value: unknown): Promise<void>; fail(error: unknown): Promise<void> }[];

beforeEach(() => {
  now = 1_000_000;
  alive = true;
  waiting = [];
  toasts.length = 0;
  page.hidden = false;
  mock.timers.enable({ apis: ["setTimeout"] });
  mock.method(performance, "now", () => now);
  mock.method(console, "error", () => {});
  calls = stubFetch(
    () =>
      new Promise((resolve, reject) => {
        waiting.push({
          answer: (value) => (resolve(value instanceof Response ? value : json(value)), settle()),
          fail: (error) => (reject(error), settle()),
        });
      })
  );
});
afterEach(() => {
  alive = false; // drops the page's visibilitychange listener
  page.dispatchEvent(new Event("visibilitychange"));
  mock.timers.reset();
  mock.restoreAll();
});

const start = (changes = {}) => createPlayer(SESSION, state(changes), () => alive);
const next = () => {
  const request = waiting.shift();
  assert.ok(request, "no request is waiting");
  return request;
};
/** Lets time pass, for the clock and the timers. */
async function pass(ms: number) {
  now += ms;
  mock.timers.tick(ms);
  await settle();
}
const names = (player: any) => player.view.queue.map((entry: any) => entry.title);
const reply = (changes = {}, message: string | null = null) => ({ message, state: state(changes) });

// --- position --------------------------------------------------------------------

test("the position runs with the clock and stops at the end of the song", () => {
  const player = start({ positionMs: 10_000 });
  now += 5000;
  assert.equal(player.positionMs(), 15_000);
  now += 500_000;
  assert.equal(player.positionMs(), 100_000);
});

test("the position stands still while paused, loading or idle", () => {
  for (const changes of [{ paused: true }, { loading: true }, { current: null }]) {
    const player = start({ positionMs: 3000, ...changes });
    now += 5000;
    assert.equal(player.positionMs(), 3000, JSON.stringify(changes));
  }
});

test("a poll that is a little off keeps the local clock, a seek moves it", async () => {
  const player = start({ positionMs: 10_000 });
  await pass(3000);
  await next().answer(state({ positionMs: 12_200 }));
  assert.equal(player.positionMs(), 13_000);
  await pass(3000);
  await next().answer(state({ positionMs: 60_000 }));
  assert.equal(player.positionMs(), 60_000);
});

// --- polling ---------------------------------------------------------------------

test("polls every 3 s with the last queue revision and keeps a queue that didn't change", async () => {
  const player = start();
  await pass(2999);
  assert.equal(calls.length, 0);
  await pass(1);
  assert.equal(calls[0].url, "/.proxy/members/music?queueRev=r1");
  await next().answer(state({ queue: null, queueRev: "r2", volume: 70 }));
  assert.deepEqual(names(player), ["b", "c"]);
  assert.equal(player.view.volume, 70);
  await pass(3000);
  assert.equal(calls[1].url, "/.proxy/members/music?queueRev=r2");
});

test("polls twice as often while a song is starting", async () => {
  start({ loading: true });
  await pass(1500);
  assert.equal(calls.length, 1);
});

test("polling pauses while the page is hidden and resumes when it shows", async () => {
  start();
  page.hidden = true;
  await pass(30_000);
  assert.equal(calls.length, 0);
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  await settle();
  assert.equal(calls.length, 1);
});

test("polling ends once the tab is gone", async () => {
  start();
  alive = false;
  await pass(30_000);
  assert.equal(calls.length, 0);
});

test("one failed poll is not shown; failing for over 8 s is, until an answer arrives", async () => {
  const player = start();
  await pass(3000);
  await next().fail(new TypeError("Failed to fetch"));
  assert.equal(player.view.offline, false);
  for (let i = 0; i < 3; i++) {
    await pass(3000);
    await next().fail(new TypeError("Failed to fetch"));
  }
  assert.equal(player.view.offline, true);
  assert.deepEqual(toasts, []);
  await pass(3000);
  await next().answer(state());
  assert.equal(player.view.offline, false);
});

// --- actions ---------------------------------------------------------------------

test("pausing shows at once, freezes the position and is sent", async () => {
  const player = start({ positionMs: 10_000 });
  const seen: boolean[] = [];
  player.subscribe((view: any) => seen.push(view.paused));
  now += 2000;
  player.setPaused(true);
  now += 5000;
  assert.equal(player.positionMs(), 12_000);
  assert.deepEqual(seen, [false, true]);
  assert.ok(player.view.busy.has("pause"));
  assert.equal(calls[0].url, "/.proxy/members/music/control");
  assert.deepEqual(calls[0].body, { action: "pause" });
  await next().answer(reply({ paused: true, positionMs: 12_100 }, "Paused"));
  assert.equal(player.view.busy.size, 0);
  assert.deepEqual(toasts, [{ text: "Paused", kind: "ok" }]);
});

test("a refused action is undone, explained, and the state read again", async () => {
  const player = start();
  player.remove("b");
  assert.deepEqual(names(player), ["c"]);
  assert.equal(player.view.queueSeconds, 100);
  await next().answer(new Response("Join the channel first", { status: 403 }));
  assert.deepEqual(names(player), ["b", "c"]);
  assert.deepEqual(toasts, [{ text: "Join the channel first", kind: "bad" }]);
  assert.equal(calls[1].method, "GET");
});

test("actions are sent one at a time, in order, and all show meanwhile", async () => {
  const player = start();
  player.remove("b");
  player.setLoop("queue");
  await settle();
  assert.equal(calls.length, 1);
  await next().answer(reply({ queue: [queued("c")] }));
  assert.equal(player.view.loop, "queue", "the first answer must not undo the second action");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, { action: "loop", value: "queue" });
});

test("dragging the volume sends only the first and the last value", async () => {
  const player = start();
  for (const volume of [60, 70, 80]) player.setVolume(volume);
  assert.equal(player.view.volume, 80);
  await next().answer(reply({ volume: 60 }));
  assert.equal(player.view.volume, 80);
  await next().answer(reply({ volume: 80 }));
  assert.deepEqual(calls.map((call) => call.body.value), [60, 80]);
});

test("a poll that overlapped an action doesn't bring the old state back", async () => {
  const player = start();
  await pass(3000);
  const poll = next();
  player.remove("b");
  await next().answer(reply({ queue: [queued("c")] }));
  await poll.answer(state());
  assert.deepEqual(names(player), ["c"]);
});

test("moving puts a song before another, or last", async () => {
  const player = start({ queue: ["b", "c", "d"].map((id) => queued(id)) });
  player.move("d", "b");
  assert.deepEqual(names(player), ["d", "b", "c"]);
  player.move("b", null);
  assert.deepEqual(names(player), ["d", "c", "b"]);
  await next().answer(reply({ queue: ["d", "b", "c"].map((id) => queued(id)) }));
  assert.deepEqual(calls.map((call) => call.body), [{ id: "d", beforeId: "b" }, { id: "b", beforeId: null }]);
});

test("playing a queued song takes it out of the queue and starts it from zero", () => {
  const player = start({ positionMs: 50_000 });
  player.playNow("c");
  assert.equal(player.view.current.id, "c");
  assert.equal(player.view.loading, true);
  assert.equal(player.positionMs(), 0);
  assert.deepEqual(names(player), ["b"]);
  assert.equal(calls[0].url, "/.proxy/members/music/queue/play");
});

test("skip names the song it means and starts the next one", () => {
  const player = start();
  player.skip();
  assert.equal(player.view.current.id, "b");
  assert.deepEqual(names(player), ["c"]);
  assert.deepEqual(calls[0].body, { action: "skip", value: "a" });
});

test("skip puts the song back at the end when the queue loops", () => {
  const player = start({ loop: "queue" });
  player.skip();
  assert.deepEqual(names(player), ["c", "a"]);
});

test("skip on the last song leaves nothing playing, and with nothing playing it does nothing", async () => {
  const player = start({ queue: [] });
  player.skip();
  assert.equal(player.view.current, null);
  assert.equal(player.view.loading, false);
  await next().answer(reply({ current: null, queue: [] }));
  player.skip();
  await settle();
  assert.equal(calls.length, 1);
});

test("stop, clear and unfollow show their result at once; shuffle waits for the answer", async () => {
  const stopped = start({ follow: ME });
  stopped.control("stop");
  assert.equal(stopped.view.channel, null);
  assert.equal(stopped.view.current, null);
  assert.equal(stopped.view.listenerCount, 0);
  assert.equal(stopped.view.follow, null);
  assert.equal(stopped.view.you.canControl, false);
  assert.deepEqual(names(stopped), []);

  const cleared = start();
  cleared.control("clear");
  assert.deepEqual([cleared.view.queueLength, cleared.view.queueSeconds, cleared.view.current.id], [0, 0, "a"]);

  const unfollowed = start({ follow: ME });
  unfollowed.control("unfollow");
  assert.equal(unfollowed.view.follow, null);

  const shuffled = start();
  shuffled.control("shuffle");
  assert.deepEqual(names(shuffled), ["b", "c"]);
  assert.ok(shuffled.view.busy.has("shuffle"));
});

// --- adding ----------------------------------------------------------------------

test("songs are added at the end or next, marked pending under the viewer's name", () => {
  const player = start();
  player.add([track("x"), track("y", null)], "end");
  assert.deepEqual(names(player), ["b", "c", "x", "y"]);
  assert.equal(player.view.queueSeconds, 300);
  const added = player.view.queue[2];
  assert.equal(added.pending, true);
  assert.equal(added.artId, "x");
  assert.deepEqual(added.requestedBy, ME);
  assert.deepEqual(calls[0].body, { trackIds: ["x", "y"], placement: "end" });

  const other = start();
  other.add([track("x"), track("y")], "next");
  assert.deepEqual(names(other), ["x", "y", "b", "c"]);
});

test("adding with no player joins the viewer's channel and starts the first song", () => {
  const player = start({ channel: null, listeners: [], listenerCount: 0, current: null, queue: [] });
  player.add([track("x"), track("y")], "end");
  assert.equal(player.view.joining, true);
  assert.deepEqual(player.view.channel, LOUNGE);
  assert.equal(player.view.listenerCount, 1);
  assert.equal(player.view.current.title, "x");
  assert.deepEqual(names(player), ["y"]);
});

test("play now replaces the current song, except while following Spotify", () => {
  const player = start();
  player.add([track("x")], "now");
  assert.equal(player.view.current.title, "x");
  const following = start({ follow: ME });
  following.add([track("x")], "now");
  assert.equal(following.view.current.title, "a");
  assert.deepEqual(names(following), ["x", "b", "c"]);
});

test("one song added at the end is confirmed by its button, more songs by a message", async () => {
  const player = start();
  player.add([track("x")], "end");
  await next().answer(reply({}, "Added x"));
  assert.deepEqual(toasts, []);
  player.add([track("x"), track("y")], "end");
  await next().answer(reply({}, "Added 2 songs"));
  assert.deepEqual(toasts.map((toast) => toast.text), ["Added 2 songs"]);
});

test("a song moved before it had an ID is moved under the one the bot gave it", async () => {
  const player = start();
  player.add([track("x")], "end");
  const placeholder = player.view.queue[2].id;
  player.move(placeholder, "b");
  const mine = { ...queued("real-x"), title: "x", url: track("x").url, requestedBy: ME };
  await next().answer(reply({ queue: [queued("b"), queued("c"), mine] }));
  assert.equal(player.idOf(placeholder), "real-x");
  assert.equal(player.idOf("b"), "b");
  assert.deepEqual(names(player), ["x", "b", "c"]);
  assert.deepEqual(calls[1].body, { id: "real-x", beforeId: "b" });
});

test("the same song from someone else isn't taken for ours", async () => {
  const player = start();
  player.add([track("x")], "end");
  const placeholder = player.view.queue[2].id;
  const theirs = { ...queued("theirs"), url: track("x").url };
  const mine = { ...queued("mine"), url: track("x").url, requestedBy: ME };
  await next().answer(reply({ queue: [theirs, mine] }));
  assert.equal(player.idOf(placeholder), "mine");
});

test("skipping a song that then couldn't be added skips nothing", async () => {
  const player = start();
  player.add([track("x")], "now");
  player.skip();
  await next().answer(new Response("The queue is full", { status: 409 }));
  assert.equal(calls[1].method, "GET", "it reads the state instead of skipping someone else's song");
  await next().answer(state());
  assert.equal(player.view.current.id, "a");
});

// --- errors ----------------------------------------------------------------------

test("errors are explained in a sentence", () => {
  assert.equal(explain(new ApiError("The queue is full", 409)), "The queue is full");
  assert.match(explain(new DOMException("signal timed out", "TimeoutError")), /took too long/);
  assert.match(explain(new TypeError("Failed to fetch")), /^Couldn't reach the bot/);
});
