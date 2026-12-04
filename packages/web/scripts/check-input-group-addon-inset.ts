#!/usr/bin/env node
/**
 * An InputGroupAddon keeps raft-ui's own inset: no padding or horizontal
 * margin in its className.
 *
 * Why: raft-ui places a Button in a start addon with a negative margin
 * computed against the addon's own `px-3` (0.102.4, raft-ui #1311). The
 * sidebar section dialog had set `p-0` on its addon back when the button kept
 * its full size, so after the upgrade the margin pulled the emoji button onto
 * the field's left border (#triage:#580, fixed in #16187; seen again on the
 * desktop app still on the old build, #triage msg 51b66a47). An override like
 * that silently fights every later change to raft-ui's addon; change the
 * addon in raft-ui instead.
 *
 * Heuristic: an `<InputGroupAddon` opening tag (not `InputGroupAddon.Text`,
 * whose text is not positioned that way) whose static `className="..."`
 * (before any nested tag) has a `p-`/`px-`/`ps-`/`pe-`/`pl-`/`pr-`/`py-`/
 * `pt-`/`pb-` class or a horizontal margin, with any variant prefix or `!`,
 * fails. Unlike the Banner check, `mx-auto` fails too: it moves the addon just
 * the same.
 * Static, so it cannot see a class built at runtime or a `className` after a
 * nested tag; that is the known limit, not a silent pass.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

const SRC = resolve(new URL(".", import.meta.url).pathname, "..", "src");
const OPENING_CLASS = /<InputGroupAddon(?=[\s/>])[^<]*?className="([^"]*)"/g;
const INSET = /(?:^|\s)!?(?:[^\s:]+:)*!?(?:p[xyltrbse]?|-?m[xlrse]?)-\S+/;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = resolve(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.tsx$/.test(name)) out.push(p);
  }
  return out;
}

const offenders: string[] = [];
for (const file of walk(SRC)) {
  const source = readFileSync(file, "utf8");
  for (const m of source.matchAll(OPENING_CLASS)) {
    if (!INSET.test(m[1]!)) continue;
    const line = source.slice(0, m.index).split("\n").length;
    offenders.push(`${file.slice(SRC.length + 1)}:${line} — className="${m[1]}"; leave the addon's inset to raft-ui`);
  }
}

if (offenders.length) {
  console.error("✗ padding or horizontal margin on an InputGroupAddon (it fights raft-ui's placement of the addon's button):\n" + offenders.map((o) => `  ${o}`).join("\n"));
  process.exit(1);
}
console.log("✓ input group addon check: no padding or margin override on an InputGroupAddon");
