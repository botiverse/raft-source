// #40 `raft worker start --cwd`: every launch passes a session's (or a
// process's) cwd through `launchSessionCwd`, so a Worker's --cwd reaches every
// runtime that may start there, and none passes its own directory by hand.
// Antigravity is the one exception: it is refused --cwd (worker/workerCwd.ts),
// because agy reads Raft's MCP entry from its cwd.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { WORKER_CWD_REFUSED_RUNTIMES } from "./worker/workerCwd";
import { launchSessionCwd } from "./launchSessionCwd";

const AGENT_HOST = path.join(__dirname, "agentHost");
const DRIVERS = path.join(__dirname, "drivers");

test("a launch's session cwd is launchSessionCwd: --cwd when given, else its own directory", () => {
  assert.equal(launchSessionCwd({ workingDirectory: "/agents/a/workers/w1" }), "/agents/a/workers/w1");
  assert.equal(launchSessionCwd({ workingDirectory: "/agents/a/workers/w1", sessionCwd: "/work/wt" }), "/work/wt");
});

test("no OAR launch file passes its own directory as a session's cwd by hand, except a runtime refused --cwd", () => {
  const launches = readdirSync(AGENT_HOST).filter((file) => /^oar[A-Za-z]*Launch\.ts$/u.test(file));
  assert.ok(launches.length >= 8, launches.join(", "));
  const byHand = launches.filter((file) => /\bcwd:\s*ctx\.workingDirectory\b/u.test(readFileSync(path.join(AGENT_HOST, file), "utf8")));
  assert.deepEqual(byHand, ["oarAntigravityLaunch.ts"]);
  assert.equal(WORKER_CWD_REFUSED_RUNTIMES.antigravity, "runtime_keeps_files");
  // The shared field builders the launches read their cwd from.
  for (const [file, pattern] of [["codex.ts", /cwd: launchSessionCwd\(ctx\)/u], ["opencode.ts", /PWD: launchSessionCwd\(ctx\)/u]] as const) {
    assert.match(readFileSync(path.join(DRIVERS, file), "utf8"), pattern, file);
  }
});
