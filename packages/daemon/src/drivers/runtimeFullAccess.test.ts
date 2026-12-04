// `raft proc` starts jobs only for runtimes listed in procRuntimeAccess.ts
// (a job gets the daemon user's full access). This pins that table to what
// the drivers actually pass: a driver that drops its full-access flag, or a
// new driver that isn't listed, turns this RED.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_FULL_ACCESS, runtimeRunsWithFullAccess } from "../procRuntimeAccess";
import { registeredRuntimeIds } from "./index";
import { isOarOnlyRuntimeId } from "./oarOnly";

const source = (file: string) => readFileSync(path.join(import.meta.dirname, file), "utf8");
const oarDistDir = path.dirname(fileURLToPath(import.meta.resolve("@botiverse/oar")));
const oarSource = (rel: string) => readFileSync(path.join(oarDistDir, rel), "utf8");

test("every registered runtime is either listed as full access or OAR-only (refused)", () => {
  for (const id of registeredRuntimeIds()) {
    const oarOnly = isOarOnlyRuntimeId(id);
    assert.equal(runtimeRunsWithFullAccess(id), !oarOnly, id);
  }
  assert.equal(runtimeRunsWithFullAccess(null), false);
  assert.equal(runtimeRunsWithFullAccess("toString"), false);
  assert.deepEqual(Object.keys(RUNTIME_FULL_ACCESS).filter((id) => !registeredRuntimeIds().includes(id)), []);
});

test("each listed driver passes the full-access setting the table names", () => {
  const expected: Record<string, [string, string[]]> = {
    claude: ["claudeLaunch.ts", ["\"--dangerously-skip-permissions\"", "\"--permission-mode\", \"bypassPermissions\""]],
    grok: ["grok.ts", ["\"--always-approve\""]],
    cursor: ["cursor.ts", ["\"--force\""]],
    "kimi-sdk": ["kimi-sdk.ts", ["setApprovalHandler(() => ({ decision: \"approved\""]],
    opencode: ["opencode.ts", ["\"--dangerously-skip-permissions\"", "\"--auto\""]],
    antigravity: ["antigravity.ts", ["\"--dangerously-skip-permissions\""]],
  };
  for (const [runtime, [file, needles]] of Object.entries(expected)) {
    assert.ok(runtimeRunsWithFullAccess(runtime), runtime);
    const text = source(file);
    for (const needle of needles) assert.ok(text.includes(needle), `${runtime}: ${file} no longer has ${needle}`);
  }
  // codex runs exclusively on OAR: pin OAR's own default full-access settings.
  assert.ok(runtimeRunsWithFullAccess("codex"), "codex");
  assert.ok(oarSource("runtimes/codex/open.js").includes("approvalPolicy: \"never\""), "codex: OAR open.js no longer passes approvalPolicy: never");
  assert.ok(oarSource("runtimes/codex/options.js").includes("?? \"danger-full-access\""), "codex: OAR options.js no longer defaults sandbox_mode to danger-full-access");
  // Task #113: only All Access is full access. Auto (workspace-write) and
  // inherit (the agent's own Codex config) are not, so `raft proc` refuses them.
  assert.equal(runtimeRunsWithFullAccess("codex", "auto"), false, "codex Auto");
  assert.equal(runtimeRunsWithFullAccess("codex", "inherit"), false, "codex inherit");
  // Auto's `-c sandbox_mode="workspace-write"` is a launchArg, which OAR puts
  // after its own `-c sandbox_mode=...`; Codex keeps the last of a repeated
  // `-c` key (codex 0.172.0, `config/read`), so Auto wins only in this order.
  assert.ok(oarSource("runtimes/codex/app-server-client.js").includes("[\"app-server\", ...overrideArgs, ...launchArgs, \"--listen\""), "codex: OAR no longer puts launchArgs after its own -c overrides");
  // pi/builtin: the bash tool runs in-process with no sandbox option at all.
  assert.equal(/sandbox/i.test(source("piCommandTool.ts")), false);
});
