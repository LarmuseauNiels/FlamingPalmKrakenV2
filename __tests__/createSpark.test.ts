import "./helpers/env";
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import dns from "dns";
import { ForumChannel } from "discord.js";
import { send, withHandlers } from "./helpers/bot";
import { raidWorld } from "./helpers/raids";

const realFetch = globalThis.fetch;
beforeEach(() => {
  mock.method(dns.promises, "lookup", async (host: string) => [{ address: host === "sneaky.test" ? "10.0.0.5" : "93.184.215.14", family: 4 }]);
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  globalThis.fetch = realFetch;
});

const PAGE = "https://store.steampowered.com/app/1/";
const page = (image: string, title = "Valheim on Steam") =>
  `<meta property="og:title" content="${title}"><meta property="og:image" content="${image}">`;

/** Runs the command with a web that has only `sites`; `visited` is what was requested. */
async function createSpark(steamurl: string, sites: Record<string, () => Response>) {
  const w = withHandlers(raidWorld());
  const visited: string[] = [];
  globalThis.fetch = (async (url: URL) => {
    visited.push(url.href);
    return (sites[url.href] ?? assert.fail(`fetched ${url.href}`))();
  }) as any;
  const posts: any[] = [];
  const forum = Object.assign(Object.create(ForumChannel.prototype), { threads: { create: async (post: any) => (posts.push(post), { id: "post" }) } });
  w.guild.channels.fetch = async () => forum;
  w.guild.scheduledEvents.create = async (event: any) => (w.scheduledEvents.push(event), event);
  const interaction = await send("command", { user: "m1", commandName: "create-spark", options: { steamurl } });
  return { shown: interaction.shown(), visited, posts, events: w.scheduledEvents };
}

test("a Spark takes its name and banner from the Steam page, also after a redirect", async () => {
  const image = "https://cdn.test/banner.jpg";
  const { shown, posts, events } = await createSpark(PAGE, {
    [PAGE]: () => new Response(null, { status: 302, headers: { location: "/app/1/Valheim/" } }),
    [`${PAGE}Valheim/`]: () => new Response(page(image)),
    [image]: () => new Response("jpg", { headers: { "content-type": "image/jpeg" } }),
  });
  assert.match(shown, /"Spark: Valheim" created/);
  assert.equal(posts.length, 1);
  assert.equal(events[0].image, `data:image/jpeg;base64,${Buffer.from("jpg").toString("base64")}`);
});

test("a Steam sale doesn't end up in the Spark's name", async () => {
  const image = "https://cdn.test/banner.jpg";
  const { shown } = await createSpark(PAGE, {
    [PAGE]: () => new Response(page(image, "Save 20% on Valheim on Steam")),
    [image]: () => new Response("jpg"),
  });
  assert.match(shown, /"Spark: Valheim" created/);
});

test("a Spark link can't reach the host's own network, directly, by redirect or as the banner", async () => {
  const cases: [string, Record<string, () => Response>][] = [
    ["http://169.254.169.254/latest", {}],
    ["http://localhost./", {}],
    ["https://sneaky.test/", {}],
    [PAGE, { [PAGE]: () => Response.redirect("http://127.0.0.1:3000/", 302) }],
    [PAGE, { [PAGE]: () => new Response(page("http://10.0.0.1/x.png")) }],
  ];
  for (const [url, sites] of cases) {
    const { shown, visited, posts, events } = await createSpark(url, sites);
    assert.match(shown, /public websites/, url);
    assert.deepEqual(visited, Object.keys(sites));
    assert.deepEqual([posts, events], [[], []]);
  }
});

test("a Spark link that never stops redirecting or sending is given up on", async () => {
  const loop = await createSpark(PAGE, { [PAGE]: () => Response.redirect(PAGE, 302) });
  assert.match(loop.shown, /redirects too many times/);
  assert.equal(loop.visited.length, 6);
  let sent = 0;
  const endless = await createSpark(PAGE, {
    [PAGE]: () => new Response(new ReadableStream({ pull: (c) => (sent++, c.enqueue(new Uint8Array(1024 * 1024))) })),
  });
  assert.match(endless.shown, /too large/);
  assert.ok(sent < 15, `${sent} MB`);
});
