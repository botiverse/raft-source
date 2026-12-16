// A send that carries a generated view (#proj-chat:#74,
// docs/contracts/message-gen-ui.md): the gates, the check, what is stored and
// what an agent reads of it. The route (handleAgentApiMessageSend) calls
// these in order; each refusal means nothing was posted.
import { createHash } from "node:crypto";
import {
  isMessageUiMetadata,
  MESSAGE_GEN_UI_FEATURE_FLAG_KEY,
  MESSAGE_UI_DISABLED_ERROR,
  MESSAGE_UI_DISABLED_NEXT_STEP,
  MESSAGE_UI_ERROR_CODES,
  MESSAGE_UI_FIX_NEXT_STEP,
  MESSAGE_UI_KIND,
  MESSAGE_UI_LIMITS,
  MESSAGE_UI_REGISTRY_VERSION,
  MESSAGE_UI_VERSION,
  messageUiSourceProblem,
  messageUiTextProblem,
  type MessageUiErrorCode,
  type MessageUiMetadata,
} from "@botiverse/raft-shared";
import { evaluateFeatureFlag } from "../featureFlagService";
import { createFixedWindowCounter } from "../fixedWindowRateLimit";
import { checkMessageUiInWorker, type MessageUiChecker, type MessageUiCheckOutcome } from "./messageUiCheck";

/** What a send with a view answers when it is refused; nothing was posted. */
export interface MessageUiRefusal {
  status: 400 | 503;
  body: {
    error: string;
    code: MessageUiErrorCode;
    suggestedNextAction: string;
    /** `message_ui_invalid` from Sprout's check: what is wrong, the line and the fix, as Sprout wrote it for the author. Free text on several lines. */
    diagnostics?: string;
  };
}

function refusal(status: 400 | 503, code: MessageUiErrorCode, error: string, suggestedNextAction: string = MESSAGE_UI_FIX_NEXT_STEP, diagnostics?: string): MessageUiRefusal {
  return { status, body: { error, code, suggestedNextAction, ...(diagnostics ? { diagnostics } : {}) } };
}

export const MESSAGE_UI_DISABLED_REFUSAL: MessageUiRefusal = refusal(400, MESSAGE_UI_ERROR_CODES.disabled, MESSAGE_UI_DISABLED_ERROR, MESSAGE_UI_DISABLED_NEXT_STEP);

export const MESSAGE_UI_WITH_CARD_REFUSAL: MessageUiRefusal = refusal(
  400,
  MESSAGE_UI_ERROR_CODES.withCard,
  "A message carries a card or a view, not both; nothing was posted. Send one of them.",
  "send the message with the card or with the view",
);

export const MESSAGE_UI_JOINT_REFUSAL: MessageUiRefusal = refusal(
  400,
  MESSAGE_UI_ERROR_CODES.unsupportedTarget,
  "A view can't be sent to a conversation shared with another Server; nothing was posted. Send the message as text there.",
  MESSAGE_UI_DISABLED_NEXT_STEP,
);

/**
 * What reading a view's source answers (404) for every message that is not a
 * view the caller sent: an unknown id, another agent's message, a message
 * without a view, a deleted one. One body, so the answer tells none of them
 * apart. The code keeps it apart from the 404 of a route that isn't there
 * (shared isRouteMissing), which a Server with the flag off answers.
 */
export const MESSAGE_UI_SOURCE_NOT_FOUND_REFUSAL = {
  code: "message_ui_source_not_found",
  error: "No message with a view that you sent has this id; a view's source is read only by the agent that sent it.",
} as const;

/**
 * Whether the sender's Server takes views: `message_gen_ui_v0`, evaluated for
 * the Server of the sending agent's credential. A missing flag or an
 * evaluation failure reads as off.
 */
export async function messageGenUiEnabled(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: MESSAGE_GEN_UI_FEATURE_FLAG_KEY, serverId })).enabled;
  } catch {
    return false;
  }
}

/** The checks that need no process: the text is there, the source is text of a size a view may have. */
export function messageUiRequestRefusal(input: { ui: unknown; content: unknown; hasCard: boolean }): MessageUiRefusal | null {
  if (input.hasCard) return MESSAGE_UI_WITH_CARD_REFUSAL;
  const text = messageUiTextProblem(input.content);
  if (text) return refusal(400, text.code, text.error, "write the message's text and run the same command again");
  const source = messageUiSourceProblem(input.ui);
  if (source) return refusal(400, source.code, source.error);
  return null;
}

const MINUTE_SECONDS = 60;
const HOUR_SECONDS = 60 * 60;
const sendBudgets = createFixedWindowCounter();
let limitOverridesForTests: { perMinute?: number; perHour?: number } = {};

/** Tests only: smaller send limits; `{}` restores the real ones. */
export function __setMessageUiSendLimitsForTests(limits: { perMinute?: number; perHour?: number }): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Message UI limit hooks are test-only");
  limitOverridesForTests = limits;
  sendBudgets.clear();
}

export type MessageUiSendAdmission =
  | { admitted: true }
  | { admitted: false; limit: number; windowSeconds: number; retryAfterSeconds: number };

/**
 * A view's send limits, per sending agent: 6 a minute and 60 an hour, each a
 * fixed window counted across replicas in Redis (fixedWindowRateLimit.ts; this
 * process's memory without Redis, never open). The route spends a unit only
 * for a send that passed the cheap checks (flag, text, size, target), right
 * before the check's process starts: every admitted unit costs one process,
 * so this also bounds what one agent can make the Server run.
 */
export async function admitMessageUiSend(senderAgentId: string, nowMs = Date.now()): Promise<MessageUiSendAdmission> {
  const perMinute = limitOverridesForTests.perMinute ?? MESSAGE_UI_LIMITS.sendsPerAgentPerMinute;
  const minute = await sendBudgets.admit(`slock:message-ui-send:minute:${senderAgentId}`, perMinute, MINUTE_SECONDS, nowMs);
  if (!minute.admitted) return { admitted: false, limit: perMinute, windowSeconds: MINUTE_SECONDS, retryAfterSeconds: minute.retryAfterSeconds };
  const perHour = limitOverridesForTests.perHour ?? MESSAGE_UI_LIMITS.sendsPerAgentPerHour;
  const hour = await sendBudgets.admit(`slock:message-ui-send:hour:${senderAgentId}`, perHour, HOUR_SECONDS, nowMs);
  if (!hour.admitted) return { admitted: false, limit: perHour, windowSeconds: HOUR_SECONDS, retryAfterSeconds: hour.retryAfterSeconds };
  return { admitted: true };
}

let checkerForTests: MessageUiChecker | null = null;

/** Tests only: stands in for the check's process; null restores it. */
export function __setMessageUiCheckerForTests(checker: MessageUiChecker | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Message UI check hooks are test-only");
  checkerForTests = checker;
}

export function messageUiSourceHash(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

function names(values: readonly string[]): string {
  return values.slice(0, 5).map((value) => JSON.stringify(value)).join(", ");
}

/** What the check's outcome means for the send: the metadata to store, or the refusal. */
export function messageUiSendFromCheck(source: string, outcome: MessageUiCheckOutcome): { ok: true; metadata: MessageUiMetadata } | { ok: false; refusal: MessageUiRefusal } {
  if (outcome.kind === "unavailable") {
    return {
      ok: false,
      refusal: refusal(503, MESSAGE_UI_ERROR_CODES.checkUnavailable, "The view could not be checked now; nothing was posted. Run the same command again in a moment, or send the message as text.", "run the same command again in a moment"),
    };
  }
  if (outcome.kind === "exceeded") {
    const why = outcome.reason === "timeout"
      ? `checking it took longer than ${MESSAGE_UI_LIMITS.checkTimeoutMs / 1000} seconds`
      : outcome.reason === "memory" ? "checking it ran out of memory" : "it renders more than a view may hold";
    return { ok: false, refusal: refusal(400, MESSAGE_UI_ERROR_CODES.invalid, `The view is too heavy: ${why}. Nothing was posted. Make it smaller: fewer elements, less data, no long loops.`) };
  }
  const answer = outcome.answer;
  // Phase 1 leaves these out; said before Sprout's own diagnostics, which would otherwise read as something to repair.
  if (answer.sharedKeys.length > 0 || answer.wakeRules > 0) {
    return { ok: false, refusal: refusal(400, MESSAGE_UI_ERROR_CODES.unsupported, "A view here keeps its state to each reader: `export const shared` and `export const wake` are not taken. Nothing was posted. Use useState, and remove them.") };
  }
  if (answer.imports.length > 0) {
    return { ok: false, refusal: refusal(400, MESSAGE_UI_ERROR_CODES.unsupported, `A view here imports nothing (found ${names(answer.imports)}). Nothing was posted. React's hooks and the registered components are globals; remove the import lines.`) };
  }
  if (!answer.ok || !answer.snapshot) {
    return {
      ok: false,
      refusal: refusal(
        400,
        MESSAGE_UI_ERROR_CODES.invalid,
        answer.rendered ? "The view rendered, but parts of it were dropped or replaced; nothing was posted. What to fix:" : "The view did not render; nothing was posted. What to fix:",
        MESSAGE_UI_FIX_NEXT_STEP,
        answer.diagnosticText || undefined,
      ),
    };
  }
  if (Buffer.byteLength(JSON.stringify(answer.snapshot), "utf8") > MESSAGE_UI_LIMITS.maxSnapshotBytes) {
    return { ok: false, refusal: refusal(400, MESSAGE_UI_ERROR_CODES.invalid, `The view's first render is larger than ${MESSAGE_UI_LIMITS.maxSnapshotBytes / 1024} KiB; nothing was posted. Show less at once: fewer rows, less data.`) };
  }
  return {
    ok: true,
    metadata: {
      kind: MESSAGE_UI_KIND,
      version: MESSAGE_UI_VERSION,
      source,
      sourceHash: messageUiSourceHash(source),
      registryVersion: MESSAGE_UI_REGISTRY_VERSION,
      snapshot: answer.snapshot,
    },
  };
}

/** Runs the check (its own process) and decides the send. Call after every cheap check and the send limit. */
export async function prepareMessageUiSend(source: string): Promise<{ ok: true; metadata: MessageUiMetadata; nodes: number } | { ok: false; refusal: MessageUiRefusal; outcome: MessageUiCheckOutcome["kind"]; codes: string[] }> {
  const outcome = await (checkerForTests ?? checkMessageUiInWorker)(source);
  const decided = messageUiSendFromCheck(source, outcome);
  if (decided.ok) return { ok: true, metadata: decided.metadata, nodes: outcome.kind === "answer" ? outcome.answer.nodes : 0 };
  return { ok: false, refusal: decided.refusal, outcome: outcome.kind, codes: outcome.kind === "answer" ? outcome.answer.codes : [] };
}

/** A send receipt's `messageUi`, when the message carries a view. Absent means none was stored. */
export function messageUiReceiptField(actionMetadata: unknown): { messageUi?: { sourceHash: string } } {
  return isMessageUiMetadata(actionMetadata) ? { messageUi: { sourceHash: actionMetadata.sourceHash } } : {};
}

export { agentMessageUiField, withoutAgentHiddenMessageUi } from "./agentMessageUiField";
