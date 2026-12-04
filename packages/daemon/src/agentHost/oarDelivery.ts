// Shared OAR delivery protocol rules for `OarAgentHost` and `WorkerHost`.
//
// Each host keeps its own queue, custody, notice-hold, and urgency policies;
// this module owns the per-launch OAR protocol decision:
// - whether a busy session can be steered (`busyDelivery: "now"` + `session.steer`),
// - whether a non-idle session must try `session.prompt` first (`promptFirst`,
//   OpenCode OAR #777) before falling back to busy handling on `rejected: busy`,
// - and what that busy fallback does (`steer` vs `hold` for turn end).

import type { Session } from "@botiverse/oar";
import type { OarLaunch } from "./oarLaunch";

export type OarDeliveryLaunch = Pick<OarLaunch, "busyDelivery" | "promptFirst">;

/**
 * Whether a busy delivery steers into this session's running turn: the launch
 * allows steering (`busyDelivery: "now"`) and OAR's session exposes `steer`.
 * Runtimes like Qwen set `busyDelivery: "after_turn"` (never steer even if a
 * steer method existed); runtimes like DSH expose `steer` only when their
 * native inventory advertises it; OpenCode 2.x exposes `steer` from 2.2.7+.
 */
export function launchSteers(
  launch: Pick<OarLaunch, "busyDelivery"> | null | undefined,
  session: Pick<Session, "steer">,
): boolean {
  return launch?.busyDelivery === "now" && session.steer !== undefined;
}

export type OarDeliveryAction = "prompt" | "prompt_first" | "busy_steer" | "busy_hold";

export interface OarDeliveryPlan {
  /** OAR's reported session status is currently `idle`. */
  readonly idle: boolean;
  /** Whether this launch + session can steer into a running turn (`launchSteers`). */
  readonly steers: boolean;
  /**
   * Non-idle session on a `promptFirst` launch (OpenCode, OAR #777): OAR's
   * status can read `running` after background sub-agents when no turn is
   * actually open, so try `session.prompt` first and treat only `rejected: busy`
   * as a busy delivery.
   */
  readonly promptFirst: boolean;
  /** Protocol action before host-specific policy checks (notice holds, Worker `needsNow`, etc.). */
  readonly action: OarDeliveryAction;
}

/**
 * Decides the OAR delivery protocol step for the session's current status and
 * launch capabilities.
 */
export function planOarDelivery(
  launch: OarDeliveryLaunch | null | undefined,
  session: Pick<Session, "status" | "steer">,
): OarDeliveryPlan {
  const idle = session.status().value.kind === "idle";
  const steers = launchSteers(launch, session);
  const promptFirst = !idle && launch?.promptFirst === true;
  const action: OarDeliveryAction = idle
    ? "prompt"
    : promptFirst
      ? "prompt_first"
      : steers
        ? "busy_steer"
        : "busy_hold";
  return { idle, steers, promptFirst, action };
}

/**
 * Protocol fallback after a `promptFirst` prompt is rejected with `busy`:
 * steer if the launch + session support steering, else hold until turn end.
 */
export function planOarBusyFallback(
  launch: Pick<OarLaunch, "busyDelivery"> | null | undefined,
  session: Pick<Session, "steer">,
): "steer" | "hold" {
  return launchSteers(launch, session) ? "steer" : "hold";
}
