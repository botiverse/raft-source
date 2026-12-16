// Task #113: how a Codex agent runs (runtimeConfig.codexAccess) as its OAR launch.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { codexRuntime } from "@botiverse/oar/runtimes/codex";
import type { AgentConfig, CodexAccess } from "@botiverse/raft-shared";
import { buildCodexAppServerArgs } from "../drivers/index";
import type { SpawnContext } from "../drivers/types";
import { OarOnlyStartError } from "../spawnFailureErrors";
import { codexOarLaunch } from "./oarCodexLaunch";
import {
  CODEX_INHERIT_UNSUPPORTED_TEXT,
  CODEX_SANDBOX_UNAVAILABLE_TEXT,
  CODEX_SANDBOX_WINDOWS_TEXT,
  OAR_CODEX_NATIVE_PERMISSIONS_SUPPORTED,
  codexAccessLaunchPlan,
  codexHomeWritableText,
  shortenPathLeft,
  codexInheritSessionOptions,
  codexSandboxUnavailableText,
  cachedLinuxCodexSandboxProbe,
  codexSandboxHostFacts,
  LINUX_SANDBOX_REPROBE_MS,
  probeLinuxCodexSandbox,
  codexAutoRaftWritableRootCandidates,
  prepareCodexWritableRoot,
  type CodexSandboxHostFacts,
  type PrepareCodexWritableRoot,
} from "./oarCodexAccess";

const linux = (linuxSandboxWorks = true): CodexSandboxHostFacts => ({ platform: "linux", linuxSandboxWorks });

const ctx = (codexAccess?: CodexAccess, overrides: Partial<AgentConfig> = {}, agentId = "agent-1"): SpawnContext => ({
  agentId,
  config: {
    name: "c", displayName: null, description: null, model: "gpt-5.5", runtime: "codex", reasoningEffort: "high",
    envVars: null, sessionId: null, serverUrl: "http://localhost:3001", authToken: "",
    runtimeConfig: {
      version: 1, runtime: "codex", model: { kind: "preset", id: "gpt-5.5" }, mode: { kind: "default" }, reasoningEffort: "high", envVars: null,
      ...(codexAccess ? { codexAccess } : {}),
    },
    ...overrides,
  },
  standingPrompt: "standing instructions",
  prompt: "first input",
  workingDirectory: `/work/${agentId}`,
  slockCliPath: "/bin/raft",
  daemonApiKey: "sk_machine_test",
});

function prep(env: Record<string, string> = {}) {
  const appServerArgs = buildCodexAppServerArgs(null);
  const base = { PATH: "/bin", HOME: "/home/u", SLOCK_HOME: "/home/u/.slock", ...env };
  return { command: "/opt/codex", appServerArgs, args: appServerArgs, spawnEnv: base, appServerEnv: base, windowsShim: undefined, managedMcp: null as never };
}

const refusal = (fn: () => unknown): OarOnlyStartError => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof OarOnlyStartError, String(error));
    return error;
  }
  throw new Error("expected the start to be refused");
};

test("All Access (no codexAccess) adds nothing: OAR's own danger-full-access launch, as before", () => {
  const plan = codexAccessLaunchPlan(ctx(), prep().appServerEnv, { facts: linux(false) });
  assert.deepEqual(plan, { access: undefined, launchArgs: [], env: {}, sessionOptions: {}, writableRoots: [] });
  const launch = codexOarLaunch(ctx(), prep(), {}, { facts: linux(false) });
  assert.equal(launch.options.launchArgs?.some((arg) => arg.includes("sandbox")) ?? false, false);
  assert.equal("nativePermissions" in launch.options, false);
});

const identityRoot: PrepareCodexWritableRoot = ({ base, parts }) => path.join(base, ...parts);
const opts = (facts: CodexSandboxHostFacts = linux()) => ({ facts, prepareRoot: identityRoot });

test("Auto: workspace-write sandbox, network on, only this agent's own Raft folders writable (never the workspace .git), caches in the workspace", () => {
  const launch = codexOarLaunch(ctx("auto"), prep(), {}, opts());
  const args = launch.options.launchArgs ?? [];
  const values = args.filter((_, i) => args[i - 1] === "-c");
  assert.ok(values.includes("sandbox_mode=\"workspace-write\""));
  assert.ok(values.includes("sandbox_workspace_write.network_access=true"));
  const roots = values.find((value) => value.startsWith("sandbox_workspace_write.writable_roots="));
  assert.equal(roots, `sandbox_workspace_write.writable_roots=${JSON.stringify([
    "/home/u/.slock/agent-state/agent-1",
    "/home/u/.slock/slock-cli-consumed-seq/agent-1",
    "/home/u/.slock/slock-cli-attested-send/agent-1",
    "/home/u/.slock/integration-sessions/agent-1",
    "/home/u/.slock/integration-invocations/agent-1",
  ])}`);
  // The workspace's own .git stays read-only, as Codex keeps it (hooks, core.fsmonitor; a planted .git link).
  assert.equal(roots!.includes(".git"), false);
  // Never a namespace folder (it holds every agent's), never the whole Raft home.
  assert.equal(/"\/home\/u\/\.slock(\/[a-z-]+)?"/.test(roots!), false);
  // Package caches move into the workspace, for the app-server and for Codex's commands.
  assert.equal(launch.options.env?.XDG_CACHE_HOME, "/work/agent-1/.cache");
  assert.equal(launch.options.env?.npm_config_cache, "/work/agent-1/.cache/npm");
  assert.equal(launch.options.env?.npm_config_store_dir, "/work/agent-1/.cache/pnpm-store");
  assert.ok(values.includes("shell_environment_policy.set.XDG_CACHE_HOME=\"/work/agent-1/.cache\""));
  // Approvals stay OAR's `never`; Raft adds no approval override.
  assert.equal(values.some((value) => value.startsWith("approval_policy")), false);
  // Our sandbox override is a launchArg: OAR puts launchArgs after its own -c (runtimeFullAccess.test.ts pins it).
  assert.ok(args.indexOf("sandbox_mode=\"workspace-write\"") > args.indexOf("shell_environment_policy.set.SLOCK_HOME=\"/home/u/.slock\""));
});

test("Auto on resume: the same overrides go on the app-server that resumes the thread (the resume guard decides whether it resumes: codexThreadAccess.test.ts)", () => {
  const fresh = codexOarLaunch(ctx("auto"), prep(), {}, opts());
  const resumed = codexOarLaunch(ctx("auto", { sessionId: "thread-1" }), prep(), {}, opts());
  assert.equal(resumed.options.resume, "thread-1");
  assert.deepEqual(resumed.options.launchArgs, fresh.options.launchArgs);
});

test("Auto: roots for every Raft home the sandboxed CLI may resolve ($RAFT_HOME and $SLOCK_HOME), the CLI's state overrides, and a Worker's own CLI state", () => {
  const candidates = codexAutoRaftWritableRootCandidates({
    agentId: "agent-1",
    env: { RAFT_HOME: "/r", SLOCK_HOME: "/s", SLOCK_CLI_STATE_DIR: "/o", SLOCK_CLI_CONSUMED_SEQ_STATE_DIR: "/o", SLOCK_CLI_DRAFT_STATE_DIR: "/d" },
    fallbackRaftHome: "/unused",
    workerCliStateDir: "/data/.agent-state/agent-1/workers/w1/cli-state",
  }).map(({ base, parts }) => path.join(base, ...parts));
  assert.deepEqual(candidates, [
    ...["/r", "/s"].flatMap((home) => ["agent-state", "slock-cli-consumed-seq", "slock-cli-attested-send", "integration-sessions", "integration-invocations"].map((ns) => `${home}/${ns}/agent-1`)),
    ...["/o", "/d"].flatMap((base) => ["slock-cli-ledger", "slock-cli-consumed-seq", "slock-cli-attested-send"].map((ns) => `${base}/${ns}/agent-1`)),
    "/data/.agent-state/agent-1/workers/w1/cli-state",
  ]);
  // Neither home set: the daemon's own; an id the CLI would refuse as a path segment: none.
  assert.equal(codexAutoRaftWritableRootCandidates({ agentId: "agent-1", env: {}, fallbackRaftHome: "/h" })[0]!.base, "/h");
  assert.deepEqual(codexAutoRaftWritableRootCandidates({ agentId: "../x", env: { SLOCK_HOME: "/s" } }), []);
});

// The test homes live under the OS temp dir, which a real launch forbids as a base.
const open = { forbiddenBases: [] as string[] };

test("Auto: a writable root is created and added only when no component under its base is a link and it really is base/namespace/agent", () => {
  if (process.platform === "win32") return;
  const home = mkdtempSync(path.join(tmpdir(), "codex-access-roots-"));
  const elsewhere = mkdtempSync(path.join(tmpdir(), "codex-access-elsewhere-"));
  try {
    const made = prepareCodexWritableRoot({ base: home, parts: ["agent-state", "agent-1"] }, open);
    assert.equal(made, path.join(realpathSync(home), "agent-state", "agent-1"));
    assert.equal(statSync(made!).mode & 0o777, 0o700);
    // A namespace folder planted as a link (to the user's home, say) is refused, not followed.
    symlinkSync(elsewhere, path.join(home, "integration-sessions"));
    assert.equal(prepareCodexWritableRoot({ base: home, parts: ["integration-sessions", "agent-1"] }, open), null);
    assert.equal(existsSync(path.join(elsewhere, "agent-1")), false, "nothing created through the link");
    // So is the agent's own folder planted as a link.
    mkdirSync(path.join(home, "slock-cli-consumed-seq"));
    symlinkSync(elsewhere, path.join(home, "slock-cli-consumed-seq", "agent-1"));
    assert.equal(prepareCodexWritableRoot({ base: home, parts: ["slock-cli-consumed-seq", "agent-1"] }, open), null);
    // A plan drops the refused roots and keeps the rest.
    const plan = codexAccessLaunchPlan(ctx("auto"), { SLOCK_HOME: home }, { facts: linux(), forbiddenBases: ["/work/agent-1"] });
    assert.deepEqual(plan.writableRoots, [
      path.join(realpathSync(home), "agent-state", "agent-1"),
      path.join(realpathSync(home), "slock-cli-attested-send", "agent-1"),
      path.join(realpathSync(home), "integration-invocations", "agent-1"),
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("Auto: no root under the workspace, /tmp or $TMPDIR (swappable by the agent), nor under a namespace folder that isn't a private one of the daemon's user", () => {
  if (process.platform === "win32") return;
  const home = mkdtempSync(path.join(tmpdir(), "codex-access-guard-"));
  try {
    // A real launch forbids the OS temp dir and the workspace: a RAFT_HOME set there in the agent's env vars is not used.
    assert.equal(prepareCodexWritableRoot({ base: home, parts: ["agent-state", "agent-1"] }, { forbiddenBases: ["/work/agent-1", "/tmp", tmpdir()] }), null);
    const workspace = path.join(home, "ws");
    mkdirSync(path.join(workspace, "fake-home"), { recursive: true });
    assert.equal(prepareCodexWritableRoot({ base: path.join(workspace, "fake-home"), parts: ["agent-state", "agent-1"] }, { forbiddenBases: [workspace] }), null);
    assert.equal(existsSync(path.join(workspace, "fake-home", "agent-state")), false, "nothing created there");
    // A namespace folder others can enter or write is not trusted.
    mkdirSync(path.join(home, "slock-cli-consumed-seq"), { mode: 0o755 });
    chmodSync(path.join(home, "slock-cli-consumed-seq"), 0o755);
    assert.equal(prepareCodexWritableRoot({ base: home, parts: ["slock-cli-consumed-seq", "agent-1"] }, open), null);
    chmodSync(path.join(home, "slock-cli-consumed-seq"), 0o700);
    assert.notEqual(prepareCodexWritableRoot({ base: home, parts: ["slock-cli-consumed-seq", "agent-1"] }, open), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Auto: a Worker's CLI state root is checked from the agent's state folder down; a planted link anywhere is refused", () => {
  if (process.platform === "win32") return;
  const agentsDir = mkdtempSync(path.join(tmpdir(), "codex-access-worker-"));
  const elsewhere = mkdtempSync(path.join(tmpdir(), "codex-access-worker-else-"));
  try {
    const stateDir = path.join(agentsDir, ".agent-state", "agent-1");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const cliStateDir = path.join(stateDir, "workers", "w1", "cli-state");
    const [candidate] = codexAutoRaftWritableRootCandidates({ agentId: "agent-1", env: {}, workerCliStateDir: cliStateDir });
    assert.deepEqual(candidate, { base: stateDir, parts: ["workers", "w1", "cli-state"], baseNotLink: true });
    assert.equal(prepareCodexWritableRoot(candidate!, open), path.join(realpathSync(stateDir), "workers", "w1", "cli-state"));
    rmSync(path.join(stateDir, "workers"), { recursive: true });
    symlinkSync(elsewhere, path.join(stateDir, "workers"));
    assert.equal(prepareCodexWritableRoot(candidate!, open), null);
    assert.equal(existsSync(path.join(elsewhere, "w1")), false);
    // A path that isn't a Worker's state folder of this agent gets no root at all.
    assert.deepEqual(codexAutoRaftWritableRootCandidates({ agentId: "agent-1", env: {}, workerCliStateDir: "/home/u" }), []);
    assert.deepEqual(codexAutoRaftWritableRootCandidates({ agentId: "agent-1", env: {}, workerCliStateDir: path.join(agentsDir, ".agent-state", "agent-2", "workers", "w1", "cli-state") }), []);
  } finally {
    rmSync(agentsDir, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("Auto refuses a Codex home the sandbox can write (relative CODEX_HOME, one in the workspace, a temp folder or a Raft root, or a link there); one outside starts", () => {
  const forbiddenBases = ["/work/agent-1", "/tmp"];
  const plan = (env: Record<string, string>) => codexAccessLaunchPlan(ctx("auto"), { ...prep(env).appServerEnv, HOME: "/home/u" }, { facts: linux(), prepareRoot: identityRoot, forbiddenBases });
  // Relative: Codex resolves it against the agent's cwd, the workspace.
  const relative = refusal(() => plan({ CODEX_HOME: ".codex" }));
  assert.equal(relative.userMessage, codexHomeWritableText("/work/agent-1/.codex"));
  assert.match(relative.userMessage ?? "", /^Codex Auto can't start: this agent's Codex home \(\/work\/agent-1\/\.codex\) is inside a folder the sandbox can write to/);
  assert.match(relative.userMessage ?? "", /or choose Full access\.$/);
  for (const home of ["/work/agent-1/codex", "/tmp/codex-agent-1", "/home/u/.slock/agent-state/agent-1/codex"]) {
    refusal(() => plan({ CODEX_HOME: home }));
  }
  // Outside them (the default ~/.codex, or an owner's own folder): starts.
  assert.equal(plan({}).access, "auto");
  assert.equal(plan({ CODEX_HOME: "/srv/codex/agent-1" }).access, "auto");
});

test("Auto refuses a Codex home reached through a link in the workspace (the agent could re-point it)", () => {
  const work = mkdtempSync(path.join(tmpdir(), ".codex-home-test-"));
  const outside = mkdtempSync(path.join(tmpdir(), ".codex-home-out-"));
  try {
    symlinkSync(outside, path.join(work, "home-link"));
    const env = { ...prep({ CODEX_HOME: path.join(work, "home-link") }).appServerEnv };
    refusal(() => codexAccessLaunchPlan(ctx("auto"), env, { facts: linux(), prepareRoot: identityRoot, forbiddenBases: [work] }));
    // And a link elsewhere that points into the workspace is resolved to it.
    const back = path.join(outside, "back");
    symlinkSync(work, back);
    refusal(() => codexAccessLaunchPlan(ctx("auto"), { ...env, CODEX_HOME: path.join(back, "missing", ".codex") }, { facts: linux(), prepareRoot: identityRoot, forbiddenBases: [work] }));
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a refused Raft root is named in one warn line; long paths in the refusal are shortened from the left", () => {
  const lines: string[] = [];
  codexAccessLaunchPlan(ctx("auto"), prep().appServerEnv, { facts: linux(), prepareRoot: () => null, forbiddenBases: [], warn: (line) => lines.push(line) });
  assert.ok(lines.length > 0);
  assert.match(lines[0]!, /^Raft folder \/home\/u\/\.slock\/agent-state\/agent-1 wasn't made writable for Codex Auto .*raft commands that write to it will fail\.$/);
  const long = `/${"a".repeat(90)}/workspace/.codex`;
  assert.equal(shortenPathLeft(long), "…/workspace/.codex");
  assert.equal(shortenPathLeft("/short/.codex"), "/short/.codex");
});

test("Auto on Linux refuses a computer whose Codex sandbox probe failed (or never ran); the refusal names both fixes with their commands", () => {
  assert.equal(codexSandboxUnavailableText(linux(true)), null);
  assert.equal(codexSandboxUnavailableText(linux(false)), CODEX_SANDBOX_UNAVAILABLE_TEXT);
  assert.equal(codexSandboxUnavailableText({ platform: "linux" }), CODEX_SANDBOX_UNAVAILABLE_TEXT, "no probe result: refused, never guessed");
  assert.match(CODEX_SANDBOX_UNAVAILABLE_TEXT, /sudo apt install bubblewrap/);
  assert.match(CODEX_SANDBOX_UNAVAILABLE_TEXT, /Raft Manual, Computer, "Codex Auto on Linux"/);
  assert.match(CODEX_SANDBOX_UNAVAILABLE_TEXT, /Or choose Full access for this agent\.$/);
  const error = refusal(() => codexOarLaunch(ctx("auto"), prep(), {}, { facts: linux(false) }));
  assert.equal(error.userMessage, CODEX_SANDBOX_UNAVAILABLE_TEXT);
  assert.equal(error.spawnFailureCode, "runtime_config_invalid");
  assert.equal(error.hostReason, "codex_sandbox_unavailable");
});

test("the Linux probe runs the system bubblewrap with a user namespace when there is one, else makes a user namespace itself", async () => {
  const calls: Array<[string, string[]]> = [];
  const deps = (bwrap: boolean, ok: boolean) => ({
    exists: (file: string) => bwrap && file === "/usr/bin/bwrap",
    run: async (command: string, args: string[], timeoutMs: number) => { calls.push([command, args]); assert.ok(timeoutMs > 0 && timeoutMs <= 10_000); return ok; },
  });
  // Stock Ubuntu 24.04: /usr/bin/bwrap is there but AppArmor refuses its user namespace: the run fails.
  assert.equal(await probeLinuxCodexSandbox(deps(true, false)), false);
  assert.deepEqual(calls.at(-1), ["/usr/bin/bwrap", ["--ro-bind", "/", "/", "--unshare-user", "--unshare-pid", "true"]]);
  assert.equal(await probeLinuxCodexSandbox(deps(true, true)), true);
  assert.equal(await probeLinuxCodexSandbox(deps(false, true)), true);
  assert.deepEqual(calls.at(-1), ["unshare", ["--user", "--map-root-user", "true"]]);
});

test("the probe is cached: a pass for the process, a failure for 10 minutes, then probed again", async () => {
  let now = 0;
  let result = false;
  let probes = 0;
  const works = cachedLinuxCodexSandboxProbe(async () => { probes += 1; return result; }, () => now);
  assert.equal(await works(), false);
  result = true;
  now = LINUX_SANDBOX_REPROBE_MS - 1;
  assert.equal(await works(), false, "a failure is kept");
  assert.equal(probes, 1);
  now = LINUX_SANDBOX_REPROBE_MS;
  assert.equal(await works(), true, "probed again");
  result = false;
  now += 10 * LINUX_SANDBOX_REPROBE_MS;
  assert.equal(await works(), true, "a pass is kept");
  assert.equal(probes, 2);
  // A probe that throws counts as a failure.
  const throwing = cachedLinuxCodexSandboxProbe(async () => { throw new Error("spawn failed"); }, () => 0);
  assert.equal(await throwing(), false);
});

test("Auto: macOS needs no check (Seatbelt); Windows is refused; the probe runs only for an Auto launch on Linux", async () => {
  assert.equal(codexSandboxUnavailableText({ platform: "darwin" }), null);
  assert.equal(codexSandboxUnavailableText({ platform: "win32", linuxSandboxWorks: true }), CODEX_SANDBOX_WINDOWS_TEXT);
  refusal(() => codexOarLaunch(ctx("auto"), prep(), {}, { facts: { platform: "win32" } }));
  assert.deepEqual(await codexSandboxHostFacts(false, "linux"), { platform: "linux" });
  assert.deepEqual(await codexSandboxHostFacts(true, "darwin"), { platform: "darwin" });
});

test("inherit runs on the bundled OAR (0.131.0 has SessionOptions.nativePermissions); without it, refused, never started with full access", () => {
  assert.equal(OAR_CODEX_NATIVE_PERMISSIONS_SUPPORTED, true, "the bundled @botiverse/oar 0.131.0 has nativePermissions");
  assert.deepEqual(codexInheritSessionOptions(), { nativePermissions: "inherit" });
  assert.equal(codexInheritSessionOptions(false), null);
  const error = refusal(() => codexOarLaunch(ctx("inherit"), prep(), {}, { facts: linux(), nativePermissionsSupported: false }));
  assert.equal(error.userMessage, CODEX_INHERIT_UNSUPPORTED_TEXT);
  assert.equal(error.hostReason, "codex_access_inherit_unsupported");
  assert.equal(error.spawnFailureCode, "runtime_config_invalid");
});

test("inherit, once OAR supports it: each agent keeps its own CODEX_HOME, Raft adds no sandbox or approval override, OAR gets nativePermissions", () => {
  const launches = [
    codexOarLaunch(ctx("inherit", {}, "agent-a"), prep({ CODEX_HOME: "/homes/a/.codex" }), {}, { facts: linux(), nativePermissionsSupported: true }),
    codexOarLaunch(ctx("inherit", {}, "agent-b"), prep({ CODEX_HOME: "/homes/b/codex" }), {}, { facts: linux(), nativePermissionsSupported: true }),
  ];
  assert.deepEqual(launches.map((launch) => launch.options.env?.CODEX_HOME), ["/homes/a/.codex", "/homes/b/codex"]);
  for (const launch of launches) {
    assert.equal((launch.options as { nativePermissions?: string }).nativePermissions, "inherit");
    const args = launch.options.launchArgs ?? [];
    assert.equal(args.some((arg) => /sandbox|approval/.test(arg)), false, args.join(" "));
    assert.equal(launch.options.env?.XDG_CACHE_HOME, undefined, "no cache redirect: the agent's config decides");
  }
});

test("OAR 0.131.0 (#1181): resumed Auto session omits RPC sandbox so workspace-write is not promoted to danger-full-access, while All Access resume sends danger-full-access", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(path.join(tmpdir(), "codex-0131-resume-"));
  const workDir = path.join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  const recordPath = path.join(dir, "recorded.json");
  const fakeCodex = path.join(dir, "fake-codex");
  writeFileSync(fakeCodex, `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const recordPath = process.env.FAKE_CODEX_RECORD;
const log = { argv: process.argv.slice(2), requests: [] };
fs.writeFileSync(recordPath, JSON.stringify(log));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id == null || !msg.method) return;
  log.requests.push({ method: msg.method, params: msg.params });
  fs.writeFileSync(recordPath, JSON.stringify(log));
  const result = msg.method === "initialize"
    ? { userAgent: "codex_cli_rs/0.172.0 (Linux; x86_64)" }
    : msg.method === "config/read"
      ? { config: {} }
      : { thread: { id: msg.params.threadId || "thread-new" }, model: msg.params.model || "gpt-5.5", reasoningEffort: "high", serviceTier: msg.params.serviceTier ?? "default" };
  process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");
});
`);
  chmodSync(fakeCodex, 0o755);
  const prevOarCodexSandbox = process.env.OAR_CODEX_SANDBOX;
  delete process.env.OAR_CODEX_SANDBOX;
  try {
    const runResume = async (codexAccess: CodexAccess | undefined, threadId: string) => {
      const baseCtx = { ...ctx(codexAccess, { sessionId: threadId }), workingDirectory: workDir };
      const launch = codexOarLaunch(
        baseCtx,
        prep({ CODEX_HOME: "/homes/agent-1/.codex", FAKE_CODEX_RECORD: recordPath }),
        {},
        opts(),
      );
      const session = await codexRuntime.session(
        { kind: "available", via: "executable", command: fakeCodex, version: "0.172.0" },
        launch.options,
      );
      await session.dispose();
      return JSON.parse(readFileSync(recordPath, "utf8")) as {
        argv: string[];
        requests: Array<{ method: string; params: Record<string, unknown> }>;
      };
    };

    const autoResume = await runResume("auto", "thread-auto-1");
    const autoReq = autoResume.requests.find((req) => req.method === "thread/resume");
    assert.ok(autoReq, "Auto launch sent thread/resume");
    assert.equal("sandbox" in autoReq.params, false, "Auto resume must omit RPC sandbox so -c sandbox_mode=\"workspace-write\" stays effective");
    assert.equal(autoReq.params.approvalPolicy, "never");
    const dangerIdx = autoResume.argv.indexOf('sandbox_mode="danger-full-access"');
    const autoIdx = autoResume.argv.indexOf('sandbox_mode="workspace-write"');
    assert.ok(dangerIdx >= 0 && autoIdx > dangerIdx, `Auto -c sandbox_mode must follow OAR default: ${autoResume.argv.join(" ")}`);

    const fullResume = await runResume(undefined, "thread-full-1");
    const fullReq = fullResume.requests.find((req) => req.method === "thread/resume");
    assert.ok(fullReq, "All Access launch sent thread/resume");
    assert.equal(fullReq.params.sandbox, "danger-full-access", "All Access resume sends RPC sandbox danger-full-access");
    assert.equal(fullReq.params.approvalPolicy, "never");
  } finally {
    if (prevOarCodexSandbox === undefined) delete process.env.OAR_CODEX_SANDBOX;
    else process.env.OAR_CODEX_SANDBOX = prevOarCodexSandbox;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Auto with a Worker's --cwd (#40): the session starts there; its own directory is a root and holds the caches; no root for a worktree's git common directory; a Codex home in --cwd or its own directory is refused", () => {
  const worker = { ...ctx("auto"), workingDirectory: "/agents/agent-1/workers/w1", sessionCwd: "/work/wt" };
  const launch = codexOarLaunch(worker, prep(), {}, opts());
  assert.equal(launch.options.cwd, "/work/wt");
  const args = launch.options.launchArgs ?? [];
  const values = args.filter((_, i) => args[i - 1] === "-c");
  const roots = JSON.parse(values.find((value) => value.startsWith("sandbox_workspace_write.writable_roots="))!.slice("sandbox_workspace_write.writable_roots=".length)) as string[];
  assert.equal(roots[0], "/agents/agent-1/workers/w1");
  // Codex keeps a worktree's resolved gitdir read-only whatever the roots: a root for the main .git would only make its hooks writable.
  assert.equal(roots.some((root) => root.includes(".git") || root === "/work/wt"), false);
  assert.equal(launch.options.env?.XDG_CACHE_HOME, "/agents/agent-1/workers/w1/.cache");
  // A Codex home the sandbox could write: relative (resolved against --cwd), in --cwd, or in its own directory.
  for (const home of [".codex", "/work/wt/.codex", "/agents/agent-1/workers/w1/codex"]) {
    const refused = refusal(() => codexAccessLaunchPlan(worker, { ...prep({ CODEX_HOME: home }).appServerEnv, HOME: "/home/u" }, { facts: linux(), prepareRoot: identityRoot }));
    assert.match(refused.userMessage ?? "", /^Codex Auto can't start/u, home);
  }
  assert.equal(codexAccessLaunchPlan(worker, { ...prep().appServerEnv, HOME: "/home/u" }, { facts: linux(), prepareRoot: identityRoot }).access, "auto");
});
