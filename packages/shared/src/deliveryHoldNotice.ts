/**
 * The owner notices of a long delivery hold (docs/contracts/agent-delivery-hold.md,
 * "Owner notice" and "Notice metadata"): the system messages the server posts
 * in a Computer owner's DM when its agents have not been able to reply for
 * over an hour (`held_long`), and once they can again (`recovered`).
 *
 * The message's text is the record, in English (agents, notifications and
 * older clients read it). This, the message's `actionMetadata`, carries the
 * facts the text is made from, so a client says it in the reader's language
 * and shows its times in the reader's time zone. A client that can't read it
 * (readDeliveryHoldNotice returns null) shows the text.
 *
 * Its own `kind`, never `action-card`: the mobile App filters an action
 * card's keys (actionCards.ts ACTION_CARD_METADATA_KEYS); this is no card.
 *
 * `version` changes only for a change an older reader must not misread (a
 * field renamed, removed or given another meaning); a reader shows the text
 * for any other version. A new optional field does not change it: readers
 * ignore fields they don't know.
 */
import {
  isCredentialHoldReason,
  isDeliveryHoldReason,
  isProviderLimitHoldKind,
  isProviderLimitWindow,
  DELIVERY_HOLD_MODEL_MAX_LENGTH,
  type CredentialHoldReason,
  type DeliveryHoldReason,
  type ProviderLimitHoldKind,
  type ProviderLimitWindow,
} from "./index";

/** `actionMetadata.kind` of a delivery-hold owner notice (the stored spelling; never rename it). */
export const DELIVERY_HOLD_NOTICE_KIND = "delivery-hold-notice";
/** The metadata shape this reader knows. */
export const DELIVERY_HOLD_NOTICE_VERSION = 1;

/** A hold's detail code: a credential's (`credential_invalid`) or a provider limit's (`provider_limit`). */
export type DeliveryHoldDetail = CredentialHoldReason | ProviderLimitHoldKind;

/** An agent a notice names: its id, its handle (`name`, shown as `@name`). */
export interface DeliveryHoldNoticeAgentRef {
  id: string;
  name: string;
}

/** An agent a long-hold notice names, with what it runs: a runtime id (`claude`, `codex`) and its model (null: the runtime's default). */
export interface DeliveryHoldNoticeAgent extends DeliveryHoldNoticeAgentRef {
  runtime: string;
  model: string | null;
}

export type DeliveryHoldNotice =
  | {
    kind: typeof DELIVERY_HOLD_NOTICE_KIND;
    version: typeof DELIVERY_HOLD_NOTICE_VERSION;
    /** Over an hour without being able to reply. */
    notice: "held_long";
    computerName: string;
    /** At least one. */
    agents: DeliveryHoldNoticeAgent[];
    reason: DeliveryHoldReason;
    /** Null: not named, or a code this reader does not know (the plain cause of `reason`). */
    detail: DeliveryHoldDetail | null;
    /** A provider limit's window, when named. */
    window: ProviderLimitWindow | null;
    /** The model whose own limit is used up (a display name such as "Fable"), when named. */
    model: string | null;
    /** A provider limit: when it should reset (epoch ms); null when unknown. */
    untilMs: number | null;
  }
  | {
    kind: typeof DELIVERY_HOLD_NOTICE_KIND;
    version: typeof DELIVERY_HOLD_NOTICE_VERSION;
    /** The agents an earlier `held_long` notice named can reply again. */
    notice: "recovered";
    computerName: string;
    /** At least one: those whose hold ended. */
    agents: DeliveryHoldNoticeAgentRef[];
    /** When the earlier notice was sent (epoch ms), the one this follows. */
    noticeAtMs: number;
  };

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function epochMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readAgentRef(value: unknown): DeliveryHoldNoticeAgentRef | null {
  if (!value || typeof value !== "object") return null;
  const agent = value as Record<string, unknown>;
  const id = nonEmptyString(agent.id);
  const name = nonEmptyString(agent.name);
  return id && name ? { id, name } : null;
}

function readAgents<T>(value: unknown, read: (entry: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const agents = value.flatMap((entry) => {
    const agent = read(entry);
    return agent ? [agent] : [];
  });
  return agents.length > 0 ? agents : null;
}

function readHeldAgent(value: unknown): DeliveryHoldNoticeAgent | null {
  const ref = readAgentRef(value);
  if (!ref) return null;
  const agent = value as Record<string, unknown>;
  const runtime = nonEmptyString(agent.runtime);
  if (!runtime) return null;
  return { ...ref, runtime, model: nonEmptyString(agent.model) };
}

/** The detail, when it is one `reason` has; null otherwise (shown as the plain cause). */
function readDetail(reason: DeliveryHoldReason, value: unknown): DeliveryHoldDetail | null {
  if (reason === "credential_invalid") return isCredentialHoldReason(value) ? value : null;
  return isProviderLimitHoldKind(value) ? value : null;
}

/**
 * The notice from a system message's `actionMetadata`; null for anything
 * else, another `version`, or one missing what its text needs (the computer,
 * at least one agent, the reason; a recovered one's `noticeAtMs`). An unknown
 * `detail` or `window`, or a `model` too long, reads as not named.
 */
export function readDeliveryHoldNotice(actionMetadata: unknown): DeliveryHoldNotice | null {
  if (!actionMetadata || typeof actionMetadata !== "object" || Array.isArray(actionMetadata)) return null;
  const metadata = actionMetadata as Record<string, unknown>;
  if (metadata.kind !== DELIVERY_HOLD_NOTICE_KIND || metadata.version !== DELIVERY_HOLD_NOTICE_VERSION) return null;
  const computerName = nonEmptyString(metadata.computerName);
  if (!computerName) return null;
  if (metadata.notice === "recovered") {
    const agents = readAgents(metadata.agents, readAgentRef);
    const noticeAtMs = epochMs(metadata.noticeAtMs);
    if (!agents || noticeAtMs === null) return null;
    return { kind: DELIVERY_HOLD_NOTICE_KIND, version: DELIVERY_HOLD_NOTICE_VERSION, notice: "recovered", computerName, agents, noticeAtMs };
  }
  if (metadata.notice !== "held_long" || !isDeliveryHoldReason(metadata.reason)) return null;
  const agents = readAgents(metadata.agents, readHeldAgent);
  if (!agents) return null;
  const reason = metadata.reason;
  const providerLimit = reason === "provider_limit";
  const model = providerLimit ? nonEmptyString(metadata.model)?.trim() ?? null : null;
  return {
    kind: DELIVERY_HOLD_NOTICE_KIND,
    version: DELIVERY_HOLD_NOTICE_VERSION,
    notice: "held_long",
    computerName,
    agents,
    reason,
    detail: readDetail(reason, metadata.detail),
    window: providerLimit && isProviderLimitWindow(metadata.window) ? metadata.window : null,
    model: model && model.length <= DELIVERY_HOLD_MODEL_MAX_LENGTH ? model : null,
    untilMs: providerLimit ? epochMs(metadata.untilMs) : null,
  };
}
