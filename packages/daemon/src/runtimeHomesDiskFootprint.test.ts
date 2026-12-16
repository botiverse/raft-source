import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRaftDiskWalkBudget } from "./raftDiskJanitor";
import {
  type RuntimeHomesContext,
  measureRuntimeHomesDiskFootprint,
  measureRuntimeHomesDiskFootprintForJanitor,
} from "./runtimeHomesDiskFootprint";

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "raft-runtime-homes-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeBytes(filePath: string, bytes: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, Buffer.alloc(bytes));
}

function ctx(home: string, env: Record<string, string> = {}): RuntimeHomesContext {
  return { env: { HOME: home, ...env }, homeDir: home, platform: "linux", cwd: home };
}

/** A user home with Codex and Claude session data, plus files that must not count. */
async function populateHome(home: string): Promise<void> {
  const codex = path.join(home, ".codex");
  await writeBytes(path.join(codex, "sessions", "2026", "12", "01", "rollout-a.jsonl"), 1_000);
  await writeBytes(path.join(codex, "sessions", "2026", "12", "02", "rollout-b.jsonl"), 200);
  await writeBytes(path.join(codex, "archived_sessions", "rollout-c.jsonl"), 30);
  await writeBytes(path.join(codex, "state_5.sqlite"), 4_000);
  await writeBytes(path.join(codex, "state_5.sqlite-wal"), 500);
  await writeBytes(path.join(codex, "state_5.sqlite-shm"), 60);
  // Not counted: other Codex files, a nested SQLite file, a look-alike name.
  await writeBytes(path.join(codex, "auth.json"), 7_777);
  await writeBytes(path.join(codex, "log", "codex-tui.log"), 8_888);
  await writeBytes(path.join(codex, "nested", "other.sqlite"), 9_999);
  await writeBytes(path.join(codex, "notes.sqlite.bak"), 1_111);
  const claude = path.join(home, ".claude");
  await writeBytes(path.join(claude, "projects", "-home-x-repo", "session-1.jsonl"), 300);
  await writeBytes(path.join(claude, "projects", "-home-x-repo", "sub", "session-2.jsonl"), 45);
  // Not counted: the rest of the Claude home.
  await writeBytes(path.join(claude, ".credentials.json"), 2_222);
  await writeBytes(path.join(claude, "todos", "t.json"), 3_333);
}

test("measures Codex sessions + archived, the Codex SQLite trio and Claude projects, nothing else", async () => {
  await withDir(async (home) => {
    await populateHome(home);
    assert.deepEqual(await measureRuntimeHomesDiskFootprint(ctx(home)), {
      runtime_codex_sessions_bytes: 1_230,
      runtime_codex_sqlite_bytes: 4_560,
      runtime_claude_projects_bytes: 345,
      runtime_homes_measure_outcome: "complete",
    });
  });
});

test("missing homes and folders count 0, never an error", async () => {
  await withDir(async (home) => {
    assert.deepEqual(await measureRuntimeHomesDiskFootprint(ctx(home)), {
      runtime_codex_sessions_bytes: 0,
      runtime_codex_sqlite_bytes: 0,
      runtime_claude_projects_bytes: 0,
      runtime_homes_measure_outcome: "complete",
    });
    // Homes present, session folders absent.
    await writeBytes(path.join(home, ".codex", "auth.json"), 10);
    await mkdir(path.join(home, ".claude"), { recursive: true });
    const footprint = await measureRuntimeHomesDiskFootprint(ctx(home));
    assert.equal(footprint.runtime_codex_sessions_bytes, 0);
    assert.equal(footprint.runtime_claude_projects_bytes, 0);
    assert.equal(footprint.runtime_homes_measure_outcome, "complete");
  });
});

test("CODEX_HOME and CLAUDE_CONFIG_DIR in the daemon's env are honoured (relative to cwd)", async () => {
  await withDir(async (root) => {
    const home = path.join(root, "home");
    await populateHome(home);
    await writeBytes(path.join(root, "alt-codex", "sessions", "rollout.jsonl"), 11);
    await writeBytes(path.join(root, "alt-codex", "logs_1.sqlite"), 22);
    await writeBytes(path.join(root, "alt-claude", "projects", "p", "s.jsonl"), 33);
    const footprint = await measureRuntimeHomesDiskFootprint({
      ...ctx(home, { CODEX_HOME: path.join(root, "alt-codex"), CLAUDE_CONFIG_DIR: "alt-claude" }),
      cwd: root,
    });
    assert.deepEqual(footprint, {
      runtime_codex_sessions_bytes: 11,
      runtime_codex_sqlite_bytes: 22,
      runtime_claude_projects_bytes: 33,
      runtime_homes_measure_outcome: "complete",
    });
  });
});

test("symlinks are never followed", async () => {
  await withDir(async (root) => {
    const home = path.join(root, "home");
    await writeBytes(path.join(root, "outside", "big.jsonl"), 50_000);
    await writeBytes(path.join(root, "outside.sqlite"), 60_000);
    await mkdir(path.join(home, ".codex", "sessions"), { recursive: true });
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await symlink(path.join(root, "outside"), path.join(home, ".codex", "sessions", "linked"));
    await symlink(path.join(root, "outside"), path.join(home, ".codex", "archived_sessions"));
    await symlink(path.join(root, "outside.sqlite"), path.join(home, ".codex", "state_5.sqlite"));
    await symlink(path.join(root, "outside"), path.join(home, ".claude", "projects"));
    const footprint = await measureRuntimeHomesDiskFootprint(ctx(home));
    assert.equal(footprint.runtime_codex_sessions_bytes, 0);
    assert.equal(footprint.runtime_codex_sqlite_bytes, 0);
    assert.equal(footprint.runtime_claude_projects_bytes, 0);
  });
});

test("a bounded walk surfaces its outcome instead of reading as a small complete number", async () => {
  await withDir(async (home) => {
    await populateHome(home);
    const truncated = await measureRuntimeHomesDiskFootprint(ctx(home), createRaftDiskWalkBudget({ maxEntries: 2 }));
    assert.equal(truncated.runtime_homes_measure_outcome, "truncated");
    const timedOut = await measureRuntimeHomesDiskFootprint(ctx(home), createRaftDiskWalkBudget({ deadlineMs: 0 }));
    assert.equal(timedOut.runtime_homes_measure_outcome, "timeout");
  });
});

test("the SQLite files count against the walk budget", async () => {
  await withDir(async (home) => {
    await writeBytes(path.join(home, ".codex", "state_5.sqlite"), 1);
    await writeBytes(path.join(home, ".codex", "state_5.sqlite-wal"), 1);
    await writeBytes(path.join(home, ".codex", "state_5.sqlite-shm"), 1);
    await writeBytes(path.join(home, ".codex", "sessions", "rollout.jsonl"), 1);
    // Three entries: the SQLite trio spends them, so the sessions walk is cut off.
    const footprint = await measureRuntimeHomesDiskFootprint(ctx(home), createRaftDiskWalkBudget({ maxEntries: 3 }));
    assert.equal(footprint.runtime_homes_measure_outcome, "truncated");
  });
});

test("a home that is itself a symlink is measured where it points (what the runtime writes to)", async () => {
  await withDir(async (root) => {
    const home = path.join(root, "home");
    await writeBytes(path.join(root, "data-codex", "sessions", "rollout.jsonl"), 70);
    await writeBytes(path.join(root, "data-codex", "state_5.sqlite"), 80);
    await writeBytes(path.join(root, "data-claude", "projects", "p", "s.jsonl"), 90);
    await mkdir(home, { recursive: true });
    await symlink(path.join(root, "data-codex"), path.join(home, ".codex"));
    await symlink(path.join(root, "data-claude"), path.join(home, ".claude"));
    assert.deepEqual(await measureRuntimeHomesDiskFootprint(ctx(home)), {
      runtime_codex_sessions_bytes: 70,
      runtime_codex_sqlite_bytes: 80,
      runtime_claude_projects_bytes: 90,
      runtime_homes_measure_outcome: "complete",
    });
  });
});

test("the janitor form reports a failure as its outcome only and never throws", async () => {
  const result = await measureRuntimeHomesDiskFootprintForJanitor(() => {
    throw new Error("ENOENT: no such file or directory, uv_os_homedir /secret/path");
  });
  assert.deepEqual(result, { runtime_homes_measure_outcome: "failed" });
  await withDir(async (home) => {
    await populateHome(home);
    const ok = await measureRuntimeHomesDiskFootprintForJanitor(() => ctx(home));
    assert.equal(ok.runtime_homes_measure_outcome, "complete");
  });
});

test("the janitor form cuts off a walk whose filesystem call never returns", async () => {
  await withDir(async (home) => {
    const result = await measureRuntimeHomesDiskFootprintForJanitor(() => ctx(home), {
      hardTimeoutMs: 20,
      measure: () => new Promise(() => {}),
    });
    assert.deepEqual(result, { runtime_homes_measure_outcome: "timeout" });
  });
});
