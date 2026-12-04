// Worker v1: a Worker's object is in its parent's Focus while delegated.
// When a Worker starts, the daemon focuses its object for the parent
// (`POST /internal/agent-api/focus`, as the parent, with its runner
// credential: Raft's own auto-focus pushes a `manual` entry out only once it
// has been quiet for 2 hours, agentFocusService.autoFocusMayLetGo). When
// the delegation ends (an end, a stop, an expiry), it unfocuses it, but only
// if this focus was the daemon's: an object the parent already had in focus
// stays as it was. If this focus pushed one of the parent's own (`manual`)
// entries out past the limit, that entry is focused again once the Worker's
// object is let go, when it is still not focused and there is room (no
// restore pushes anything else out). When the parent itself focuses or
// unfocuses that object, or an entry waiting to come back, during the
// delegation (through its proxy: `parentTouched`), the daemon forgets its
// claim on it: the end leaves the parent's choice as it is.
//
// What the daemon focused is kept on disk (its own WorkerFocusStore, `worker-focus.json`) so
// a crash does not leave it focused: every entry whose Worker no longer holds
// its object is unfocused at the next chance (the end itself, else the
// parent's next session, `flush`).
//
// Focus is best effort and invisible: off for the server, no credential, a
// refusal or a failure changes nothing for the parent and never fails the
// handout; each outcome is `daemon.worker.focus` telemetry. Calls for one
// parent run one at a time, in order, so a quick end-then-start of the same
// object cannot cross.

import { AGENT_FOCUS_DISABLED_CODE } from "@botiverse/raft-shared";
import { WorkerFocusStore } from "./workerFocusStore";

export const WORKER_FOCUS_PATH = "/internal/agent-api/focus";
export const WORKER_UNFOCUS_PATH = "/internal/agent-api/unfocus";

export interface WorkerFocusDeps {
  /** The agents' data dir: its store is `.agent-state/<parent>/worker-focus.json` there. */
  dataDir: string;
  /** The Worker still holds its object (its delegation is on record); #22: `target`, that conversation of it. */
  holds(parentAgentId: string, worker: string, target?: string): boolean;
  /** The parent's `agentFocus` server feature now: only true calls the Server (off or unknown: nothing is focused). */
  focusOn(parentAgentId: string): boolean | undefined;
  /** `fetchAgentApiAsAgent`: null when the parent has no live launch with a credential. */
  post(parentAgentId: string, pathname: string, body: unknown): Promise<Response | null>;
  recordEvent?(name: string, attrs: Record<string, unknown>, status?: "ok" | "error"): void;
}

/** `daemon.worker.focus` `action`. */
type WorkerFocusAction = "focus" | "unfocus" | "restore" | "forget";

type Answer = { kind: "none" } | { kind: "answer"; status: number; body: Record<string, unknown> | null } | { kind: "failed"; error: unknown };

export class WorkerFocus {
  /** Per parent, the tail of its calls (one at a time, in order). */
  private readonly queues = new Map<string, Promise<void>>();
  /** What the daemon focused for each parent and has not unfocused yet (workerFocusStore.ts). */
  readonly store: WorkerFocusStore;

  constructor(private readonly deps: WorkerFocusDeps) {
    this.store = new WorkerFocusStore(deps.dataDir);
  }

  /** A Worker started with its object: focus it for the parent, unless Focus is off. */
  delegated(parentAgentId: string, worker: string, target: string): Promise<void> {
    return this.enqueue(parentAgentId, async () => {
      if (this.deps.focusOn(parentAgentId) !== true) {
        this.record(parentAgentId, worker, "focus", "focus_off");
        return;
      }
      const answer = await this.call(parentAgentId, WORKER_FOCUS_PATH, target);
      if (answer.kind !== "answer" || answer.status < 200 || answer.status >= 300) {
        this.recordAnswer(parentAgentId, worker, "focus", answer);
        return;
      }
      const evictedEntries = Array.isArray(answer.body?.evicted) ? answer.body.evicted as unknown[] : [];
      const evicted = evictedEntries.length;
      // The parent's own entries it pushed out: focused again when this one is let go.
      const restore = evictedEntries.flatMap((entry) => {
        const fields = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
        return fields.source === "manual" && typeof fields.target === "string" ? [fields.target] : [];
      });
      if (answer.body?.alreadyFocused === true) {
        // The parent's own: it stays as it was when the Worker ends.
        this.record(parentAgentId, worker, "focus", "already_focused");
        return;
      }
      this.store.holdFocus(parentAgentId, { worker, target, ...(restore.length > 0 ? { restore } : {}) });
      this.record(parentAgentId, worker, "focus", "focused", { evicted_count: evicted, restore_count: restore.length });
      // Ended while the call was out: let it go at once.
      if (!this.deps.holds(parentAgentId, worker, target)) await this.release(parentAgentId);
    });
  }

  /** A delegation ended: unfocus what the daemon focused for it (and anything a crash left). */
  ended(parentAgentId: string): Promise<void> {
    return this.flush(parentAgentId);
  }

  /**
   * The parent focused or unfocused these itself (`raft focus` / `raft
   * unfocus` through its proxy, the target as given and as the Server named
   * it): the daemon no longer unfocuses or restores any of them.
   */
  parentTouched(parentAgentId: string, targets: readonly string[]): Promise<void> {
    // In line with its other calls: a focus still out is settled first, so its claim is the one forgotten.
    return this.enqueue(parentAgentId, async () => {
      const store = this.store;
      if (targets.length === 0) return;
      const keys = new Set(targets.map((target) => target.trim().toLowerCase()));
      for (const held of store.focusHeldOf(parentAgentId)) {
        if (keys.has(held.target.toLowerCase())) this.record(parentAgentId, held.worker, "forget", "parent_changed_object");
        else if (held.restore?.some((target) => keys.has(target.toLowerCase()))) this.record(parentAgentId, held.worker, "forget", "parent_changed_restore");
      }
      store.forgetFocusTargets(parentAgentId, targets);
    });
  }

  /** The parent was deleted: what the daemon focused for it goes with it. */
  forgetParent(parentAgentId: string): void {
    this.store.forgetParent(parentAgentId);
  }

  /** Unfocuses every object the daemon focused whose Worker no longer holds it (an end, a crash before it). */
  flush(parentAgentId: string): Promise<void> {
    return this.enqueue(parentAgentId, () => this.release(parentAgentId));
  }

  private async release(parentAgentId: string): Promise<void> {
    const store = this.store;
    for (const held of store.focusHeldOf(parentAgentId)) {
      if (this.deps.holds(parentAgentId, held.worker, held.target)) continue;
      const answer = await this.call(parentAgentId, WORKER_UNFOCUS_PATH, held.target);
      // No credential now, or a failure the Server may not have seen: kept for the next session.
      if (answer.kind === "none" || answer.kind === "failed" || answer.status >= 500) {
        this.recordAnswer(parentAgentId, held.worker, "unfocus", answer);
        continue;
      }
      store.releaseFocus(parentAgentId, held.worker, held.target);
      if (answer.status >= 200 && answer.status < 300) {
        this.record(parentAgentId, held.worker, "unfocus", answer.body?.wasFocused === false ? "not_focused" : "unfocused");
        await this.restore(parentAgentId, held.worker, held.restore ?? [], answer.body);
      } else {
        this.recordAnswer(parentAgentId, held.worker, "unfocus", answer);
      }
    }
  }

  /**
   * The parent's own entries this Worker's focus pushed out come back, each
   * only while it is still not focused and there is room for it (the list
   * the last answer gave): a restore never pushes anything else out.
   */
  private async restore(parentAgentId: string, worker: string, targets: readonly string[], listed: Record<string, unknown> | null): Promise<void> {
    let entries = Array.isArray(listed?.entries) ? listed.entries as unknown[] : null;
    const limit = typeof listed?.limit === "number" ? listed.limit : null;
    for (const target of targets) {
      const focusedNow = (entries ?? []).some((entry) => entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).target === "string"
        && ((entry as Record<string, unknown>).target as string).toLowerCase() === target.toLowerCase());
      if (focusedNow) {
        this.record(parentAgentId, worker, "restore", "already_focused");
        continue;
      }
      if (entries === null || limit === null || entries.length >= limit) {
        this.record(parentAgentId, worker, "restore", "skipped_full", { entries_count: entries?.length ?? null, limit });
        continue;
      }
      const answer = await this.call(parentAgentId, WORKER_FOCUS_PATH, target);
      if (answer.kind !== "answer" || answer.status < 200 || answer.status >= 300) {
        this.recordAnswer(parentAgentId, worker, "restore", answer);
        continue;
      }
      const evicted = Array.isArray(answer.body?.evicted) ? answer.body.evicted.length : 0;
      this.record(parentAgentId, worker, "restore", answer.body?.alreadyFocused === true ? "already_focused" : "restored", { evicted_count: evicted });
      entries = Array.isArray(answer.body?.entries) ? answer.body.entries as unknown[] : null;
    }
  }

  private async call(parentAgentId: string, pathname: string, target: string): Promise<Answer> {
    try {
      const response = await this.deps.post(parentAgentId, pathname, { target });
      if (!response) return { kind: "none" };
      const text = await response.text();
      let body: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = text ? JSON.parse(text) : null;
        body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
      } catch {
        body = null;
      }
      return { kind: "answer", status: response.status, body };
    } catch (error) {
      return { kind: "failed", error };
    }
  }

  private recordAnswer(parentAgentId: string, worker: string, action: WorkerFocusAction, answer: Answer): void {
    if (answer.kind === "none") {
      this.record(parentAgentId, worker, action, "no_credential");
    } else if (answer.kind === "failed") {
      this.record(parentAgentId, worker, action, "failed", { error: answer.error instanceof Error ? answer.error.name : typeof answer.error }, "error");
    } else if (answer.body?.code === AGENT_FOCUS_DISABLED_CODE) {
      this.record(parentAgentId, worker, action, "focus_off");
    } else {
      this.record(parentAgentId, worker, action, "refused", { status: answer.status, ...(typeof answer.body?.code === "string" ? { code: answer.body.code } : {}) }, answer.status >= 500 ? "error" : "ok");
    }
  }

  private record(parentAgentId: string, worker: string, action: WorkerFocusAction, outcome: string, extra: Record<string, unknown> = {}, status: "ok" | "error" = "ok"): void {
    this.deps.recordEvent?.("daemon.worker.focus", { agentId: parentAgentId, worker, action, outcome, ...extra }, status);
  }

  private enqueue(parentAgentId: string, step: () => Promise<void>): Promise<void> {
    const prior = this.queues.get(parentAgentId) ?? Promise.resolve();
    const next = prior.then(step).catch(() => undefined);
    this.queues.set(parentAgentId, next);
    void next.finally(() => {
      if (this.queues.get(parentAgentId) === next) this.queues.delete(parentAgentId);
    });
    return next;
  }
}
