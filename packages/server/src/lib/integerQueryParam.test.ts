import assert from "node:assert/strict";
import { test } from "vitest";
import { parseLimitQueryParam, parseWholeNumberQueryParam } from "./integerQueryParam";

test("a whole number is read; 0 and leading zeros too", () => {
  assert.equal(parseWholeNumberQueryParam("0"), 0);
  assert.equal(parseWholeNumberQueryParam("42"), 42);
  assert.equal(parseWholeNumberQueryParam("007"), 7);
  assert.equal(parseWholeNumberQueryParam(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
});

test("anything else is null: sign, fraction, exponent, NaN, Infinity, past MAX_SAFE_INTEGER, empty, repeated, absent", () => {
  for (const bad of ["-1", "+1", "1.5", "1e3", "abc", "NaN", "Infinity", "-Infinity", " 1", "0x10", "", "9007199254740992", "99999999999999999999"]) {
    assert.equal(parseWholeNumberQueryParam(bad), null, bad);
  }
  assert.equal(parseWholeNumberQueryParam(["1", "2"]), null);
  assert.equal(parseWholeNumberQueryParam(undefined), null);
  assert.equal(parseWholeNumberQueryParam(5), null);
});

test("a limit: absent, empty or 0 is the fallback, as Number(x) || fallback was; larger values are capped", () => {
  assert.equal(parseLimitQueryParam(undefined, 200, 500), 200);
  assert.equal(parseLimitQueryParam("", 200, 500), 200);
  assert.equal(parseLimitQueryParam("0", 200, 500), 200);
  assert.equal(parseLimitQueryParam("1", 200, 500), 1);
  assert.equal(parseLimitQueryParam("500", 200, 500), 500);
  assert.equal(parseLimitQueryParam("501", 200, 500), 500);
  assert.equal(parseLimitQueryParam("99999999999999999999", 200, 500), 500);
  assert.equal(parseLimitQueryParam("9".repeat(400), 200, 500), 500);
});

test("a limit that is not a whole number is null (the route answers 400), never a negative or fractional LIMIT", () => {
  for (const bad of ["-1", "-500", "1.5", "1e3", "abc", "NaN", "Infinity", "-Infinity", "+5", " 5"]) {
    assert.equal(parseLimitQueryParam(bad, 200, 500), null, bad);
  }
  assert.equal(parseLimitQueryParam(["1", "2"], 200, 500), null);
});
