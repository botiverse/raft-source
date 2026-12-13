import { createHash } from "node:crypto";

import type { RuntimeModelSet } from "@botiverse/raft-shared";

/** How long `raft worker runtimes` waits for a listing with the parent's env. */
export const WORKER_ENV_MODELS_DEADLINE_MS = 5_000;
/** How long one such listing is reused, per runtime and env. */
export const WORKER_ENV_MODELS_CACHE_MS = 10 * 60_000;

/** Lists a runtime's models with an env overlay: the live list, or null (not live, or none). */
export type WorkerEnvModelLister = (runtimeId: string, env: Readonly<Record<string, string>>) => Promise<RuntimeModelSet | null>;

/**
 * A digest of an env overlay (sorted names and values), so a cache key never
 * holds a value itself.
 */
export function workerEnvDigest(env: Readonly<Record<string, string>>): string {
  const entries = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

/**
 * `raft worker runtimes` for a parent whose runtime this Computer could not
 * list on its own sign-in (dsh with the key only in the agent's Environment
 * Variables): the list read once with the parent's env overlay, the one its
 * launch uses. One listing per (runtime, env digest) for
 * WORKER_ENV_MODELS_CACHE_MS, whatever it answered; a read waits for it at
 * most WORKER_ENV_MODELS_DEADLINE_MS (null meanwhile), and one that finishes
 * later serves the next read.
 */
export class WorkerEnvModelCache {
  private readonly entries = new Map<string, { atMs: number; listing: Promise<RuntimeModelSet | null> }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly deadlineMs: number = WORKER_ENV_MODELS_DEADLINE_MS,
    private readonly keepMs: number = WORKER_ENV_MODELS_CACHE_MS,
  ) {}

  async read(runtimeId: string, env: Readonly<Record<string, string>>, list: WorkerEnvModelLister): Promise<RuntimeModelSet | null> {
    const nowMs = this.now();
    for (const [key, entry] of this.entries) {
      if (nowMs - entry.atMs >= this.keepMs) this.entries.delete(key);
    }
    const key = `${runtimeId}\0${workerEnvDigest(env)}`;
    let entry = this.entries.get(key);
    if (!entry) {
      // A thrown listing answers null, like one that is not live.
      entry = { atMs: nowMs, listing: list(runtimeId, env).catch(() => null) };
      this.entries.set(key, entry);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.deadlineMs);
      timer.unref?.();
    });
    try {
      const set = await Promise.race([entry.listing, deadline]);
      return set && set.models.length > 0 ? set : null;
    } finally {
      clearTimeout(timer);
    }
  }
}
