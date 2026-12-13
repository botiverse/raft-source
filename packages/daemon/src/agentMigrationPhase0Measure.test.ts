import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AgentMigrationChangeComparer,
  AgentMigrationChangeListingWriter,
  AgentMigrationHashMeter,
  AgentMigrationMovedClassTally,
  compareAgentMigrationWalkOrder,
  isAgentMigrationGitMetadataPath,
} from "./agentMigrationPhase0Measure";

function fakeStat(input: { size: number; mtimeMs?: number; ctimeMs?: number; ino: number; symlink?: boolean; directory?: boolean }): Stats {
  return {
    size: input.size,
    mtimeMs: input.mtimeMs ?? 1_000,
    ctimeMs: input.ctimeMs ?? 1_000,
    ino: input.ino,
    isFile: () => !input.symlink && !input.directory,
    isSymbolicLink: () => input.symlink === true,
    isDirectory: () => input.directory === true,
  } as Stats;
}

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-phase0-measure-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("walk order: each directory's names by localeCompare, a directory's entries where its name sorts", () => {
  const walked = ["a.txt", "B/x", "B/y/z", "b.txt", "c/d", "c.md"];
  const sorted = [...walked].sort(compareAgentMigrationWalkOrder);
  // localeCompare per segment: "a.txt" < "B" < "b.txt" < "c" < "c.md"; "B/..." stays together.
  assert.deepEqual(sorted, ["a.txt", "B/x", "B/y/z", "b.txt", "c/d", "c.md"]);
  assert.equal(compareAgentMigrationWalkOrder("x/y", "x/y"), 0);
  assert.ok(compareAgentMigrationWalkOrder("x", "x/y") < 0, "a file before what a same-named directory would hold");
});

test("git metadata: inside any .git directory, or a worktree's .git file", () => {
  for (const yes of [".git", ".git/HEAD", "repo/.git", "repo/.git/objects/ab/cd", "a/b/.git"]) assert.equal(isAgentMigrationGitMetadataPath(yes), true, yes);
  for (const no of [".gitignore", "repo/.github/workflows/x.yml", "repo/x.git", "repo/.gitmodules", "git/HEAD"]) assert.equal(isAgentMigrationGitMetadataPath(no), false, no);
});

test("the change listing is written outside the workspace, private, and compared in step with the packing walk", async () => {
  await withRoot(async (root) => {
    const filePath = path.join(root, "migrations", "m", "g", "change-measure.ndjson");
    const packStartedAtMs = 1_000 * 60_000;
    const minutesAgo = (minutes: number) => packStartedAtMs - minutes * 60_000;
    const writer = await AgentMigrationChangeListingWriter.create(filePath);
    // Enough lines to cross the reader's chunk boundary more than once.
    const unchanged = Array.from({ length: 20_000 }, (_, index) => `bulk/${String(index).padStart(6, "0")}.txt`);
    const first: Array<[string, Stats | null]> = [
      ["a-link", fakeStat({ size: 4, ino: 1, symlink: true, ctimeMs: minutesAgo(90) })],
      ["b-moved-from", fakeStat({ size: 40, ino: 2 })],
      ...unchanged.map((name, index) => [name, fakeStat({ size: 10, ino: 1_000 + index, ctimeMs: minutesAgo(90) })] as [string, Stats]),
      ["c-dir", fakeStat({ size: 0, ino: 3, directory: true })],
      ["d-gone", fakeStat({ size: 5, ino: 4 })],
      ["e-mtime", fakeStat({ size: 7, ino: 5, mtimeMs: 1, ctimeMs: minutesAgo(8) })],
      ["f-vanished-in-walk", null],
      ["g-replaced", fakeStat({ size: 9, ino: 6 })],
      ["h-type", fakeStat({ size: 3, ino: 7 })],
    ];
    for (const [relativePath, entryStat] of first) await writer.add(relativePath, entryStat);
    const listed = await writer.finish();
    assert.equal(listed.filePath, filePath);
    if (process.platform !== "win32") assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    const lines = (await readFile(filePath, "utf8")).trim().split("\n");
    assert.equal(lines.length, first.length - 2, "a directory and a failed lstat are not listed");
    assert.deepEqual(JSON.parse(lines[0]!), ["a-link", "l", 4, 1_000, minutesAgo(90), 1]);

    const comparer = await AgentMigrationChangeComparer.open({ filePath, listedAtMs: packStartedAtMs - 5_000, packStartedAtMs });
    assert.ok(comparer);
    const second: Array<[string, Stats | null, boolean]> = [
      ["a-link", fakeStat({ size: 4, ino: 1, symlink: true, ctimeMs: minutesAgo(90) }), true],
      ["aa-new", fakeStat({ size: 100, ino: 99, ctimeMs: minutesAgo(1) }), true],
      ...unchanged.map((name, index) => [name, fakeStat({ size: 10, ino: 1_000 + index, ctimeMs: minutesAgo(90) }), true] as [string, Stats, boolean]),
      ["e-mtime", fakeStat({ size: 7, ino: 5, mtimeMs: 2, ctimeMs: minutesAgo(8) }), true],
      ["g-replaced", fakeStat({ size: 9, ino: 60, ctimeMs: minutesAgo(25) }), true],
      ["h-type", fakeStat({ size: 3, ino: 7, symlink: true, ctimeMs: minutesAgo(45) }), true],
      ["i-unreadable", fakeStat({ size: 1, ino: 70, ctimeMs: minutesAgo(1) }), false],
      ["z-moved-to", fakeStat({ size: 40, ino: 2, ctimeMs: minutesAgo(15) }), true],
    ];
    for (const [relativePath, entryStat, moved] of second) await comparer.observe(relativePath, entryStat, moved);
    const measure = await comparer.finish();
    assert.ok(measure);
    assert.equal(measure.windowMs, 5_000);
    assert.ok(Number.isInteger(measure.finishMs) && measure.finishMs! >= 0, "the compare's finish step is timed");
    assert.equal(measure.changedFileCount, 3, "e-mtime, g-replaced, h-type");
    assert.equal(measure.changedBytes, 7 + 9 + 3);
    assert.equal(measure.newFileCount, 3, "aa-new, i-unreadable, z-moved-to");
    assert.equal(measure.newBytes, 100 + 1 + 40);
    assert.equal(measure.deletedFileCount, 2, "b-moved-from, d-gone");
    assert.equal(measure.renamedLikelyFileCount, 1);
    assert.equal(measure.renamedLikelyBytes, 40);
    assert.deepEqual(measure.changedLargest[0], { path: "aa-new", bytes: 100, fileCount: 1 });
    assert.deepEqual(measure.lookback, [
      { minutes: 5, fileCount: 1, bytes: 100 },
      { minutes: 10, fileCount: 2, bytes: 107 },
      { minutes: 20, fileCount: 3, bytes: 147 },
      { minutes: 30, fileCount: 4, bytes: 156 },
      { minutes: 60, fileCount: 5, bytes: 159 },
    ], "moved entries only, by ctime before the pack started");
  });
});

test("a listing that cannot be read drops the change measure, and never throws", async () => {
  await withRoot(async (root) => {
    assert.equal(await AgentMigrationChangeComparer.open({ filePath: path.join(root, "missing.ndjson"), listedAtMs: 0, packStartedAtMs: 1 }), null);
    const filePath = path.join(root, "bad.ndjson");
    await writeFile(filePath, "[\"a\",\"f\",1,1,1,1]\nnot json\n");
    const comparer = await AgentMigrationChangeComparer.open({ filePath, listedAtMs: 0, packStartedAtMs: 1 });
    assert.ok(comparer);
    await comparer.observe("a", fakeStat({ size: 1, ino: 1 }), true);
    await comparer.observe("b", fakeStat({ size: 1, ino: 2 }), true);
    assert.equal(await comparer.finish(), null);
  });
});

test("a discarded listing is removed", async () => {
  await withRoot(async (root) => {
    const filePath = path.join(root, "state", "change-measure.ndjson");
    const writer = await AgentMigrationChangeListingWriter.create(filePath);
    await writer.add("a", fakeStat({ size: 1, ino: 1 }));
    await writer.discard();
    await assert.rejects(stat(filePath), { code: "ENOENT" });
  });
});

test("the hash meter hashes the bytes it is fed and counts them", () => {
  const meter = new AgentMigrationHashMeter();
  const whole = Buffer.from("hello world");
  assert.equal(meter.hashBuffer(whole), createHash("sha256").update(whole).digest("hex"));
  const file = meter.start();
  file.update(Buffer.from("hello "));
  file.update(Buffer.from("world"));
  assert.equal(file.end(), createHash("sha256").update(whole).digest("hex"));
  assert.equal(meter.start().end(), createHash("sha256").digest("hex"), "an empty file");
  const summary = meter.summarize();
  assert.equal(summary.bytes, 22);
  assert.equal(summary.fileCount, 3);
  assert.ok(Number.isInteger(summary.ms) && summary.ms >= 0);
});

test("class bytes split the included totals into git metadata and the rest", () => {
  const tally = new AgentMigrationMovedClassTally();
  tally.add("repo/.git/HEAD", 20);
  tally.add("wt/.git", 30);
  tally.add("repo/src/a.ts", 500);
  assert.deepEqual(tally.summarize({
    includedFileCount: 4,
    includedBytes: 600,
    regenerable: { fileCount: 9, bytes: 900, complete: false },
    ignored: { fileCount: 0, bytes: 0, complete: true },
  }), {
    regenerable: { fileCount: 9, bytes: 900, partial: true },
    ignored: { fileCount: 0, bytes: 0 },
    gitMetadata: { fileCount: 2, bytes: 50 },
    unique: { fileCount: 2, bytes: 550 },
  });
});
