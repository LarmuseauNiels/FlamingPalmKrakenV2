import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeHtmlEntities } from "../utils/htmlEntities";

test("named and numeric entities become characters", () => {
  assert.equal(decodeHtmlEntities("Tom &amp; Jerry&#39;s &#x201C;Quest&#x201d;&trade;"), "Tom & Jerry's “Quest”™");
});

test("an escaped entity is decoded once, and anything unknown is left alone", () => {
  assert.equal(decodeHtmlEntities("&amp;lt; &bogus; &#0; &#9999999; R&D"), "&lt; &bogus; &#0; &#9999999; R&D");
});
