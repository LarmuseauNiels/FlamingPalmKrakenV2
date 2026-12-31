import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, json, stubFetch } from "./load.ts";

const http = await (await compile(["http.ts"]))("http.ts");
const RESTARTING = "The FlamingPalm bot is restarting or unreachable. Try again in a minute.";

async function failure(body: string | null, status: number, type?: string) {
  stubFetch(() => new Response(body, { status, headers: type ? { "content-type": type } : {} }));
  return http.getJson("/x").then(
    () => assert.fail("should have been rejected"),
    (err: any) => err
  );
}

test("requests go through Discord's proxy path", () => {
  assert.equal(http.apiUrl("/members/points"), "/.proxy/members/points");
});

test("getJson sends the token as a bearer header and returns the parsed body", async () => {
  const calls = stubFetch(() => json({ ok: 1 }));
  const { signal } = new AbortController();
  assert.deepEqual(await http.getJson("/x", "jwt", signal), { ok: 1 });
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "/.proxy/x");
  assert.deepEqual(calls[0].headers, { authorization: "Bearer jwt" });
  assert.equal(calls[0].signal, signal);
});

test("without a token no Authorization header is sent", async () => {
  const calls = stubFetch(() => json(null));
  await http.getJson("/x");
  await http.postJson("/x", {});
  assert.deepEqual(calls.map((call) => "authorization" in call.headers), [false, false]);
});

test("postJson sends JSON with the token and signal, and returns the parsed body", async () => {
  const calls = stubFetch(() => json([2]));
  const { signal } = new AbortController();
  assert.deepEqual(await http.postJson("/x", { a: [1, null] }, "jwt", signal), [2]);
  assert.deepEqual(calls, [{
    method: "POST",
    url: "/.proxy/x",
    headers: { authorization: "Bearer jwt", "content-type": "application/json" },
    body: { a: [1, null] },
    signal,
  }]);
});

test("post accepts an empty or plain-text answer", async () => {
  const calls = stubFetch(() => new Response(null, { status: 204 }));
  assert.equal(await http.post("/x", { a: 1 }, "jwt"), undefined);
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].body, { a: 1 });
  stubFetch(() => new Response("OK"));
  assert.equal(await http.post("/x", {}), undefined);
});

test("the API's plain-text reason is shown as it is, with the status", async () => {
  const err = await failure("Not enough points", 400, "text/plain");
  assert.ok(err instanceof http.ApiError && err instanceof Error);
  assert.equal(err.name, "ApiError");
  assert.equal(err.message, "Not enough points");
  assert.equal(err.status, 400);
  // The bot's own reason wins over the generic text for a gateway status.
  assert.equal((await failure("Voice is unavailable", 503, "text/plain")).message, "Voice is unavailable");
});

test("an HTML error page never reaches the member", async () => {
  for (const status of [502, 503, 504]) {
    const err = await failure("<html>nginx</html>", status, "text/html; charset=utf-8");
    assert.equal(err.message, RESTARTING);
    assert.equal(err.status, status);
  }
  assert.equal((await failure("<h1>Oops</h1>", 500, "text/html")).message, "Request failed (500)");
  // Recognised by its markup when the content type doesn't say so.
  assert.equal((await failure("\n <!doctype html>", 404, "text/plain")).message, "Request failed (404)");
});

test("an empty or unreadable error body gets a readable message", async () => {
  assert.equal((await failure(null, 401)).message, "Request failed (401)");
  assert.equal((await failure("", 502)).message, RESTARTING);
  const broken = new ReadableStream({ start: (controller) => controller.error(new Error("connection lost")) });
  stubFetch(() => new Response(broken, { status: 500 }));
  await assert.rejects(http.post("/x", {}), { message: "Request failed (500)", status: 500 });
});

test("a network failure is passed on, not dressed up as an API error", async () => {
  stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
  await assert.rejects(http.getJson("/x"), (err: any) => err instanceof TypeError && !(err instanceof http.ApiError));
});
