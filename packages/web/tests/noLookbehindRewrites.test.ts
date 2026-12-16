import assert from "node:assert/strict";
import { URL_PATTERN } from "../src/components/message/quotedMessagePermalink";
import { normalizeErrorMessageForFingerprint } from "../src/utils/clientErrorTrace";
import { BARE_URL_PATTERN } from "../src/utils/markdownAutolink";

// The web bundle carries no regex lookbehind: Safari / iOS < 16.4 cannot parse
// one, and the page is white (docs/frontend/browser-support.md,
// scripts/check-safari-floor.ts). Each rewrite matches what its lookbehind form
// matched, on generated text (the lookbehind forms run in Node, from strings).

function* texts(alphabet: readonly string[], count = 5000): Generator<string> {
  let seed = 11;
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

test("an error message's quoted text is found as the lookbehind form found it", () => {
  const before = new RegExp(String.raw`(?<![\p{L}\p{N}])(["'${"`"}])(?:(?!\1).)*?\1(?![\p{L}\p{N}])`, "gu");
  for (const text of texts(["'", "\"", "`", "a", "é", "1", " ", "(", "😀", "\n", "x'y"])) {
    assert.equal(normalizeErrorMessageForFingerprint(text), text.replace(before, "\"\"").replace(/\d+/g, ""), JSON.stringify(text));
  }
});

test("a table cell piece is split at an unescaped | as before", () => {
  const before = new RegExp(String.raw`(?<!\\)\|`);
  for (const text of texts(["|", "\\", "a", " "])) {
    assert.equal(/(?:^|[^\\])\|/.test(text), before.test(text), JSON.stringify(text));
  }
});

// The raft:// links of markdownAutolink.ts and quotedMessagePermalink.ts: the
// character before `raft://` is matched (group 1) instead of looked behind.
const LINK_ALPHABET = ["raft://", "https://", "http://", "x", "é", "_", "1", " ", "(", "，", "\"", "<", ">", "/", "s", "\n", "😀"];
function linkMatches(re: RegExp, text: string): string {
  return JSON.stringify([...text.matchAll(re)].map((m) => [m.index + (m[1]?.length ?? 0), m[2] ?? m[0]]));
}

test("markdown autolinks find the URLs the lookbehind form found", () => {
  const before = new RegExp(String.raw`https?:\/\/[^\s<>]+|(?<![\p{L}\p{N}_])raft:\/\/[^\s<>]+`, "gu");
  const after = BARE_URL_PATTERN;
  for (const text of texts(LINK_ALPHABET)) {
    assert.equal(linkMatches(after, text), JSON.stringify([...text.matchAll(before)].map((m) => [m.index, m[0]])), JSON.stringify(text));
  }
});

test("quoted permalinks find the URLs the lookbehind form found", () => {
  const rest = String.raw`[^\s<>"'，。、；：！？）》」』】》〉”’（《「『【〈“‘]+`;
  const before = new RegExp(String.raw`(?:https?|(?<![\p{L}\p{N}_])raft):\/\/${rest}`, "gu");
  const after = URL_PATTERN;
  for (const text of texts(LINK_ALPHABET)) {
    assert.equal(linkMatches(after, text), JSON.stringify([...text.matchAll(before)].map((m) => [m.index, m[0]])), JSON.stringify(text));
  }
});
