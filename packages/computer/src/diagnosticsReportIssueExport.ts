// The report-issue diagnostics bundle (#132, PR 3, daemon half): the one
// place a SERVER can make this Computer pack a diagnostics zip. The runner
// (daemon) gets this as a hook from the service (service.ts), so what the
// server may influence is exactly what reaches here: a time window. Never a
// file name, a path, a desktop-log directory or another server's id — the
// server id is the runner's own attachment (`creds.serverId`), bound by the
// Computer when the hook is made, so only `servers/<that id>/` runner logs
// go in (exportDiagnostics' `serverId`), and none of the machine-wide service
// log or installer records, which name the machine's other servers (S-7).
//
// Machine-wide (per Raft home, i.e. per Computer install), because one
// machine may run a runner for several servers:
//   - at most DIAGNOSTICS_REPORT_ISSUE_MAX_PER_HOUR bundles per rolling hour
//     (`diagnostics_rate_limited`), counted when packing starts;
//   - one at a time (`diagnostics_busy`): an exclusive lock file held from
//     packing until the caller's `cleanup()` after the upload; a lock whose
//     owner process is gone, or older than the stale bound, is taken over.
// The zip is written into a private directory (0700) under the Computer
// directory, never into the user's own `diagnostics/` (which keeps the last 5
// local exports); the caller uploads it and then calls `cleanup()`. Leftovers
// of a crashed runner are removed on the next request.
import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR } from "@botiverse/raft-shared";
import {
  exportDiagnostics,
  type DiagnosticsWindow,
  type ExportDiagnosticsOptions,
  type ExportDiagnosticsResult,
} from "./diagnosticsExport";
import { isProcessAlive } from "./internal/process-primitives";
import { computerDir, isValidServerId } from "./paths";

export const DIAGNOSTICS_REPORT_ISSUE_MAX_PER_HOUR = FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR;
const HOUR_MS = 60 * 60 * 1000;
/** A lock older than this is a leftover (packing takes seconds, the upload is bounded well below this). */
export const DIAGNOSTICS_REPORT_ISSUE_LOCK_STALE_MS = 10 * 60 * 1000;

export type ReportIssueDiagnosticsRefusal = "diagnostics_rate_limited" | "diagnostics_busy";

export type ReportIssueDiagnosticsExport =
  | {
      ok: true;
      /** The zip to upload; private, removed by `cleanup()`. */
      path: string;
      zipBytes: number;
      /** The size cap left files out (listed in the zip's manifest). */
      truncated: boolean;
      manifest: ExportDiagnosticsResult["manifest"];
      /** Remove the zip and release the machine's lock. Idempotent; never throws. */
      cleanup: () => Promise<void>;
    }
  | { ok: false; code: ReportIssueDiagnosticsRefusal; retryAfterMs?: number };

export interface ReportIssueDiagnosticsDeps {
  now?: () => Date;
  /** Tests: the packer (defaults to exportDiagnostics). */
  exportImpl?: (slockHome: string, opts: ExportDiagnosticsOptions) => Promise<ExportDiagnosticsResult>;
  /** Tests: process liveness for the lock's owner. */
  isAlive?: (pid: number) => boolean;
  pid?: number;
}

export function reportIssueDiagnosticsDir(slockHome: string): string {
  return path.join(computerDir(slockHome), "diagnostics-report-issue");
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${dir} is not a plain directory`);
  // mkdir leaves an existing directory's mode alone.
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

interface LockBody {
  pid: number;
  startedAt: number;
  nonce: string;
}

async function readLock(lockPath: string): Promise<LockBody | null> {
  try {
    const parsed = JSON.parse(await readFile(lockPath, "utf8")) as Partial<LockBody>;
    if (typeof parsed.pid === "number" && typeof parsed.startedAt === "number" && typeof parsed.nonce === "string") {
      return { pid: parsed.pid, startedAt: parsed.startedAt, nonce: parsed.nonce };
    }
  } catch {
    // missing or corrupt
  }
  return null;
}

/**
 * Every runner of a Computer is a resident core in the ONE service process,
 * so most contention is in-process: acquisition is serialized per lock path
 * here, and the nonces this process holds tell its own live locks from a
 * lock a previous process with the same pid left behind.
 */
const heldNonces = new Set<string>();
const acquireChains = new Map<string, Promise<unknown>>();

function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = acquireChains.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => undefined);
  acquireChains.set(key, tail);
  void tail.then(() => {
    if (acquireChains.get(key) === tail) acquireChains.delete(key);
  });
  return run;
}

/** A corrupt lock (cannot be half-written: it is linked into place whole) counts as stale only once it is this old. */
const CORRUPT_LOCK_GRACE_MS = 5_000;

/**
 * Exclusive packing lock; null when another live request holds it. The body
 * is written to a private temp file first and hard-linked into place, so the
 * lock file never exists without its body (link fails with EEXIST atomically).
 * A stale lock is moved aside by rename and checked to be the one judged
 * stale before it is removed.
 */
function acquireLock(lockPath: string, deps: Required<Pick<ReportIssueDiagnosticsDeps, "isAlive" | "pid">>, nowMs: number): Promise<(() => Promise<void>) | null> {
  return serialized(lockPath, async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const nonce = randomUUID();
      const tmp = `${lockPath}.${nonce}.tmp`;
      await writeFile(tmp, JSON.stringify({ pid: deps.pid, startedAt: nowMs, nonce } satisfies LockBody), { mode: 0o600, flag: "wx" });
      let linked = false;
      try {
        await link(tmp, lockPath);
        linked = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS") {
          // A filesystem without hard links (FAT, some network mounts): an
          // exclusive create, then the body. In-process acquisition is
          // serialized above, so only another process could see it empty
          // (a corrupt lock is not stale within its grace period).
          linked = await createExclusive(lockPath, JSON.stringify({ pid: deps.pid, startedAt: nowMs, nonce } satisfies LockBody));
        } else if (code !== "EEXIST") {
          throw err;
        }
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
      if (linked) {
        heldNonces.add(nonce);
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          // The nonce stays "held" until the file is gone, so a concurrent
          // acquirer sees a live lock (busy), never a leftover to take over.
          try {
            if ((await readLock(lockPath))?.nonce === nonce) await unlink(lockPath).catch(() => undefined);
          } finally {
            heldNonces.delete(nonce);
          }
        };
      }
      const held = await readLock(lockPath);
      let stale: boolean;
      if (!held) {
        const info = await lstat(lockPath).catch(() => null);
        stale = !info || nowMs - info.mtimeMs > CORRUPT_LOCK_GRACE_MS;
      } else {
        stale = nowMs - held.startedAt > DIAGNOSTICS_REPORT_ISSUE_LOCK_STALE_MS
          || (held.pid === deps.pid ? !heldNonces.has(held.nonce) : !deps.isAlive(held.pid));
      }
      if (!stale) return null;
      const aside = `${lockPath}.stale-${randomUUID()}`;
      try {
        await rename(lockPath, aside);
      } catch {
        continue; // gone already: try to create again
      }
      const moved = await readLock(aside);
      if ((moved?.nonce ?? null) !== (held?.nonce ?? null)) {
        // Another process replaced it in between: put that live lock back and
        // back off. If a third one took the path meanwhile, the moved lock is
        // left aside (not deleted) rather than dropping a live lock.
        if (await link(aside, lockPath).then(() => true, () => false)) await unlink(aside).catch(() => undefined);
        return null;
      }
      await unlink(aside).catch(() => undefined);
    }
    return null;
  });
}

async function createExclusive(file: string, body: string): Promise<boolean> {
  try {
    await writeFile(file, body, { mode: 0o600, flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

async function readHistory(historyPath: string): Promise<number[]> {
  try {
    const parsed = JSON.parse(await readFile(historyPath, "utf8")) as { startedAt?: unknown };
    return Array.isArray(parsed.startedAt) ? parsed.startedAt.filter((v): v is number => typeof v === "number" && Number.isFinite(v)) : [];
  } catch {
    return [];
  }
}

async function writeHistory(historyPath: string, startedAt: number[]): Promise<void> {
  const tmp = `${historyPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify({ startedAt }), { mode: 0o600, flag: "wx" });
  await rename(tmp, historyPath);
}

/**
 * What a crashed request left behind (the lock is ours, so none of it is in
 * use). Lock temp files are not swept: a concurrent acquirer may be about to
 * link one, and its own `finally` removes it.
 */
async function removeLeftoverZips(dir: string): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(names.filter((name) => /^bundle-[0-9a-f-]{36}\.zip$/.test(name)
    || (name.startsWith("history.json.") && name.endsWith(".tmp"))
    || /^packing\.lock\.stale-[0-9a-f-]{36}$/.test(name))
    .map((name) => rm(path.join(dir, name), { force: true }).catch(() => undefined)));
}

/**
 * Pack this server's report-issue bundle for `window`. Refuses (never throws
 * for) a busy machine or a spent hourly budget; other failures (an invalid
 * window, an unwritable directory) throw.
 */
export async function exportReportIssueDiagnostics(
  slockHome: string,
  serverId: string,
  window: DiagnosticsWindow,
  deps: ReportIssueDiagnosticsDeps = {},
): Promise<ReportIssueDiagnosticsExport> {
  if (!isValidServerId(serverId)) throw new Error(`invalid server id: ${JSON.stringify(serverId)}`);
  const now = deps.now ?? (() => new Date());
  const exportImpl = deps.exportImpl ?? exportDiagnostics;
  const dir = reportIssueDiagnosticsDir(slockHome);
  await ensurePrivateDir(dir);
  const startMs = now().getTime();
  const release = await acquireLock(path.join(dir, "packing.lock"), { isAlive: deps.isAlive ?? isProcessAlive, pid: deps.pid ?? process.pid }, startMs);
  if (!release) return { ok: false, code: "diagnostics_busy" };
  // The lock covers packing AND the caller's upload: it is released by
  // `cleanup()` (or here, when nothing was packed).
  let handedOver = false;
  try {
    await removeLeftoverZips(dir);
    const historyPath = path.join(dir, "history.json");
    // Entries up to an hour in the future are kept (the clock was set back):
    // turning the clock back must not reset the budget.
    const recent = (await readHistory(historyPath)).filter((t) => t > startMs - HOUR_MS && t <= startMs + HOUR_MS).sort((a, b) => a - b);
    if (recent.length >= DIAGNOSTICS_REPORT_ISSUE_MAX_PER_HOUR) {
      const oldest = recent[recent.length - DIAGNOSTICS_REPORT_ISSUE_MAX_PER_HOUR]!;
      return { ok: false, code: "diagnostics_rate_limited", retryAfterMs: Math.min(HOUR_MS, Math.max(0, oldest + HOUR_MS - startMs)) };
    }
    // Counted before packing: a request that fails still spent the machine's effort.
    await writeHistory(historyPath, [...recent, startMs]);
    const zipPath = path.join(dir, `bundle-${randomUUID()}.zip`);
    const result = await exportImpl(slockHome, { window, serverId, outPath: zipPath, now: now() }).catch(async (err: unknown) => {
      await rm(zipPath, { force: true }).catch(() => undefined);
      throw err;
    });
    let cleaned = false;
    handedOver = true;
    return {
      ok: true,
      path: result.path,
      zipBytes: result.zipBytes,
      truncated: result.manifest.skipped.some((s) => s.reason === "size_cap"),
      manifest: result.manifest,
      cleanup: async () => {
        if (cleaned) return;
        cleaned = true;
        await rm(result.path, { force: true }).catch(() => undefined);
        await release();
      },
    };
  } finally {
    if (!handedOver) await release();
  }
}
