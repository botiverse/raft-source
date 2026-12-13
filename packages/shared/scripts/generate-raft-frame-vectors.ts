// Rewrites packages/shared/src/testVectors/raftFrame/raftFrame.vectors.json: Lean's
// outputs for the inputs and the header inputs that file holds, the scalar
// values Lean's `valueChar` is false for, and the sha256 of RaftFrame.lean and
// of VectorsTail.lean.
// Needs Lean 4 (checked with 4.36.0): `lean` on PATH, or LEAN=<path to lean>.
// CI does not run Lean; it runs src/agentText/raftFrameVectors.test.ts against the file.
//
//   pnpm --filter @botiverse/raft-shared generate:raft-frame-vectors
//
// Lean checks every proof of RaftFrame.lean on the way (the temporary file
// starts with it). A proof that does not check stops this script, and so does
// a `sorry` or a theorem that depends on an axiom other than propext and
// Quot.sound (Lean only warns about those).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../src/testVectors/raftFrame/", import.meta.url));
const vectorsPath = join(dir, "raftFrame.vectors.json");
const leanSource = readFileSync(join(dir, "RaftFrame.lean"), "utf8");
const tail = readFileSync(join(dir, "VectorsTail.lean"), "utf8");
const { inputs, headerInputs }: { inputs: number[][]; headerInputs: number[][] } = JSON.parse(readFileSync(vectorsPath, "utf8"));

const lean = process.env.LEAN ?? "lean";
const work = mkdtempSync(join(tmpdir(), "raft-frame-vectors-"));
let printed: string;
try {
  const file = join(work, "Vectors.lean");
  writeFileSync(file, `${leanSource}\nnamespace RaftFrame\ndef vecInputs : List (List Nat) := ${JSON.stringify(inputs)}\ndef vecHeaderInputs : List (List Nat) := ${JSON.stringify(headerInputs)}\nend RaftFrame\n${tail}`);
  printed = execFileSync(lean, [file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
} finally {
  rmSync(work, { recursive: true, force: true });
}
// Lean prints one line per `#print axioms`, then what VectorsTail.lean prints: three lists, each under a
// line naming it and wrapped over many lines.
const marks = ["#valueCharExcluded", "#headers", "#vectors"].map((mark) => {
  const at = printed.indexOf(`${mark}\n`);
  if (at === -1) throw new Error(`no ${mark} in Lean's output:\n${printed.slice(0, 2000)}`);
  return { at, from: at + mark.length + 1 };
});
const printedList = (index: number) => JSON.parse(printed.slice(marks[index]!.from, marks[index + 1]?.at));
const notes = printed.slice(0, marks[0]!.at);
// Lean's own words for a missing proof: "declaration uses 'sorry'" (the source may say the word in a comment).
if (/sorry/.test(notes)) throw new Error(`a proof is missing (sorry):\n${notes.slice(0, 2000)}`);
const axiomLines = notes.split("\n").filter((line) => line.includes("depends on axioms") || line.includes("does not depend on any axioms"));
if (axiomLines.length === 0) throw new Error("Lean printed no `#print axioms` line: RaftFrame.lean must end with them");
for (const line of axiomLines) {
  const axioms = /depends on axioms: \[(.*)\]/.exec(line)?.[1]?.split(", ") ?? [];
  const other = axioms.filter((axiom) => axiom !== "propext" && axiom !== "Quot.sound");
  if (other.length > 0) throw new Error(`a theorem depends on ${other.join(", ")}: ${line}`);
}
const valueCharExcluded: number[] = printedList(0);
const headerExpected: number[][][] = printedList(1);
const expected: number[][][][] = printedList(2);
if (expected.length !== inputs.length) throw new Error(`Lean printed ${expected.length} vectors for ${inputs.length} inputs`);
if (headerExpected.length !== headerInputs.length) throw new Error(`Lean printed ${headerExpected.length} headers for ${headerInputs.length} header inputs`);

// The version number alone: the rest of `lean --version` names the machine.
const version = /version ([0-9][^,\s)]*)/.exec(execFileSync(lean, ["--version"], { encoding: "utf8" }))?.[1] ?? "unknown";
const sha256 = (source: string) => createHash("sha256").update(source, "utf8").digest("hex");
const rows = (values: unknown[]) => `[\n${values.map((value) => JSON.stringify(value)).join(",\n")}\n]`;
writeFileSync(vectorsPath, [
  "{",
  `  "leanFile": "RaftFrame.lean",`,
  `  "leanSha256": ${JSON.stringify(sha256(leanSource))},`,
  `  "tailSha256": ${JSON.stringify(sha256(tail))},`,
  `  "leanVersion": ${JSON.stringify(version)},`,
  `  "valueCharExcluded": ${JSON.stringify(valueCharExcluded)},`,
  `  "headerInputs": ${rows(headerInputs)},`,
  `  "headerExpected": ${rows(headerExpected)},`,
  `  "inputs": ${rows(inputs)},`,
  `  "expected": ${rows(expected)}`,
  "}",
  "",
].join("\n"));
console.log(`wrote ${vectorsPath}: ${inputs.length} vectors, ${headerInputs.length} headers, ${valueCharExcluded.length} scalar values outside valueChar`);
