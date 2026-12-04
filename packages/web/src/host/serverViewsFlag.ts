// Raft Desktop's per-person switch for one page per server (#proj-desktop:#56,
// DesktopServerViewsFlagBridge; host/serverViews.ts is the switch itself).
//
// The shell decides before any page loads, so it cannot ask the server: this
// page evaluates the signed-in person's `desktop_server_views_v0` and reports
// the answer; the shell keeps it and applies it at the NEXT launch, on and off
// alike. Evaluated with no server: the flag is user-scoped and changes the
// whole window, so one answer for the account, whichever server is open.
//
// - Only a definite answer is reported, with the server's reason for it
//   (`lab_rule` / `user_rule` / ...), so the shell's telemetry tells a Lab's on
//   from a user rule's. A failed request, an undetermined
//   decision or a flag the server does not have reports nothing, and the shell
//   keeps what it had.
// - Only the window's own page reports (the other servers' pages would only
//   repeat it). It evaluates once per signed-in person, and again when the
//   page comes back after SERVER_VIEWS_FLAG_STALE_MS, so a long-running app
//   still has a fresh answer for its next launch.
// - Sign-out: notifyRootServerSignedOut (serverViews.ts, called from every
//   sign-out path) also calls clearDesktopServerViewsFlag there, on any page,
//   so the shell forgets the answer and it never applies to whoever signs in
//   next.
// - Absent bridge (a browser, the phone app, a Desktop that predates it):
//   nothing is evaluated or sent.

import { DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY, currentTimeMs } from "@botiverse/raft-shared";
import type { DesktopServerViewsFlagBridge } from "@botiverse/raft-shared";
import api from "../api/client";
import { useAuthStore } from "../store/authStore";
import { getServerViewsFlagBridge, isSecondaryServerView, serverViewsFlagClearCount } from "./serverViews";

export const SERVER_VIEWS_FLAG_STALE_MS = 30 * 60_000;

type Evaluation = { key?: unknown; enabled?: unknown; decision?: unknown; reason?: unknown };

/** The definite answer in an evaluate response, or null when there is none to report. */
export function definiteServerViewsFlag(evaluations: unknown): boolean | null {
  if (!Array.isArray(evaluations)) return null;
  const evaluation = (evaluations as Evaluation[]).find((item) => item?.key === DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY);
  if (!evaluation || typeof evaluation.enabled !== "boolean") return null;
  if (evaluation.reason === "missing_flag") return null;
  if (evaluation.decision !== undefined && evaluation.decision !== "enabled" && evaluation.decision !== "disabled") return null;
  if (evaluation.decision !== undefined && (evaluation.decision === "enabled") !== evaluation.enabled) return null;
  return evaluation.enabled;
}

/**
 * The server's reason for the flag's answer (`lab_rule`: on via a Lab; `user_rule`: a user allow rule), passed
 * through so the shell can tell them apart in telemetry. Undefined when the server gave none (an older server).
 */
export function serverViewsFlagReason(evaluations: unknown): string | undefined {
  if (!Array.isArray(evaluations)) return undefined;
  const reason = (evaluations as Evaluation[]).find((item) => item?.key === DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY)?.reason;
  return typeof reason === "string" && reason.length > 0 ? reason : undefined;
}

function isUndetermined(evaluations: unknown): boolean {
  return Array.isArray(evaluations)
    && (evaluations as Evaluation[]).some((item) => item?.key === DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY && item.decision === "undetermined");
}

export interface ServerViewsFlagReporterDeps {
  bridge: DesktopServerViewsFlagBridge;
  /** The signed-in person's id now, or null. */
  currentUserId: () => string | null;
  /** Calls back with the signed-in person's id on every change. Returns unsubscribe. */
  onUserChange: (handler: (userId: string | null) => void) => () => void;
  /** POST /feature-flags/evaluate with no server; resolves the response's evaluations. */
  evaluate: () => Promise<unknown>;
  /** Calls back when the page comes back (focus or visible). Returns unsubscribe. */
  onReturn: (handler: () => void) => () => void;
  now: () => number;
  /** Bumped by every clear (a sign-out): an answer from before one is dropped. */
  clearCount?: () => number;
}

export function createServerViewsFlagReporter(deps: ServerViewsFlagReporterDeps): () => void {
  let generation = 0;
  let inFlight = false;
  let lastFor: string | null = null;
  let lastAt = 0;

  const run = (userId: string): void => {
    if (inFlight) return;
    inFlight = true;
    const mine = generation;
    const clearsAtStart = deps.clearCount?.() ?? 0;
    lastFor = userId;
    lastAt = deps.now();
    void deps.evaluate()
      .then((evaluations) => {
        // Signed out or someone else signed in meanwhile: this answer is not theirs.
        // A clear (sign-out) since it started: likewise, even while the store still names them.
        if (mine !== generation || deps.currentUserId() !== userId) return;
        if ((deps.clearCount?.() ?? 0) !== clearsAtStart) return;
        const enabled = definiteServerViewsFlag(evaluations);
        if (enabled !== null) {
          const reason = serverViewsFlagReason(evaluations);
          if (reason === undefined) deps.bridge.report(userId, enabled);
          else deps.bridge.report(userId, enabled, reason);
        }
        // Undetermined (a transient read failure): try again on the page's next return. A server without the
        // flag waits for the usual stale time rather than being asked on every focus.
        else if (isUndetermined(evaluations)) lastAt = Number.NEGATIVE_INFINITY;
      })
      .catch(() => {
        // No answer: the shell keeps what it had; the page's next return tries again.
        if (mine === generation) lastAt = Number.NEGATIVE_INFINITY;
      })
      .finally(() => {
        if (mine === generation) inFlight = false;
      });
  };

  const onUser = (userId: string | null): void => {
    if (userId === lastFor) return;
    generation += 1;
    inFlight = false;
    lastFor = null;
    if (userId) run(userId);
  };

  const unsubscribeUser = deps.onUserChange(onUser);
  const unsubscribeReturn = deps.onReturn(() => {
    const userId = deps.currentUserId();
    if (userId && deps.now() - lastAt >= SERVER_VIEWS_FLAG_STALE_MS) run(userId);
  });
  onUser(deps.currentUserId());
  return () => {
    generation += 1;
    unsubscribeUser();
    unsubscribeReturn();
  };
}

/** Started by App while signed in. A no-op outside Raft Desktop and on the other servers' pages. */
export function startDesktopServerViewsFlagReport(): () => void {
  const bridge = getServerViewsFlagBridge();
  if (!bridge || isSecondaryServerView()) return () => {};
  const userIdOf = (state: ReturnType<typeof useAuthStore.getState>): string | null => {
    const id = state.user?.id;
    return typeof id === "string" && id.length > 0 ? id : null;
  };
  return createServerViewsFlagReporter({
    bridge,
    currentUserId: () => userIdOf(useAuthStore.getState()),
    onUserChange: (handler) => {
      let previous = userIdOf(useAuthStore.getState());
      return useAuthStore.subscribe((state) => {
        const next = userIdOf(state);
        if (next === previous) return;
        previous = next;
        handler(next);
      });
    },
    evaluate: async () => {
      const response = await api.post<{ evaluations?: unknown }>("/feature-flags/evaluate", {
        platform: "web",
        keys: [DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY],
      });
      return response.data?.evaluations;
    },
    onReturn: (handler) => {
      const onVisible = () => {
        if (document.visibilityState === "visible") handler();
      };
      window.addEventListener("focus", handler);
      document.addEventListener("visibilitychange", onVisible);
      return () => {
        window.removeEventListener("focus", handler);
        document.removeEventListener("visibilitychange", onVisible);
      };
    },
    now: currentTimeMs,
    clearCount: serverViewsFlagClearCount,
  });
}
