import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isTestPath } from "../scripts/testLocations";

// Hover and press change at once, with no fade (raft-design
// design/foundations/motion.md, "Hover and press keep up with the pointer"):
// raft-ui's components carry no color transition, and the app adds none of its
// own. A quote in a message faded on hover while the message didn't (stdrc,
// #proj-raft-ui:0cf185b9). Movement and size (a slide, a chevron), the focus
// ring and opacity reveals of a whole surface are not covered.

const SRC = path.resolve(__dirname, "../src");
const FADE = /(?:^|[\s"'`:])transition(?:-colors|-all|-\[[^\]\s]*\b(?:color|background-color|border-color|outline-color|filter|all)\b[^\]\s]*\])(?=[\s"'`}]|$)/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(full) && !isTestPath(`src/${path.relative(SRC, full).split(path.sep).join("/")}`)) out.push(full);
  }
  return out;
}

test("no hover or press fades its color", () => {
  const offenders: string[] = [];
  for (const file of walk(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join("/");
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        const code = line.trimStart();
        if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) return;
        if (FADE.test(line)) offenders.push(`${rel}:${index + 1}`);
      });
  }
  assert.deepEqual(offenders, []);
});
