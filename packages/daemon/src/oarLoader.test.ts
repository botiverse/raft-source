import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Runtime } from "@botiverse/oar";

import { loadOarRuntime, loadOarSessionRuntime, pinIsolated } from "./oarLoader";

const SRC = fileURLToPath(new URL(".", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    // Test support (src/testing/) is never in the daemon bundle: it may load OAR's
    // testing entry, as the OAR host harness does (#13240). That nothing shipped
    // imports it is pinned by check-daemon-runtime-boundaries (test-support-import).
    if (statSync(full).isDirectory()) return full === path.join(SRC, "testing") ? [] : sourceFiles(full);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [full] : [];
  });
}

/**
 * OAR subpaths a daemon module may import statically: synchronous helpers that
 * load no runtime and no SDK (Node built-ins only). `@botiverse/oar/capabilities`
 * (OAR 0.123) resolves installation session capabilities; Codex installation
 * candidates (OAR 0.101) feed the synchronous Codex discovery (drivers/codex.ts).
 */
const STATIC_OAR_SUBPATHS = new Set([
  "@botiverse/oar/capabilities",
  "@botiverse/oar/runtimes/codex/installation-candidates",
]);

/**
 * The one module that may import a runtime entry statically: the Cursor child
 * process's own entry (SEA `__cursor-child`, bundled alone as
 * cursor-child.cjs). It never runs in the daemon, and no daemon module imports
 * it (checked below).
 */
const CHILD_ENTRY_STATIC_OAR = { file: "cursorChildEntry.ts", specifier: "@botiverse/oar/runtimes/cursor" };

test("source guard: the daemon loads OAR one runtime at a time, never its root entry", () => {
  // OAR's root entry loads every runtime it supports (~49 MB of heap); a
  // runtime entry is 1-2.4 MB. Values go through loadOarRuntime(); types are free.
  const offenders: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const source = readFileSync(file, "utf8");
    const rel = path.relative(SRC, file);
    for (const [statement, typeOnly, specifier] of source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"(@botiverse\/oar[^"]*)";/gms)) {
      const childEntry = rel === CHILD_ENTRY_STATIC_OAR.file && specifier === CHILD_ENTRY_STATIC_OAR.specifier;
      if (!typeOnly && !childEntry && !STATIC_OAR_SUBPATHS.has(specifier!)) offenders.push(`${rel}: static ${statement.split("\n")[0]}`);
    }
    for (const [call] of source.matchAll(/import\("@botiverse\/oar"\)/g)) offenders.push(`${rel}: root ${call}`);
    if (/from\s+"\.{1,2}\/(?:[^"]*\/)?cursorChildEntry"|import\(\s*"\.{1,2}\/(?:[^"]*\/)?cursorChildEntry"/.test(source)) offenders.push(`${rel}: imports the Cursor child entry`);
    if (rel !== "oarLoader.ts") {
      for (const [call] of source.matchAll(/import\("@botiverse\/oar\/[^"]+"\)/g)) offenders.push(`${rel}: outside oarLoader ${call}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("each account-usage provider and opencode load their own OAR runtime, once", async () => {
  for (const [id, name] of [["claude", "claude"], ["codex", "codex"], ["kimi", "kimi"], ["grok", "grok"], ["opencode", "opencode"], ["qwen", "qwen"], ["qoder", "qoder"], ["dsh", "dsh"], ["bottega", "bottega"], ["muse", "muse"], ["devin", "devin"], ["minimax-code", "minimax-code"]] as const) {
    const [first, second] = await Promise.all([loadOarRuntime(id), loadOarRuntime(id)]);
    assert.equal(first, second);
    assert.equal(first.id, name);
  }
  assert.equal(typeof (await loadOarRuntime("kimi")).accountUsage, "function");
  assert.equal(typeof (await loadOarRuntime("opencode")).listModels, "function");
  // DSH: an installer, a model list and its version floor; no sign-in, status or updater (OAR has none).
  const dsh = await loadOarRuntime("dsh");
  assert.equal(dsh.minVersion, "0.2.1-rc.5");
  assert.equal(typeof dsh.listModels, "function");
  assert.equal(typeof dsh.install, "function");
  assert.equal(typeof dsh.installPlan, "function");
  assert.equal(dsh.installLines, undefined, "no release lines: Install is offered");
  assert.equal(dsh.authStatus, undefined);
  assert.equal(dsh.login, undefined);
  assert.equal(dsh.upgrade, undefined);
  // Bottega (OAR 0.141): npm installer and a model list over its 0.3.0 floor; no sign-in, usage or updater.
  const bottega = await loadOarRuntime("bottega");
  assert.equal(bottega.minVersion, "0.3.0");
  assert.equal(typeof bottega.listModels, "function");
  assert.equal(typeof bottega.install, "function");
  assert.equal(bottega.authStatus, undefined);
  assert.equal(bottega.login, undefined);
  assert.equal(bottega.accountUsage, undefined);
  assert.equal(bottega.upgrade, undefined);
  // Muse Code (OAR 0.147): installer, model list, device-code login/logout, checkUpdate.
  const muse = await loadOarRuntime("muse");
  assert.equal(typeof muse.listModels, "function");
  assert.equal(typeof muse.install, "function");
  assert.equal(typeof muse.installPlan, "function");
  assert.equal(typeof muse.authStatus, "function");
  assert.equal(typeof muse.login, "function");
  assert.equal(typeof muse.logout, "function");
  assert.equal(typeof muse.checkUpdate, "function");
  // Devin CLI: installer, model list, read-only authStatus, checkUpdate; no web login/logout/upgrade/accountUsage.
  const devin = await loadOarRuntime("devin");
  assert.equal(typeof devin.listModels, "function");
  assert.equal(typeof devin.install, "function");
  assert.equal(typeof devin.installPlan, "function");
  assert.equal(typeof devin.authStatus, "function");
  assert.equal(typeof devin.checkUpdate, "function");
  assert.equal(devin.login, undefined);
  assert.equal(devin.logout, undefined);
  assert.equal(devin.upgrade, undefined);
  assert.equal(devin.accountUsage, undefined);
  // MiniMax Code (OAR 0.151 community runtime, made by createMiniMaxCodeRuntime): installer,
  // device-code login, model list, and (since OAR 0.154) account usage; no status, logout, update check or upgrade.
  const minimax = await loadOarRuntime("minimax-code");
  assert.equal(typeof minimax.install, "function");
  assert.equal(typeof minimax.installPlan, "function");
  assert.equal(typeof minimax.login, "function");
  assert.equal(typeof minimax.listModels, "function");
  assert.equal(typeof minimax.accountUsage, "function");
  assert.equal(minimax.authStatus, undefined);
  assert.equal(minimax.logout, undefined);
  assert.equal(minimax.checkUpdate, undefined);
  assert.equal(minimax.upgrade, undefined);
});

test("agent sessions open one process per session; usage and model reads keep OAR's own runtime", async () => {
  // The runtimes the OAR host opens agent sessions on (OarLaunch.runtimeId).
  for (const id of ["antigravity", "grok", "kimi", "qwen", "qoder", "dsh", "bottega", "muse", "devin", "minimax-code"] as const) {
    const [first, second] = await Promise.all([loadOarSessionRuntime(id), loadOarSessionRuntime(id)]);
    assert.equal(first, second);
    assert.equal(first.id, id);
    assert.equal(first.execution, "process", id);
    assert.equal(first.placement, "isolated", id);
    const plain = await loadOarRuntime(id);
    assert.notEqual(plain, first, id);
    assert.equal(plain.placement, "auto", id);
  }
});

test("Cursor runs in OAR's subprocess mode on the SDK the daemon ships, one child per session; loading it imports no SDK", async () => {
  const { cursorSdkModule } = await import("./oarLoader");
  assert.match(cursorSdkModule(), /^file:.*@cursor\/sdk\//u, "a daemon dependency, resolved to a file URL for OAR's child");
  const cursor = await loadOarRuntime("cursor");
  assert.equal(cursor.id, "cursor");
  assert.equal(cursor.execution, "process");
  const session = await loadOarSessionRuntime("cursor");
  assert.equal(session.placement, "isolated");
  const { oarInstalledSessionCapabilities } = await import("./oarLoader");
  const cursorCaps = oarInstalledSessionCapabilities(cursor, { kind: "available", via: "bundled" });
  assert.equal(cursorCaps.refusedSessionOptions?.env, undefined, "the session's env is taken");
});

test("oarInstalledSessionCapabilities uses OAR 0.123.0 @botiverse/oar/capabilities and exposes contextUsage", async () => {
  const { installedSessionCapabilities } = await import("@botiverse/oar");
  const { oarInstalledSessionCapabilities } = await import("./oarLoader");
  assert.equal(oarInstalledSessionCapabilities, installedSessionCapabilities, "re-exports OAR's canonical helper via @botiverse/oar/capabilities");
  const opencode = await loadOarRuntime("opencode");
  for (const version of ["1.18.30", "2.0.27", "2.2.7"]) {
    const inst = { kind: "available" as const, via: "executable" as const, command: "/usr/bin/opencode", version };
    assert.deepEqual(oarInstalledSessionCapabilities(opencode, inst), installedSessionCapabilities(opencode, inst), `opencode ${version}`);
    assert.deepEqual(oarInstalledSessionCapabilities(opencode, inst).contextUsage, { tokens: true, contextWindow: true }, `opencode ${version} contextUsage`);
  }
  const claude = await loadOarRuntime("claude");
  const claudeInst = { kind: "available" as const, via: "executable" as const, command: "/usr/bin/claude" };
  assert.equal(oarInstalledSessionCapabilities(claude, claudeInst).manualCompaction?.kind, "supported", "OAR merges static manualCompaction");
  assert.deepEqual(oarInstalledSessionCapabilities(claude, claudeInst).contextUsage, { tokens: true, contextWindow: true });
  const pi = await loadOarRuntime("pi");
  assert.deepEqual(oarInstalledSessionCapabilities(pi, { kind: "available", via: "executable", command: "/usr/bin/pi", version: "1.6.1" }).contextUsage, { tokens: true, contextWindow: true });
  const qoder = await loadOarRuntime("qoder");
  assert.deepEqual(oarInstalledSessionCapabilities(qoder, { kind: "available", via: "executable", command: "/usr/bin/qodercli" }).contextUsage, { tokens: false, contextWindow: false });
  const dsh = await loadOarRuntime("dsh");
  assert.ok(Array.isArray(dsh.verifiedPlatforms), "OAR exposes verifiedPlatforms");
  assert.ok(dsh.credentials?.env && dsh.credentials.env.length > 0, "OAR exposes DSH credentials shape");
});

test("OAR 0.123.0's per-installation answers decide turn-end compaction and summary resume facts on the OAR host (the table the named lists were replaced by)", async () => {
  const { oarInstalledSessionCapabilities } = await import("./oarLoader");
  const { turnEndCompactionAllowed, turnEndCompactionDeclared } = await import("./turnEndCompaction");
  const { summarySuppliesResumeFacts } = await import("./wakeSessionRecycle");
  const exe = (command: string, version?: string) => ({ kind: "available" as const, via: "executable" as const, command, ...(version ? { version } : {}) });
  // [runtime, installation as Raft's launch builds it, turn-end compaction, summary resume facts]
  const rows: Array<[Parameters<typeof loadOarRuntime>[0], Parameters<typeof oarInstalledSessionCapabilities>[1], boolean, boolean]> = [
    ["claude", exe("/usr/bin/claude"), true, true],
    ["codex", exe("/usr/bin/codex", "codex-cli 0.166.0"), true, true],
    ["codex", exe("/usr/bin/codex", "codex-cli 0.150.0"), false, false],
    ["pi", exe("/usr/bin/pi", "1.6.1"), true, true],
    // No trustworthy window: no turn-end compaction (was on by name); the size still supplies resume facts.
    ["grok", exe("/usr/bin/grok"), false, true],
    ["cursor", { kind: "available", via: "bundled" }, false, true],
    ["antigravity", exe("/usr/bin/agy"), false, true],
    ["opencode", exe("/usr/bin/opencode", "2.3.0"), true, true],
    ["opencode", exe("/usr/bin/opencode", "1.18.30"), false, true],
    ["qwen", exe("/usr/bin/qwen", "0.26.0"), false, true],
    ["qwen", exe("/usr/bin/qwen", "0.25.0"), false, false],
    ["qoder", exe("/usr/bin/qodercli"), false, false],
    // DSH declares both; RFC 070 does not enable it, so no resume facts.
    ["dsh", exe("/usr/bin/dsh"), true, false],
    // Bottega declares a context size but no manual compaction (it repaints its own screen), and RFC 070 does not enable it (#oar-raft:#79).
    ["bottega", exe("/usr/bin/bottega", "0.3.1"), false, false],
    // Muse Code declares contextUsage but leaves manualCompaction undeclared and RFC 070 off until verified on a real Meta account (#oar-raft:#102).
    ["muse", exe("/usr/bin/muse", "1.4.25"), false, false],
    // Devin CLI declares manualCompaction unsupported and stays off RFC 070 (#oar-raft:#105).
    ["devin", exe("/usr/bin/devin", "3000.14.30821"), false, false],
    // MiniMax Code declares manualCompaction unsupported and stays off RFC 070 (#oar-raft:#116).
    ["minimax-code", exe("/usr/bin/mcode", "0.8.5"), false, false],
  ];
  for (const [id, installation, compaction, facts] of rows) {
    const caps = oarInstalledSessionCapabilities(await loadOarRuntime(id), installation);
    const label = `${id} ${"version" in installation ? installation.version : installation.via}`;
    assert.equal(turnEndCompactionDeclared(caps), compaction, `${label}: turn-end compaction declared`);
    // Declared is not enough: only a runtime it has already run on (OpenCode 2 and DSH declare it but are not rolled out).
    const rolledOut = id === "claude" || id === "codex" || id === "grok" || id === "pi";
    assert.equal(turnEndCompactionAllowed(id, caps), compaction && rolledOut, `${label}: turn-end compaction allowed`);
    assert.equal(summarySuppliesResumeFacts(id, caps.contextUsage), facts, `${label}: summary resume facts`);
  }
});

test("OAR 0.124.0 per-installation declarations expose mcpTransports, stopTask, and nativeMemoryDefault refusals", async () => {
  const { oarInstalledSessionCapabilities } = await import("./oarLoader");
  const exe = (command: string, version: string) => ({ kind: "available" as const, via: "executable" as const, command, version });
  const qoder = oarInstalledSessionCapabilities(await loadOarRuntime("qoder"), exe("/usr/bin/qodercli", "1.1.78"));
  assert.deepEqual(qoder.mcpTransports, ["stdio", "http"]);
  assert.equal(qoder.stopTask, true);
  assert.ok(qoder.refusedSessionOptions?.nativeMemoryDefault);

  const qwenOld = oarInstalledSessionCapabilities(await loadOarRuntime("qwen"), exe("/usr/bin/qwen", "0.25.0"));
  assert.deepEqual(qwenOld.mcpTransports, ["stdio"]);
  assert.equal(qwenOld.stopTask, false);
  assert.ok(qwenOld.refusedSessionOptions?.nativeMemoryDefault);

  const qwenNew = oarInstalledSessionCapabilities(await loadOarRuntime("qwen"), exe("/usr/bin/qwen", "0.26.0"));
  assert.deepEqual(qwenNew.mcpTransports, ["stdio", "http"]);
  assert.equal(qwenNew.refusedSessionOptions?.nativeMemoryDefault, undefined);

  const claude = oarInstalledSessionCapabilities(await loadOarRuntime("claude"), exe("/usr/bin/claude", "2.1.220"));
  assert.deepEqual(claude.mcpTransports, ["stdio", "http"]);
  assert.equal(claude.stopTask, true);
  assert.ok(claude.refusedSessionOptions?.nativeMemoryDefault);
});

test("Pi runs in OAR's external-CLI subprocess RPC mode across Linux/macOS/Windows including SEA and Electron", async () => {
  const { piRpcAvailable } = await import("./oarLoader");
  assert.equal(piRpcAvailable({ platform: "linux", sea: false, electron: false }), true);
  assert.equal(piRpcAvailable({ platform: "darwin", sea: false, electron: false }), true);
  assert.equal(piRpcAvailable({ platform: "darwin", sea: false, electron: true }), true);
  assert.equal(piRpcAvailable({ platform: "win32", sea: false, electron: false }), true);
  assert.equal(piRpcAvailable({ platform: "win32", sea: true, electron: false }), true);
  assert.equal(piRpcAvailable({ platform: "win32", sea: false, electron: true }), true);
  assert.equal(piRpcAvailable({ platform: "linux", sea: true, electron: false }), true);
  assert.equal(piRpcAvailable({ platform: "linux", sea: undefined, electron: false }), true);
  const pi = await loadOarRuntime("pi");
  assert.equal(pi.id, "pi");
  assert.equal(pi.execution, "process");
  assert.equal(pi.minVersion, "1.4.0");
  assert.equal(typeof pi.installPlan, "function");
  assert.equal(typeof pi.install, "function");
  assert.equal(typeof pi.checkUpdate, "function");
  assert.equal(typeof pi.upgrade, "function");
  const session = await loadOarSessionRuntime("pi");
  assert.equal(session.placement, "isolated");
  assert.equal(pi.refusedSessionOptions?.env, undefined, "the session's env is taken");
  assert.ok(pi.refusedSessionOptions?.endTurnProcessesOnAbort, "refuses endTurnProcessesOnAbort");
});

test("pinIsolated leaves in-process runtimes alone (they reject an explicit placement at open)", async () => {
  // The root entry is fine in a test: it lists every builtin, including ones the daemon never loads.
  const builtins = (Object.values(await import("@botiverse/oar")) as unknown[]).filter(
    (value): value is Runtime => typeof value === "object" && value !== null && typeof (value as Runtime).withPlacement === "function",
  );
  assert.ok(builtins.some((runtime) => runtime.execution === "in_process"), "OAR still has an in-process builtin (Cursor/Pi)");
  for (const runtime of builtins) {
    const pinned = pinIsolated(runtime);
    if (runtime.execution === "process") assert.equal(pinned.placement, "isolated", runtime.id);
    else assert.equal(pinned, runtime, runtime.id);
  }
});

test("the OAR host's modules load as a launch of every wired runtime (opencode included) reaches them, and Grok's and OpenCode's sign-in modules too (what the SEA release smoke runs)", async () => {
  const { verifyBundledOarHost, oarInstalledSessionCapabilities } = await import("./oarLoader");
  const started = Date.now();
  await verifyBundledOarHost();
  assert.ok(Date.now() - started < 10_000, "a missing executable fails at the spawn, not at a protocol deadline");
  const kimi = await loadOarSessionRuntime("kimi");
  const kapCaps = oarInstalledSessionCapabilities(kimi, { kind: "available", via: "executable", command: "/tmp/kimi", version: "2.7.2-botiverse.1" });
  assert.equal(kapCaps.refusedSessionOptions?.mcpServers, undefined);
  assert.equal(kapCaps.refusedSessionOptions?.mcpServerCredentials, undefined);
  assert.equal(kapCaps.refusedSessionOptions?.appendSystemPrompt, undefined);
});

test("the bundle smoke opens a session for every runtime the OAR host wires, except Cursor (a session needs the real SDK; its child path is smoked with a fake one) (#proj-raft-computer:#151, #proj-runtime:#124)", async () => {
  const { bundledOarSessionRuntimeIds } = await import("./oarLoader");
  assert.deepEqual(
    [...bundledOarSessionRuntimeIds()].sort(),
    ["antigravity", "bottega", "claude", "codex", "devin", "dsh", "grok", "kimi", "minimax-code", "muse", "opencode", "pi", "qoder", "qwen"],
  );
});

test("OAR 0.99 Grok's sign-in reads a missing grok as unknown, starting nothing (the smoke's Grok sign-in check)", async () => {
  const grok = await loadOarRuntime("grok");
  assert.equal(typeof grok.login, "function");
  assert.equal(typeof grok.logout, "function");
  const status = await grok.authStatus!({ kind: "available", via: "executable", command: path.join(os.tmpdir(), "raft-oar-test-no-such-grok") }, { timeoutMs: 5_000 });
  assert.equal(status.kind, "unknown");
});

test("OAR 0.100 OpenCode's provider sign-in on a missing opencode fails at the spawn of opencode serve with OAR's own error (the smoke's OpenCode check)", async () => {
  const { loadOarOpencodeProviderAuth } = await import("./oarLoader");
  const started = Date.now();
  await assert.rejects(
    loadOarOpencodeProviderAuth(
      // A version given: no `--version` run, so the facade module itself loads and starts the server.
      { kind: "available", via: "executable", command: path.join(os.tmpdir(), "raft-oar-test-no-such-opencode"), version: "opencode v2.2.7" },
      { timeoutMs: 5_000, idleMs: 0, loopback: "refuse" },
    ),
    (error: unknown) => (error as { name?: string; kind?: string }).name === "OpencodeProviderAuthError" && (error as { kind?: string }).kind === "startup_failed",
  );
  assert.ok(Date.now() - started < 5_000, "a missing executable fails at the spawn, not at the startup deadline");
});

test("OAR 0.151 Pi CLI provider auth loads lazily from @botiverse/oar/runtimes/pi and excludes bundled or < 1.9.0 installations (#proj-runtime:#163)", async () => {
  const { loadOarPiCliProviderAuth } = await import("./oarLoader");
  const bundled = await loadOarPiCliProviderAuth({ kind: "available", via: "bundled" });
  assert.deepEqual(bundled.loginProviders(), [], "bundled/Built-in Pi never exposes CLI-only Google AI Ultra");
  const oldCli = await loadOarPiCliProviderAuth({ kind: "available", via: "executable", command: "/usr/bin/pi", version: "1.8.9" });
  assert.deepEqual(oldCli.loginProviders(), [], "Pi < 1.9.0 never exposes Google AI Ultra");
  const newCli = await loadOarPiCliProviderAuth({ kind: "available", via: "executable", command: "/usr/bin/pi", version: "1.9.0" });
  assert.equal(typeof newCli.login, "function");
  assert.equal(typeof newCli.status, "function");
  assert.equal(typeof newCli.logout, "function");
  if (process.platform === "linux" || process.platform === "darwin") {
    assert.deepEqual(newCli.loginProviders().map((p) => p.providerId), ["google-ai-ultra"]);
  } else {
    assert.deepEqual(newCli.loginProviders(), []);
  }
});

test("the release smoke counts only a failure at the process as the session path reaching it", async () => {
  const { isMissingExecutableFailure } = await import("./oarLoader");
  const enoent = Object.assign(new Error("spawn x ENOENT"), { code: "ENOENT" });
  const acpExited = Object.assign(new Error("ACP process exited"), { name: "AcpError", kind: "process_exited" });
  const acpTimeout = Object.assign(new Error("ACP request initialize timed out"), { name: "AcpError", kind: "timeout" });
  assert.equal(isMissingExecutableFailure(enoent, "linux"), true);
  assert.equal(isMissingExecutableFailure(enoent, "win32"), true);
  // OAR 0.76.2 Qoder: `--version` runs first and wraps the failed spawn in its process failure.
  const versionEnoent = new Error("Failed to run /tmp/x --version: exit code unavailable; signal none; ENOENT: spawn /tmp/x ENOENT", {
    cause: { exitCode: null, signal: null, stderr: "", error: { code: "ENOENT", message: "spawn /tmp/x ENOENT" } },
  });
  assert.equal(isMissingExecutableFailure(versionEnoent, "linux"), true);
  const versionTimeout = new Error("Failed to run /tmp/x --version: exit code unavailable; signal none; timeout after 5000 ms", {
    cause: { exitCode: null, signal: null, stderr: "", timeoutMs: 5000 },
  });
  assert.equal(isMissingExecutableFailure(versionTimeout, "linux"), false);
  // Windows launches ACP runtimes through a shim: the missing executable ends the launched process.
  assert.equal(isMissingExecutableFailure(acpExited, "win32"), true);
  assert.equal(isMissingExecutableFailure(acpExited, "linux"), false);
  assert.equal(isMissingExecutableFailure(acpTimeout, "linux"), false);
  // Windows runs no OAR sessions: only a module missing from the bundle fails the smoke there.
  assert.equal(isMissingExecutableFailure(acpTimeout, "win32"), true);
  assert.equal(isMissingExecutableFailure(new Error("Cannot find module './session.js'"), "win32"), false);
  assert.equal(isMissingExecutableFailure(Object.assign(new Error("x"), { code: "ERR_MODULE_NOT_FOUND" }), "win32"), false);
});

test("the Cursor child smoke reads a status through OAR's subprocess runtime with a custom child, the child entry and a fake SDK (what the SEA runs as __cursor-child)", async () => {
  const { verifyBundledCursorChild } = await import("./oarLoader");
  const entry = fileURLToPath(new URL("./cursorChildEntry.ts", import.meta.url));
  const register = import.meta.resolve("@oxc-node/core/register");
  // The SEA spawns `<exe> __cursor-child <spec>`; here Node runs the same entry module.
  const script = `import(${JSON.stringify(pathToFileURL(entry).href)}).then((m) => m.runCursorChildEntry());`;
  await verifyBundledCursorChild({ command: process.execPath, args: ["--import", register, "-e", script, "__cursor-child"] });
  // A child that never answers over IPC fails the smoke instead of passing it.
  await assert.rejects(
    verifyBundledCursorChild({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 100)", "__cursor-child"] }),
  );
});

test("loadOarCodexRealtime lazily loads experimentalCodexRealtime from @botiverse/oar@0.146.0 (#oar-raft:#97)", async () => {
  const { loadOarCodexRealtime } = await import("./oarLoader");
  const accessor = await loadOarCodexRealtime();
  assert.equal(typeof accessor, "function");
  assert.equal(accessor({} as never), null);
});
