import assert from "node:assert/strict";

import { agentApiMessageEnvelopeSchema as contractEnvelopeSchema } from "./agentApiContract";
import { agentApiMessageEnvelopeSchema as messageEnvelopeSchema } from "./agentApiMessageContract";
import { agentExternalSenderSourceOf } from "./agentMessageText";
import {
  externalProviderCapabilities,
  LEGACY_EXTERNAL_PROVIDER_CAPABILITIES,
  type ExternalProviderCapabilities,
} from "./externalProviderCapabilities";

// The values every `provider === "slack"` check produced before the table.
const SLACK_BEFORE_TABLE: ExternalProviderCapabilities = {
  rendersAsOrdinaryMessage: true,
  agentSenderSource: "slack",
  maxInboundContentBytes: 128_000,
  frozenSnapshotIsEstablishedFact: true,
  mentionAddressabilityAtRender: false,
};

// The values every non-Slack provider got from the same checks.
const OTHER_BEFORE_TABLE: ExternalProviderCapabilities = {
  rendersAsOrdinaryMessage: false,
  agentSenderSource: "external",
  maxInboundContentBytes: 40_000,
  frozenSnapshotIsEstablishedFact: false,
  mentionAddressabilityAtRender: false,
};

// Feishu's own row (design "飞书 bridge MVP" 6.3; mentions decided at render, 5.3).
const FEISHU_ROW: ExternalProviderCapabilities = {
  rendersAsOrdinaryMessage: true,
  agentSenderSource: "feishu",
  maxInboundContentBytes: 128_000,
  frozenSnapshotIsEstablishedFact: false,
  mentionAddressabilityAtRender: true,
};

const NOT_SLACK = [
  "lark", "teams", "external", "Slack", "SLACK", " slack", "slack ", "",
  null, undefined, "constructor", "__proto__", "toString", "hasOwnProperty",
] as const;

test("the Slack row reproduces Slack's behaviour before the capability table", () => {
  assert.deepEqual(externalProviderCapabilities("slack"), SLACK_BEFORE_TABLE);
});

test("every other provider, known or not, keeps the pre-table non-Slack behaviour", () => {
  assert.deepEqual(LEGACY_EXTERNAL_PROVIDER_CAPABILITIES, OTHER_BEFORE_TABLE);
  for (const provider of NOT_SLACK) {
    assert.equal(externalProviderCapabilities(provider), LEGACY_EXTERNAL_PROVIDER_CAPABILITIES, String(provider));
  }
});

test("the Feishu row: ordinary messages, source feishu, rechecked at send time", () => {
  assert.deepEqual(externalProviderCapabilities("feishu"), FEISHU_ROW);
  assert.equal(agentExternalSenderSourceOf("feishu"), "feishu");
});

test("capability rows are read-only", () => {
  for (const row of [externalProviderCapabilities("slack"), externalProviderCapabilities("feishu"), LEGACY_EXTERNAL_PROVIDER_CAPABILITIES]) {
    assert.ok(Object.isFrozen(row));
  }
});

test("Agent-facing sender source and mention validation follow rendersAsOrdinaryMessage exactly as before", () => {
  const provenance = (provider: string) => ({
    schema: "external-message-provenance.v1",
    provider,
    workspace_id: "W-1",
    conversation_id: "C-1",
    message_id: "M-1",
    actor_id: "U-1",
    actor_kind: "human",
    projection_id: "00000000-0000-4000-8000-000000000001",
  });
  const envelope = (provider: string, mentioned: boolean) => ({
    senderType: "third_party_app",
    mentioned,
    external_message: provenance(provider),
  });
  for (const schema of [contractEnvelopeSchema, messageEnvelopeSchema]) {
    assert.equal(schema.safeParse(envelope("slack", true)).success, true);
    assert.equal(schema.safeParse(envelope("slack", false)).success, true);
    assert.equal(schema.safeParse(envelope("feishu", true)).success, true);
    for (const provider of ["lark", "Slack", "external"]) {
      assert.equal(schema.safeParse(envelope(provider, true)).success, false, provider);
      assert.equal(schema.safeParse(envelope(provider, false)).success, true, provider);
    }
  }
  assert.equal(agentExternalSenderSourceOf("slack"), "slack");
  for (const provider of NOT_SLACK) assert.equal(agentExternalSenderSourceOf(provider), "external", String(provider));
});
