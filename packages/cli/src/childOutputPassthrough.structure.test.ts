// No command passes a child program's output through unless it is named (childOutputPassthrough.ts). This test reads
// the package's sources for the ways a child's output can reach the terminal unframed: a child spawned with inherited
// stdio, a child's stream piped to this process's, and a caller of the one function that runs a program for
// `raft integration exec`. Each place it finds must be one this file knows, with what it is.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CHILD_OUTPUT_PASSTHROUGH_COMMANDS } from "./childOutputPassthrough";

const SOURCE_ROOT = path.dirname(fileURLToPath(import.meta.url));

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== "node_modules" && entry !== "fixtures") yield* sourceFiles(full);
    } else if (/\.ts$/.test(entry) && !/\.(test|spec)\.|\.d\.ts$/.test(entry)) {
      yield full;
    }
  }
}

/** Every file that starts a child process, and what happens to the child's output there. */
const CHILD_PROCESS_FILES: Record<string, { command: string | null; output: "passed through" | "the CLI's own" | "framed"; why: string }> = {
  "commands/integration/exec.ts": { command: "integration exec", output: "passed through", why: "runs the program with the granted env (execWithChildEnv); the ruled exception" },
  "auth/managedTransport.ts": { command: null, output: "the CLI's own", why: "not a command: a global `raft` hands its whole argv to the daemon's `raft` wrapper, so the child is this CLI and its output is the CLI's" },
  "commands/integration/token.ts": { command: "integration token", output: "framed", why: "reads the receiving program's stdout and stderr through pipes, redacts them and writes each line behind the gutter (core/gutterFramer.ts)" },
};

/** Every file that calls the function `integration exec` runs its program with (inherited stdio). */
const EXEC_WITH_CHILD_ENV_CALLERS: Record<string, string> = {
  "commands/integration/exec.ts": "integration exec",
};

const NEEDS_RULING = "A command that passes a child program's output through needs the permissions owner's ruling first (#wg-ax:#81): frame the output behind the gutter, or get the command named in CHILD_OUTPUT_PASSTHROUGH_COMMANDS (childOutputPassthrough.ts). Do not add it to this test's lists without one.";

test("a child program's output reaches the terminal unframed only from the commands named for it", () => {
  const spawning: string[] = [];
  const inheriting: string[] = [];
  const piping: string[] = [];
  const execCallers: string[] = [];
  for (const full of sourceFiles(SOURCE_ROOT)) {
    const file = path.relative(SOURCE_ROOT, full).split(path.sep).join("/");
    const text = readFileSync(full, "utf8");
    if (/from "node:child_process"|require\("node:child_process"\)|from "child_process"/.test(text)) spawning.push(file);
    if (/"inherit"/.test(text)) inheriting.push(file);
    if (/\.pipe\(\s*(process\.(stdout|stderr)|[\w.]*io\.(stdout|stderr))/.test(text)) piping.push(file);
    if (/\bexecWithChildEnv\(/.test(text)) execCallers.push(file);
  }
  assert.deepEqual(spawning.sort(), Object.keys(CHILD_PROCESS_FILES).sort(), `a file starts a child process and is not known here.\n${NEEDS_RULING}`);
  assert.deepEqual(inheriting.sort(), ["auth/managedTransport.ts", "commands/integration/exec.ts"], `a child is spawned with inherited stdio.\n${NEEDS_RULING}`);
  assert.deepEqual(piping, [], `a child's stream is piped straight to the terminal.\n${NEEDS_RULING}`);
  assert.deepEqual(execCallers.sort(), Object.keys(EXEC_WITH_CHILD_ENV_CALLERS).sort(), `execWithChildEnv runs a program with inherited stdio.\n${NEEDS_RULING}`);

  // The named list is exactly what is ruled, and exactly what passes output through.
  assert.deepEqual([...CHILD_OUTPUT_PASSTHROUGH_COMMANDS], ["integration exec"]);
  const passing = new Set([
    ...Object.values(CHILD_PROCESS_FILES).filter((entry) => entry.output === "passed through").map((entry) => entry.command!),
    ...Object.values(EXEC_WITH_CHILD_ENV_CALLERS),
  ]);
  assert.deepEqual([...passing].sort(), [...CHILD_OUTPUT_PASSTHROUGH_COMMANDS].sort(), `a command passes a child's output through and is not named.\n${NEEDS_RULING}`);
});
