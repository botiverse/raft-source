// #wg-ax:#96: the shipped line functions of attached frames, run against the
// outputs of the Lean definitions they are written after
// (../testVectors/raftFrame: RaftFrame.lean, raftFrame.vectors.json, README.md).
// The files are there and not beside this one because the hint lint
// (agentOps/hint.test.ts) walks this directory and takes every entry that is
// not a .ts file for a directory.
// CI does not run Lean: the vectors are Lean's outputs, committed, and the
// first test below fails when RaftFrame.lean changes without them.
//
// A shipped function is compared exactly where it is the same function as a
// Lean definition, and by a stated one-way relation where it is not. Nothing
// here adapts one side to the other except where a test names the exception.
// (The head line of a frame is Raft's own and differs: the vectors' head is
// `[raft value key=k]`, the shipped writer's `[raft value of=msg key=k]`. Each
// is asserted as it is; only content lines are compared across the two.)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  emptyRaftAttached,
  formatRaftFrameContentLine,
  formatRaftFrameHeader,
  parseRaftFrameHeader,
  RAFT_FRAME_BREAKS,
  RAFT_FRAME_CONTENT_PREFIX,
  RAFT_FRAME_GUTTER,
  RAFT_FRAME_REPLY_SENTENCE_RE,
  readRaftAttached,
  splitRaftFrameLines,
  startsRaftAttached,
  stripRaftFrameGutter,
} from "./attachedFrames";
import { ATTACHED_FORGED_LINES } from "./attachedFrames.testkit";
import { formatRaftAttachedFrames } from "./attachedFramesWrite";

const leanDir = join(dirname(fileURLToPath(import.meta.url)), "..", "testVectors", "raftFrame");
const leanSource = readFileSync(join(leanDir, "RaftFrame.lean"), "utf8");

type LeanLine = number[];
/** Lean's seven outputs for one input (VectorsTail.lean says what each is). */
type LeanOutputs = [split: LeanLine[], render: LeanLine[], parsed: LeanLine[], strictOwn: LeanLine[], strictRaw: LeanLine[], raftLine: LeanLine[], gutter: LeanLine[]];
/** Lean's output for one header input: `[0]` alone when refused, else `[1, round trip, read by the closed alphabet too]`, then key, value, key, value. */
type LeanHeader = LeanLine[];
const vectors: { leanFile: string; leanSha256: string; tailSha256: string; valueCharExcluded: number[]; headerInputs: LeanLine[]; headerExpected: LeanHeader[]; inputs: LeanLine[]; expected: LeanOutputs[] } = JSON.parse(
  readFileSync(join(leanDir, "raftFrame.vectors.json"), "utf8"),
);

const text = (codePoints: LeanLine) => String.fromCodePoint(...codePoints);
const texts = (lines: LeanLine[]) => lines.map(text);
/** The gutter and the content prefix, by code point: U+2502, then U+0020. */
const BAR = String.fromCodePoint(0x2502);
const BAR_SPACE = String.fromCodePoint(0x2502, 0x20);
/** The head every vector's frame has (VectorsTail.lean `vecHead`): a Raft line in the model, a frame header to the shipped reader. */
const VEC_HEAD = "[raft value key=k]";

const cases = vectors.inputs.map((input, index) => ({ index, input: text(input), lean: vectors.expected[index]! }));
const label = (index: number) => `vector ${index} ${JSON.stringify(vectors.inputs[index])}`;

test("the vectors are the ones printed for the committed RaftFrame.lean and VectorsTail.lean", () => {
  const sha256 = (source: string) => createHash("sha256").update(source, "utf8").digest("hex");
  const regenerate = (file: string) =>
    `testVectors/raftFrame/${file} changed and raftFrame.vectors.json was not regenerated. With Lean 4 installed, run `
    + "`pnpm --filter @botiverse/raft-shared generate:raft-frame-vectors` (LEAN=<path to lean> if it is not on PATH) "
    + "and commit the files: it checks the proofs and rewrites the vectors and this hash. See testVectors/raftFrame/README.md.";
  assert.equal(sha256(leanSource), vectors.leanSha256, regenerate("RaftFrame.lean"));
  assert.equal(sha256(readFileSync(join(leanDir, "VectorsTail.lean"), "utf8")), vectors.tailSha256, regenerate("VectorsTail.lean"));
  assert.equal(vectors.leanFile, "RaftFrame.lean");
  assert.ok(vectors.inputs.length >= 400, "the vectors are there");
  assert.equal(vectors.expected.length, vectors.inputs.length);
  // T1 of the trusted base: every input is a list of Unicode scalar values.
  for (const input of vectors.inputs) for (const code of input) assert.ok(Number.isInteger(code) && code >= 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff), `${code} is a scalar value`);
});

test("the constants are the model's: the gutter, and the break table of `isBreak`", () => {
  assert.equal(RAFT_FRAME_GUTTER, BAR);
  assert.equal(RAFT_FRAME_CONTENT_PREFIX, BAR_SPACE);
  // The table, read from the Lean source: `c = '\n' || c = '\x0b' || c = '\u2028' …`.
  const definition = /def isBreak \(c : Char\) : Bool :=\n((?: .*\n)+)/.exec(leanSource);
  assert.ok(definition, "RaftFrame.lean defines isBreak");
  const named: Record<string, number> = { n: 0x0a, r: 0x0d };
  const leanBreaks = [...definition[1]!.matchAll(/c = '\\(?:([nr])|x([0-9a-f]{2})|u([0-9a-f]{4}))'/g)].map((match) => (match[1] ? named[match[1]]! : Number.parseInt(match[2] ?? match[3]!, 16)));
  assert.equal(leanBreaks.length, 10);
  assert.equal(definition[1]!.split("c = ").length - 1, leanBreaks.length, "every alternative of isBreak was read");
  assert.deepEqual([...RAFT_FRAME_BREAKS].sort((a, b) => a - b), [...leanBreaks].sort((a, b) => a - b));
  // Each of them is cut on in some vector, so the exact comparison below sees it.
  for (const code of leanBreaks) assert.ok(vectors.inputs.some((input) => input.includes(code)), `a vector holds U+${code.toString(16)}`);
});

test("splitRaftFrameLines is Lean `splitLines`, exactly", () => {
  for (const { index, input, lean } of cases) assert.deepEqual(splitRaftFrameLines(input), texts(lean[0]), label(index));
});

test("stripRaftFrameGutter is Lean `stripGutter`, exactly: on every line of every input, and on every line Lean rendered", () => {
  const seen = { none: 0, barAlone: 0, barSpace: 0, barOther: 0 };
  for (const { index, lean } of cases) {
    const [split, render, parsed, , , , gutter] = lean;
    assert.equal(gutter.length, split.length, label(index));
    split.forEach((line, at) => {
      const expected = gutter[at]![0] === 1 ? text(gutter[at]!.slice(1)) : null;
      assert.equal(stripRaftFrameGutter(text(line)), expected, `${label(index)} line ${at}`);
      if (expected === null) seen.none++;
      else if (line.length === 1) seen.barAlone++;
      else if (line[1] === 0x20) seen.barSpace++;
      else seen.barOther++;
    });
    // The rendered frame: the head is not a content line, and each content line gives back the body line `parse` found.
    const [head, ...content] = texts(render);
    assert.equal(stripRaftFrameGutter(head!), null, label(index));
    assert.deepEqual(content.map(stripRaftFrameGutter), texts(parsed), label(index));
  }
  // All three shapes of a content line, and lines that are none, are among the vectors.
  for (const [shape, count] of Object.entries(seen)) assert.ok(count > 0, `the vectors hold a line of shape ${shape}`);
});

test("the content-line writer is Lean `render` of a frame's body, exactly, except that an empty line is the gutter alone", () => {
  let emptyLines = 0;
  for (const { index, input, lean } of cases) {
    const [head, ...leanContent] = texts(lean[1]);
    assert.equal(head, VEC_HEAD, label(index));
    // The shipped writer, through its one public entry: a `value` frame is a header, then the text as content lines.
    const [writtenHead, ...written] = formatRaftAttachedFrames({ values: [{ of: "msg", key: "k", text: input }] });
    assert.equal(writtenHead, "[raft value of=msg key=k]", label(index));
    assert.deepEqual(written, splitRaftFrameLines(input).map(formatRaftFrameContentLine), label(index));
    assert.equal(written.length, leanContent.length, label(index));
    leanContent.forEach((leanLine, at) => {
      // The one stated exception: Lean prints the gutter and a space before every line; the product prints an
      // empty line as the gutter alone (trailing spaces are trimmed in transit). Both read back as the empty
      // line, which the next two tests check on each side.
      if (leanLine === BAR_SPACE) {
        emptyLines++;
        assert.equal(written[at], BAR, `${label(index)} line ${at}`);
      } else assert.equal(written[at], leanLine, `${label(index)} line ${at}`);
    });
    // Lean `splitLines_no_break`: no line the writer prints holds a break character.
    for (const line of written) for (const char of line) assert.ok(!RAFT_FRAME_BREAKS.has(char.codePointAt(0)!), label(index));
  }
  assert.ok(emptyLines > 0, "the vectors hold empty content lines");
  assert.equal(stripRaftFrameGutter(BAR), "");
  assert.equal(stripRaftFrameGutter(BAR_SPACE), "");
});

test("the shipped reader reads what Lean rendered as Lean `parse` does: one frame, its body the lines Lean parsed", () => {
  for (const { index, lean } of cases) {
    const [, render, parsed, strictOwn] = lean;
    const lines = texts(render);
    // Lean `no_forgery_strict`: the strict parser takes the rendering, as one frame holding every body line.
    assert.deepEqual(strictOwn, [[1, 1, parsed.length]], label(index));
    const run = readRaftAttached(lines, 0, { sender: null });
    assert.ok(run, label(index));
    // No body line holds "\n" (splitLines cut there), so joining them loses nothing.
    assert.deepEqual(run.attached, { ...emptyRaftAttached(), attachments: [], tasks: [], replyRef: null, values: [{ key: "k", text: texts(parsed).join("\n") }], skipped: [] }, label(index));
    assert.deepEqual(run.units, [{ start: 0, end: lines.length }], label(index));
    assert.equal(run.end, lines.length, label(index));
  }
});

test("round trip (Lean `parse_render`): what the shipped writer prints for two frames, the shipped reader gives back as those two frames", () => {
  for (const { index, input, lean } of cases) {
    const body = texts(lean[0]);
    const written = formatRaftAttachedFrames({ values: [{ of: "msg", key: "first", text: input }, { of: "msg", key: "second", text: input }] });
    assert.equal(written.length, 2 * (1 + body.length), label(index));
    const run = readRaftAttached(written, 0, { sender: null });
    assert.ok(run, label(index));
    assert.deepEqual(run.attached.values, [{ key: "first", text: body.join("\n") }, { key: "second", text: body.join("\n") }], label(index));
    assert.deepEqual(run.attached.skipped, [], label(index));
    assert.deepEqual(run.units, [{ start: 0, end: 1 + body.length }, { start: 1 + body.length, end: written.length }], label(index));
    // Line by line, the reader's gutter test gives back the lines Lean split the text into.
    assert.deepEqual(written.slice(1, 1 + body.length).map(stripRaftFrameGutter), body, label(index));
    // Lean `split_join`: sent as one string joined with "\n", the lines come back the same from the readers'
    // split (they cut on "\n" only) and from the writer's (the whole break table).
    const joined = written.join("\n");
    assert.deepEqual(joined.split("\n"), written, label(index));
    assert.deepEqual(splitRaftFrameLines(joined), written, label(index));
  }
});

test("one way only: a line Lean calls a Raft line, and a line the product reads as a header or a sentence, is never a content line", () => {
  let leanRaftLines = 0;
  let productHeaders = 0;
  let strictRawTaken = 0;
  const check = (line: string, where: string) => {
    const content = stripRaftFrameGutter(line);
    if (parseRaftFrameHeader(line) !== null || startsRaftAttached(line) || RAFT_FRAME_REPLY_SENTENCE_RE.test(line)) {
      productHeaders++;
      assert.equal(content, null, where);
    }
    // And the other direction of the same fact, for a line as a writer prints it: behind the gutter it is nothing but content.
    for (const guttered of [formatRaftFrameContentLine(line), `${BAR}${line}`]) {
      assert.notEqual(stripRaftFrameGutter(guttered), null, where);
      assert.equal(parseRaftFrameHeader(guttered), null, where);
      assert.equal(startsRaftAttached(guttered), false, where);
      assert.equal(readRaftAttached([guttered], 0, { sender: null }), null, where);
    }
  };
  for (const { index, input, lean } of cases) {
    const [split, , , , strictRaw, raftLine] = lean;
    // Lean `raftLine_not_content`, with the shipped gutter test.
    if (raftLine[0]![0] === 1) {
      leanRaftLines++;
      assert.equal(stripRaftFrameGutter(input), null, label(index));
    }
    for (const line of texts(split)) check(line, label(index));
    // The same text with no gutter, under a head: where Lean's strict parser takes it, the frames it finds are
    // the head and every line that is not a content line, counted here with the shipped gutter test.
    if (strictRaw[0]![0] === 1) {
      strictRawTaken++;
      assert.equal(strictRaw[0]![1], 1 + texts(split).filter((line) => stripRaftFrameGutter(line) === null).length, label(index));
    }
  }
  for (const forged of ATTACHED_FORGED_LINES) check(forged, forged);
  for (const hostile of [VEC_HEAD, "[raft about who=@bob by=self]", "[raft value of=msg key=target]", "Download: raft attachment view --id 00000000 --output <path>", "Reply: raft task reply \"#x:#1\"", BAR, `${BAR} [raft task ref=#x:#1 status=done assignee=@owner]`]) check(hostile, hostile);
  assert.ok(leanRaftLines > 0, "the vectors hold Raft lines of the model");
  assert.ok(productHeaders > 0, "the lines tested hold headers the product reads");
  assert.ok(strictRawTaken > 0, "the vectors hold text the strict parser takes without a gutter");
});

// The model wants a Raft line to hold no break character and no gutter (`lineSafe`, `safe_no_break`). The header
// grammar is built from the break table, so every character of the table is refused, by the reader and the writer.
const headerWith = (code: number) => `[raft value key=a${String.fromCodePoint(code)}b]`;

test("a header value holding any break character, or the gutter, is not a header, and is not printed as one", () => {
  for (const code of [...RAFT_FRAME_BREAKS, 0x2502]) {
    assert.equal(parseRaftFrameHeader(headerWith(code)), null, `U+${code.toString(16)}`);
    assert.equal(formatRaftFrameHeader("value", [["key", `a${String.fromCodePoint(code)}b`]]), null, `U+${code.toString(16)}`);
  }
  assert.notEqual(parseRaftFrameHeader("[raft value key=ab]"), null);
});

// The header proofs are stated for two value classes: `atomChar` (ASCII, the closed alphabet) and `valueChar`,
// written to be the shipped value class (RAFT_FRAME_VALUE_SOURCE). That it IS the shipped class is checked here,
// not assumed: Lean printed every scalar value `valueChar` is false for, and the shipped grammar is asked about
// each of the 1,112,064 scalar values.
test("Lean `valueChar` is the shipped header value class, on every Unicode scalar value", () => {
  const excluded = new Set(vectors.valueCharExcluded);
  assert.ok(excluded.size > 0 && excluded.size === vectors.valueCharExcluded.length, "the list is there, with no code point twice");
  for (const code of excluded) assert.ok(Number.isInteger(code) && code >= 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff), `${code} is a scalar value`);
  // Every break character and the gutter are among them (Lean `valueChar_lineSafe`).
  for (const code of [...RAFT_FRAME_BREAKS, 0x2502]) assert.ok(excluded.has(code), `U+${code.toString(16)}`);
  const wrong: string[] = [];
  let read = 0;
  for (let code = 0; code <= 0x10ffff; code++) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const char = String.fromCodePoint(code);
    const line = `[raft value key=${char}]`;
    const header = parseRaftFrameHeader(line);
    const printed = formatRaftFrameHeader("value", [["key", char]]);
    const admitted = !excluded.has(code);
    if (admitted) read++;
    if (admitted ? header?.fields.get("key") !== char || printed !== line : header !== null || printed !== null) wrong.push(`U+${code.toString(16)}`);
  }
  assert.deepEqual(wrong, [], "scalar values the shipped grammar and Lean `valueChar` disagree on");
  assert.equal(read, 0x110000 - 0x800 - excluded.size);
});

/** The fields Lean's value-class reader found, or null when it refused the line. */
const leanFields = (lean: LeanHeader): Array<[key: string, value: string]> | null => {
  if (lean[0]![0] === 0) return null;
  const fields: Array<[string, string]> = [];
  for (let at = 1; at < lean.length; at += 2) fields.push([text(lean[at]!), text(lean[at + 1]!)]);
  return fields;
};
/** `atomChar`, the closed alphabet's field class, as RaftFrame.lean defines it: ASCII letters and digits and eight marks. */
const ATOM_RUN_RE = /^[A-Za-z0-9\-_.:#@~+]*$/;
/** A key as the shipped grammar writes it. */
const SHIPPED_KEY_RE = /^[a-z][a-z0-9_]*$/;
/**
 * The stated exception of the header tests: the model's header is `[raft`, fields, `]`; a shipped header has a
 * kind word after `[raft`, which the model does not have. A model line is given to the shipped reader with the
 * kind `value` put in. Nothing else is adapted.
 */
const withKind = (line: string) => (line.startsWith("[raft") ? `[raft value${line.slice("[raft".length)}` : line);

test("Lean's value-class header reader and the shipped one find the same fields, and the model reads more only where it says so", () => {
  assert.equal(vectors.headerExpected.length, vectors.headerInputs.length);
  const seen = { both: 0, neither: 0, modelOnly: 0, closedAlphabet: 0 };
  vectors.headerInputs.forEach((input, index) => {
    const line = text(input);
    const where = `header ${index} ${JSON.stringify(line)}`;
    const lean = vectors.headerExpected[index]!;
    const fields = leanFields(lean);
    const shipped = parseRaftFrameHeader(withKind(line));
    if (fields === null) {
      // What the model's reader refuses, the shipped reader refuses.
      seen.neither++;
      assert.equal(shipped, null, where);
      return;
    }
    // Lean `readValueHeader_render`, evaluated: rendering what was read gives the line back.
    assert.equal(lean[0]![1], 1, where);
    assert.equal(`[raft${fields.map(([key, value]) => ` ${key}=${value}`).join("")}]`, line, where);
    // The closed-alphabet reader (`readHeader`) reads the line exactly when every value is ASCII `atomChar`:
    // widening `atomChar` itself would show here.
    const closed = fields.every(([, value]) => ATOM_RUN_RE.test(value));
    assert.equal(lean[0]![2], closed ? 1 : 0, where);
    if (closed) seen.closedAlphabet++;
    // The model reads more than the product in three stated ways, and no other: a key that is not a shipped
    // key, an empty value, a key named twice.
    const shippedShape = fields.every(([key, value]) => SHIPPED_KEY_RE.test(key) && value !== "") && new Set(fields.map(([key]) => key)).size === fields.length;
    if (!shippedShape) {
      seen.modelOnly++;
      assert.equal(shipped, null, where);
      assert.equal(formatRaftFrameHeader("value", fields), null, where);
      return;
    }
    seen.both++;
    assert.ok(shipped, where);
    assert.equal(shipped.kind, "value", where);
    assert.deepEqual([...shipped.fields], fields, where);
    assert.equal(formatRaftFrameHeader("value", fields), withKind(line), where);
    // Lean `renderValueHeader_lineSafe`, with the shipped tests: one line, and not a content line.
    assert.equal(stripRaftFrameGutter(line), null, where);
    assert.deepEqual(splitRaftFrameLines(line), [line], where);
  });
  for (const [shape, count] of Object.entries(seen)) assert.ok(count > 0, `the header vectors hold a line of shape ${shape}`);
});

test("the header shapes the product ships are read by Lean's value-class reader, and not by the closed alphabet's", () => {
  const thumbsUp = String.fromCodePoint(0x1f44d);
  const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
  const chinese = String.fromCodePoint(0x4e2d, 0x6587);
  const shapes: Array<[line: string, fields: Array<[string, string]>]> = [
    [`[raft emoji=${thumbsUp} count=2 reactors=@a,@b]`, [["emoji", thumbsUp], ["count", "2"], ["reactors", "@a,@b"]]],
    [`[raft emoji=${family} count=1 reactors=@a]`, [["emoji", family], ["count", "1"], ["reactors", "@a"]]],
    ["[raft from=?]", [["from", "?"]]],
    [`[raft who=@${chinese} by=self]`, [["who", `@${chinese}`], ["by", "self"]]],
  ];
  for (const [line, fields] of shapes) {
    const index = vectors.headerInputs.findIndex((input) => text(input) === line);
    assert.ok(index !== -1, `${line} is a header vector`);
    const lean = vectors.headerExpected[index]!;
    assert.deepEqual(leanFields(lean), fields, line);
    assert.deepEqual(lean[0], [1, 1, 0], line);
    assert.deepEqual([...parseRaftFrameHeader(withKind(line))!.fields], fields, line);
  }
});
