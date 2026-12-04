// #wg-ax:#96: the closed slot type "handle" is `@` + NAME_REGEX. A handle is
// printed inside a Raft header (`who=@bob`) and inside a command Raft prints
// between double quotes, so no character a name may hold can end a header
// value, start a content line, break the line, or end or expand a
// double-quoted shell word. (Not tested: characters that matter to a shell
// outside quotes, such as `;` or `|`.) Checked over every Unicode scalar
// value, through the shipped test (isRaftFrameHandle).
import assert from "node:assert/strict";

import { NAME_REGEX } from "../nameRegex";
import { isRaftFrameHandle, RAFT_FRAME_BREAKS, RAFT_FRAME_GUTTER } from "./attachedFrames";

const hex = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;

/** Characters a handle must never hold, by code point: the gutter (U+2502), space, `]`, `[`, `=`, `"`, `$`, a backtick, `\`. The break table and `\s` are tested besides. */
const FORBIDDEN = new Map<number, string>([
  [0x2502, "the gutter"],
  [0x20, "space"],
  [0x5d, "]"],
  [0x5b, "["],
  [0x3d, "="],
  [0x22, "double quote"],
  [0x24, "$"],
  [0x60, "backtick"],
  [0x5c, "backslash"],
]);

test("no character a handle may hold is the gutter, a line break, whitespace, a bracket, `=`, a quote, `$`, a backtick or a backslash", () => {
  assert.equal(RAFT_FRAME_GUTTER.codePointAt(0), 0x2502);
  assert.equal(RAFT_FRAME_BREAKS.size, 10);
  const offending: string[] = [];
  let first = 0;
  let later = 0;
  for (let code = 0; code <= 0x10ffff; code++) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const char = String.fromCodePoint(code);
    // The two character classes of NAME_REGEX: what may start a name, and what may follow.
    const startsName = NAME_REGEX.test(char);
    const followsInName = NAME_REGEX.test(`a${char}`);
    assert.equal(isRaftFrameHandle(`@${char}`), startsName, hex(code));
    assert.equal(isRaftFrameHandle(`@a${char}`), followsInName, hex(code));
    if (startsName) first++;
    if (followsInName) later++;
    if (!startsName && !followsInName) continue;
    const why = FORBIDDEN.get(code) ?? (RAFT_FRAME_BREAKS.has(code) ? "a break character" : /\s/u.test(char) ? "whitespace" : null);
    if (why !== null) offending.push(`${hex(code)} (${why})`);
  }
  assert.deepEqual(offending, [], "NAME_REGEX accepts a character a handle must not hold; do not change NAME_REGEX for this, report it");
  // The loop saw the classes: letters start a name, and letters, digits, `_` and `-` follow.
  assert.ok(first > 100_000 && later > first, `${first} characters start a name, ${later} follow`);
  for (const sample of ["a", "Z", "_", "-", "7", String.fromCodePoint(0x4e2d), String.fromCodePoint(0x663)]) assert.ok(NAME_REGEX.test(`a${sample}`), sample);
  for (const [code] of FORBIDDEN) assert.equal(isRaftFrameHandle(`@a${String.fromCodePoint(code)}`), false, hex(code));
});

test("a name never holds a character NAME_REGEX's classes refuse, wherever it stands", () => {
  // The regex is anchored at both ends: a forbidden character is refused at the start, in the middle and at the end.
  for (const code of [...FORBIDDEN.keys(), ...RAFT_FRAME_BREAKS, 0x09, 0xa0, 0x3000, 0xfeff]) {
    const char = String.fromCodePoint(code);
    for (const name of [`${char}bob`, `bo${char}b`, `bob${char}`]) {
      assert.equal(NAME_REGEX.test(name), false, `${hex(code)} in ${JSON.stringify(name)}`);
      assert.equal(isRaftFrameHandle(`@${name}`), false, `${hex(code)} in ${JSON.stringify(name)}`);
    }
  }
});
