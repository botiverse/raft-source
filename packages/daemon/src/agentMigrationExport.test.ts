import assert from "node:assert/strict";
import { MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT } from "@botiverse/raft-shared";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES,
  AGENT_MIGRATION_IGNORE_MAX_SEGMENT_CHARS,
  AGENT_MIGRATION_IGNORE_MAX_SEGMENT_STARS,
  agentMigrationIgnorePatternMatches,
  compareAgentMigrationWalkNames,
  listAgentMigrationWorkspace,
  parseAgentMigrationIgnoreLine,
  readAgentMigrationAgentIgnoreLinesNotApplied,
  readAgentMigrationTopLevelSkip,
  readAgentMigrationWalkSkip,
  startMeasuringAgentMigrationIgnoredEntries,
  normalizeAgentMigrationSymlinkTarget,
  summarizeAgentMigrationTransfer,
} from "./agentMigrationExport";
import { compareAgentMigrationWalkOrder } from "./agentMigrationPhase0Measure";

function tempRoot(): string {
  return path.join(os.tmpdir(), `agent-migration-export-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

async function listWorkspace(workspacePath: string) {
  const listed: string[] = [];
  const listing = await listAgentMigrationWorkspace({
    workspacePath,
    onEntry: (relativePath) => {
      listed.push(relativePath);
    },
  });
  return { listed, ...listing };
}

function summarize(excluded: Awaited<ReturnType<typeof listWorkspace>>, input: {
  includedFileCount?: number;
  includedBytes?: number;
  memoryMdPresent?: boolean;
  notesPresent?: boolean;
} = {}) {
  return summarizeAgentMigrationTransfer({
    includedFileCount: input.includedFileCount ?? excluded.listed.length,
    includedBytes: input.includedBytes ?? 0,
    memoryMdPresent: input.memoryMdPresent ?? false,
    notesPresent: input.notesPresent ?? false,
    excludedRegenerable: excluded.excludedRegenerable,
    excludedIgnored: excluded.excludedIgnored,
  });
}

test("migration export includes unknown workspace files by default and excludes only regenerable dirs", async () => {
  const root = tempRoot();
  const slockHome = path.join(root, ".slock");
  const workspace = path.join(slockHome, "agents", "agent-1");
  try {
    mkdirSync(path.join(workspace, "node_modules", "leftpad"), { recursive: true });
    mkdirSync(path.join(workspace, "target"), { recursive: true });
    mkdirSync(path.join(workspace, ".venv"), { recursive: true });
    mkdirSync(path.join(workspace, "dist"), { recursive: true });
    mkdirSync(path.join(workspace, "__pycache__"), { recursive: true });
    mkdirSync(path.join(workspace, "build"), { recursive: true });
    writeFileSync(path.join(workspace, "README.md"), "important notes\n");
    writeFileSync(path.join(workspace, ".gitignore"), ".env\nbuild\n");
    writeFileSync(path.join(workspace, ".env"), "OPENAI_API_KEY=sk-test-secret\nNORMAL=value\n");
    writeFileSync(path.join(workspace, "node_modules", "leftpad", "index.js"), "regenerated\n");
    writeFileSync(path.join(workspace, "target", "artifact"), "regenerated\n");
    writeFileSync(path.join(workspace, ".venv", "pyvenv.cfg"), "regenerated\n");
    writeFileSync(path.join(workspace, "dist", "bundle.js"), "regenerated\n");
    writeFileSync(path.join(workspace, "__pycache__", "module.pyc"), "regenerated\n");
    writeFileSync(path.join(workspace, "build", "artifact.txt"), "not on daemon whitelist\n");

    const listing = await listWorkspace(workspace);

    assert.deepEqual([...listing.listed].sort((x, y) => x.localeCompare(y)), [
      ".env",
      ".gitignore",
      "build/artifact.txt",
      "README.md",
    ]);
    assert.deepEqual(listing.excludedRegenerable.map((entry) => entry.path), [
      "__pycache__",
      ".venv",
      "dist",
      "node_modules",
      "target",
    ]);
    assert.deepEqual(summarize(listing).excludedRegenerableByCategory, {
      thirdPartyDependencies: 2,
      caches: 1,
      buildArtifacts: 2,
      otherRegenerable: 0,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unreadable directories are recorded as unreachable by the workspace listing", async () => {
  const root = tempRoot();
  const slockHome = path.join(root, ".slock");
  const workspace = path.join(slockHome, "agents", "agent-unreachable");
  const unreadableDir = path.join(workspace, "private-dir");
  try {
    mkdirSync(unreadableDir, { recursive: true });
    writeFileSync(path.join(workspace, "notes.md"), "ok\n");
    chmodSync(unreadableDir, 0o000);

    const listed: string[] = [];
    const listing = await listAgentMigrationWorkspace({
      workspacePath: workspace,
      onEntry: (relativePath) => {
        listed.push(relativePath);
      },
    });

    assert.deepEqual(listed, ["notes.md"]);
    assert.deepEqual(listing.unreachable.map((entry) => ({
      path: entry.path,
      reason: entry.reason,
    })), [
      { path: "private-dir", reason: "read_error" },
    ]);
  } finally {
    try {
      chmodSync(unreadableDir, 0o700);
    } catch {
      // Directory may not exist if setup failed early.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("symlink target normalization rejects foreign roots, NUL, and workspace escape on every host", () => {
  for (const target of [
    "/Users/alice/source-local-secret",
    "C:\\Users\\alice\\source-local-secret",
    "C:source-local-secret",
    "\\\\server\\share\\source-local-secret",
    "target\0secret",
    "../../source-local-secret",
  ]) {
    assert.throws(
      () => normalizeAgentMigrationSymlinkTarget("nested/link", target),
      /MIGRATION_OBJECT_STORE_UNSAFE_LINK/,
      target,
    );
  }
  assert.equal(
    normalizeAgentMigrationSymlinkTarget("nested/link", "peer\\target-file"),
    "peer/target-file",
  );
  assert.equal(
    normalizeAgentMigrationSymlinkTarget("nested/link", "../target-file"),
    "../target-file",
  );
});

test("common framework build outputs and tool caches are summarized as regenerable, by category", () => {
  const summary = summarizeAgentMigrationTransfer({
    includedFileCount: 0,
    includedBytes: 0,
    memoryMdPresent: false,
    notesPresent: false,
    excludedRegenerable: [
      { path: "web/.next" },
      { path: "py/.mypy_cache" },
      { path: "py/.pytest_cache" },
      { path: "infra/.terraform" },
      { path: "app/.turbo" },
    ] as never,
  });
  assert.deepEqual(summary.excludedRegenerableByCategory, {
    thirdPartyDependencies: 1,
    caches: 3,
    buildArtifacts: 1,
    otherRegenerable: 0,
  });
});

test(".raftmigrateignore excludes listed paths with their size, but never MEMORY.md or the ignore file", async () => {
  const root = tempRoot();
  const slockHome = path.join(root, ".slock");
  const workspace = path.join(slockHome, "agents", "agent-ignore");
  try {
    mkdirSync(path.join(workspace, "datasets", "raw"), { recursive: true });
    mkdirSync(path.join(workspace, "notes"), { recursive: true });
    writeFileSync(path.join(workspace, "MEMORY.md"), "memory\n");
    writeFileSync(path.join(workspace, "notes", "domain.md"), "domain\n");
    writeFileSync(path.join(workspace, "datasets", "a.csv"), "x".repeat(300));
    writeFileSync(path.join(workspace, "datasets", "raw", "b.csv"), "y".repeat(700));
    writeFileSync(path.join(workspace, "cache.sqlite"), "z".repeat(50));
    writeFileSync(path.join(workspace, "keep.txt"), "keep\n");
    writeFileSync(path.join(workspace, ".raftmigrateignore"), [
      "# re-downloadable",
      "./datasets/",
      "cache.sqlite",
      "MEMORY.md",
      ".raftmigrateignore",
      "*.log",
      "../outside",
      "",
    ].join("\n"));

    const listing = await listWorkspace(workspace);
    assert.deepEqual([...listing.listed].sort(), [".raftmigrateignore", "MEMORY.md", "keep.txt", "notes/domain.md"]);
    assert.deepEqual(listing.excludedIgnored, [
      { path: "cache.sqlite", reason: "raftmigrateignore", source: "legacyFile", wildcard: false, fileCount: 1, sizeBytes: 50 },
      { path: "datasets", reason: "raftmigrateignore", source: "legacyFile", wildcard: false, fileCount: 2, sizeBytes: 1000 },
    ]);

    const summary = summarize(listing);
    assert.deepEqual(summary.excludedIgnored, {
      count: 2,
      fileCount: 3,
      bytes: 1050,
      largest: [{ path: "datasets", bytes: 1000 }, { path: "cache.sqlite", bytes: 50 }],
    });
    assert.equal(JSON.stringify(summary).includes(workspace), false);
    // Without the Server's capability the summary is exactly the old one.
    assert.equal("excludedIgnoredBySource" in summary, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("measuring ignored paths stops at one shared bound, while every ignored file stays excluded", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-ignore-bound");
  try {
    for (const dir of ["a", "b"]) {
      mkdirSync(path.join(workspace, dir), { recursive: true });
      // Each source alone holds more than half the bound (Tenny).
      for (let i = 0; i < 8; i += 1) writeFileSync(path.join(workspace, dir, `f${i}`), "x");
    }
    writeFileSync(path.join(workspace, "keep.txt"), "keep\n");
    writeFileSync(path.join(workspace, ".raftmigrateignore"), "a/\nb/\n");
    const listed: string[] = [];
    const listing = await listAgentMigrationWorkspace({
      workspacePath: workspace,
      onEntry: (relativePath) => { listed.push(relativePath); },
      ignoredFileMeasureLimit: 10,
    });
    // Only the measuring stops: nothing under a/ or b/ is listed for the bundle.
    assert.deepEqual([...listed].sort(), [".raftmigrateignore", "keep.txt"]);
    const counted = listing.excludedIgnored.reduce((total, entry) => total + entry.fileCount, 0);
    assert.equal(counted, 10, "one total across both paths, not 10 each");
    assert.deepEqual(listing.excludedIgnored.map((entry) => entry.path), ["a", "b"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a walk that does not measure records ignored paths at zero, and sizing them apart gives the measuring walk's totals", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-ignore-apart");
  try {
    mkdirSync(path.join(workspace, "repo", "datasets", "pkg"), { recursive: true });
    writeFileSync(path.join(workspace, "repo", "datasets", "pkg", "index.js"), "12345");
    writeFileSync(path.join(workspace, "repo", "datasets", "pkg", "lib.js"), "123");
    mkdirSync(path.join(workspace, "scratch"), { recursive: true });
    writeFileSync(path.join(workspace, "scratch", "big.log"), "1234567");
    writeFileSync(path.join(workspace, "keep.txt"), "keep\n");
    writeFileSync(path.join(workspace, ".raftbackupignore"), "**/datasets\nscratch\n");

    const measuredInWalk = await listWorkspace(workspace);
    const listed: string[] = [];
    const scanned: number[] = [];
    const unmeasured = await listAgentMigrationWorkspace({
      workspacePath: workspace,
      measureIgnored: false,
      onEntry: (relativePath) => { listed.push(relativePath); },
      onProgress: (progress) => { scanned.push(progress.files); },
    });
    assert.deepEqual([...listed].sort(), [...measuredInWalk.listed].sort());
    assert.deepEqual(scanned, [], "no ignored file is visited by the walk");
    assert.deepEqual(
      unmeasured.excludedIgnored,
      measuredInWalk.excludedIgnored.map((entry) => ({ ...entry, fileCount: 0, sizeBytes: 0 })),
    );

    const measuring = startMeasuringAgentMigrationIgnoredEntries({
      workspacePath: workspace,
      excludedIgnored: unmeasured.excludedIgnored,
    });
    await measuring.finished;
    const { entries: measured, complete } = measuring.snapshot();
    assert.equal(complete, true);
    assert.deepEqual(measured, measuredInWalk.excludedIgnored);
    assert.deepEqual(measured.map(({ path: entryPath, fileCount, sizeBytes }) => ({ entryPath, fileCount, sizeBytes })), [
      { entryPath: "repo/datasets", fileCount: 2, sizeBytes: 8 },
      { entryPath: "scratch", fileCount: 1, sizeBytes: 7 },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sizing ignored paths apart keeps the one shared bound, and stops at once when told to", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-ignore-apart-bound");
  try {
    for (const dir of ["a", "b"]) {
      mkdirSync(path.join(workspace, dir), { recursive: true });
      for (let i = 0; i < 8; i += 1) writeFileSync(path.join(workspace, dir, `f${i}`), "x");
    }
    writeFileSync(path.join(workspace, ".raftmigrateignore"), "a/\nb/\n");
    const { excludedIgnored } = await listAgentMigrationWorkspace({
      workspacePath: workspace,
      measureIgnored: false,
      onEntry: () => undefined,
    });

    const bounded = startMeasuringAgentMigrationIgnoredEntries({
      workspacePath: workspace,
      excludedIgnored,
      ignoredFileMeasureLimit: 10,
    });
    await bounded.finished;
    assert.deepEqual(bounded.snapshot().entries.map((entry) => entry.fileCount), [8, 2]);
    assert.equal(bounded.snapshot().complete, false, "cut at the bound: a lower bound");

    const stop = new AbortController();
    const stopped = startMeasuringAgentMigrationIgnoredEntries({
      workspacePath: workspace,
      excludedIgnored,
      signal: stop.signal,
    });
    stop.abort();
    // Read at once, without waiting for the measuring to settle.
    assert.deepEqual(stopped.snapshot(), { entries: excludedIgnored, complete: false });
    await stopped.finished;
    assert.deepEqual(stopped.snapshot(), { entries: excludedIgnored, complete: false }, "nothing counted after the stop");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the summary marks ignored totals partial only when asked, and never without ignored paths", () => {
  const base = {
    includedFileCount: 1,
    includedBytes: 1,
    memoryMdPresent: false,
    notesPresent: false,
    excludedRegenerable: [],
  };
  const ignored = [{ path: "a", reason: "raftmigrateignore" as const, source: "agentFile" as const, wildcard: false, fileCount: 1, sizeBytes: 1 }];
  assert.equal(summarizeAgentMigrationTransfer({ ...base, excludedIgnored: ignored, ignoredPartial: true }).excludedIgnoredPartial, true);
  assert.equal("excludedIgnoredPartial" in summarizeAgentMigrationTransfer({ ...base, excludedIgnored: ignored }), false);
  assert.equal("excludedIgnoredPartial" in summarizeAgentMigrationTransfer({ ...base, excludedIgnored: [], ignoredPartial: true }), false);
});

test("the summary never reports more ignored files than its bound, so a strict server still accepts it", () => {
  const summary = summarizeAgentMigrationTransfer({
    includedFileCount: 1,
    includedBytes: 0,
    memoryMdPresent: true,
    notesPresent: false,
    excludedRegenerable: [],
    excludedIgnored: [
      { path: "a", reason: "raftmigrateignore", fileCount: MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT - 1, sizeBytes: 1 },
      { path: "b", reason: "raftmigrateignore", fileCount: 5, sizeBytes: 1 },
    ],
  });
  assert.equal(summary.excludedIgnored?.fileCount, MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT);
});

test(".raftmigrateignore never excludes .raft/activity, its parents, or anything inside it", async () => {
  const root = tempRoot();
  const slockHome = path.join(root, ".slock");
  const workspace = path.join(slockHome, "agents", "agent-ignore-activity");
  try {
    mkdirSync(path.join(workspace, ".raft", "activity"), { recursive: true });
    mkdirSync(path.join(workspace, ".raft", "scratch"), { recursive: true });
    writeFileSync(path.join(workspace, ".raft", "activity", "1-1-s.jsonl"), "{}\n");
    writeFileSync(path.join(workspace, ".raft", "scratch", "tmp.bin"), "x".repeat(10));
    writeFileSync(path.join(workspace, ".raftmigrateignore"), [
      ".raft",
      "./.raft/activity/",
      ".raft/activity/1-1-s.jsonl",
      ".raft/scratch",
      ".raft/activity-old",
      "",
    ].join("\n"));

    const listing = await listWorkspace(workspace);
    assert.deepEqual([...listing.listed].sort(), [".raft/activity/1-1-s.jsonl", ".raftmigrateignore"]);
    assert.deepEqual(listing.excludedIgnored, [
      { path: ".raft/scratch", reason: "raftmigrateignore", source: "legacyFile", wildcard: false, fileCount: 1, sizeBytes: 10 },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a summary without ignored paths omits excludedIgnored so older servers still accept it", async () => {
  const root = tempRoot();
  const slockHome = path.join(root, ".slock");
  const workspace = path.join(slockHome, "agents", "agent-no-ignore");
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, "MEMORY.md"), "memory\n");
    const listing = await listWorkspace(workspace);
    assert.deepEqual(listing.excludedIgnored, []);
    assert.equal("excludedIgnored" in summarize(listing), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeTree(workspace: string, files: Record<string, string>): void {
  for (const [relativePath, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(workspace, relativePath)), { recursive: true });
    writeFileSync(path.join(workspace, relativePath), content);
  }
}

function ignoredBySource(listing: Awaited<ReturnType<typeof listWorkspace>>) {
  return listing.excludedIgnored.map(({ path: entryPath, source, wildcard }) => ({ path: entryPath, source, wildcard }));
}

test("the three ignore files are united, and a path listed in several counts once, for the first in user > agent > legacy", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-union");
  try {
    writeTree(workspace, {
      "MEMORY.md": "memory\n",
      "keep.txt": "keep\n",
      "agent-only/a": "a".repeat(10),
      "legacy-only/b": "b".repeat(20),
      "user-only/c": "c".repeat(30),
      "shared-all/d": "d".repeat(40),
      "agent-legacy/e": "e".repeat(50),
      ".raftbackupignore": "agent-only\nshared-all\nagent-legacy\n",
      ".raftmigrateignore": "legacy-only\nshared-all\nagent-legacy\n",
      ".raftbackupignore.user": "# added by Raft for alice at 2026-11-04T00:00:00Z\nuser-only\nshared-all\n",
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual([...listing.listed].sort(), [".raftbackupignore", ".raftbackupignore.user", ".raftmigrateignore", "MEMORY.md", "keep.txt"]);
    assert.deepEqual(ignoredBySource(listing), [
      { path: "agent-legacy", source: "agentFile", wildcard: false },
      { path: "agent-only", source: "agentFile", wildcard: false },
      { path: "legacy-only", source: "legacyFile", wildcard: false },
      { path: "shared-all", source: "userFile", wildcard: false },
      { path: "user-only", source: "userFile", wildcard: false },
    ]);
    const summary = summarizeAgentMigrationTransfer({
      includedFileCount: listing.listed.length,
      includedBytes: 0,
      memoryMdPresent: true,
      notesPresent: false,
      excludedRegenerable: listing.excludedRegenerable,
      excludedIgnored: listing.excludedIgnored,
      reportIgnoredBySource: true,
    });
    assert.deepEqual(summary.excludedIgnoredBySource, {
      userFile: { count: 2, fileCount: 2, bytes: 70 },
      agentFile: { count: 2, fileCount: 2, bytes: 60 },
      legacyFile: { count: 1, fileCount: 1, bytes: 20 },
      wildcard: { count: 0, fileCount: 0, bytes: 0 },
    });
    assert.deepEqual(
      { count: summary.excludedIgnored?.count, fileCount: summary.excludedIgnored?.fileCount, bytes: summary.excludedIgnored?.bytes },
      { count: 5, fileCount: 5, bytes: 150 },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("**/<name> excludes directories of that name at any depth, never files; other pattern lines apply, unsupported ones are reported", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-wildcard");
  try {
    writeTree(workspace, {
      "repos/a/checkout/x.txt": "x".repeat(5),
      "repos/b/deep/er/checkout/y.txt": "y".repeat(7),
      "checkout/z.txt": "z",
      // A file named like the wildcard is not a directory: it moves.
      "notes/checkout": "file\n",
      "logs/run.log": "log\n",
      "logs/keep/run.log": "log\n",
      "tmpdata/t.bin": "t",
      ".raftbackupignore": [
        "**/checkout/",
        "**/*.log",
        "**/logs/keep",
        "logs/**/run.log",
        "**/tmp*",
        "**/",
        "**/..",
        "**",
        "",
      ].join("\n"),
    });
    // A symlink named like the wildcard is not matched either.
    mkdirSync(path.join(workspace, "links"), { recursive: true });
    symlinkSync(path.join(workspace, "repos", "a"), path.join(workspace, "links", "checkout"));
    const listing = await listWorkspace(workspace);
    assert.deepEqual([...listing.listed].sort(), [
      ".raftbackupignore",
      "links/checkout",
      "notes/checkout",
    ]);
    const ignored = (entryPath: string, fileCount: number, sizeBytes: number) =>
      ({ path: entryPath, reason: "raftmigrateignore", source: "agentFile", wildcard: true, fileCount, sizeBytes });
    assert.deepEqual(listing.excludedIgnored, [
      ignored("checkout", 1, 1),
      ignored("logs/keep", 1, 4),
      ignored("logs/run.log", 1, 4),
      ignored("repos/a/checkout", 1, 5),
      ignored("repos/b/deep/er/checkout", 1, 7),
      ignored("tmpdata", 1, 1),
    ]);
    assert.deepEqual(listing.ignoreLinesNotApplied, [
      { source: "agentFile", line: "logs/**/run.log", reason: "pattern" },
      { source: "agentFile", line: "**/", reason: "too_broad" },
      { source: "agentFile", line: "**/..", reason: "unsafe" },
      { source: "agentFile", line: "**", reason: "too_broad" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an exact line outranks a wildcard from the same or a later file; an earlier file's wildcard outranks a later exact line", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-wildcard-precedence");
  try {
    writeTree(workspace, {
      "a/cache/1": "1",
      "b/cache/2": "22",
      "c/cache/3": "333",
      ".raftbackupignore": "**/cache\na/cache\n",
      ".raftmigrateignore": "b/cache\n",
      ".raftbackupignore.user": "c/cache\n",
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual(ignoredBySource(listing), [
      { path: "a/cache", source: "agentFile", wildcard: false },
      { path: "b/cache", source: "agentFile", wildcard: true },
      { path: "c/cache", source: "userFile", wildcard: false },
    ]);
    const summary = summarizeAgentMigrationTransfer({
      includedFileCount: listing.listed.length,
      includedBytes: 0,
      memoryMdPresent: false,
      notesPresent: false,
      excludedRegenerable: [],
      excludedIgnored: listing.excludedIgnored,
      reportIgnoredBySource: true,
    });
    assert.deepEqual(summary.excludedIgnoredBySource, {
      userFile: { count: 1, fileCount: 1, bytes: 3 },
      agentFile: { count: 2, fileCount: 2, bytes: 3 },
      legacyFile: { count: 0, fileCount: 0, bytes: 0 },
      wildcard: { count: 1, fileCount: 1, bytes: 2 },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no ignore line, exact or wildcard, in any file excludes MEMORY.md, notes/, an ignore file, .raft/activity, the Workers' moved hand-back, or their parents", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-forced-keeps");
  const lines = [
    "MEMORY.md",
    ".raftbackupignore",
    ".raftmigrateignore",
    ".raftbackupignore.user",
    ".raft",
    ".raft/activity",
    ".raft/worker-hand-back.json",
    ".raft/*.json",
    "**/worker-hand-back.json",
    "notes",
    "./notes/",
    "notes/domain.md",
    "**/MEMORY.md",
    "**/notes",
    "**/.raftbackupignore.user",
    "**/.raft",
    "**/activity",
    "",
  ].join("\n");
  try {
    writeTree(workspace, {
      "MEMORY.md": "memory\n",
      "notes/domain.md": "notes\n",
      ".raft/activity/1-1-s.jsonl": "{}\n",
      ".raft/worker-hand-back.json": "{}\n",
      // Only the root .raft and notes are protected; nested ones are the agent's call.
      "sub/.raft/x": "x",
      "sub/notes/z": "z",
      "sub/activity/y": "y",
      ".raftbackupignore": lines,
      ".raftmigrateignore": lines,
      ".raftbackupignore.user": lines,
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual([...listing.listed].sort(), [
      ".raft/activity/1-1-s.jsonl",
      ".raft/worker-hand-back.json",
      ".raftbackupignore",
      ".raftbackupignore.user",
      ".raftmigrateignore",
      "MEMORY.md",
      "notes/domain.md",
    ]);
    assert.deepEqual(ignoredBySource(listing), [
      { path: "sub/.raft", source: "userFile", wildcard: true },
      { path: "sub/activity", source: "userFile", wildcard: true },
      { path: "sub/notes", source: "userFile", wildcard: true },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two sources over the shared measuring bound: the per-source counts add up to the bounded total", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-sources-bound");
  try {
    for (const dir of ["a", "b"]) {
      mkdirSync(path.join(workspace, dir), { recursive: true });
      for (let i = 0; i < 8; i += 1) writeFileSync(path.join(workspace, dir, `f${i}`), "x");
    }
    writeFileSync(path.join(workspace, ".raftbackupignore.user"), "a\n");
    writeFileSync(path.join(workspace, ".raftbackupignore"), "**/b\n");
    const listed: string[] = [];
    const listing = await listAgentMigrationWorkspace({
      workspacePath: workspace,
      onEntry: (relativePath) => { listed.push(relativePath); },
      ignoredFileMeasureLimit: 10,
    });
    assert.deepEqual([...listed].sort(), [".raftbackupignore", ".raftbackupignore.user"]);
    const summary = summarizeAgentMigrationTransfer({
      includedFileCount: listed.length,
      includedBytes: 0,
      memoryMdPresent: false,
      notesPresent: false,
      excludedRegenerable: [],
      excludedIgnored: listing.excludedIgnored,
      reportIgnoredBySource: true,
    });
    assert.equal(summary.excludedIgnored?.fileCount, 10);
    assert.deepEqual(summary.excludedIgnoredBySource, {
      userFile: { count: 1, fileCount: 8, bytes: 8 },
      agentFile: { count: 1, fileCount: 2, bytes: 2 },
      legacyFile: { count: 0, fileCount: 0, bytes: 0 },
      wildcard: { count: 1, fileCount: 2, bytes: 2 },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("per-source counts are clamped with the total at the summary bound, so a strict server accepts them", () => {
  const summary = summarizeAgentMigrationTransfer({
    includedFileCount: 1,
    includedBytes: 0,
    memoryMdPresent: true,
    notesPresent: false,
    excludedRegenerable: [],
    excludedIgnored: [
      { path: "a", reason: "raftmigrateignore", source: "agentFile", wildcard: true, fileCount: MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT - 1, sizeBytes: 1 },
      { path: "b", reason: "raftmigrateignore", source: "userFile", wildcard: false, fileCount: 5, sizeBytes: 1 },
    ],
    reportIgnoredBySource: true,
  });
  assert.equal(summary.excludedIgnored?.fileCount, MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT);
  assert.deepEqual(summary.excludedIgnoredBySource, {
    userFile: { count: 1, fileCount: 5, bytes: 1 },
    agentFile: { count: 1, fileCount: MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT - 5, bytes: 1 },
    legacyFile: { count: 0, fileCount: 0, bytes: 0 },
    wildcard: { count: 1, fileCount: MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT - 5, bytes: 1 },
  });
});

test("excludedIgnoredBySource is reported only when asked, and never without ignored paths", () => {
  const base = {
    includedFileCount: 1,
    includedBytes: 0,
    memoryMdPresent: true,
    notesPresent: false,
    excludedRegenerable: [],
  };
  const ignored = [{ path: "a", reason: "raftmigrateignore" as const, source: "agentFile" as const, wildcard: false, fileCount: 1, sizeBytes: 1 }];
  assert.equal("excludedIgnoredBySource" in summarizeAgentMigrationTransfer({ ...base, excludedIgnored: ignored }), false);
  assert.equal("excludedIgnoredBySource" in summarizeAgentMigrationTransfer({ ...base, excludedIgnored: ignored, reportIgnoredBySource: false }), false);
  assert.equal("excludedIgnoredBySource" in summarizeAgentMigrationTransfer({ ...base, excludedIgnored: ignored, reportIgnoredBySource: true }), true);
  const none = summarizeAgentMigrationTransfer({ ...base, excludedIgnored: [], reportIgnoredBySource: true });
  assert.equal("excludedIgnored" in none, false);
  assert.equal("excludedIgnoredBySource" in none, false);
});

test("a **/<name> line in .raftmigrateignore applies as in .raftbackupignore (Computers before this one skip it)", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-legacy-wildcard");
  try {
    writeTree(workspace, {
      "repo/.git/HEAD": "ref\n",
      "repo/src/a.ts": "a\n",
      "other/.git/config": "c\n",
      "scratch/s": "s",
      ".raftmigrateignore": "**/.git\n**/scratch\n",
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual([...listing.listed].sort(), [".raftmigrateignore", "repo/src/a.ts"]);
    assert.deepEqual(ignoredBySource(listing), [
      { path: "other/.git", source: "legacyFile", wildcard: true },
      { path: "repo/.git", source: "legacyFile", wildcard: true },
      { path: "scratch", source: "legacyFile", wildcard: true },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("**/<name> naming a built-in regenerable directory leaves it a built-in exclusion; an exact line still ignores it", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-wildcard-builtin");
  try {
    writeTree(workspace, {
      "node_modules/a/index.js": "a".repeat(10),
      "pkg/node_modules/b/index.js": "b".repeat(20),
      "web/node_modules/c/index.js": "c".repeat(30),
      "repo/checkout/x": "x".repeat(4),
      ".raftbackupignore": "**/node_modules\n**/checkout\nweb/node_modules\n",
      ".raftbackupignore.user": "**/node_modules\n",
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual([...listing.listed].sort(), [".raftbackupignore", ".raftbackupignore.user"]);
    assert.deepEqual(listing.excludedRegenerable.map((entry) => entry.path), ["node_modules", "pkg/node_modules"]);
    assert.deepEqual(listing.excludedIgnored, [
      { path: "repo/checkout", reason: "raftmigrateignore", source: "agentFile", wildcard: true, fileCount: 1, sizeBytes: 4 },
      { path: "web/node_modules", reason: "raftmigrateignore", source: "agentFile", wildcard: false, fileCount: 1, sizeBytes: 30 },
    ]);
    const summary = summarizeAgentMigrationTransfer({
      includedFileCount: listing.listed.length,
      includedBytes: 0,
      memoryMdPresent: false,
      notesPresent: false,
      excludedRegenerable: listing.excludedRegenerable,
      excludedIgnored: listing.excludedIgnored,
      reportIgnoredBySource: true,
    });
    assert.equal(summary.excludedRegenerableByCategory.thirdPartyDependencies, 2);
    assert.deepEqual(summary.excludedIgnored, {
      count: 2,
      fileCount: 2,
      bytes: 34,
      largest: [{ path: "web/node_modules", bytes: 30 }, { path: "repo/checkout", bytes: 4 }],
    });
    assert.deepEqual(summary.excludedIgnoredBySource, {
      userFile: { count: 0, fileCount: 0, bytes: 0 },
      agentFile: { count: 2, fileCount: 2, bytes: 34 },
      legacyFile: { count: 0, fileCount: 0, bytes: 0 },
      wildcard: { count: 1, fileCount: 1, bytes: 4 },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #27 (IT-hetzer-host, Kirby's workspace): these lines were all dropped without a word.
test("#27: Kirby's pattern lines now apply: **/a/b at any depth (files too), work/x/* and wt-*/ at their depth", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-kirby");
  try {
    writeTree(workspace, {
      "MEMORY.md": "memory\n",
      "repo/packages/server/drizzle/0001.sql": "x".repeat(10),
      "wt-a/packages/server/drizzle/0001.sql": "y".repeat(3),
      // A file at the suffix is matched too (multi-segment: specific enough).
      "other/packages/server/drizzle": "file",
      // Not the whole suffix: moves.
      "repo/server/drizzle/keep.sql": "k",
      "work/x/a.bin": "a",
      "work/x/sub/b.bin": "bb",
      "work/x.txt": "moves",
      "work/y/a.bin": "moves",
      "wt-a/notes.md": "wt",
      "wt-b/f": "wt",
      "wt-c": "a file is not matched by wt-*/",
      "deep/wt-d/f": "anchored: only at the root",
      ".raftbackupignore": ["**/packages/server/drizzle", "work/x/*", "wt-*/"].join("\n"),
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual([...listing.listed].sort(), [
      ".raftbackupignore",
      "MEMORY.md",
      "deep/wt-d/f",
      "repo/server/drizzle/keep.sql",
      "work/x.txt",
      "work/y/a.bin",
      "wt-c",
    ]);
    assert.deepEqual(ignoredBySource(listing), [
      { path: "other/packages/server/drizzle", source: "agentFile", wildcard: true },
      { path: "repo/packages/server/drizzle", source: "agentFile", wildcard: true },
      { path: "work/x/a.bin", source: "agentFile", wildcard: true },
      { path: "work/x/sub", source: "agentFile", wildcard: true },
      { path: "wt-a", source: "agentFile", wildcard: true },
      { path: "wt-b", source: "agentFile", wildcard: true },
    ]);
    assert.deepEqual(listing.ignoreLinesNotApplied, []);
    // The Cleaner reads the same rules.
    const skip = await readAgentMigrationTopLevelSkip(workspace);
    assert.equal(skip("wt-z"), true);
    assert.equal(skip("work"), false);
    const walkSkip = await readAgentMigrationWalkSkip(workspace);
    assert.equal(walkSkip("a/b/packages/server/drizzle", false), true);
    assert.equal(walkSkip("work/x/anything", true), true);
    assert.equal(walkSkip("work/x/a/b", true), false, "* never crosses /");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#27: no pattern line ever excludes MEMORY.md, notes/, the ignore files or .raft/activity", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-protected");
  try {
    writeTree(workspace, {
      "MEMORY.md": "memory\n",
      "MEMORY.mdx": "not protected",
      "notes/a.md": "note",
      "notes/sub/b.md": "note",
      ".raft/activity/log.jsonl": "activity",
      ".raft/cache/c.bin": "cache",
      "proj/notes/n.md": "a notes/ deeper down is the agent's call",
      ".raftbackupignore": [
        "M*",
        "MEMORY.m?",
        ".raftbackupignor?",
        ".raft/activit?",
        ".raf?",
        "*.md",
        "n*",
        "notes/*",
        "notes/**",
        "**/notes",
        "**/notes/*",
        "**/sub/b.md",
        ".raft*",
        ".raft/*",
        "**/activity",
        "**/.raft/activity",
        "?????",
        "*/*",
        "**/*",
      ].join("\n"),
    });
    writeFileSync(path.join(workspace, ".raftmigrateignore"), "# legacy\n");
    const listing = await listWorkspace(workspace);
    const excluded = listing.excludedIgnored.map((entry) => entry.path);
    for (const protectedPath of ["MEMORY.md", "notes", "notes/a.md", "notes/sub", "notes/sub/b.md", ".raft", ".raft/activity", ".raftbackupignore", ".raftmigrateignore"]) {
      assert.equal(excluded.includes(protectedPath), false, protectedPath);
    }
    for (const moved of ["MEMORY.md", "notes/a.md", "notes/sub/b.md", ".raft/activity/log.jsonl", ".raftbackupignore", ".raftmigrateignore"]) {
      assert.equal(listing.listed.includes(moved), true, moved);
    }
    // What is not protected is left out as written.
    assert.deepEqual(excluded.sort(), [".raft/cache", "MEMORY.mdx", "proj/notes"]);
    assert.deepEqual(listing.ignoreLinesNotApplied, [
      // No `*`, and matching only what always moves (or a parent of it): reported, not a silent no-op.
      { source: "agentFile", line: "MEMORY.m?", reason: "always_moved" },
      { source: "agentFile", line: ".raftbackupignor?", reason: "always_moved" },
      { source: "agentFile", line: ".raft/activit?", reason: "always_moved" },
      { source: "agentFile", line: ".raf?", reason: "always_moved" },
      { source: "agentFile", line: "notes/*", reason: "always_moved" },
      { source: "agentFile", line: "notes/**", reason: "always_moved" },
      { source: "agentFile", line: "?????", reason: "too_broad" },
      { source: "agentFile", line: "*/*", reason: "too_broad" },
      { source: "agentFile", line: "**/*", reason: "too_broad" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the CLI upload index (.raft/attachments-sent.jsonl) moves whatever the ignore files say", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-upload-index");
  try {
    writeTree(workspace, {
      ".raft/attachments-sent.jsonl": "{}\n",
      ".raft/other.jsonl": "not protected",
      "shots/a.png": "png",
      ".raftbackupignore": [".raft", ".raft/attachments-sent.jsonl", "**/*.jsonl", "shots"].join("\n"),
    });
    const listing = await listWorkspace(workspace);
    assert.equal(listing.listed.includes(".raft/attachments-sent.jsonl"), true);
    const excluded = listing.excludedIgnored.map((entry) => entry.path).sort();
    assert.deepEqual(excluded, [".raft/other.jsonl", "shots"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#27: unsupported lines are reported, never applied, in .raftmigrateignore as in .raftbackupignore", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-unsupported");
  try {
    writeTree(workspace, {
      "data/a/x": "x",
      "build-1/x": "x",
      "logs/a.log": "x",
      ".raftbackupignore": ["data/[ab", "!keep", "a/**/b", "dir\\*.txt", "../out/*", "/abs/*", "# comment", "", "build-*/", "build-*/"].join("\n"),
      ".raftmigrateignore": ["logs/**/a.log", "logs/[z-a]*", "!logs", "data"].join("\n"),
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual(ignoredBySource(listing), [
      { path: "build-1", source: "agentFile", wildcard: true },
      { path: "data", source: "legacyFile", wildcard: false },
    ]);
    assert.deepEqual(listing.ignoreLinesNotApplied, [
      { source: "agentFile", line: "data/[ab", reason: "pattern" },
      { source: "agentFile", line: "!keep", reason: "pattern" },
      { source: "agentFile", line: "a/**/b", reason: "pattern" },
      { source: "agentFile", line: "dir\\*.txt", reason: "pattern" },
      { source: "agentFile", line: "../out/*", reason: "unsafe" },
      { source: "agentFile", line: "/abs/*", reason: "unsafe" },
      { source: "legacyFile", line: "logs/**/a.log", reason: "pattern" },
      { source: "legacyFile", line: "logs/[z-a]*", reason: "pattern" },
      { source: "legacyFile", line: "!logs", reason: "pattern" },
    ]);
    // The Cleaner names only the agent's own files' lines.
    writeFileSync(path.join(workspace, ".raftbackupignore.user"), "*\n");
    const forCleaner = await readAgentMigrationAgentIgnoreLinesNotApplied(workspace);
    assert.equal(forCleaner.length, 9);
    assert.equal(forCleaner.some((entry) => entry.source === "userFile"), false);
    assert.deepEqual((await listWorkspace(workspace)).ignoreLinesNotApplied[0], { source: "userFile", line: "*", reason: "too_broad" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#27: past the pattern-line cap of a file the rest are reported as limit", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-limit");
  try {
    const lines = Array.from({ length: AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES + 2 }, (_, i) => `dir-${i}-*`);
    writeTree(workspace, {
      [`dir-${AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES - 1}-x/f`]: "applied",
      [`dir-${AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES}-x/f`]: "past the cap: moves",
      // Exact paths and **/<name> lines do not count against the cap.
      "exact/f": "x",
      ".raftbackupignore": [...lines, "exact", "**/name"].join("\n"),
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual(listing.excludedIgnored.map((entry) => entry.path), [`dir-${AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES - 1}-x`, "exact"]);
    assert.deepEqual(listing.ignoreLinesNotApplied, [
      { source: "agentFile", line: `dir-${AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES}-*`, reason: "limit" },
      { source: "agentFile", line: `dir-${AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES + 1}-*`, reason: "limit" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#27: an earlier file's pattern wins over a later file's exact path, as for **/<name>", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-precedence");
  try {
    writeTree(workspace, {
      "wt-a/f": "x",
      "wt-b/f": "x",
      ".raftbackupignore.user": "wt-*/\n",
      ".raftbackupignore": "wt-a\n",
      ".raftmigrateignore": "wt-b\n",
    });
    assert.deepEqual(ignoredBySource(await listWorkspace(workspace)), [
      { path: "wt-a", source: "userFile", wildcard: true },
      { path: "wt-b", source: "userFile", wildcard: true },
    ]);
    writeFileSync(path.join(workspace, ".raftbackupignore.user"), "wt-a\n");
    writeFileSync(path.join(workspace, ".raftbackupignore"), "wt-*/\nwt-a\n");
    assert.deepEqual(ignoredBySource(await listWorkspace(workspace)), [
      { path: "wt-a", source: "userFile", wildcard: false },
      { path: "wt-b", source: "agentFile", wildcard: true },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#27: the line parser: shapes, canonical text, and what stays unsupported", () => {
  const ws = "/w";
  const text = (line: string) => {
    const parsed = parseAgentMigrationIgnoreLine(line, ws);
    return parsed.kind === "pattern" ? `pattern:${parsed.pattern.text}`
      : parsed.kind === "path" ? `path:${parsed.path}`
        : parsed.kind === "directoryName" ? `name:${parsed.name}`
          : parsed.kind === "unsupported" ? `unsupported:${parsed.reason}` : parsed.kind;
  };
  assert.equal(text("**/packages/server/drizzle"), "pattern:**/packages/server/drizzle");
  assert.equal(text("**/packages/server/drizzle/"), "pattern:**/packages/server/drizzle/");
  assert.equal(text("./work/x/*"), "pattern:work/x/*");
  assert.equal(text("wt-*/"), "pattern:wt-*/");
  assert.equal(text("work/*/out"), "pattern:work/*/out");
  assert.equal(text("*.log"), "pattern:*.log");
  assert.equal(text("**/build-*"), "pattern:**/build-*");
  assert.equal(text("work//x/./*"), "pattern:work/x/*");
  assert.equal(text("logs/**"), "path:logs");
  assert.equal(text("**/drizzle"), "name:drizzle");
  assert.equal(text("**/drizzle/**"), "name:drizzle", "everything under every drizzle directory: the directories");
  assert.equal(text("**/node_modules"), "skipped");
  for (const broad of ["*", "**", "**/*", "*/*", "?", "*/", "**/**"]) {
    assert.match(text(broad), /^unsupported:(too_broad|pattern)$/, broad);
  }
  // Wildcards and dots only match nearly every name.
  for (const broad of ["***", "*.*", "**/*.*", "**/?*.*", "*/*.*", ".*", "**/*."]) {
    assert.equal(text(broad), "unsupported:too_broad", broad);
  }
  assert.equal(text("work/*.*"), "pattern:work/*.*", "a literal segment narrows it");
  assert.equal(text("**/*.md"), "pattern:**/*.md");
  // Over the per-segment caps: not applied, as an unsupported pattern.
  assert.equal(text(`**/${"*a".repeat(AGENT_MIGRATION_IGNORE_MAX_SEGMENT_STARS)}`), `pattern:**/${"*a".repeat(AGENT_MIGRATION_IGNORE_MAX_SEGMENT_STARS)}`);
  assert.equal(text(`**/${"*a".repeat(AGENT_MIGRATION_IGNORE_MAX_SEGMENT_STARS + 1)}`), "unsupported:pattern");
  assert.equal(text(`x${"a".repeat(AGENT_MIGRATION_IGNORE_MAX_SEGMENT_CHARS)}*`), "unsupported:pattern");
  assert.equal(text(`${"a".repeat(AGENT_MIGRATION_IGNORE_MAX_SEGMENT_CHARS - 1)}*`), `pattern:${"a".repeat(AGENT_MIGRATION_IGNORE_MAX_SEGMENT_CHARS - 1)}*`);
  // A `?` line matching only an always-moved name (or a parent of one) does nothing: reported.
  for (const line of ["MEMORY.m?", "?EMORY.md", ".raftbackupignore.use?", ".raftmigrateignor?", ".raft/activit?", ".raf?", "note?", "note?/x", "note?/*"]) {
    assert.equal(text(line), "forcedKeep", line);
  }
  assert.equal(text("MEMORY*"), "pattern:MEMORY*", "with `*` it also matches other names");
  assert.equal(text("**/MEMORY.m?"), "pattern:**/MEMORY.m?", "deeper down nothing is protected");
  assert.equal(text("a/**/b"), "unsupported:pattern");
  assert.equal(text("a**"), "unsupported:pattern");
  assert.equal(text("../x/*"), "unsupported:unsafe");
  assert.equal(text("../x"), "unsupported:unsafe");
  assert.equal(text("C:/x/*"), "unsupported:unsafe");
  assert.equal(text("notes/*"), "forcedKeep");
  assert.equal(text(".raft/activity/*"), "forcedKeep");
  assert.equal(text(".raft/*"), "pattern:.raft/*", "the rest of .raft is the agent's call; activity is guarded at match time");
  assert.equal(text("MEMORY.md"), "forcedKeep");
});

test("#27: a pathological glob matches in linear time, not by backtracking", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-pathological");
  try {
    const star = "*a".repeat(AGENT_MIGRATION_IGNORE_MAX_SEGMENT_STARS);
    // Such a line made a backtracking RegExp take seconds to minutes on one 60-character name.
    const lines = [`**/${star}b`, `${star}b/`, `**/x/${star}b`, `**/${"?".repeat(30)}${star}c`];
    const names = Array.from({ length: 200 }, (_, i) => `${"a".repeat(60 + (i % 40))}${i}`);
    writeTree(workspace, {
      ...Object.fromEntries(names.map((name) => [`d/${name}`, "x"])),
      [`d/${"a".repeat(60)}b`]: "matches",
      ".raftbackupignore": lines.join("\n"),
    });
    const started = performance.now();
    const listing = await listWorkspace(workspace);
    const skip = await readAgentMigrationWalkSkip(workspace);
    for (let i = 0; i < 2_000; i += 1) skip(`d/${"a".repeat(250)}${i}`, false);
    const elapsed = performance.now() - started;
    assert.deepEqual(listing.excludedIgnored.map((entry) => entry.path), [`d/${"a".repeat(60)}b`]);
    assert.deepEqual(listing.ignoreLinesNotApplied, []);
    assert.ok(elapsed < 2_000, `took ${elapsed}ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#27: segment globs: `*` and `?` within one name, one character for a surrogate pair", () => {
  const ws = "/w";
  const matches = (line: string, relativePath: string, isDirectory = false) => {
    const parsed = parseAgentMigrationIgnoreLine(line, ws);
    assert.equal(parsed.kind, "pattern", line);
    return agentMigrationIgnorePatternMatches(parsed.kind === "pattern" ? parsed.pattern : null!, relativePath, isDirectory);
  };
  assert.equal(matches("*.log", "a.log"), true);
  assert.equal(matches("*.log", ".log"), true);
  assert.equal(matches("*.log", "a.log.1"), false);
  assert.equal(matches("a*b*c", "abc"), true);
  assert.equal(matches("a*b*c", "aXbYbZc"), true);
  assert.equal(matches("a*b*c", "aXbYcZ"), false);
  assert.equal(matches("a*a*b", "aaaaab"), true);
  assert.equal(matches("a*a*b", "ab"), false);
  assert.equal(matches("wt-?", "wt-a"), true);
  assert.equal(matches("wt-?", "wt-ab"), false);
  assert.equal(matches("wt-?", "wt-😀"), true);
  assert.equal(matches("wt-??", "wt-😀"), false);
  assert.equal(matches("*?x", "😀x"), true);
  assert.equal(matches("x*", "x"), true);
  assert.equal(matches("**/a/b*", "p/q/a/bc"), true);
  assert.equal(matches("**/a/b*", "p/q/xa/bc"), false);
  assert.equal(matches("work/*/out", "work/x/out"), true);
  assert.equal(matches("work/*/out", "work/x/y/out"), false);
  assert.equal(matches("wt-*/", "wt-a", false), false);
  assert.equal(matches("wt-*/", "wt-a", true), true);
});

test("Kirby's lines: a [...] class in .raftbackupignore and patterns in .raftmigrateignore exclude what they match", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-kirby");
  try {
    writeTree(workspace, {
      "work/anatomy-proto/shots1/a.png": "a".repeat(10),
      "work/anatomy-proto/shots42-final/b.png": "b".repeat(20),
      "work/anatomy-proto/shots/c.png": "shots without a digit: moves",
      "work/anatomy-proto/shotsx/d.png": "moves",
      "work/anatomy-proto/src/e.ts": "moves",
      "hero-shots/f.png": "f".repeat(30),
      "hero-shots-raw/g.png": "g".repeat(40),
      "camera-raw/h.dng": "h".repeat(50),
      "keep/i.txt": "moves",
      ".raftbackupignore": "work/anatomy-proto/shots[0-9]*\n",
      ".raftmigrateignore": "*-shots\n*-shots-raw\n*-raw\n",
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual(ignoredBySource(listing), [
      { path: "camera-raw", source: "legacyFile", wildcard: true },
      { path: "hero-shots", source: "legacyFile", wildcard: true },
      { path: "hero-shots-raw", source: "legacyFile", wildcard: true },
      { path: "work/anatomy-proto/shots1", source: "agentFile", wildcard: true },
      { path: "work/anatomy-proto/shots42-final", source: "agentFile", wildcard: true },
    ]);
    assert.deepEqual([...listing.listed].sort(), [
      ".raftbackupignore",
      ".raftmigrateignore",
      "keep/i.txt",
      "work/anatomy-proto/shots/c.png",
      "work/anatomy-proto/shotsx/d.png",
      "work/anatomy-proto/src/e.ts",
    ]);
    assert.deepEqual(listing.ignoreLinesNotApplied, []);
    assert.deepEqual(await readAgentMigrationAgentIgnoreLinesNotApplied(workspace), []);
    // The Cleaner reads the same rules.
    const walkSkip = await readAgentMigrationWalkSkip(workspace);
    assert.equal(walkSkip("work/anatomy-proto/shots7", true), true);
    assert.equal(walkSkip("work/anatomy-proto/shots", true), false);
    const topLevelSkip = await readAgentMigrationTopLevelSkip(workspace);
    assert.equal(topLevelSkip("b-roll-raw"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("[...] classes: members, ranges, negation, a ] first, one character of one name", () => {
  const ws = "/w";
  const matches = (line: string, relativePath: string, isDirectory = false) => {
    const parsed = parseAgentMigrationIgnoreLine(line, ws);
    assert.equal(parsed.kind, "pattern", line);
    return agentMigrationIgnorePatternMatches(parsed.kind === "pattern" ? parsed.pattern : null!, relativePath, isDirectory);
  };
  assert.equal(matches("log[abc].txt", "loga.txt"), true);
  assert.equal(matches("log[abc].txt", "logd.txt"), false);
  assert.equal(matches("log[abc].txt", "logab.txt"), false, "one character");
  assert.equal(matches("log[abc].txt", "log.txt"), false, "exactly one character");
  assert.equal(matches("run-[0-9a-f]", "run-7"), true);
  assert.equal(matches("run-[0-9a-f]", "run-c"), true);
  assert.equal(matches("run-[0-9a-f]", "run-g"), false);
  assert.equal(matches("run-[0-9a-f]", "run-A"), false, "case-sensitive");
  assert.equal(matches("run-[!0-9]", "run-x"), true);
  assert.equal(matches("run-[!0-9]", "run-5"), false);
  assert.equal(matches("run-[^0-9]", "run-x"), true);
  assert.equal(matches("run-[^0-9]", "run-5"), false);
  assert.equal(matches("x[]a]", "x]"), true, "a ] first is a member");
  assert.equal(matches("x[]a]", "xa"), true);
  assert.equal(matches("x[!]a]", "x]"), false);
  assert.equal(matches("x[!]a]", "xb"), true);
  assert.equal(matches("x[-a]", "x-"), true, "a - first is a member");
  assert.equal(matches("x[a-]", "x-"), true, "a - last is a member");
  assert.equal(matches("x[a-]", "xb"), false);
  assert.equal(matches("x[*?]", "x*"), true, "* and ? in a class are members");
  assert.equal(matches("x[*?]", "xy"), false);
  assert.equal(matches("x[😀]", "x😀"), true, "a surrogate pair is one character");
  assert.equal(matches("x[!a]", "x😀"), true);
  assert.equal(matches("x[!a]y", "x😀y"), true);
  assert.equal(matches("build-*[0-9]", "build-12"), true);
  assert.equal(matches("build-*[0-9]", "build-1x"), false);
  // A class matches one character of one name: never `/`, never across segments.
  assert.equal(matches("a[!x]b", "a/b"), false);
  assert.equal(matches("work/[!x]*", "work/a/b"), false);
  assert.equal(matches("**/shots[0-9]*/", "p/q/shots3", true), true);
  assert.equal(matches("**/shots[0-9]*/", "p/q/shots3", false), false);
});

test("[...] classes: what stays unsupported, too broad, or always moved", () => {
  const ws = "/w";
  const text = (line: string) => {
    const parsed = parseAgentMigrationIgnoreLine(line, ws);
    return parsed.kind === "pattern" ? `pattern:${parsed.pattern.text}`
      : parsed.kind === "path" ? `path:${parsed.path}`
        : parsed.kind === "unsupported" ? `unsupported:${parsed.reason}` : parsed.kind;
  };
  assert.equal(text("work/anatomy-proto/shots[0-9]*"), "pattern:work/anatomy-proto/shots[0-9]*");
  assert.equal(text("./data/[ab]/"), "pattern:data/[ab]/");
  assert.equal(text("**/run-[!0-9]"), "pattern:**/run-[!0-9]");
  // Unterminated, nested, reversed, or `]` / `!` outside a class: not applied.
  for (const line of ["data/[ab", "data/[", "x[]", "x[!]", "x[a/b]", "x[[:digit:]]", "x[[]", "x[z-a]", "x]", "a]b*", "x!*", "!x*", "[a-z]\\*"]) {
    assert.equal(text(line), "unsupported:pattern", line);
  }
  // A class counts as a wildcard: alone with `*`, `?` and dots it matches nearly every name.
  for (const broad of ["[a-z]*", "[a-z]", "**/[!.]*", "*.[ch]", "[0-9]*/*", "*/[a-z]*"]) {
    assert.equal(text(broad), "unsupported:too_broad", broad);
  }
  assert.equal(text("work/[0-9]*"), "pattern:work/[0-9]*", "a literal segment narrows it");
  assert.equal(text("x[0-9]*"), "pattern:x[0-9]*", "a literal in the segment narrows it");
  // The per-segment caps count a class's characters too.
  assert.equal(text(`x[${"a".repeat(AGENT_MIGRATION_IGNORE_MAX_SEGMENT_CHARS)}]`), "unsupported:pattern");
  // Matching only an always-moved name or a parent of one: reported as always moved.
  for (const line of ["MEMORY.[m]d", "[M]EMORY.md", "MEMORY.m[a-z]", "[!x]EMORY.md", ".raftbackupignor[e]", ".raft/activit[y]", "[n]otes/*", "note[s]/x", ".raf[t]"]) {
    assert.equal(text(line), "forcedKeep", line);
  }
  assert.equal(text("MEMORY.[m]*"), "pattern:MEMORY.[m]*", "with `*` it also matches other names; MEMORY.md is guarded at match time");
  assert.equal(text("notes[0-9]"), "pattern:notes[0-9]", "matches no protected name");
});

test("[...] classes never exclude MEMORY.md, notes/ or .raft/activity at match time", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-class-protected");
  try {
    writeTree(workspace, {
      "MEMORY.md": "memory\n",
      "MEMORY.mdx": "not protected",
      "notes/a.md": "note",
      ".raft/activity/log.jsonl": "activity",
      ".raft/cache/c.bin": "cache",
      ".raftbackupignore": ["MEMORY.[m]*", "[n]o*", ".raft/[a-z]*", "**/[a]ctivity"].join("\n"),
      ".raftmigrateignore": ["MEMORY.[m]d", "[n]otes/*"].join("\n"),
    });
    const listing = await listWorkspace(workspace);
    assert.deepEqual(listing.excludedIgnored.map((entry) => entry.path).sort(), [".raft/cache", "MEMORY.mdx"]);
    for (const moved of ["MEMORY.md", "notes/a.md", ".raft/activity/log.jsonl", ".raftbackupignore", ".raftmigrateignore"]) {
      assert.equal(listing.listed.includes(moved), true, moved);
    }
    assert.deepEqual(listing.ignoreLinesNotApplied, [
      { source: "legacyFile", line: "MEMORY.[m]d", reason: "always_moved" },
      { source: "legacyFile", line: "[n]otes/*", reason: "always_moved" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pathological class glob matches in linear time", async () => {
  const root = tempRoot();
  const workspace = path.join(root, "agent-class-pathological");
  try {
    const star = "*[a]".repeat(AGENT_MIGRATION_IGNORE_MAX_SEGMENT_STARS);
    const wide = `[${"bcdefghijklmnopqrstuvwxyz".repeat(8)}]`;
    const lines = [`**/${star}b`, `**/${star}${wide}c`];
    const names = Array.from({ length: 200 }, (_, i) => `${"a".repeat(60 + (i % 40))}${i}`);
    writeTree(workspace, {
      ...Object.fromEntries(names.map((name) => [`d/${name}`, "x"])),
      [`d/${"a".repeat(60)}b`]: "matches",
      ".raftbackupignore": lines.join("\n"),
    });
    const started = performance.now();
    const listing = await listWorkspace(workspace);
    const skip = await readAgentMigrationWalkSkip(workspace);
    for (let i = 0; i < 2_000; i += 1) skip(`d/${"a".repeat(250)}${i}`, false);
    const elapsed = performance.now() - started;
    assert.deepEqual(listing.excludedIgnored.map((entry) => entry.path), [`d/${"a".repeat(60)}b`]);
    assert.deepEqual(listing.ignoreLinesNotApplied, []);
    assert.ok(elapsed < 2_000, `took ${elapsed}ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#27: the summary names the first lines not applied and counts them all, only when asked to", () => {
  const lines = Array.from({ length: 12 }, (_, i) => ({ source: "agentFile" as const, line: `bad-${i}/[x]`, reason: "pattern" as const }));
  const base = {
    includedFileCount: 1,
    includedBytes: 1,
    memoryMdPresent: true,
    notesPresent: false,
    excludedRegenerable: [],
  };
  const summary = summarizeAgentMigrationTransfer({ ...base, ignoreLinesNotApplied: lines });
  assert.equal(summary.ignoreLinesNotApplied?.count, 12);
  assert.deepEqual(summary.ignoreLinesNotApplied?.lines, lines.slice(0, 10));
  assert.equal("ignoreLinesNotApplied" in summarizeAgentMigrationTransfer(base), false, "an older Server gets no new field");
  assert.equal("ignoreLinesNotApplied" in summarizeAgentMigrationTransfer({ ...base, ignoreLinesNotApplied: [] }), false);
});


// Archer, #17755 2. RED proof (on Linux, where both names can exist): with the
// walk sorting by bare localeCompare, the listed pair follows readdir's order.
test("walk order: names localeCompare calls equal (NFC and NFD) are ordered by code unit, never by readdir", async () => {
  const nfc = "caf\u00e9.md";
  const nfd = "cafe\u0301.md";
  assert.equal(nfc.localeCompare(nfd), 0, "the pair collates equal");
  const expected = nfc < nfd ? [nfc, nfd] : [nfd, nfc];
  assert.deepEqual([nfc, nfd].sort(compareAgentMigrationWalkNames), expected);
  assert.deepEqual([nfd, nfc].sort(compareAgentMigrationWalkNames), expected);
  assert.equal(Math.sign(compareAgentMigrationWalkNames(nfc, nfd)), -Math.sign(compareAgentMigrationWalkNames(nfd, nfc)));
  // The walk and pass 2's merge order agree on whole paths too.
  assert.equal(Math.sign(compareAgentMigrationWalkOrder(`d/${nfc}`, `d/${nfd}`)), Math.sign(compareAgentMigrationWalkNames(nfc, nfd)));

  // On a file system that keeps both names apart (Linux ext4; not APFS), the walk lists them in that order.
  const root = tempRoot();
  mkdirSync(root, { recursive: true });
  try {
    writeFileSync(path.join(root, nfd), "nfd\n");
    writeFileSync(path.join(root, nfc), "nfc\n");
    const { listed } = await listWorkspace(root);
    const pair = listed.filter((entry) => entry.normalize("NFC") === nfc);
    if (pair.length === 2) assert.deepEqual(pair, expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
