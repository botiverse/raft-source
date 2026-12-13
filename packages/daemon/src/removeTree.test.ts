import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fsErrorCode, removeTree } from "./removeTree";

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "raft-remove-tree-"));
  try {
    await fn(root);
  } finally {
    await chmodTreeWritable(root);
    await rm(root, { recursive: true, force: true });
  }
}

/** Test cleanup only: undo whatever the test left read-only. */
async function chmodTreeWritable(dir: string): Promise<void> {
  const info = await lstat(dir).catch(() => null);
  if (!info?.isDirectory()) return;
  await chmod(dir, 0o755).catch(() => undefined);
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await chmodTreeWritable(path.join(dir, entry.name));
  }
}

/** A Go module cache: read-only files in read-only directories, nested. */
async function readOnlyModuleCache(root: string): Promise<void> {
  const leaf = path.join(root, "pkg", "mod", "golang.org", "x", "sys@v0.1.0", "unix");
  await mkdir(leaf, { recursive: true });
  await writeFile(path.join(leaf, "syscall.go"), "package unix\n");
  await chmod(path.join(leaf, "syscall.go"), 0o444);
  for (let dir = leaf; dir !== root; dir = path.dirname(dir)) await chmod(dir, 0o555);
}

test("removeTree removes a tree whose nested directories are read-only", async () => {
  await withRoot(async (root) => {
    const target = path.join(root, "backup");
    await readOnlyModuleCache(target);
    await writeFile(path.join(target, "MEMORY.md"), "x");
    await chmod(target, 0o555);

    await removeTree(target);

    assert.deepEqual(await readdir(root), []);
  });
});

test("removeTree never follows or chmods a symlink pointing outside the target", async () => {
  await withRoot(async (root) => {
    const outside = path.join(root, "outside");
    await mkdir(path.join(outside, "keep"), { recursive: true });
    await writeFile(path.join(outside, "keep", "file"), "keep");
    await chmod(path.join(outside, "keep"), 0o555);
    await chmod(outside, 0o555);
    const target = path.join(root, "backup");
    await readOnlyModuleCache(target);
    await chmod(target, 0o755);
    await symlink(outside, path.join(target, "link-to-outside"));
    await symlink(path.join(outside, "keep", "file"), path.join(target, "link-to-file"));
    // Read-only, so the first rm fails and the chmod walk runs.
    await chmod(target, 0o555);

    await removeTree(target);

    assert.deepEqual(await readdir(root), ["outside"]);
    assert.equal((await stat(outside)).mode & 0o777, 0o555);
    assert.equal((await stat(path.join(outside, "keep"))).mode & 0o777, 0o555);
    assert.equal(await readdir(path.join(outside, "keep")).then((names) => names.join()), "file");
  });
});

test("removeTree on a symlink removes the link only", async () => {
  await withRoot(async (root) => {
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "file"), "keep");
    await chmod(outside, 0o555);
    await symlink(outside, path.join(root, "link"));

    await removeTree(path.join(root, "link"));

    assert.deepEqual(await readdir(root), ["outside"]);
    assert.equal((await stat(outside)).mode & 0o777, 0o555);
  });
});

test("removeTree surfaces what the retry cannot fix, and a missing target is fine", async () => {
  await withRoot(async (root) => {
    // The parent is outside the target: it stays read-only, so removal fails.
    const parent = path.join(root, "parent");
    await mkdir(path.join(parent, "target"), { recursive: true });
    await chmod(parent, 0o555);

    const error = await removeTree(path.join(parent, "target")).then(() => null, (caught: unknown) => caught);
    assert.ok(error, "removal under a read-only parent must fail");
    assert.match(fsErrorCode(error), /^(EACCES|EPERM)$/u);
    assert.equal((await stat(parent)).mode & 0o777, 0o555);

    await removeTree(path.join(root, "missing"));
  });
});
