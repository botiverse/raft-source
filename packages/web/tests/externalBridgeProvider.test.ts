// Feishu bridge step 0-D (#botiverse-raft-IM-bridge:#67): a bridged channel's grouping, icon and
// sync hint, and an external member's @ picker line, follow the channel's (or member's) own IM.
import assert from "node:assert/strict";
import { createIntl, createIntlCache } from "react-intl";
import { test } from "vitest";

import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";
import type { Channel } from "../src/store/channelStore";
import { isBridgedChannel, isSidebarExternalSectionChannel, isSlackChannel } from "../src/components/layout/sidebarChannelVisibility";
import { externalMemberMentionDescription, formatExternalProviderLabel } from "../src/components/message/externalIdentityPresentation";
import { channelKindIconProps } from "../src/components/channel/channelKind";
import { slackSyncHeaderState } from "../src/components/channel/slackSyncHeaderState";
import { bridgeSyncHeaderState, feishuSyncHeaderState } from "../src/components/channel/bridgeSyncHeaderState";

const cache = createIntlCache();
const enIntl = createIntl({ locale: "en", messages: en, timeZone: "UTC" }, cache);
const zhIntl = createIntl({ locale: "zh-CN", messages: zhCn, timeZone: "UTC" }, cache);

function channel(bridge: Channel["bridge"]): Channel {
  return { id: "c1", type: "channel", hasExternalRelation: false, conversionJob: null, guestVisible: false, archivedAt: null, bridge } as unknown as Channel;
}

const slack = channel({ provider: "slack", providerConversationId: "C1", state: "paused", stateReason: "provider_channel_archived" });
const feishu = channel({ provider: "feishu", providerConversationId: "oc_1", state: "paused", stateReason: "provider_channel_archived" });
const plain = channel(undefined);

test("the External section takes every bridged channel; the Slack icon and sync hint stay Slack's", () => {
  assert.deepEqual([slack, feishu, plain].map(isSidebarExternalSectionChannel), [true, true, false]);
  assert.deepEqual([slack, feishu, plain].map(isBridgedChannel), [true, true, false]);
  assert.deepEqual([slack, feishu, plain].map(isSlackChannel), [true, false, false]);
  assert.deepEqual([slack, feishu, plain].map((row) => channelKindIconProps(row, false).slack), [true, false, false]);
  assert.notEqual(slackSyncHeaderState(slack), null);
  assert.equal(slackSyncHeaderState(feishu), null, "a Feishu channel never shows a Slack sync hint");
});

test("provider labels: Slack and Feishu from the catalog, anything else as given", () => {
  assert.equal(formatExternalProviderLabel("slack", enIntl.formatMessage), "Slack");
  assert.equal(formatExternalProviderLabel("feishu", enIntl.formatMessage), "Feishu");
  assert.equal(formatExternalProviderLabel("feishu", zhIntl.formatMessage), "飞书");
  assert.equal(formatExternalProviderLabel("Lark", zhIntl.formatMessage), "Lark");
  // An unknown value that names an inherited object property is still shown as given.
  assert.equal(formatExternalProviderLabel("constructor", zhIntl.formatMessage), "constructor");
  assert.equal(formatExternalProviderLabel("toString", zhIntl.formatMessage), "toString");
  assert.equal(formatExternalProviderLabel("  ", zhIntl.formatMessage), null);
});

test("an external member's @ picker line is its own provider, then its workspace", () => {
  assert.equal(externalMemberMentionDescription({ provider: "feishu", workspaceName: "企业名" }, zhIntl.formatMessage), "飞书 · 企业名");
  assert.equal(externalMemberMentionDescription({ provider: "feishu", workspaceName: null }, zhIntl.formatMessage), "飞书");
  // Slack's line is what the composer wrote before (settings.slackBridge.providerBadge was "Slack" too).
  assert.equal(externalMemberMentionDescription({ provider: "slack", workspaceName: "Acme" }, enIntl.formatMessage), "Slack · Acme");
  assert.equal(externalMemberMentionDescription({ provider: "slack", workspaceName: null }, zhIntl.formatMessage), "Slack");
});

// F6c (#botiverse-raft-IM-bridge:#74): a Feishu channel's icon and its sync Badge, from its own pair state.
test("a Feishu channel takes the chat-app icon, never Slack's", () => {
  assert.deepEqual([slack, feishu, plain].map((row) => channelKindIconProps(row, false).feishu), [false, true, false]);
  assert.equal(channelKindIconProps(feishu, false).slack, false);
});

test("a Feishu pair's sync Badge: paused for each reason, nothing while syncing or waiting for its first enable", () => {
  const paused = (stateReason: string) => feishuSyncHeaderState(channel({ provider: "feishu", providerConversationId: "oc_1", state: "paused", stateReason }));
  assert.deepEqual(paused("manager_paused"), { kind: "paused", tooltipId: "message.chatPanel.feishuSyncPaused.managerPaused" });
  assert.deepEqual(paused("provider_bot_removed"), { kind: "paused", tooltipId: "message.chatPanel.feishuSyncPaused.botRemoved" });
  assert.deepEqual(paused("provider_channel_deleted"), { kind: "paused", tooltipId: "message.chatPanel.feishuSyncPaused.disbanded" });
  assert.deepEqual(paused("provider_conversation_external"), { kind: "paused", tooltipId: "message.chatPanel.feishuSyncPaused.external" });
  assert.deepEqual(paused("something_new"), { kind: "paused", tooltipId: "message.chatPanel.feishuSyncPaused.other" });
  assert.equal(paused("provisioning_preflight_pending"), null, "a pair waiting for its first enable is set up, not stopped");
  assert.equal(feishuSyncHeaderState(channel({ provider: "feishu", providerConversationId: "oc_1", state: "paused", stateReason: "provisioning_preflight_pending", installState: "reauth_required" })), null,
    "never synced: credentials are Settings' to show");
  assert.equal(feishuSyncHeaderState(channel({ provider: "feishu", providerConversationId: "oc_1", state: "active" })), null);
  assert.deepEqual(feishuSyncHeaderState(channel({ provider: "feishu", providerConversationId: "oc_1", state: "quarantined" })),
    { kind: "stalled", tooltipId: "message.chatPanel.feishuSyncStalled.tooltip" });
  assert.deepEqual(feishuSyncHeaderState(channel({ provider: "feishu", providerConversationId: "oc_1", state: "active", installState: "reauth_required" })),
    { kind: "paused", tooltipId: "message.chatPanel.feishuSyncPaused.reauthorize" });
  assert.deepEqual(feishuSyncHeaderState(channel({ provider: "feishu", providerConversationId: "oc_1", state: "active", outbound: { status: "waiting", reason: "connection", since: "2026-12-02T00:00:00Z" } })),
    { kind: "waiting", tooltipId: "message.chatPanel.feishuSyncWaiting.tooltip" });
});

test("one Badge source for both chat apps: Slack keeps its own reasons", () => {
  assert.deepEqual(bridgeSyncHeaderState(slack), slackSyncHeaderState(slack));
  assert.equal(bridgeSyncHeaderState(feishu)?.kind, "paused");
  assert.equal(bridgeSyncHeaderState(plain), null);
  const slackWaiting = channel({ provider: "slack", providerConversationId: "C1", state: "active", outbound: { status: "waiting", reason: "connection", since: "2026-12-02T00:00:00Z" } });
  assert.deepEqual(bridgeSyncHeaderState(slackWaiting), {
    kind: "waiting",
    tooltipId: "message.chatPanel.slackSyncWaiting.tooltip",
    reasonId: "settings.slackBridge.pairWaiting.connection",
  });
});

test("a member's Feishu tooltips never point at Settings they can't open", () => {
  const paused = channel({ provider: "feishu", providerConversationId: "oc_1", state: "paused", stateReason: "provider_bot_removed" });
  assert.equal(bridgeSyncHeaderState(paused, "manager")?.tooltipId, "message.chatPanel.feishuSyncPaused.botRemoved");
  assert.equal(bridgeSyncHeaderState(paused, "member")?.tooltipId, "message.chatPanel.feishuSyncPaused.member.botRemoved");
  for (const id of Object.keys(en).filter((key) => key.startsWith("message.chatPanel.feishuSync") && key.includes(".member."))) {
    assert.ok(!(en as Record<string, string>)[id]!.includes("Settings"), id);
    assert.ok((en as Record<string, string>)[id]!.endsWith("Ask a server owner or admin."), id);
  }
  // Slack's tooltips are unchanged for everyone.
  assert.deepEqual(bridgeSyncHeaderState(slack, "member"), bridgeSyncHeaderState(slack, "manager"));
});
