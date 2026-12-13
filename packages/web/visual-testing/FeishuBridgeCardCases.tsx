import { useMemo } from "react";
import type { FeishuBridgeChannelPair, FeishuBridgeDeliveriesResponse, FeishuBridgeDeliveryIssue, FeishuBridgeProvisioningResponse } from "@botiverse/raft-shared";
import { ChineseIntl } from "./ChineseIntl";
import { FeishuBridgeCard } from "../src/components/settings/FeishuBridgeCard";
import type { FeishuBridgeProvisioningClient } from "../src/components/settings/feishuBridgeProvisioningApi";

// Settings › IM bridges › Feishu (design "飞书 bridge MVP" 1.1-1.3; task
// #botiverse-raft-IM-bridge:#74): the card's steps for an owner or admin
// (create the app, enter credentials, the callback URL waiting for Feishu's
// check), the connection after it, and a member's read-only view. A fixed
// client answers; nothing is sent. React only, no parity gate.

export const FEISHU_BRIDGE_CARD_CASE_IDS = [
  "components.settings.feishu-bridge.build",
  "components.settings.feishu-bridge.credentials",
  "components.settings.feishu-bridge.callback",
  "components.settings.feishu-bridge.connected",
  "components.settings.feishu-bridge.connected.dark",
  "components.settings.feishu-bridge.member",
  // F6b: pairing and the first enable.
  "components.settings.feishu-bridge.pairs",
  "components.settings.feishu-bridge.enable-dialog",
  "components.settings.feishu-bridge.enable-results",
  "components.settings.feishu-bridge.enable-waiting.dark",
  "components.settings.feishu-bridge.member-pairs",
  // F6d: the Feishu deliveries that wait on a person (F5b's list), and their confirmations.
  "components.settings.feishu-bridge.deliveries",
  "components.settings.feishu-bridge.deliveries.dark",
  "components.settings.feishu-bridge.deliveries-retry-dialog",
  "components.settings.feishu-bridge.deliveries-skip-dialog",
  "components.settings.feishu-bridge.deliveries-full-page",
  "components.settings.feishu-bridge.deliveries-read-failed",
] as const;
type CaseId = (typeof FEISHU_BRIDGE_CARD_CASE_IDS)[number];

const UPDATED = "2026-12-02T03:00:00.000Z";

function answer(viewer: "manager" | "member", connection: Partial<NonNullable<FeishuBridgeProvisioningResponse["connection"]>> | null): FeishuBridgeProvisioningResponse {
  return {
    protocolVersion: 1,
    viewer,
    connection: connection === null ? null : {
      registrationId: "5b0c7a52-9a35-4d55-8d3e-3f3f6e0c1a01",
      appId: "cli_a5f1c2d3e4b5",
      tenantName: "Botiverse 测试企业",
      installState: "active",
      connectionEpoch: 1,
      callbackUrl: viewer === "manager" ? "https://api-aws-staging.botiverse.dev/api/im-bridges/feishu/events/3f2c9a1e-7b5d-4e8a-9c0f-1d2e3f4a5b6c" : null,
      callbackVerifiedAt: null,
      credentials: viewer === "manager"
        ? [
          { purpose: "feishu_app_secret", set: true, updatedAt: UPDATED, awaitingVerification: false },
          { purpose: "feishu_encrypt_key", set: true, updatedAt: UPDATED, awaitingVerification: true },
          { purpose: "feishu_verification_token", set: true, updatedAt: UPDATED, awaitingVerification: false },
        ]
        : [],
      ...connection,
    },
    pairs: [],
  };
}

const VERIFIED = { callbackVerifiedAt: UPDATED };

const uuid = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const CHANNELS = [
  { id: uuid(1), name: "product-launch" },
  { id: uuid(2), name: "design-reviews" },
  { id: uuid(3), name: "customer-support" },
  { id: uuid(4), name: "ops" },
];
const CHATS = [
  { chatId: "oc_launch", name: "产品发布群", paired: true },
  { chatId: "oc_design", name: "Design reviews", paired: true },
  { chatId: "oc_support", name: "客户支持", paired: true },
  { chatId: "oc_new", name: "运营周会", paired: false },
];
const PAIRS: FeishuBridgeChannelPair[] = [
  { bindingId: uuid(5), bindingEpoch: 1, raftChannelId: uuid(1), feishuChatId: "oc_launch", state: "paused", stateReason: "provisioning_preflight_pending" },
  { bindingId: uuid(6), bindingEpoch: 3, raftChannelId: uuid(2), feishuChatId: "oc_design", state: "active", stateReason: null },
  { bindingId: uuid(7), bindingEpoch: 4, raftChannelId: uuid(3), feishuChatId: "oc_support", state: "paused", stateReason: "provider_bot_removed" },
];

function withPairs(response: FeishuBridgeProvisioningResponse, outboundReady = true): FeishuBridgeProvisioningResponse {
  return { ...response, pairs: PAIRS, ...(response.viewer === "manager" ? { outboundReady } : {}) };
}

/** A problem head `hoursAgo` before the screenshot (relative times are drawn from now). */
function issue(n: number, kind: FeishuBridgeDeliveryIssue["kind"], channel: number, hoursAgo: number, extra: Partial<FeishuBridgeDeliveryIssue> = {}): FeishuBridgeDeliveryIssue {
  return {
    deliveryId: `${String(n).padStart(8, "0")}-0000-4000-8000-00000000d000`,
    bindingId: uuid(channel + 4),
    bindingEpoch: 3,
    raftChannelId: uuid(channel),
    kind,
    since: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    providerAttempts: kind === "awaiting_authorization" ? 0 : 1,
    leaseGeneration: 1,
    reason: null,
    retryRequested: false,
    skipRequested: false,
    ...extra,
  };
}
const DELIVERIES: FeishuBridgeDeliveriesResponse = {
  deliveries: [
    issue(1, "awaiting_authorization", 3, 5),
    issue(2, "outcome_unknown", 2, 3),
    issue(3, "outcome_unknown", 2, 26, { retryRequested: true }),
    issue(4, "failed", 4, 30),
  ],
  nextAfter: "1764644400000000|00000004-0000-4000-8000-00000000d000",
};
/** A full page (100, the server's page size) with more after it (Kirby #74). */
const FULL_PAGE: FeishuBridgeDeliveriesResponse = {
  deliveries: Array.from({ length: 100 }, (_, index) => issue(index + 10, "outcome_unknown", (index % 3) + 2, 100 - index)),
  nextAfter: "1764644400000000|00000109-0000-4000-8000-00000000d000",
};
const NO_DELIVERIES: FeishuBridgeDeliveriesResponse = { deliveries: [], nextAfter: null };

/** `chinese`: drawn in zh-cn (the host follows the browser's language, not the case's). */
const STATE: Record<CaseId, { canManage: boolean; response: FeishuBridgeProvisioningResponse; chinese: boolean; deliveries?: FeishuBridgeDeliveriesResponse | "unreadable" }> = {
  "components.settings.feishu-bridge.build": { canManage: true, response: answer("manager", null), chinese: true },
  "components.settings.feishu-bridge.credentials": { canManage: true, response: answer("manager", null), chinese: false },
  "components.settings.feishu-bridge.callback": { canManage: true, response: answer("manager", {}), chinese: true },
  "components.settings.feishu-bridge.connected": { canManage: true, response: answer("manager", VERIFIED), chinese: false },
  "components.settings.feishu-bridge.connected.dark": { canManage: true, response: answer("manager", VERIFIED), chinese: true },
  "components.settings.feishu-bridge.member": { canManage: false, response: answer("member", VERIFIED), chinese: true },
  "components.settings.feishu-bridge.pairs": { canManage: true, response: withPairs(answer("manager", VERIFIED)), chinese: false },
  "components.settings.feishu-bridge.enable-dialog": { canManage: true, response: withPairs(answer("manager", VERIFIED)), chinese: false },
  "components.settings.feishu-bridge.enable-results": { canManage: true, response: withPairs(answer("manager", VERIFIED)), chinese: false },
  "components.settings.feishu-bridge.enable-waiting.dark": { canManage: true, response: withPairs(answer("manager", VERIFIED), false), chinese: true },
  "components.settings.feishu-bridge.member-pairs": { canManage: false, response: withPairs(answer("member", VERIFIED)), chinese: true },
  "components.settings.feishu-bridge.deliveries": { canManage: true, response: withPairs(answer("manager", VERIFIED)), chinese: false, deliveries: DELIVERIES },
  "components.settings.feishu-bridge.deliveries.dark": { canManage: true, response: withPairs(answer("manager", VERIFIED)), chinese: true, deliveries: DELIVERIES },
  "components.settings.feishu-bridge.deliveries-retry-dialog": { canManage: true, response: withPairs(answer("manager", VERIFIED)), chinese: false, deliveries: DELIVERIES },
  "components.settings.feishu-bridge.deliveries-skip-dialog": { canManage: true, response: withPairs(answer("manager", VERIFIED)), chinese: true, deliveries: DELIVERIES },
  "components.settings.feishu-bridge.deliveries-full-page": { canManage: true, response: withPairs(answer("manager", VERIFIED)), chinese: false, deliveries: FULL_PAGE },
  "components.settings.feishu-bridge.deliveries-read-failed": { canManage: true, response: withPairs(answer("manager", VERIFIED)), chinese: true, deliveries: "unreadable" },
};

/** Answers every read with the case's state; changes never settle (nothing is sent). */
function fixedClient(response: FeishuBridgeProvisioningResponse, deliveries: FeishuBridgeDeliveriesResponse | "unreadable"): FeishuBridgeProvisioningClient {
  const never = () => new Promise<never>(() => {});
  return {
    load: async () => response,
    connect: never,
    replaceCredentials: never,
    disconnect: never,
    listChats: async () => ({ chats: CHATS }),
    outboundNotes: async () => ({ missingScopes: [], unsentFiles: [] }),
    pair: never,
    changePair: never,
    preflight: never,
    // The first pair's group turned out external (the enable-results case shows its line).
    enable: async () => ({ provisioning: response, results: [{ bindingId: uuid(5), result: "external" as const }] }),
    // The first page only: "Show more" never answers.
    listDeliveries: async (after) => {
      if (deliveries === "unreadable") throw new Error("unreadable");
      return after ? never() : deliveries;
    },
    decideDelivery: never,
  };
}

export function FeishuBridgeCardCase({ caseId }: { caseId: CaseId }) {
  const state = STATE[caseId];
  const client = useMemo(() => fixedClient(state.response, state.deliveries ?? NO_DELIVERIES), [state.deliveries, state.response]);
  const card = <FeishuBridgeCard canManage={state.canManage} client={client} channels={CHANNELS} />;
  return (
    <div data-visual-case={caseId} className="bg-layer-canvas p-4">
      <div data-shot="scene" className="w-[560px]">
        {state.chinese ? <ChineseIntl>{card}</ChineseIntl> : card}
      </div>
    </div>
  );
}
