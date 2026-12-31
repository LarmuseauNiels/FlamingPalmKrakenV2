import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "./load.ts";

// In its own file: a second compiled copy of http.ts would spoil http.test.ts's coverage.
test("VITE_API_BASE replaces the proxy path", async () => {
  const { apiUrl } = await (await compile(["http.ts"], { VITE_API_BASE: "https://api.example" }))("http.ts");
  assert.equal(apiUrl("/members/points"), "https://api.example/members/points");
});
