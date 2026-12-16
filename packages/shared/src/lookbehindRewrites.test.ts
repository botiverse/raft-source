import assert from "node:assert/strict";
import { test } from "vitest";
import { cleanArtifactAnchorContextText } from "./artifactAnchorContext";
import { isRaftAuthorizeUrl } from "./linkRouter";
import { preparedRequestRefusalMessage } from "./preparedRequestCard";
import { storableText } from "./workerEvents";
import { hasLoneSurrogate, replaceLoneSurrogates } from "./loneSurrogates";
import { isArtifactPageText } from "./workspaceArtifacts";

// The web bundle carries no regex lookbehind: Safari / iOS < 16.4 cannot parse
// one, and the page is white (docs/frontend/browser-support.md). Each rewrite
// here matches what the lookbehind form matched, on generated text (the
// lookbehind forms run in Node, built from strings).

function* texts(alphabet: readonly string[], count = 5000): Generator<string> {
  let seed = 7;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  yield "";
  for (let i = 0; i < count; i += 1) {
    let text = "";
    const length = next() % 12;
    for (let j = 0; j < length; j += 1) text += alphabet[next() % alphabet.length];
    yield text;
  }
}

const SURROGATES = ["a", " ", "\n", "\u0000", "\u0007", "\u200b", "\uD83D", "\uDE00", "😀", "\uD800", "\uDFFF", "é"];
// A lone surrogate, as the lookbehind forms spelled it (with and without the `u` flag).
const LONE = String.raw`[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]`;

test("hasLoneSurrogate and replaceLoneSurrogates find exactly the lone surrogates the lookbehind form found", () => {
  for (const text of texts(SURROGATES)) {
    const native = new RegExp(LONE, "g");
    assert.equal(hasLoneSurrogate(text), native.test(text), JSON.stringify(text));
    assert.equal(replaceLoneSurrogates(text, "$&?"), text.replace(new RegExp(LONE, "g"), () => "$&?"), JSON.stringify(text));
    assert.equal(replaceLoneSurrogates(text, ""), text.replace(new RegExp(LONE, "gu"), ""), JSON.stringify(text));
  }
});

// WebKit 16.0 finds the second half of each emoji with `/[\uD800-\uDFFF]/u` (loneSurrogates.ts);
// the in-WebKit run of #proj-mobile:#624 checked these same cases there.
test("the lone-surrogate helpers keep every pair", () => {
  assert.equal(hasLoneSurrogate("x😀"), false);
  assert.equal(replaceLoneSurrogates("x😀y😀", "?"), "x😀y😀");
  assert.equal(replaceLoneSurrogates("\uDE00😀\uD83D", "?"), "?😀?");
});

test("cleanArtifactAnchorContextText, one code point at a time, deletes what the whole-text search deleted", () => {
  const before = /[\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]|[^\P{Cc}\n\t]/gu;
  for (const text of texts([...SURROGATES, "\uFE0F", "\u200d", "\u{E0101}", "\u{F0000}", "\u3164", "\t", "x"])) {
    assert.equal(cleanArtifactAnchorContextText(text), text.replace(before, "").replace(/\s+/gu, " ").trim(), JSON.stringify(text));
  }
});

test("storableText drops NUL and lone surrogates as before", () => {
  const before = new RegExp(String.raw`\u0000|${LONE}`, "gu");
  for (const text of texts(SURROGATES)) assert.equal(storableText(text), text.replace(before, ""), JSON.stringify(text));
});

test("isArtifactPageText refuses what it refused", () => {
  const before = new RegExp(String.raw`[\p{Cf}\p{Co}]|[^\P{Cc}\n\t\r]|${LONE}`, "u");
  for (const text of texts([...SURROGATES, "\t", "\r", "\uE000"])) {
    const was = text.length <= 20 && text.trim() !== "" && !before.test(text);
    assert.equal(isArtifactPageText(text, 20), was, JSON.stringify(text));
  }
});

test("preparedRequestRefusalMessage turns a lone surrogate into U+FFFD and keeps an emoji", () => {
  assert.equal(preparedRequestRefusalMessage("cut \uD83D here 😀"), "cut \uFFFD here 😀.");
  assert.equal(preparedRequestRefusalMessage("\uDE00 first"), "\uFFFD first.");
});

test("isRaftAuthorizeUrl drops one trailing slash after a segment, never the root's", () => {
  const strip = (path: string) => path.replace(/([^/])\/$/, "$1");
  for (const path of texts(["/", "a", "authorize", "/oauth", "x/"])) {
    assert.equal(strip(path), path.replace(new RegExp("(?<=[^/])\\/$"), ""), JSON.stringify(path));
  }
  assert.equal(isRaftAuthorizeUrl("https://raft.test/api/oauth/authorize/", ["raft.test"]), true);
  assert.equal(isRaftAuthorizeUrl("https://raft.test/api/oauth/authorize//", ["raft.test"]), false);
});

test("lines with their line breaks are split(/(?<=\\n)/)", () => {
  for (const text of texts(["a", "\n", "\r\n", " ", "> x"])) {
    assert.deepEqual(text.match(/[^\n]*\n|[^\n]+/g) ?? [""], text.split(new RegExp("(?<=\\n)")), JSON.stringify(text));
  }
});
