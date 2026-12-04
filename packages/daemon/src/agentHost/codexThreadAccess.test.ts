// Task #113: the Codex thread resume guard (codexThreadAccess.ts).
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentConfig } from "@botiverse/raft-shared";
import { agentStateDir } from "../agentStateFiles";
import {
  CODEX_CONFIG_ABSENT_HASH,
  CODEX_THREAD_ACCESS_MAX_THREADS,
  CodexThreadAccessStore,
  codexInheritConfigHash,
  codexResumeDecision,
  codexThreadRecord,
  type CodexThreadAccessRead,
  type CodexThreadAccessRecord,
  type CodexThreadAccessStoreLike,
} from "./codexThreadAccess";

function memory(read: CodexThreadAccessRead, writable = true): CodexThreadAccessStoreLike & { writes: CodexThreadAccessRecord[] } {
  const writes: CodexThreadAccessRecord[] = [];
  return { writes, read: () => read, write: (_agentId, record) => { if (!writable) return false; writes.push(record); return true; } };
}
const rec = (record: CodexThreadAccessRecord): CodexThreadAccessRead => ({ kind: "record", record });

test("All Access resumes an unknown thread as today (no record, another thread's, unreadable), and not a thread created in Auto or Inherit", () => {
  for (const read of [{ kind: "none" }, { kind: "unreadable" }, rec({ threadId: "other", mode: "auto" })] as CodexThreadAccessRead[]) {
    assert.deepEqual(codexResumeDecision("a", "t1", { mode: "full" }, memory(read)), { resume: true }, JSON.stringify(read));
  }
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "full" }, memory(rec({ threadId: "t1", mode: "full" }))), { resume: true });
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "full" }, memory(rec({ threadId: "t1", mode: "auto" }))), { resume: false, reason: "mode_changed" });
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "full" }, memory(rec({ threadId: "t1", mode: "inherit", configHash: "h" }))), { resume: false, reason: "mode_changed" });
});

test("Auto fails closed: resumes only a thread the record proves was created in Auto, and only when the record can be rewritten", () => {
  // An All Access thread (recorded, or unknown as every thread before this) is never resumed in Auto.
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "auto" }, memory(rec({ threadId: "t1", mode: "full" }))), { resume: false, reason: "mode_changed" });
  for (const read of [{ kind: "none" }, { kind: "unreadable" }, rec({ threadId: "other", mode: "auto" })] as CodexThreadAccessRead[]) {
    assert.deepEqual(codexResumeDecision("a", "t1", { mode: "auto" }, memory(read)), { resume: false, reason: "mode_unproven" }, JSON.stringify(read));
  }
  const proven = memory(rec({ threadId: "t1", mode: "auto" }));
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "auto" }, proven), { resume: true });
  assert.deepEqual(proven.writes, [{ threadId: "t1", mode: "auto" }]);
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "auto" }, memory(rec({ threadId: "t1", mode: "auto" }), false)), { resume: false, reason: "record_unwritable" });
});

test("Inherit fails closed: same mode and the same config.toml hash, a readable config, a writable record", () => {
  const recorded = rec({ threadId: "t1", mode: "inherit", configHash: "h1" });
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "inherit", configHash: "h1" }, memory(recorded)), { resume: true });
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "inherit", configHash: "h2" }, memory(recorded)), { resume: false, reason: "config_changed" });
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "inherit", configHash: null }, memory(recorded)), { resume: false, reason: "config_changed" });
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "inherit", configHash: "h1" }, memory(rec({ threadId: "t1", mode: "inherit" }))), { resume: false, reason: "config_changed" });
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "inherit", configHash: "h1" }, memory(rec({ threadId: "t1", mode: "auto" }))), { resume: false, reason: "mode_changed" });
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "inherit", configHash: "h1" }, memory({ kind: "unreadable" })), { resume: false, reason: "mode_unproven" });
  assert.deepEqual(codexResumeDecision("a", "t1", { mode: "inherit", configHash: "h1" }, memory(recorded, false)), { resume: false, reason: "record_unwritable" });
  // What gets recorded: an Inherit thread with an unreadable config records nothing provable.
  assert.deepEqual(codexThreadRecord("t2", { mode: "inherit", configHash: "h1" }), { threadId: "t2", mode: "inherit", configHash: "h1" });
  assert.equal(codexThreadRecord("t2", { mode: "inherit", configHash: null }), null);
  assert.deepEqual(codexThreadRecord("t2", { mode: "full" }), { threadId: "t2", mode: "full" });
});

test("the store: missing is none; a record round-trips; garbage, a wrong shape or a link is unreadable", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-thread-access-"));
  try {
    const store = new CodexThreadAccessStore(dir);
    assert.deepEqual(store.read("agent-1", "t1"), { kind: "none" });
    assert.equal(store.write("agent-1", { threadId: "t1", mode: "auto" }), true);
    assert.deepEqual(store.read("agent-1", "t1"), { kind: "record", record: { threadId: "t1", mode: "auto" } });
    // It keeps the agent's last threads, All Access ones too: a recycled session's
    // fallback to the thread before still finds that thread's mode.
    assert.equal(store.write("agent-1", { threadId: "t2", mode: "full" }), true);
    assert.deepEqual(store.read("agent-1", "t1"), { kind: "record", record: { threadId: "t1", mode: "auto" } });
    assert.deepEqual(store.read("agent-1", "t2"), { kind: "record", record: { threadId: "t2", mode: "full" } });
    assert.deepEqual(codexResumeDecision("agent-1", "t1", { mode: "full" }, store), { resume: false, reason: "mode_changed" });
    assert.deepEqual(codexResumeDecision("agent-1", "t2", { mode: "auto" }, store), { resume: false, reason: "mode_changed" });
    for (let i = 3; i < 3 + CODEX_THREAD_ACCESS_MAX_THREADS; i += 1) store.write("agent-1", { threadId: `t${i}`, mode: "auto" });
    assert.deepEqual(store.read("agent-1", "t1"), { kind: "none" }, "the oldest falls out: unknown again");
    const file = path.join(agentStateDir(dir, "agent-1"), "codex-thread-access.json");
    for (const text of ["{not json", JSON.stringify({ threads: [{ threadId: "t1", mode: "danger" }] }), JSON.stringify({ threadId: "t1", mode: "auto" }), JSON.stringify({ threads: [{ mode: "auto" }] })]) {
      writeFileSync(file, text);
      assert.deepEqual(store.read("agent-1", "t1"), { kind: "unreadable" }, text);
    }
    rmSync(file);
    writeFileSync(path.join(dir, "elsewhere.json"), JSON.stringify({ threads: [{ threadId: "t1", mode: "auto" }] }));
    symlinkSync(path.join(dir, "elsewhere.json"), file);
    assert.deepEqual(store.read("agent-1", "t1"), { kind: "unreadable" }, "a link is never followed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Inherit's config hash: the agent's own CODEX_HOME (relative to the workspace), else ~/.codex; missing is the absent marker; unreadable is null", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-config-hash-"));
  try {
    const home = path.join(dir, "home");
    const workspace = path.join(dir, "ws");
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    mkdirSync(path.join(workspace, "my-codex"), { recursive: true });
    const config = (envVars: Record<string, string> | null) => ({
      name: "c", displayName: null, description: null, model: "gpt-5.5", runtime: "codex", reasoningEffort: null, envVars,
      sessionId: null, serverUrl: "http://x", authToken: "",
    }) as AgentConfig;
    const opts = { homeDir: home, baseEnv: {}, systemDir: path.join(dir, "etc-codex") };
    assert.equal(codexInheritConfigHash(config(null), workspace, opts), CODEX_CONFIG_ABSENT_HASH);
    writeFileSync(path.join(home, ".codex", "config.toml"), "sandbox_mode = \"read-only\"\n");
    const ownerHash = codexInheritConfigHash(config(null), workspace, opts);
    assert.match(ownerHash!, /^[0-9a-f]{64}$/);
    writeFileSync(path.join(home, ".codex", "config.toml"), "sandbox_mode = \"danger-full-access\"\n");
    assert.notEqual(codexInheritConfigHash(config(null), workspace, opts), ownerHash, "changed bytes, changed hash");
    // The agent's own CODEX_HOME, relative to its workspace as codexHome.ts resolves it.
    assert.equal(codexInheritConfigHash(config({ CODEX_HOME: "my-codex" }), workspace, opts), CODEX_CONFIG_ABSENT_HASH);
    writeFileSync(path.join(workspace, "my-codex", "config.toml"), "x = 1\n");
    assert.notEqual(codexInheritConfigHash(config({ CODEX_HOME: "my-codex" }), workspace, opts), CODEX_CONFIG_ABSENT_HASH);
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    assert.equal(codexInheritConfigHash(config(null), workspace, { ...opts, readFile: () => { throw denied; } }), null);

    // Every other file Codex layers sandbox and approval rules from changes it too:
    // the system folder, requirements and managed config, exec-policy rules, and
    // a project .codex folder in the workspace or any folder above it.
    const seen = new Set([codexInheritConfigHash(config(null), workspace, opts)]);
    const change = (file: string, text: string) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      const next = codexInheritConfigHash(config(null), workspace, opts);
      assert.match(next!, /^[0-9a-f]{64}$/, file);
      assert.ok(!seen.has(next), `${file} changes the hash`);
      seen.add(next);
    };
    change(path.join(dir, "etc-codex", "config.toml"), "approval_policy = \"on-request\"\n");
    change(path.join(dir, "etc-codex", "requirements.toml"), "allowed_sandbox_modes = [\"read-only\"]\n");
    change(path.join(home, ".codex", "managed_config.toml"), "sandbox_mode = \"read-only\"\n");
    change(path.join(home, ".codex", "rules", "default.rules"), "prefix_rule(pattern=[\"git\"], decision=\"allow\")\n");
    change(path.join(workspace, ".codex", "config.toml"), "sandbox_mode = \"workspace-write\"\n");
    change(path.join(dir, ".codex", "config.toml"), "sandbox_mode = \"workspace-write\"\n");
    // Other files in a rules folder don't count; an unreadable rules folder is unprovable.
    writeFileSync(path.join(home, ".codex", "rules", "notes.txt"), "x");
    assert.ok(seen.has(codexInheritConfigHash(config(null), workspace, opts)));
    assert.equal(codexInheritConfigHash(config(null), workspace, { ...opts, readDir: () => { throw denied; } }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
