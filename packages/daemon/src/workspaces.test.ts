import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { initializeLaunchWorkspace, WorkspaceOwnedByOtherServerError } from "./agentLaunchWorkspace";
import type { AgentConfig } from "@botiverse/raft-shared";
import {
  deleteWorkspaceDirectory,
  readWorkspaceOwnerServerId,
  resolveWorkspaceDirectoryPath,
  scanWorkspaceDirectories,
  WORKSPACE_OWNER_MARKER_FILE,
  WorkspaceScanCache,
  createFsCallLimiter,
  type FsCallLimiter,
  type WorkspaceDeleteGuard,
  workspaceDeleteRefusal,
  workspaceDisplayPath,
  workspaceResetRefusal,
  writeWorkspaceOwnerMarker,
} from "./workspaces";

const AGENT_ID = "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b";
const OTHER_AGENT_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const SERVER_ID = "server-a";
const idleGuard: WorkspaceDeleteGuard = { serverId: SERVER_ID, isAgentRunning: () => false };

test("scanWorkspaceDirectories summarizes workspace directories recursively", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-"));
  try {
    const firstDir = path.join(root, "agent-one");
    const secondDir = path.join(root, "agent-two");
    await mkdir(firstDir);
    await mkdir(secondDir);
    await writeFile(path.join(firstDir, "notes.md"), "hello");
    await writeFile(path.join(firstDir, "config.json"), "{\"ok\":true}");
    await mkdir(path.join(firstDir, "nested"));
    await writeFile(path.join(firstDir, "nested", "child.txt"), "nested");
    await writeFile(path.join(secondDir, "README.txt"), "x");

    const directories = await scanWorkspaceDirectories(root);
    const first = directories.find((entry) => entry.directoryName === "agent-one");
    const second = directories.find((entry) => entry.directoryName === "agent-two");

    assert.ok(first);
    assert.equal(first.fileCount, 3);
    assert.equal(
      first.totalSizeBytes,
      Buffer.byteLength("hello") + Buffer.byteLength("{\"ok\":true}") + Buffer.byteLength("nested"),
    );
    assert.notEqual(first.lastModified, new Date(0).toISOString());

    assert.ok(second);
    assert.equal(second.fileCount, 1);
    assert.equal(second.totalSizeBytes, 1);
    assert.equal(second.displayPath, workspaceDisplayPath(secondDir));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveWorkspaceDirectoryPath rejects path traversal", () => {
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", "agent-1"), path.join("/tmp/daemon", "agent-1"));
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", "../agent-1"), null);
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", "nested/agent-1"), null);
});

test("deleteWorkspaceDirectory removes only valid workspace directories", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-delete-"));
  try {
    const targetDir = path.join(root, AGENT_ID);
    await mkdir(targetDir);
    await writeFile(path.join(targetDir, "notes.md"), "delete-me");

    assert.equal(await deleteWorkspaceDirectory(root, AGENT_ID, idleGuard), true);
    assert.deepEqual(await scanWorkspaceDirectories(root), []);
    assert.equal(await deleteWorkspaceDirectory(root, "../outside", idleGuard), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("deleteWorkspaceDirectory removes a workspace holding read-only directories", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-delete-ro-"));
  try {
    const modDir = path.join(root, AGENT_ID, "go", "pkg", "mod", "example.com@v1.0.0");
    await mkdir(modDir, { recursive: true });
    await writeFile(path.join(modDir, "a.go"), "package a\n");
    await chmod(path.join(modDir, "a.go"), 0o444);
    for (let dir = modDir; dir !== path.join(root, AGENT_ID); dir = path.dirname(dir)) await chmod(dir, 0o555);

    assert.equal(await deleteWorkspaceDirectory(root, AGENT_ID, idleGuard), true);
    assert.equal(existsSync(path.join(root, AGENT_ID)), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The blocklist that used to guard this rejected "/", "\\" and ".." -- every traversal
// string and nothing else. "." and "" are neither traversal nor a child: path.join
// collapses both to dataDir itself, so a request naming ONE workspace deleted the root
// holding EVERY agent workspace on the machine, and returned the same success as an
// ordinary delete.
//
// These cases are why the guard is now a containment assertion rather than a longer
// blocklist. A blocklist can only reject the inputs its author thought of, and here the
// failure mode is silent, total and irreversible.
test("resolveWorkspaceDirectoryPath rejects names that resolve to the root itself", () => {
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", "."), null);
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", ""), null);
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", "./"), null);
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", "agent-1/.."), null);
  // Must not over-reject: these are still ordinary children.
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", "agent-1"), path.join("/tmp/daemon", "agent-1"));
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", ".hidden-agent"), path.join("/tmp/daemon", ".hidden-agent"));
  // Deliberate, and the one behaviour the containment guard widens: the old blocklist
  // rejected this purely because it contains "/". It names the same directory as
  // "agent-1" and resolves one level below the root, so it is accepted now. Pinned here
  // so the change is a decision on the record rather than a side effect.
  assert.equal(resolveWorkspaceDirectoryPath("/tmp/daemon", "agent-1/"), path.join("/tmp/daemon", "agent-1"));
});

test("deleteWorkspaceDirectory leaves the root intact when asked to delete '.'", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-root-"));
  try {
    const targetDir = path.join(root, "agent-keep");
    await mkdir(targetDir);
    await writeFile(path.join(targetDir, "notes.md"), "must survive");

    assert.equal(await deleteWorkspaceDirectory(root, ".", idleGuard), false);
    assert.equal(await deleteWorkspaceDirectory(root, "", idleGuard), false);

    // The assertion with teeth. `false` alone is not the property that matters --
    // what matters is that the root and its contents are still there afterwards.
    assert.deepEqual(
      (await scanWorkspaceDirectories(root)).map((d) => d.directoryName),
      ["agent-keep"],
      "deleting '.' must not remove every workspace on the machine",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace display paths are ~-relative under the user's home, absolute elsewhere", () => {
  assert.equal(workspaceDisplayPath("/home/alice/.raft/agents/a1", "/home/alice"), "~/.raft/agents/a1/");
  assert.equal(workspaceDisplayPath("/home/alice/.slock/agents/a1", "/home/alice"), "~/.slock/agents/a1/");
  assert.equal(workspaceDisplayPath("/srv/raft/agents/a1", "/home/alice"), "/srv/raft/agents/a1/");
  // A sibling that merely shares the prefix is not under the home.
  assert.equal(workspaceDisplayPath("/home/alice2/agents/a1", "/home/alice"), "/home/alice2/agents/a1/");
});

// The agents dir is shared by every server's daemon on a Computer. A delete
// from a wrong or older server must not take a workspace that is not an
// agent's, one an agent runs in here, or one another server's agent owns.
async function withWorkspaces(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-guard-"));
  try {
    for (const name of [AGENT_ID, OTHER_AGENT_ID, "projects"]) {
      await mkdir(path.join(root, name));
      await writeFile(path.join(root, name, "notes.md"), "keep");
    }
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("workspace delete refuses a name that is not an agent id", async () => {
  await withWorkspaces(async (root) => {
    assert.equal(workspaceDeleteRefusal(root, "projects", idleGuard), "not_agent_id");
    assert.equal(workspaceDeleteRefusal(root, "../x", idleGuard), "not_agent_id");
    assert.equal(workspaceDeleteRefusal(root, `${AGENT_ID}/`, idleGuard), "not_agent_id");
    assert.equal(await deleteWorkspaceDirectory(root, "projects", idleGuard), false);
    assert.equal(existsSync(path.join(root, "projects", "notes.md")), true);
  });
});

test("workspace delete refuses the workspace of an agent running here, in any letter case", async () => {
  await withWorkspaces(async (root) => {
    const guard: WorkspaceDeleteGuard = { serverId: SERVER_ID, isAgentRunning: (agentId) => agentId === AGENT_ID };
    assert.equal(workspaceDeleteRefusal(root, AGENT_ID, guard), "agent_running");
    assert.equal(workspaceDeleteRefusal(root, AGENT_ID.toUpperCase(), guard), "agent_running");
    assert.equal(await deleteWorkspaceDirectory(root, AGENT_ID, guard), false);
    assert.equal(existsSync(path.join(root, AGENT_ID, "notes.md")), true);
    // Another agent's workspace is not held by it.
    assert.equal(await deleteWorkspaceDirectory(root, OTHER_AGENT_ID, guard), true);
  });
});

test("workspace delete refuses a workspace whose owner marker names another server", async () => {
  await withWorkspaces(async (root) => {
    writeWorkspaceOwnerMarker(root, AGENT_ID, "server-b");
    assert.equal(workspaceDeleteRefusal(root, AGENT_ID, idleGuard), "owner_server_mismatch");
    assert.equal(workspaceDeleteRefusal(root, AGENT_ID, { ...idleGuard, serverId: null }), "owner_server_unknown");
    assert.equal(await deleteWorkspaceDirectory(root, AGENT_ID, idleGuard), false);
    assert.equal(existsSync(path.join(root, AGENT_ID, "notes.md")), true);
  });
});

test("workspace delete allows an idle agent workspace without an owner marker, or with an unparsable one", async () => {
  await withWorkspaces(async (root) => {
    assert.equal(readWorkspaceOwnerServerId(root, AGENT_ID), null);
    assert.equal(await deleteWorkspaceDirectory(root, AGENT_ID, { serverId: null, isAgentRunning: () => false }), true);
    assert.equal(existsSync(path.join(root, AGENT_ID)), false);

    await mkdir(path.join(root, ".agent-state", OTHER_AGENT_ID), { recursive: true });
    await writeFile(path.join(root, ".agent-state", OTHER_AGENT_ID, WORKSPACE_OWNER_MARKER_FILE), "{not json");
    assert.equal(await deleteWorkspaceDirectory(root, OTHER_AGENT_ID, idleGuard), true);
  });
});

test("workspace delete allows an idle agent workspace whose owner marker names this server", async () => {
  await withWorkspaces(async (root) => {
    writeWorkspaceOwnerMarker(root, AGENT_ID, SERVER_ID);
    assert.equal(readWorkspaceOwnerServerId(root, AGENT_ID), SERVER_ID);
    assert.equal(await deleteWorkspaceDirectory(root, AGENT_ID, idleGuard), true);
    assert.equal(existsSync(path.join(root, AGENT_ID)), false);
  });
});

test("preparing an agent's launch workspace records this daemon's server as its owner, never the config's", async () => {
  await withWorkspaces(async (root) => {
    const config = {
      name: "agent",
      description: "test agent",
      runtime: "claude",
      // What the Server sends names another server: the daemon's own login decides.
      runtimeContext: { serverId: "server-b" },
    } as unknown as AgentConfig;
    await initializeLaunchWorkspace(path.join(root, AGENT_ID), AGENT_ID, config, SERVER_ID);
    // Beside the workspace, in the daemon's per-agent state; never inside the workspace.
    assert.equal(existsSync(path.join(root, ".agent-state", AGENT_ID, WORKSPACE_OWNER_MARKER_FILE)), true);
    assert.equal(readWorkspaceOwnerServerId(root, AGENT_ID), SERVER_ID);
    assert.equal(workspaceDeleteRefusal(root, AGENT_ID, { ...idleGuard, serverId: "server-b" }), "owner_server_mismatch");
    // Its own next launch is fine.
    await initializeLaunchWorkspace(path.join(root, AGENT_ID), AGENT_ID, config, SERVER_ID);
    assert.equal(readWorkspaceOwnerServerId(root, AGENT_ID), SERVER_ID);
  });
});

test("another server's daemon cannot launch an agent in a workspace this server owns (#proj-raft-computer:#130)", async () => {
  await withWorkspaces(async (root) => {
    const config = { name: "agent", description: "test agent", runtime: "claude" } as unknown as AgentConfig;
    writeWorkspaceOwnerMarker(root, AGENT_ID, SERVER_ID);
    await writeFile(path.join(root, AGENT_ID, "MEMORY.md"), "secret notes");
    await assert.rejects(
      initializeLaunchWorkspace(path.join(root, AGENT_ID), AGENT_ID, config, "server-b"),
      (err: unknown) => err instanceof WorkspaceOwnedByOtherServerError && err.code === "workspace_owned_by_other_server",
    );
    // Nor a daemon that does not know its server.
    await assert.rejects(initializeLaunchWorkspace(path.join(root, AGENT_ID), AGENT_ID, config, null), WorkspaceOwnedByOtherServerError);
    // The marker and the workspace are untouched.
    assert.equal(readWorkspaceOwnerServerId(root, AGENT_ID), SERVER_ID);
    assert.equal(existsSync(path.join(root, AGENT_ID, "MEMORY.md")), true);
  });
});

test("a workspace without an owner marker is claimed by the first launch that knows its server", async () => {
  await withWorkspaces(async (root) => {
    const config = { name: "agent", description: "test agent", runtime: "claude" } as unknown as AgentConfig;
    await initializeLaunchWorkspace(path.join(root, AGENT_ID), AGENT_ID, config, null);
    assert.equal(readWorkspaceOwnerServerId(root, AGENT_ID), null);
    await initializeLaunchWorkspace(path.join(root, AGENT_ID), AGENT_ID, config, SERVER_ID);
    assert.equal(readWorkspaceOwnerServerId(root, AGENT_ID), SERVER_ID);
  });
});

test("workspace reset refuses what a delete refuses, except an agent running here (#proj-raft-computer:#130)", async () => {
  await withWorkspaces(async (root) => {
    assert.equal(workspaceResetRefusal(root, "projects", SERVER_ID), "not_agent_id");
    assert.equal(workspaceResetRefusal(root, "../x", SERVER_ID), "not_agent_id");
    writeWorkspaceOwnerMarker(root, AGENT_ID, "server-b");
    assert.equal(workspaceResetRefusal(root, AGENT_ID, SERVER_ID), "owner_server_mismatch");
    assert.equal(workspaceResetRefusal(root, AGENT_ID, null), "owner_server_unknown");
    // Its own server's, or one without a marker: allowed.
    writeWorkspaceOwnerMarker(root, OTHER_AGENT_ID, SERVER_ID);
    assert.equal(workspaceResetRefusal(root, OTHER_AGENT_ID, SERVER_ID), null);
    assert.equal(workspaceResetRefusal(root, "0f1e2d3c-4b5a-4968-8776-655443322110", SERVER_ID), null);
  });
});

// #triage:#592: the scan is bounded, cached and this server's only.
test("scanWorkspaceDirectories stops a workspace at its file cap and marks it partial", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-cap-"));
  try {
    await mkdir(path.join(root, "big", "nested"), { recursive: true });
    for (let i = 0; i < 6; i++) await writeFile(path.join(root, "big", `f${i}.txt`), "x");
    for (let i = 0; i < 6; i++) await writeFile(path.join(root, "big", "nested", `g${i}.txt`), "y");
    await mkdir(path.join(root, "small"));
    await writeFile(path.join(root, "small", "a.txt"), "z");

    const directories = await scanWorkspaceDirectories(root, { limits: { maxFilesPerWorkspace: 5, maxConcurrentFsCalls: 2 } });
    const big = directories.find((d) => d.directoryName === "big");
    const small = directories.find((d) => d.directoryName === "small");
    assert.equal(big?.fileCount, 5);
    assert.equal(big?.totalSizeBytes, 5);
    assert.equal(big?.partial, true);
    assert.equal(small?.fileCount, 1);
    assert.equal(small?.partial, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scanWorkspaceDirectories answers by its time budget with what it counted, partial", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-budget-"));
  try {
    await mkdir(path.join(root, "a"));
    for (let i = 0; i < 500; i++) await writeFile(path.join(root, "a", `f${i}.txt`), "x");
    // The budget must run out mid-walk, not before the agents dir is listed: a
    // 0 ms budget raced the listing itself and sometimes answered with nothing.
    // So the first file system calls run and every later one hangs.
    let calls = 0;
    const slowAfterTen = (<T,>(fn: () => Promise<T>): Promise<T> => (++calls <= 10 ? fn() : new Promise<T>(() => {}))) as FsCallLimiter;
    const directories = await scanWorkspaceDirectories(root, { limiter: slowAfterTen, limits: { budgetMs: 200 } });
    assert.deepEqual(directories.map((d) => [d.directoryName, d.partial]), [["a", true]]);
    assert.ok(directories[0]!.fileCount < 500);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scanWorkspaceDirectories answers by its budget even when its file system calls never return", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-stuck-"));
  try {
    await mkdir(path.join(root, "a"));
    // Every call through this limiter hangs: the scan must still answer.
    const stuck = (() => new Promise(() => {})) as unknown as FsCallLimiter;
    const started = Date.now();
    const directories = await scanWorkspaceDirectories(root, { limiter: stuck, limits: { budgetMs: 50 } });
    assert.ok(Date.now() - started < 2_000);
    assert.deepEqual(directories.map((d) => [d.directoryName, d.partial, d.fileCount]), [["a", true, 0]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the scan's file system call limiter never runs more than its cap at once, and runs them all", async () => {
  const limit = createFsCallLimiter(4);
  let active = 0;
  let peak = 0;
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => limit(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    if (i === 7) throw new Error("boom");
    return i;
  }).catch(() => -1)));
  assert.equal(peak, 4);
  assert.equal(results.filter((r) => r >= 0).length, 39);
  // A failed call frees its slot too.
  assert.equal(await limit(async () => "after"), "after");
});

test("scanWorkspaceDirectories skips another server's agents by their owner marker", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-owner-"));
  try {
    const legacy = "5b1e2c3d-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    for (const id of [AGENT_ID, OTHER_AGENT_ID, legacy]) {
      await mkdir(path.join(root, id));
      await writeFile(path.join(root, id, "f.txt"), "x");
    }
    writeWorkspaceOwnerMarker(root, AGENT_ID, SERVER_ID);
    writeWorkspaceOwnerMarker(root, OTHER_AGENT_ID, "server-b");

    const names = async (serverId: string | null) =>
      (await scanWorkspaceDirectories(root, { serverId })).map((d) => d.directoryName).sort();
    // Unmarked (made before markers) stays: the server keeps only its own agents' anyway.
    assert.deepEqual(await names(SERVER_ID), [AGENT_ID, legacy].sort());
    assert.deepEqual(await names("server-b"), [OTHER_AGENT_ID, legacy].sort());
    assert.deepEqual(await names(null), [AGENT_ID, OTHER_AGENT_ID, legacy].sort());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("WorkspaceScanCache shares one running scan, reuses its answer for the TTL, and refresh or invalidate rescans", async () => {
  let now = 0;
  const calls: Array<string | null | undefined> = [];
  let release!: () => void;
  const scan = vi.fn(async (_dir: string, options?: { serverId?: string | null }) => {
    calls.push(options?.serverId);
    await new Promise<void>((resolve) => { release = resolve; });
    return [{ directoryName: `d${calls.length}`, totalSizeBytes: 0, lastModified: new Date(0).toISOString(), fileCount: 0 }];
  });
  const cache = new WorkspaceScanCache("/data", scan, () => now, 1_000);

  const first = cache.get(SERVER_ID);
  const joined = cache.get(SERVER_ID, { refresh: true });
  assert.equal(scan.mock.calls.length, 1);
  release();
  assert.equal(await first, await joined);
  assert.deepEqual(calls, [SERVER_ID]);

  now = 999;
  assert.equal((await cache.get(SERVER_ID))[0]!.directoryName, "d1");
  assert.equal(scan.mock.calls.length, 1);

  const refreshed = cache.get(SERVER_ID, { refresh: true });
  release();
  assert.equal((await refreshed)[0]!.directoryName, "d2");

  now = 2_100;
  const expired = cache.get(SERVER_ID);
  release();
  assert.equal((await expired)[0]!.directoryName, "d3");

  cache.invalidate();
  const afterDelete = cache.get(SERVER_ID);
  release();
  assert.equal((await afterDelete)[0]!.directoryName, "d4");

  // Another server's request is its own scan.
  const other = cache.get("server-b");
  release();
  await other;
  assert.deepEqual(calls.at(-1), "server-b");
});

test("scanWorkspaceDirectories with agentIds walks and reports only those agents' workspaces (#wg-agent-migration:#41)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-"));
  try {
    await mkdir(path.join(root, AGENT_ID));
    await writeFile(path.join(root, AGENT_ID, "MEMORY.md"), "memo");
    await mkdir(path.join(root, OTHER_AGENT_ID, "big"), { recursive: true });
    for (let i = 0; i < 50; i += 1) await writeFile(path.join(root, OTHER_AGENT_ID, "big", `f${i}`), "x");
    let fsCalls = 0;
    const base = createFsCallLimiter(4);
    const counting: FsCallLimiter = (fn) => { fsCalls += 1; return base(fn); };

    const scoped = await scanWorkspaceDirectories(root, { agentIds: [AGENT_ID.toUpperCase(), "not-here"], limiter: counting });
    assert.deepEqual(scoped.map((dir) => [dir.directoryName, dir.totalSizeBytes, dir.fileCount]), [[AGENT_ID, 4, 1]]);
    // The root's stat, its listing and MEMORY.md's stat (the Worker inbox lstat too): never the other workspace's 50 files.
    assert.ok(fsCalls <= 4, `scoped scan made ${fsCalls} file system calls`);

    const all = await scanWorkspaceDirectories(root);
    assert.deepEqual(all.map((dir) => dir.directoryName).sort(), [AGENT_ID, OTHER_AGENT_ID].sort());
    assert.deepEqual(await scanWorkspaceDirectories(root, { agentIds: [] }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("WorkspaceScanCache answers agentIds from a fresh full scan, else scans only them, never joining a running full scan", async () => {
  let now = 0;
  const releases: Array<() => void> = [];
  const asked: Array<readonly string[] | undefined> = [];
  const dir = (name: string) => ({ directoryName: name, totalSizeBytes: 1, lastModified: new Date(0).toISOString(), fileCount: 1 });
  const scan = vi.fn(async (_dir: string, options?: { agentIds?: readonly string[] }) => {
    asked.push(options?.agentIds);
    await new Promise<void>((resolve) => { releases.push(resolve); });
    return options?.agentIds ? options.agentIds.map(dir) : [dir(AGENT_ID), dir(OTHER_AGENT_ID)];
  });
  const cache = new WorkspaceScanCache("/data", scan, () => now, 1_000);

  // A full scan is running: a scoped request does not wait on it.
  const full = cache.get(SERVER_ID);
  const scoped = cache.get(SERVER_ID, { agentIds: [AGENT_ID.toUpperCase()] });
  const joined = cache.get(SERVER_ID, { agentIds: [AGENT_ID] });
  assert.equal(scan.mock.calls.length, 2);
  assert.deepEqual(asked, [undefined, [AGENT_ID]]);
  releases[1]!();
  assert.deepEqual((await scoped).map((d) => d.directoryName), [AGENT_ID]);
  assert.equal(await joined, await scoped);
  releases[0]!();
  await full;

  // A fresh full scan answers a scoped request, filtered, without scanning.
  assert.deepEqual((await cache.get(SERVER_ID, { agentIds: [OTHER_AGENT_ID] })).map((d) => d.directoryName), [OTHER_AGENT_ID]);
  assert.equal(scan.mock.calls.length, 2);

  // A scoped answer never stands in for the full one.
  now = 2_000;
  const scopedAgain = cache.get(SERVER_ID, { agentIds: [AGENT_ID] });
  const fullAgain = cache.get(SERVER_ID);
  assert.equal(scan.mock.calls.length, 4);
  releases[2]!();
  releases[3]!();
  assert.deepEqual((await scopedAgain).map((d) => d.directoryName), [AGENT_ID]);
  assert.equal((await fullAgain).length, 2);
});

test("WorkspaceScanCache does not answer agentIds from a full scan that ran out of time for them", async () => {
  const dir = (name: string, partial: boolean) => ({ directoryName: name, totalSizeBytes: 1, lastModified: new Date(0).toISOString(), fileCount: 1, ...(partial ? { partial: true } : {}) });
  const scan = vi.fn(async (_dir: string, options?: { agentIds?: readonly string[] }) =>
    options?.agentIds ? options.agentIds.map((id) => dir(id, false)) : [dir(AGENT_ID, true), dir(OTHER_AGENT_ID, false)]);
  const cache = new WorkspaceScanCache("/data", scan, () => 0, 1_000);
  await cache.get(SERVER_ID);
  assert.deepEqual(await cache.get(SERVER_ID, { agentIds: [OTHER_AGENT_ID] }), [dir(OTHER_AGENT_ID, false)]);
  assert.equal(scan.mock.calls.length, 1, "a complete entry comes from the full scan");
  assert.deepEqual(await cache.get(SERVER_ID, { agentIds: [AGENT_ID] }), [dir(AGENT_ID, false)]);
  assert.equal(scan.mock.calls.length, 2, "a partial entry is scanned on its own");
});

test("WorkspaceScanCache does not keep a scan that a delete overtook", async () => {
  let release!: () => void;
  let n = 0;
  const scan = async () => {
    n += 1;
    const mine = n;
    await new Promise<void>((resolve) => { release = resolve; });
    return [{ directoryName: `d${mine}`, totalSizeBytes: 0, lastModified: new Date(0).toISOString(), fileCount: 0 }];
  };
  const cache = new WorkspaceScanCache("/data", scan, () => 0);
  const stale = cache.get(null);
  const releaseStale = release;
  cache.invalidate();
  const fresh = cache.get(null);
  assert.equal(n, 2);
  release();
  releaseStale();
  await stale;
  assert.equal((await fresh)[0]!.directoryName, "d2");
  assert.equal((await cache.get(null))[0]!.directoryName, "d2");
});

test("scanWorkspaceDirectories counts an agent's Worker inbox record, which a move packs into its workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-workspaces-"));
  try {
    await mkdir(path.join(root, AGENT_ID));
    await writeFile(path.join(root, AGENT_ID, "MEMORY.md"), "memo");
    await mkdir(path.join(root, OTHER_AGENT_ID));
    const record = JSON.stringify({ v: 1, handBack: [{ id: "m1", content: "x".repeat(500) }] });
    await mkdir(path.join(root, ".agent-state", AGENT_ID), { recursive: true });
    await writeFile(path.join(root, ".agent-state", AGENT_ID, "worker-inbox.json"), record);

    const directories = await scanWorkspaceDirectories(root);
    const withInbox = directories.find((entry) => entry.directoryName === AGENT_ID);
    assert.equal(withInbox?.totalSizeBytes, Buffer.byteLength("memo") + Buffer.byteLength(record));
    assert.equal(withInbox?.fileCount, 2);
    assert.equal(directories.find((entry) => entry.directoryName === OTHER_AGENT_ID)?.totalSizeBytes, 0);
    assert.equal(directories.some((entry) => entry.directoryName === ".agent-state"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
