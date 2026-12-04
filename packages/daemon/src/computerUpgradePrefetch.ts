// #140: `computer:upgrade:prefetch` on a Computer runner (packages/shared
// computerUpgradePrefetch.ts). The runner waits until its agents have been
// quiet for COMPUTER_UPGRADE_PREFETCH_QUIET_MS (read-only quietNow(), as an
// upgrade drain judges quiet), then asks the Computer service to download the
// upgrade (`prefetch`, the service IPC); it records the answer as
// `computer.upgrade.prefetch`. Not quiet: look again every
// COMPUTER_UPGRADE_PREFETCH_RECHECK_MS; still not after
// COMPUTER_UPGRADE_PREFETCH_GIVE_UP_MS: give up (`not_idle`) until the next
// push. The service answering `busy` (an upgrade or another service operation
// is under way) counts as not idle. One target at a time: a push for another
// version replaces the waiting one; a push while the service is downloading is
// `already_running`. A failure is only traced; the Server's next push retries.

import {
  COMPUTER_UPGRADE_PREFETCH_EVENT,
  isComputerUpgradePrefetchVersion,
  type ComputerUpgradePrefetchResult,
} from "@botiverse/raft-shared";
import type { AgentDrainProgress } from "./agentDrain";

export const COMPUTER_UPGRADE_PREFETCH_RECHECK_MS = 10 * 60_000;
export const COMPUTER_UPGRADE_PREFETCH_QUIET_MS = 2 * 60_000;
/** While quiet, how often the quiet is looked at again until it has lasted COMPUTER_UPGRADE_PREFETCH_QUIET_MS. */
export const COMPUTER_UPGRADE_PREFETCH_QUIET_SAMPLE_MS = 15_000;
export const COMPUTER_UPGRADE_PREFETCH_GIVE_UP_MS = 24 * 60 * 60_000;

export interface ComputerUpgradePrefetchWaiterDeps {
  /** Every agent host's quiet now; null when this runner cannot tell (no hosts that know it). */
  quietNow(): AgentDrainProgress | null;
  /** Ask the service; resolves with its result (it never runs anything). */
  prefetch(targetVersion: string): Promise<ComputerUpgradePrefetchResult>;
  recordEvent(name: string, attrs: Record<string, unknown>): void;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
  /** This runner runs in privacy mode: no prefetch (the Server does not send it then either). */
  privacyMode(): boolean;
}

interface Waiting {
  targetVersion: string;
  sinceMs: number;
  quietSinceMs: number | null;
  timer: unknown;
}

export class ComputerUpgradePrefetchWaiter {
  private waiting: Waiting | null = null;
  private running: string | null = null;
  private stopped = false;

  constructor(private readonly deps: ComputerUpgradePrefetchWaiterDeps) {}

  /** A `computer:upgrade:prefetch` frame. */
  request(targetVersion: unknown): void {
    if (this.stopped) return;
    const version = typeof targetVersion === "string" ? targetVersion : "";
    if (!isComputerUpgradePrefetchVersion(targetVersion)) return this.record({ outcome: "skipped", reason: "invalid_version", targetVersion: version.slice(0, 64) });
    if (this.deps.privacyMode()) return this.record({ outcome: "skipped", reason: "privacy_mode", targetVersion });
    if (this.running !== null) return this.record({ outcome: "skipped", reason: "already_running", targetVersion });
    if (this.waiting) {
      // The latest target wins; the wait already under way goes on.
      this.waiting.targetVersion = targetVersion;
      return;
    }
    this.waiting = { targetVersion, sinceMs: this.deps.now(), quietSinceMs: null, timer: null };
    this.check();
  }

  stop(): void {
    this.stopped = true;
    if (this.waiting?.timer) this.deps.clearTimeout(this.waiting.timer);
    this.waiting = null;
  }

  /** Tests and diagnostics: the target waited for, or being downloaded. */
  state(): { waitingFor: string | null; running: string | null } {
    return { waitingFor: this.waiting?.targetVersion ?? null, running: this.running };
  }

  private schedule(waiting: Waiting, ms: number): void {
    waiting.timer = this.deps.setTimeout(() => {
      if (this.waiting === waiting) this.check();
    }, ms);
    (waiting.timer as { unref?: () => void } | null)?.unref?.();
  }

  private check(): void {
    const waiting = this.waiting;
    if (!waiting || this.stopped) return;
    const now = this.deps.now();
    if (now - waiting.sinceMs >= COMPUTER_UPGRADE_PREFETCH_GIVE_UP_MS) {
      this.waiting = null;
      return this.record({ outcome: "skipped", reason: "not_idle", targetVersion: waiting.targetVersion, durationMs: now - waiting.sinceMs });
    }
    let quiet = false;
    try {
      const progress = this.deps.quietNow();
      quiet = progress !== null && progress.notQuiet.length === 0;
    } catch {
      quiet = false;
    }
    if (!quiet) {
      waiting.quietSinceMs = null;
      return this.schedule(waiting, COMPUTER_UPGRADE_PREFETCH_RECHECK_MS);
    }
    waiting.quietSinceMs ??= now;
    if (now - waiting.quietSinceMs < COMPUTER_UPGRADE_PREFETCH_QUIET_MS) {
      return this.schedule(waiting, COMPUTER_UPGRADE_PREFETCH_QUIET_SAMPLE_MS);
    }
    this.waiting = null;
    void this.run(waiting);
  }

  private async run(waiting: Waiting): Promise<void> {
    const targetVersion = waiting.targetVersion;
    this.running = targetVersion;
    const startedAtMs = this.deps.now();
    let result: ComputerUpgradePrefetchResult;
    try {
      result = await this.deps.prefetch(targetVersion);
    } catch {
      // The service could not be asked (its IPC is down, or it is an older one without `upgrade-prefetch`).
      result = { outcome: "failed", errorCode: "prefetch_service_unavailable", bytes: 0, durationMs: this.deps.now() - startedAtMs, targetVersion };
    } finally {
      this.running = null;
    }
    if (this.stopped) return;
    if (result.outcome === "skipped" && result.reason === "busy") {
      // The service is upgrading or restarting: wait as for busy agents, within the same give-up window.
      if (!this.waiting) {
        this.waiting = { ...waiting, quietSinceMs: null, timer: null };
        this.schedule(this.waiting, COMPUTER_UPGRADE_PREFETCH_RECHECK_MS);
      }
      return;
    }
    this.record(result);
  }

  private record(result: Partial<ComputerUpgradePrefetchResult> & Pick<ComputerUpgradePrefetchResult, "outcome" | "targetVersion">): void {
    this.deps.recordEvent(COMPUTER_UPGRADE_PREFETCH_EVENT, {
      outcome: result.outcome,
      target_version: result.targetVersion,
      bytes: result.bytes ?? 0,
      duration_ms: result.durationMs ?? 0,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.errorCode ? { error_code: result.errorCode } : {}),
      ...(result.installerDownload ? { installer_download: result.installerDownload } : {}),
      ...(result.sidecarDownload ? { sidecar_download: result.sidecarDownload } : {}),
      ...(result.candidateDownload ? { candidate_download: result.candidateDownload } : {}),
    });
  }
}
