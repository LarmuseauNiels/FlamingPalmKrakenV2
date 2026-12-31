import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { getSteamGameInfo } from "../modules/SteamModule";

afterEach(() => mock.restoreAll());

const reply = (data: unknown, status = 200) => ({ status, data });
const HIT = { id: 892970, name: "Valheim", price: { currency: "USD", initial: 1999, final: 999 } };
const DETAILS = {
  name: "Valheim",
  short_description: "A <b>brutal</b>\n exploration   game",
  genres: [{ description: "Action" }, { description: "Indie" }],
  price_overview: { final_formatted: "$9.99", discount_percent: 50 },
  release_date: { date: "Feb 2, 2021", coming_soon: false },
  developers: ["Iron Gate AB"],
  publishers: ["Coffee Stain"],
  metacritic: { score: 88 },
  platforms: { windows: true, mac: true, linux: false },
};

/** Steam answers the search with `search` and the details request with `details`. */
function steam(search: unknown, details: unknown = reply({})) {
  return mock.method(axios, "get", async (url: string) => {
    const answer = url.includes("storesearch") ? search : details;
    if (answer instanceof Error) throw answer;
    return answer;
  });
}
const withDetails = (changes: object) =>
  steam(reply({ items: [HIT] }), reply({ [HIT.id]: { success: true, data: { ...DETAILS, ...changes } } }));

test("a game's summary has everything Steam knows, as plain text", async () => {
  const get = withDetails({});
  assert.deepEqual((await getSteamGameInfo("  valheim ")).split("\n"), [
    "**Valheim** (Steam)",
    "A brutal exploration game",
    "Genres: Action, Indie",
    "Price: $9.99 (-50%)",
    "Released: Feb 2, 2021",
    "Developer: Iron Gate AB",
    "Publisher: Coffee Stain",
    "Metacritic: 88",
    "Platforms: Windows, macOS",
    "Store page: https://store.steampowered.com/app/892970",
  ]);
  assert.equal((get.mock.calls[0].arguments as any[])[1].params.term, "valheim");
  assert.equal((get.mock.calls[1].arguments as any[])[1].params.appids, HIT.id);
  for (const call of get.mock.calls) assert.ok((call.arguments as any[])[1].timeout > 0, "every request has a timeout");
});

test("prices: free, full price, and not for sale yet", async () => {
  const price = async (changes: object) => {
    mock.restoreAll();
    withDetails(changes);
    return (await getSteamGameInfo("valheim")).match(/^Price: (.*)$/m)![1];
  };
  assert.equal(await price({ is_free: true, price_overview: undefined }), "Free to Play");
  assert.equal(await price({ price_overview: { final_formatted: "$19.99", discount_percent: 0 } }), "$19.99");
  assert.equal(await price({ price_overview: undefined }), "Not available");
  assert.equal(await price({ price_overview: {} }), "Not available");
});

test("an unreleased game is announced as such, and unknown fields are left out", async () => {
  steam(
    reply({ items: [HIT] }),
    reply({ [HIT.id]: { success: true, data: { name: "Soon", release_date: { date: "2027", coming_soon: true }, platforms: {} } } })
  );
  assert.deepEqual((await getSteamGameInfo("soon")).split("\n"), [
    "**Soon** (Steam)",
    "Price: Not available",
    "Releases: 2027",
    "Store page: https://store.steampowered.com/app/892970",
  ]);
});

test("without details the search result still gives name, price and link", async () => {
  for (const details of [reply(null, 429), reply({ [HIT.id]: { success: false } }), reply({})]) {
    mock.restoreAll();
    steam(reply({ items: [HIT] }), details);
    assert.equal(
      await getSteamGameInfo("valheim"),
      "**Valheim** (Steam)\nPrice: $9.99\nStore page: https://store.steampowered.com/app/892970"
    );
  }
});

test("a name that isn't on Steam, an empty name and an outage each say so", async () => {
  const get = steam(reply({ items: [] }));
  assert.equal(await getSteamGameInfo("nope"), 'No Steam game found matching "nope".');
  assert.match(await getSteamGameInfo("   "), /provide the name/);
  assert.equal(get.mock.callCount(), 1, "an empty name isn't looked up");

  mock.restoreAll();
  steam(reply("down", 503));
  assert.match(await getSteamGameInfo("valheim"), /couldn't reach the Steam store/);
  mock.restoreAll();
  steam(new Error("timeout of 10000ms exceeded"));
  assert.match(await getSteamGameInfo("valheim"), /couldn't look up "valheim"/);
});

// Steam's short_description is HTML-escaped; stripTags() only removes tags.
test("HTML entities in a description are decoded", async () => {
  withDetails({ short_description: "Build &amp; explore a &quot;brutal&quot; world" });
  assert.match(await getSteamGameInfo("valheim"), /^Build & explore a "brutal" world$/m);
});
