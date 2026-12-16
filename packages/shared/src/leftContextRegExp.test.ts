import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { contextUnits, eitherContext, LeftContextRegExp, notAfter, replaceMatches } from "./leftContextRegExp";
import type { LeftContext } from "./leftContextRegExp";

// Each case is a lookbehind form (what Node runs natively, and Safari < 16.4
// cannot parse) and its LeftContextRegExp: on many texts both must find the
// same matches, with the same groups, and replace the same way.
const ESCAPE: LeftContext = { after: [String.raw`\\[nrt]`, "%[0-9A-Fa-f]{2}"], atStart: false };
const CASES: { name: string; lookbehind: string; context: LeftContext; source: string; flags: string; alphabet: string[] }[] = [
  {
    name: "a word start, or after a literal escape (diagnosticRedaction LEFT)",
    lookbehind: String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))`,
    context: eitherContext(notAfter("A-Za-z0-9_"), ESCAPE),
    source: String.raw`sk_[a-z]+_[A-Za-z0-9._-]+`,
    flags: "g",
    alphabet: ["sk_", "live_", "a", "B", "3", "_", ".", "-", "\\", "n", "N", "t", "%", "3D", "2f", " ", "\n"],
  },
  {
    name: "case-insensitive, so the escape's letter may be upper case",
    lookbehind: String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))`,
    context: eitherContext(notAfter("A-Za-z0-9_"), ESCAPE),
    source: String.raw`(bearer\s+)[A-Za-z0-9._~+/=-]{3,}`,
    flags: "gi",
    alphabet: ["Bearer ", "bearer", " ", "x", "Y9", "\\", "N", "n", "%", "3d", "_", "=", "."],
  },
  {
    name: "a run read from its start only, a lookahead inside it (SECRET_NAME)",
    lookbehind: String.raw`(?<![A-Za-z0-9_.-])`,
    context: notAfter("A-Za-z0-9_.-"),
    source: String.raw`(?=[A-Za-z0-9_.-]*?(?:secret|token))([A-Za-z0-9_.-]+)\s*[:=]\s*(\S*)`,
    flags: "gi",
    alphabet: ["secret", "TOKEN", "x", ".", "-", "_", "=", ":", " ", "v1", "\"", "\n"],
  },
  {
    name: "alternatives that each start with the context, a backreference (cookie / flag rules)",
    lookbehind: String.raw`(?<![A-Za-z0-9_-])`,
    context: notAfter("A-Za-z0-9_-"),
    source: String.raw`(--token(\\{2,})")(?:[^\\"]|(?!\2")\\+[^\\])+|(--token=)\w+|(--key[ \t]+)\w{3,}`,
    flags: "g",
    alphabet: ["--token", "--key", "=", "\"", "\\\\", "\\", " ", "\t", "ab", "x", "-", "_"],
  },
  {
    name: "unicode: a code point before, astral characters, a backreference (clientErrorTrace)",
    lookbehind: String.raw`(?<![\p{L}\p{N}])`,
    context: notAfter(String.raw`\p{L}\p{N}`),
    source: String.raw`(["'${"`"}])(?:(?!\1).)*?\1(?![\p{L}\p{N}])`,
    flags: "gu",
    alphabet: ["\"", "'", "`", "a", "1", " ", "é", "😀", "𝒜", "\uD800", "\uDC00", ".", "\n"],
  },
  {
    name: "after a literal \\n, a quote or a line start, multi-line (YAML_ESCAPED_START)",
    lookbehind: String.raw`(?<=\\n|"|^)`,
    context: { after: [String.raw`\\n`, '"', "[\\n\\r\\u2028\\u2029]"], atStart: true },
    source: String.raw`( *)key: (\w+)`,
    flags: "gim",
    alphabet: ["key: ", "v", "\\", "n", "\"", " ", "\n", "\r", "\u2028", "x", "ke"],
  },
  {
    name: "a pattern that can match empty, after a match that ends on a context character",
    lookbehind: String.raw`(?<![a-z])`,
    context: notAfter("a-z"),
    source: String.raw`[0-9.]*`,
    flags: "g",
    alphabet: ["1", ".", "a", " ", "-"],
  },
  {
    name: "only the first match without the g flag",
    lookbehind: String.raw`(?<![A-Za-z0-9._%+-])`,
    context: notAfter("A-Za-z0-9._%+-"),
    source: String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b`,
    flags: "",
    alphabet: ["a", ".", "b", "@", "c.de", "%", "+", " ", "-", "x@y.io"],
  },
];

function* texts(alphabet: string[], count: number): Generator<string> {
  let seed = 42;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  yield "";
  for (let i = 0; i < count; i += 1) {
    let text = "";
    const length = next() % 16;
    for (let j = 0; j < length; j += 1) text += alphabet[next() % alphabet.length];
    yield text;
  }
}

describe("LeftContextRegExp matches as its lookbehind form", () => {
  for (const c of CASES) {
    test(c.name, () => {
      // The lookbehind leads every alternative of the pattern.
      const native = new RegExp(`${c.lookbehind}(?:${c.source})`, c.flags);
      const emulated = new LeftContextRegExp(c.context, c.source, c.flags);
      const record = (...args: unknown[]) => JSON.stringify(args);
      for (const text of texts(c.alphabet, 4000)) {
        assert.equal(replaceMatches(text, emulated, record), text.replace(native, record), JSON.stringify(text));
        native.lastIndex = 0;
        assert.equal(!emulated.matches(text).next().done, native.test(text), JSON.stringify(text));
        if (c.flags.includes("g")) {
          const shape = (matches: Iterable<RegExpExecArray>) => JSON.stringify([...matches].map((m) => [m.index, ...m]));
          native.lastIndex = 0;
          assert.equal(shape(emulated.matches(text)), shape(text.matchAll(native)), JSON.stringify(text));
        }
      }
    });
  }
});

test("a replacer gets the match, its groups, the offset and the text, as String.replace passes them", () => {
  const re = new LeftContextRegExp(notAfter("a-z"), String.raw`(?<num>[0-9]+)(x)?`, "g");
  const seen: unknown[][] = [];
  assert.equal(replaceMatches("a1 22x", re, (...args) => (seen.push(args), "#")), "a1 #");
  assert.equal(JSON.stringify(seen), JSON.stringify([["22x", "22", "x", 3, "a1 22x", { num: "22" }]]));
  const native: unknown[][] = [];
  "a1 22x".replace(/(?<![a-z])(?<num>[0-9]+)(x)?/g, (...args) => (native.push(args), "#"));
  assert.equal(JSON.stringify(seen), JSON.stringify(native));
});

test("the left context is not consumed: it may be the end of the previous match", () => {
  // `(?<=%3D)` is read inside the previous match's `%3D`.
  const re = new LeftContextRegExp(ESCAPE, String.raw`k%3D|v`, "gi");
  assert.equal(replaceMatches("%3Dk%3Dv", re, () => "#"), "%3D##");
  assert.equal("%3Dk%3Dv".replace(/(?:(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))(?:k%3D|v)/gi, "#"), "%3D##");
});

test("stays linear where the lookbehind form is: a long run with no match", () => {
  const re = new LeftContextRegExp(notAfter("A-Za-z0-9_.-"), String.raw`(?=[A-Za-z0-9_.-]*?secret)[A-Za-z0-9_.-]+=`, "gi");
  const hostile = "a".repeat(100_000);
  const started = performance.now();
  assert.equal(replaceMatches(hostile, re, () => "#"), hostile);
  assert.ok(performance.now() - started < 1_000);
});

test("a context alternative must be a fixed run within MAX_CONTEXT_UNITS", () => {
  assert.equal(contextUnits(String.raw`[^A-Za-z0-9_]`, false), 1);
  assert.equal(contextUnits(String.raw`[^\p{L}\p{N}]`, true), 2);
  assert.equal(contextUnits(String.raw`\\[nrt]`, true), 4);
  assert.equal(contextUnits("%[0-9A-Fa-f]{2}", false), 3);
  assert.equal(contextUnits(String.raw`\\n(?=[ "'])`, false), 2);
  assert.equal(contextUnits("\\u2028x\\u{1F600}", true), 5);
  // Each would make a scan miss a context (the rewind is fixed; the first hit is taken as the earliest).
  for (const after of [String.raw`\s*`, "a+", "ab?", "a{1,3}", "(?:ab|c)", "a|b", String.raw`(a)\1`, String.raw`\b`, "."]) {
    assert.throws(() => contextUnits(after, false), /LeftContextRegExp/, after);
  }
  assert.throws(() => new LeftContextRegExp({ after: [String.raw`\d{9}`], atStart: false }, String.raw`\d`, "g"), /more than 8 code units/);
  assert.throws(() => new LeftContextRegExp({ after: [String.raw`[^a]{5}`], atStart: false }, "x", "gu"), /more than 8 code units/);
});
