import { chmod, lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";

/** errno code of a filesystem error (`EACCES`, `ENOTEMPTY`, ...), or a class name; never a message or path. */
export function fsErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && code.length > 0) return code;
  return error instanceof Error ? error.name : "UNKNOWN";
}

/**
 * `rm -rf` that also removes trees holding read-only directories (a Go module
 * cache is 0555 throughout): on EACCES / EPERM it makes every directory under
 * `target` owner-writable and retries once.
 *
 * The chmod walk stays inside `target`: entries are lstat'ed / read with
 * file types and only real directories are entered or chmod'ed, so a symlink
 * (to a directory or a file, inside or outside the tree) is never followed and
 * its target's mode never changes; `rm` itself removes the link, not its
 * target. Files keep their modes: unlinking needs a writable parent only.
 */
export async function removeTree(target: string): Promise<void> {
  try {
    await rm(target, { recursive: true, force: true });
    return;
  } catch (error) {
    const code = fsErrorCode(error);
    if (code !== "EACCES" && code !== "EPERM") throw error;
  }
  await makeDirectoriesOwnerWritable(target);
  await rm(target, { recursive: true, force: true });
}

async function makeDirectoriesOwnerWritable(root: string): Promise<void> {
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    const info = await lstat(dir).catch(() => null);
    if (!info?.isDirectory()) continue;
    if ((info.mode & 0o700) !== 0o700) {
      // Best effort: whatever still fails surfaces from the retried rm.
      await chmod(dir, (info.mode & 0o7777) | 0o700).catch(() => undefined);
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      // Dirent types come from the entry itself: a symlink is never a directory here.
      if (entry.isDirectory()) pending.push(path.join(dir, entry.name));
    }
  }
}
