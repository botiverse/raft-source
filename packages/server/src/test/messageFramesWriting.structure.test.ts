// The Server never follows the writers' compiled default
// (RAFT_MESSAGE_FRAMES_WRITING). It is deployed before, after or without the
// Computers, CLIs and SDKs that read what it writes, so the default says
// nothing about the reader: every agent-facing text the Server composes, and
// every page it measures in the form its reader prints, takes the writing
// from the request (services/requestMessageFrames.ts) and passes it to the
// shared writer.
//
// This test reads the sources. It fails when a file under packages/server/src
// that is not a test
//   - names RAFT_MESSAGE_FRAMES_WRITING, or
//   - calls a shared writer whose writing defaults to it without passing the
//     writing (`frames` / `messageFrames` in the call).
// The writers are found, not listed: every function in packages/shared/src
// whose declaration reads the constant, plus the few that reach one of those
// through an option of their own (THROUGH_AN_OPTION).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = resolve(HERE, "..");
const SHARED_SRC = resolve(HERE, "../../../shared/src");
const SWITCH = "RAFT_MESSAGE_FRAMES_WRITING";

/** Writers that take the writing as an option and hand it to a writer that defaults to the switch. */
const THROUGH_AN_OPTION = ["buildRaftCliGuideMarkdown", "buildRaftCliGuideSections"] as const;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" || name === "generated" ? [] : sourceFiles(path);
    // Tests and test kits choose a writing on purpose; only what runs in the Server is held to the rule.
    return /\.tsx?$/.test(name) && !/\.(test|testkit)\.tsx?$/.test(name) && !/[\\/]test[\\/]/.test(path) ? [path] : [];
  });
}

const withoutComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** The top-level functions of the shared package whose declaration (signature or body) reads the switch. */
function writersThatDefaultToTheSwitch(): Set<string> {
  const declaration = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)|^(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*(?::[^=]+)?=/;
  const writers = new Set<string>(THROUGH_AN_OPTION);
  for (const file of sourceFiles(SHARED_SRC)) {
    let current: string | null = null;
    let reads = false;
    const close = () => { if (current && reads && current !== SWITCH) writers.add(current); };
    for (const line of withoutComments(readFileSync(file, "utf8")).split("\n")) {
      const match = declaration.exec(line);
      if (match) {
        close();
        current = match[1] ?? match[2] ?? null;
        reads = false;
      }
      if (line.includes(SWITCH)) reads = true;
    }
    close();
  }
  return writers;
}

/** The text of the call that starts at `open` (its opening parenthesis), through the matching close. */
function callText(source: string, open: number): string {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "(") depth += 1;
    else if (source[index] === ")" && (depth -= 1) === 0) return source.slice(open, index + 1);
  }
  return source.slice(open);
}

test("the scan finds the writers the Server is known to call", () => {
  const writers = writersThatDefaultToTheSwitch();
  for (const known of ["formatAgentHistoryMessageLine", "formatAgentMessageLine", "formatIdleTaskReminderNotice", "formatIdleTaskReminderWhy", "formatTaskV2ConvertRefusal", "formatTaskV2ClaimByMessageRefusal", "buildRaftCliGuideMarkdown"]) {
    assert.ok(writers.has(known), `${known} should be found as a writer that defaults to ${SWITCH}`);
  }
  assert.ok(writers.size > 40, `only ${writers.size} writers found: the scan no longer reads the shared sources`);
});

test("no Server source names the writers' switch, and every call of a writer that defaults to it passes the writing", () => {
  const writers = [...writersThatDefaultToTheSwitch()];
  const called = new RegExp(`(?<![A-Za-z0-9_.])(${writers.join("|")})\\(`, "g");
  const problems: string[] = [];
  const passing: string[] = [];
  for (const file of sourceFiles(SERVER_SRC)) {
    const source = withoutComments(readFileSync(file, "utf8"));
    const where = relative(SERVER_SRC, file);
    if (source.includes(SWITCH)) problems.push(`${where}: names ${SWITCH}; take the writing from requestMessageFrames(req)`);
    for (const match of source.matchAll(called)) {
      // A declaration of a function with the same name is not a call.
      if (/function\s+$/.test(source.slice(Math.max(0, match.index - 12), match.index))) continue;
      const call = callText(source, match.index + match[0].length - 1);
      if (/\b(?:frames|messageFrames|measuredFrames)\b/.test(call)) passing.push(`${where}: ${match[1]}`);
      else problems.push(`${where}: ${match[1]}(…) is called without the writing; pass what requestMessageFrames(req) answers`);
    }
  }
  assert.deepEqual(problems, []);
  // The ten places the Server writes or measures in a writing (the guide; the history page and its cut body; the body page, and the same page with a system message's quoted values under it; the idle notice and its why; the two refusals, each as one text and in two parts).
  assert.deepEqual(passing.sort(), [
    "routes/internalAgentApi.ts: buildRaftCliGuideMarkdown",
    "routes/internalAgentApi.ts: formatAgentHistoryMessageLine",
    "routes/internalAgentApi.ts: formatAgentMessageLine",
    "routes/internalAgentApi.ts: formatAgentMessageLine",
    "services/idleTaskReminderService.ts: formatIdleTaskReminderNotice",
    "services/idleTaskReminderService.ts: formatIdleTaskReminderWhy",
    "services/taskV2UseCreate.ts: formatTaskV2ClaimByMessageRefusal",
    "services/taskV2UseCreate.ts: formatTaskV2ClaimByMessageRefusalParts",
    "services/taskV2UseCreate.ts: formatTaskV2ConvertRefusal",
    "services/taskV2UseCreate.ts: formatTaskV2ConvertRefusalParts",
  ]);
});
