import { getRuntimeDisplayName } from "@botiverse/raft-shared";
import type { RetiredRuntimeId } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";

// The words for an agent on a retired runtime (`AgentDisplayState.blocked`
// `runtime_retired`), read through the viewer's catalog, as
// runtimeSignInNeededCopy.ts does for a start waiting for its sign-in.

/** Which runtime to switch to differs per retired runtime, so each has its own sentence. */
const RETIRED_RUNTIME_DETAIL_IDS = {
  kimi: "agent.status.runtimeRetired.detail.kimi",
  gemini: "agent.status.runtimeRetired.detail.gemini",
  copilot: "agent.status.runtimeRetired.detail.copilot",
} as const satisfies Record<RetiredRuntimeId, string>;

/**
 * The sentence when the agent's Computer is too old to offer the suggested
 * replacement (`retiredRuntimeNeedsComputerUpdate`): update it first. Only a
 * runtime whose replacement a Computer can be too old for has one (Kimi Code).
 */
const RETIRED_RUNTIME_UPDATE_FIRST_DETAIL_IDS: Partial<Record<RetiredRuntimeId, "agent.status.runtimeRetired.detail.kimiUpdateComputer">> = {
  kimi: "agent.status.runtimeRetired.detail.kimiUpdateComputer",
};

/**
 * The status words: "Kimi CLI is no longer supported" where there is room (the
 * profile, the DM's header); where there is not (the member list, the sidebar)
 * the action that gets it out, as the design system's identity table words a
 * state a person must act on: "Change runtime", or "Computer update required"
 * when its Computer is too old for the suggested replacement.
 */
export function formatRuntimeRetiredText(
  formatMessage: IntlShape["formatMessage"],
  runtime: RetiredRuntimeId,
  length: "full" | "short" = "full",
  computerUpdateFirst = false,
): string {
  if (length === "short") {
    return String(formatMessage({ id: runtimeRetiredLeadsWithComputerUpdate(runtime, computerUpdateFirst) ? "agent.status.computerTooOld" : "agent.status.runtimeRetired.changeRuntime" }));
  }
  return String(formatMessage({ id: "agent.status.runtimeRetired.full" }, { runtime: getRuntimeDisplayName(runtime) }));
}

/** The sentence: why it can't start, where to switch, and what is kept (hover, the profile, above a DM's composer). */
export function formatRuntimeRetiredDetail(formatMessage: IntlShape["formatMessage"], runtime: RetiredRuntimeId, computerUpdateFirst = false): string {
  const updateFirstId = computerUpdateFirst ? RETIRED_RUNTIME_UPDATE_FIRST_DETAIL_IDS[runtime] : undefined;
  return String(formatMessage({ id: updateFirstId ?? RETIRED_RUNTIME_DETAIL_IDS[runtime] }));
}

/** Whether the words lead with updating the Computer (there are such words for this runtime). */
export function runtimeRetiredLeadsWithComputerUpdate(runtime: RetiredRuntimeId, computerUpdateFirst: boolean): boolean {
  return computerUpdateFirst && RETIRED_RUNTIME_UPDATE_FIRST_DETAIL_IDS[runtime] !== undefined;
}
