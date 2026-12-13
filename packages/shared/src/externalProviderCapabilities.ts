/**
 * What each external IM provider's bridge does, in one table.
 *
 * Server and shared code ask this table instead of comparing a provider string
 * to `"slack"`. Slack and Feishu have entries. Every other provider string
 * (including one Raft does not know) gets LEGACY_EXTERNAL_PROVIDER_CAPABILITIES:
 * the early, more restricted path every non-Slack provider took before this
 * table existed. A new provider's row answers these questions without editing
 * the call sites below; the Slack-only paths listed next still need an adapter.
 *
 * Only questions that have the same meaning for any provider, and that the
 * shared code paths fully implement, belong here. A behaviour whose handler
 * still speaks Slack (the durable ingress inbox and its claim/expiry paths,
 * pair recovery, reaction emoji and edit `ts` handling, Slack custody-backed
 * author kinds, message `ts`, `<@U…>` tokens, user groups) stays on a concrete
 * `provider === "slack"` check in the Slack code until a provider adapter can
 * take the whole path.
 */

import type { AgentExternalSenderSource } from "./agentMessageText";

export interface ExternalProviderCapabilities {
  /**
   * Bridged messages render to Agents as ordinary Raft messages: ordinary
   * content and the reading Agent's own `mentioned` fact. When false they still
   * appear in the Agent API, but the content is inert provenance and
   * `mentioned` is always false.
   */
  readonly rendersAsOrdinaryMessage: boolean;
  /** `external_sender.source` Agents read. A closed set in the Agent protocol. */
  readonly agentSenderSource: AgentExternalSenderSource;
  /** Largest canonical external message content, in UTF-8 bytes. */
  readonly maxInboundContentBytes: number;
  /**
   * A frozen outbound delivery is an established fact: its author survives
   * later departure, and frozen mentions are rechecked only when rendering (and
   * may fall back to plain text). When false, the author and every frozen
   * mention's current addressability must still hold at send time.
   */
  readonly frozenSnapshotIsEstablishedFact: boolean;
  /**
   * Only with `frozenSnapshotIsEstablishedFact` false: the provider decides at
   * render time which frozen mentions become real mentions (a member no longer
   * addressable in the pair stays literal text), so the send-time check skips
   * only "every frozen mention is still addressable". The author, channel,
   * pair, epochs and the frozen mention facts themselves are still checked.
   */
  readonly mentionAddressabilityAtRender: boolean;
}

/** Byte limit for providers without an entry. */
const LEGACY_EXTERNAL_MAX_INBOUND_CONTENT_BYTES = 40_000;
// Raft accepts 32,000 UTF-16 code units, which can require up to 96,000 UTF-8
// bytes. Slack's normalized input is bounded separately; permit multilingual
// content without changing the limit for other external providers.
export const SLACK_MAX_INBOUND_CONTENT_BYTES = 128_000;
/** Feishu bridge (design "飞书 bridge MVP" 4.3, 6.3): the same bound as Slack. */
export const FEISHU_MAX_INBOUND_CONTENT_BYTES = 128_000;

/** Every provider without its own entry: the restricted path non-Slack providers have always taken. */
export const LEGACY_EXTERNAL_PROVIDER_CAPABILITIES: ExternalProviderCapabilities = Object.freeze({
  rendersAsOrdinaryMessage: false,
  agentSenderSource: "external",
  maxInboundContentBytes: LEGACY_EXTERNAL_MAX_INBOUND_CONTENT_BYTES,
  frozenSnapshotIsEstablishedFact: false,
  mentionAddressabilityAtRender: false,
} as const);

const EXTERNAL_PROVIDER_CAPABILITIES: ReadonlyMap<string, ExternalProviderCapabilities> = new Map<string, ExternalProviderCapabilities>([
  ["slack", Object.freeze({
    rendersAsOrdinaryMessage: true,
    agentSenderSource: "slack",
    maxInboundContentBytes: SLACK_MAX_INBOUND_CONTENT_BYTES,
    frozenSnapshotIsEstablishedFact: true,
    mentionAddressabilityAtRender: false,
  } as const)],
  // Feishu (design 6.3, behind feishu_bridge_v0): ordinary messages to Agents,
  // `external_sender.source` "feishu"; a frozen delivery is rechecked at send
  // time (the generic path), since Feishu has no custody-backed author kinds;
  // a mentioned member who left the group becomes plain text when the message
  // is rendered (design 5.3; peng and Tenny, #botiverse-raft-IM-bridge:#73).
  ["feishu", Object.freeze({
    rendersAsOrdinaryMessage: true,
    agentSenderSource: "feishu",
    maxInboundContentBytes: FEISHU_MAX_INBOUND_CONTENT_BYTES,
    frozenSnapshotIsEstablishedFact: false,
    mentionAddressabilityAtRender: true,
  } as const)],
]);

/**
 * The capabilities of `provider`, matched exactly (case-sensitive, like the
 * `provider` columns). Missing or unknown providers get the legacy row.
 */
export function externalProviderCapabilities(provider: string | null | undefined): ExternalProviderCapabilities {
  return (provider != null && EXTERNAL_PROVIDER_CAPABILITIES.get(provider)) || LEGACY_EXTERNAL_PROVIDER_CAPABILITIES;
}
