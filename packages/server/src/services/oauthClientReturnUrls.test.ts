import assert from "node:assert/strict";
import { test } from "vitest";
import { RefusalError } from "../lib/refusal";
import {
  canonicalReturnUrl,
  matchRegisteredReturnUrl,
  normalizeReturnUrlList,
  requestedReturnUrlList,
  returnUrlListOf,
} from "./oauthClientReturnUrls";

function refusalCode(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    assert.ok(err instanceof RefusalError, `expected a RefusalError, got ${String(err)}`);
    return err.refusal.code;
  }
  assert.fail("expected a refusal");
}

test("a return URL list is at most 5 safe, distinct URLs, each stored canonical", () => {
  assert.deepEqual(
    normalizeReturnUrlList([" https://App.example.test/cb ", "https://app.example.test:443/two", "http://localhost:3000/cb"]),
    ["https://app.example.test/cb", "https://app.example.test/two", "http://localhost:3000/cb"],
  );
  assert.deepEqual(normalizeReturnUrlList([]), []);
  const six = Array.from({ length: 6 }, (_, index) => `https://app.example.test/${index}`);
  assert.equal(refusalCode(() => normalizeReturnUrlList(six)), "APP_RETURN_URLS_INVALID");
  assert.equal(refusalCode(() => normalizeReturnUrlList(["http://app.example.test/cb"])), "APP_RETURN_URLS_INVALID");
  assert.equal(refusalCode(() => normalizeReturnUrlList(["https://app.example.test/cb#x"])), "APP_RETURN_URLS_INVALID");
  assert.equal(refusalCode(() => normalizeReturnUrlList(["https://u:p@app.example.test/cb"])), "APP_RETURN_URLS_INVALID");
  assert.equal(refusalCode(() => normalizeReturnUrlList(["javascript:alert(1)"])), "APP_RETURN_URLS_INVALID");
  assert.equal(refusalCode(() => normalizeReturnUrlList([""])), "APP_RETURN_URLS_INVALID");
  // Two spellings of one address are one URL listed twice.
  assert.equal(refusalCode(() => normalizeReturnUrlList(["https://app.example.test/cb", "https://APP.example.test/cb"])), "APP_RETURN_URLS_INVALID");
  assert.equal(refusalCode(() => normalizeReturnUrlList("https://app.example.test/cb")), "APP_RETURN_URLS_INVALID");
  assert.equal(refusalCode(() => normalizeReturnUrlList([`https://app.example.test/${"a".repeat(2100)}`])), "APP_RETURN_URLS_INVALID");
});

test("an edit's returnUrl alone replaces entry 1 and keeps the rest; returnUrls replaces the whole list", () => {
  const current = ["https://a.example.test/cb", "https://b.example.test/cb", "https://c.example.test/cb"];
  assert.equal(requestedReturnUrlList({ returnUrl: undefined, returnUrls: undefined, current }), undefined);
  assert.deepEqual(
    requestedReturnUrlList({ returnUrl: "https://z.example.test/cb", returnUrls: undefined, current }),
    ["https://z.example.test/cb", "https://b.example.test/cb", "https://c.example.test/cb"],
  );
  // Moving an extra to the top with returnUrl alone: no duplicate left behind.
  assert.deepEqual(
    requestedReturnUrlList({ returnUrl: "https://c.example.test/cb", returnUrls: undefined, current }),
    ["https://c.example.test/cb", "https://b.example.test/cb"],
  );
  assert.deepEqual(requestedReturnUrlList({ returnUrl: null, returnUrls: undefined, current }), []);
  assert.deepEqual(
    requestedReturnUrlList({ returnUrl: undefined, returnUrls: ["https://b.example.test/cb"], current }),
    ["https://b.example.test/cb"],
  );
  assert.deepEqual(
    requestedReturnUrlList({ returnUrl: "https://b.example.test/cb", returnUrls: ["https://b.example.test/cb", "https://a.example.test/cb"], current }),
    ["https://b.example.test/cb", "https://a.example.test/cb"],
  );
  assert.equal(
    refusalCode(() => requestedReturnUrlList({ returnUrl: "https://a.example.test/cb", returnUrls: ["https://b.example.test/cb"], current })),
    "APP_RETURN_URLS_CONFLICT",
  );
});

test("authorize matches one entry exactly (canonical forms), never a prefix, and needs one named when there are several", () => {
  const one = ["https://a.example.test/cb"];
  const several = ["https://a.example.test/cb", "https://b.example.test/other"];
  assert.equal(matchRegisteredReturnUrl([], null), null);
  assert.equal(matchRegisteredReturnUrl([], "https://a.example.test/cb"), "mismatch");
  assert.equal(matchRegisteredReturnUrl(one, null), "https://a.example.test/cb");
  assert.equal(matchRegisteredReturnUrl(several, null), "mismatch");
  assert.equal(matchRegisteredReturnUrl(several, "  "), "mismatch");
  assert.equal(matchRegisteredReturnUrl(several, "https://b.example.test/other"), "https://b.example.test/other");
  assert.equal(matchRegisteredReturnUrl(several, "https://B.example.test/other"), "https://b.example.test/other");
  assert.equal(matchRegisteredReturnUrl(several, "https://b.example.test/other/more"), "mismatch");
  assert.equal(matchRegisteredReturnUrl(several, "https://b.example.test/oth"), "mismatch");
  assert.equal(matchRegisteredReturnUrl(several, "https://b.example.test/other?x=1"), "mismatch");
  // A URL stored before canonicalization still matches its own spelling.
  assert.equal(matchRegisteredReturnUrl(["https://Legacy.example.test/cb"], "https://Legacy.example.test/cb"), "https://Legacy.example.test/cb");
  // An unsafe stored entry fails the whole list closed.
  assert.equal(matchRegisteredReturnUrl(["https://a.example.test/cb", "javascript:x//"], "https://a.example.test/cb"), "mismatch");
});

test("the read list needs a first URL and drops repeats", () => {
  assert.deepEqual(returnUrlListOf(null, ["https://b.example.test/cb"]), []);
  assert.deepEqual(
    returnUrlListOf("https://a.example.test/cb", ["https://a.example.test/cb", "https://b.example.test/cb"]),
    ["https://a.example.test/cb", "https://b.example.test/cb"],
  );
  assert.equal(canonicalReturnUrl("https://a.example.test"), "https://a.example.test/");
  assert.equal(canonicalReturnUrl("ftp://a.example.test"), null);
});

function refusalDetails(run: () => unknown): Record<string, unknown> | undefined {
  try {
    run();
  } catch (err) {
    assert.ok(err instanceof RefusalError, `expected a RefusalError, got ${String(err)}`);
    return err.refusal.details;
  }
  assert.fail("expected a refusal");
}

test("a refusal about one entry names it as details.index, 0-based; one about the whole list names none", () => {
  const ok = "https://app.example.test/cb";
  assert.deepEqual(refusalDetails(() => normalizeReturnUrlList([""])), { index: 0 });
  assert.deepEqual(refusalDetails(() => normalizeReturnUrlList([ok, "http://app.example.test/two"])), { index: 1 });
  assert.deepEqual(refusalDetails(() => normalizeReturnUrlList([ok, "https://app.example.test/x", `https://app.example.test/${"a".repeat(2100)}`])), { index: 2 });
  assert.deepEqual(refusalDetails(() => normalizeReturnUrlList([ok, "https://APP.example.test/cb"])), { index: 1 });
  assert.equal(refusalDetails(() => normalizeReturnUrlList(Array.from({ length: 6 }, (_, i) => `https://app.example.test/${i}`))), undefined);
  assert.equal(refusalDetails(() => normalizeReturnUrlList(ok)), undefined);
});
