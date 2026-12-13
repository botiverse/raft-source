import { isAxiosError } from "axios";
import {
  FEISHU_BRIDGE_OUTBOUND_NOTES_MEMBERS_SCOPE_QUERY,
  FEISHU_BRIDGE_OUTBOUND_NOTES_READ_SCOPE_QUERY,
  feishuBridgeChatsResponseSchema,
  feishuBridgeDeliveriesResponseSchema,
  feishuBridgeOutboundNotesResponseSchema,
  feishuBridgePairCheckResponseSchema,
  feishuBridgeProvisioningResponseSchema,
} from "@botiverse/raft-shared";
import type {
  FeishuBridgeOutboundNotesResponse,
  FeishuBridgeChatsResponse,
  FeishuBridgeConnectRequest,
  FeishuBridgeDeliveriesResponse,
  FeishuBridgeDeliveryIssue,
  FeishuBridgePairCheckRequest,
  FeishuBridgePairCheckResponse,
  FeishuBridgeProvisioningResponse,
} from "@botiverse/raft-shared";
import api from "../../api/client";
import type { MessageId } from "../../i18n/messages";

// The Feishu card's client for /api/im-bridges/feishu/provisioning (design
// "飞书 bridge MVP" 1.1-1.3; server routes/feishuBridge.ts). Every answer is
// parsed with the shared strict schema before the card uses it. Credentials
// only ever travel in a request body: nothing here keeps, logs or returns them.

export interface FeishuBridgeHttpClient {
  get(url: string, config?: { timeout?: number }): Promise<{ data: unknown }>;
  post(url: string, body?: unknown): Promise<{ data: unknown }>;
  put(url: string, body?: unknown): Promise<{ data: unknown }>;
  delete(url: string, config?: { data?: unknown }): Promise<{ data: unknown }>;
}

/** A pair as the person saw it: unpair, pause and resume name it at that epoch. */
export interface FeishuBridgePairRef {
  bindingId: string;
  bindingEpoch: number;
}

/** Replace any of the three; an empty field keeps the stored value (it is never sent). */
export interface FeishuBridgeCredentialReplacement {
  appSecret?: string;
  encryptKey?: string;
  verificationToken?: string;
}

export interface FeishuBridgeProvisioningClient {
  /** `timeoutMs`: a read that must settle (the card's checks run one at a time). */
  load(options?: { timeoutMs?: number }): Promise<FeishuBridgeProvisioningResponse>;
  connect(request: FeishuBridgeConnectRequest): Promise<FeishuBridgeProvisioningResponse>;
  replaceCredentials(
    connection: { registrationId: string; connectionEpoch: number },
    replacement: FeishuBridgeCredentialReplacement,
  ): Promise<FeishuBridgeProvisioningResponse>;
  disconnect(connection: { registrationId: string; connectionEpoch: number }): Promise<FeishuBridgeProvisioningResponse>;
  listChats(): Promise<FeishuBridgeChatsResponse>;
  /** ②: managers only; missing scopes and recent messages sent without some files (its own read: peng #17986). */
  outboundNotes(): Promise<FeishuBridgeOutboundNotesResponse>;
  pair(input: { raftChannelId: string; feishuChatId: string }): Promise<FeishuBridgeProvisioningResponse>;
  changePair(change: "unpair" | "pause" | "resume", pair: FeishuBridgePairRef): Promise<FeishuBridgeProvisioningResponse>;
  /** F6b: check pairs waiting for their first enable; writes nothing. */
  preflight(request: FeishuBridgePairCheckRequest): Promise<FeishuBridgePairCheckResponse>;
  /** F6b: their first enable, with the person's statement that Feishu approved im:message.group_msg. */
  enable(request: FeishuBridgePairCheckRequest): Promise<FeishuBridgePairCheckResponse>;
  /** F6d: a page of the outbound problems that wait on a person (F5b), from `after` (a page's `nextAfter`). */
  listDeliveries(after: string | null): Promise<FeishuBridgeDeliveriesResponse>;
  /**
   * F6d: a person's decision on exactly the head the page showed (its delivery, pair epoch, attempt count,
   * kind and lease generation), with its risk acknowledged: a retry may show the message twice in Feishu;
   * a skip means it never reaches Feishu.
   */
  decideDelivery(decision: "retry" | "skip", issue: FeishuBridgeDeliveryIssue): Promise<void>;
}

const PROVISIONING_PATH = "/im-bridges/feishu/provisioning";
/** A deliveries page read gives up after this (the server's read is Feishu-free). */
export const FEISHU_BRIDGE_DELIVERIES_READ_TIMEOUT_MS = 15_000;

export function createFeishuBridgeProvisioningClient(client: FeishuBridgeHttpClient = api): FeishuBridgeProvisioningClient {
  const provisioning = (response: { data: unknown }) => feishuBridgeProvisioningResponseSchema.parse(response.data);
  return {
    load: async (options) => provisioning(await client.get(PROVISIONING_PATH, options?.timeoutMs ? { timeout: options.timeoutMs } : undefined)),
    connect: async (request) => provisioning(await client.post(`${PROVISIONING_PATH}/credentials`, request)),
    replaceCredentials: async (connection, replacement) => {
      const body: Record<string, unknown> = {
        expectedRegistrationId: connection.registrationId,
        expectedConnectionEpoch: connection.connectionEpoch,
      };
      // Only the fields the person filled in: an empty field means "keep".
      for (const key of ["appSecret", "encryptKey", "verificationToken"] as const) {
        const value = replacement[key];
        if (value) body[key] = value;
      }
      return provisioning(await client.put(`${PROVISIONING_PATH}/credentials`, body));
    },
    disconnect: async (connection) => provisioning(await client.post(`${PROVISIONING_PATH}/disconnect`, {
      expectedRegistrationId: connection.registrationId,
      expectedConnectionEpoch: connection.connectionEpoch,
    })),
    listChats: async () => feishuBridgeChatsResponseSchema.parse((await client.get(`${PROVISIONING_PATH}/chats`)).data),
    // Asks for the inbound read scope and the member list's scope too: without the queries the answer stays the one
    // pages from before them parse.
    outboundNotes: async () => feishuBridgeOutboundNotesResponseSchema.parse(
      (await client.get(
        `${PROVISIONING_PATH}/outbound-notes?${FEISHU_BRIDGE_OUTBOUND_NOTES_READ_SCOPE_QUERY}&${FEISHU_BRIDGE_OUTBOUND_NOTES_MEMBERS_SCOPE_QUERY}`,
      )).data,
    ),
    pair: async (input) => provisioning(await client.put(`${PROVISIONING_PATH}/channel-pairs`, input)),
    changePair: async (change, pair) => {
      const body = { bindingId: pair.bindingId, expectedBindingEpoch: pair.bindingEpoch };
      if (change === "unpair") return provisioning(await client.delete(`${PROVISIONING_PATH}/channel-pairs`, { data: body }));
      return provisioning(await client.post(`${PROVISIONING_PATH}/channel-pairs/${change}`, body));
    },
    preflight: async (request) => feishuBridgePairCheckResponseSchema.parse(
      (await client.post(`${PROVISIONING_PATH}/channel-pairs/preflight`, request)).data,
    ),
    enable: async (request) => feishuBridgePairCheckResponseSchema.parse(
      (await client.post(`${PROVISIONING_PATH}/channel-pairs/enable`, { ...request, groupMsgApprovalConfirmed: true })).data,
    ),
    // A read that must settle: the section's reads run one at a time, and Load more waits on its page (peng #17892).
    // A decision POST has no such deadline: its outcome would be uncertain, so it is left to answer.
    listDeliveries: async (after) => feishuBridgeDeliveriesResponseSchema.parse((await client.get(
      after ? `${PROVISIONING_PATH}/deliveries?after=${encodeURIComponent(after)}` : `${PROVISIONING_PATH}/deliveries`,
      { timeout: FEISHU_BRIDGE_DELIVERIES_READ_TIMEOUT_MS },
    )).data),
    decideDelivery: async (decision, issue) => {
      // Strict on the server: exactly the head as shown, and only this decision's own acknowledgment.
      await client.post(`${PROVISIONING_PATH}/deliveries/${decision}`, {
        deliveryId: issue.deliveryId,
        bindingId: issue.bindingId,
        bindingEpoch: issue.bindingEpoch,
        expectedProviderAttempts: issue.providerAttempts,
        expectedKind: issue.kind,
        expectedLeaseGeneration: issue.leaseGeneration,
        ...(decision === "retry" ? { duplicateRiskAcknowledged: true } : { dataLossAcknowledged: true }),
      });
    },
  };
}

export const feishuBridgeProvisioningClient = createFeishuBridgeProvisioningClient();

/** The server's public refusal codes (routes/feishuBridge.ts REFUSALS), each with Raft's own sentence. */
const FEISHU_BRIDGE_ERROR_MESSAGE_ID: Record<string, MessageId> = {
  feishu_bridge_not_authorized: "settings.feishuBridge.error.notAuthorized",
  feishu_bridge_request_invalid: "settings.feishuBridge.error.requestInvalid",
  feishu_bridge_disabled: "settings.feishuBridge.error.disabled",
  feishu_credentials_invalid: "settings.feishuBridge.error.credentialsInvalid",
  feishu_bot_disabled: "settings.feishuBridge.error.botDisabled",
  feishu_permission_missing: "settings.feishuBridge.error.permissionMissing",
  feishu_app_already_registered: "settings.feishuBridge.error.appAlreadyRegistered",
  feishu_app_reserved_elsewhere: "settings.feishuBridge.error.appReservedElsewhere",
  feishu_already_connected: "settings.feishuBridge.error.alreadyConnected",
  feishu_not_connected: "settings.feishuBridge.error.notConnected",
  feishu_reauth_required: "settings.feishuBridge.error.reauthRequired",
  feishu_state_changed: "settings.feishuBridge.error.stateChanged",
  feishu_channel_unavailable: "settings.feishuBridge.error.channelUnavailable",
  channel_already_bridged: "settings.feishuBridge.error.channelAlreadyBridged",
  feishu_chat_unavailable: "settings.feishuBridge.error.chatUnavailable",
  feishu_chat_already_paired: "settings.feishuBridge.error.chatAlreadyPaired",
  feishu_credentials_rate_limited: "settings.feishuBridge.error.rateLimited",
  feishu_pair_check_rate_limited: "settings.feishuBridge.error.rateLimited",
  feishu_bot_not_in_chat: "settings.feishuBridge.pair.resumeBotNotInChat",
  feishu_membership_unverified: "settings.feishuBridge.pair.resumeUnverified",
  feishu_callback_unverified: "settings.feishuBridge.error.callbackUnverified",
  feishu_outbound_unavailable: "settings.feishuBridge.error.outboundUnavailable",
  feishu_provider_unavailable: "settings.feishuBridge.error.providerUnavailable",
  feishu_bridge_unavailable: "settings.feishuBridge.error.unavailable",
};

/** Refusals that mean the form was made for a state that is gone: the card reads the state again. */
const STALE_FORM_CODES = new Set(["feishu_state_changed", "feishu_not_connected", "feishu_already_connected"]);

/** A refusal's public code (routes/feishuBridge.ts REFUSALS), or null. */
export function feishuBridgeRefusalCode(cause: unknown): string | null {
  return refusalCode(cause);
}

function refusalCode(cause: unknown): string | null {
  if (!isAxiosError<unknown>(cause)) return null;
  const data = cause.response?.data;
  return data && typeof data === "object" && "code" in data && typeof data.code === "string" ? data.code : null;
}

/** The form was made for a connection that changed (as opposed to a conflict with another owner of the app or group). */
export function isFeishuBridgeStaleForm(cause: unknown): boolean {
  const code = refusalCode(cause);
  return code !== null && STALE_FORM_CODES.has(code);
}

/** The server no longer counts this person as an owner or admin of the server. */
export function isFeishuBridgeAuthorityRefused(cause: unknown): boolean {
  return refusalCode(cause) === "feishu_bridge_not_authorized";
}

/**
 * Reading the state was refused for want of access: no longer an owner, admin or member who may read it
 * (`feishu_bridge_not_authorized`), or no longer in the server (`not_server_member`). Not a passing failure.
 */
export function isFeishuBridgeAccessRefused(cause: unknown): boolean {
  const code = refusalCode(cause);
  return code === "feishu_bridge_not_authorized" || code === "not_server_member";
}

/** A 429's `Retry-After`, in seconds, when the server sent one. */
export function feishuBridgeRetryAfterSeconds(cause: unknown): number | null {
  if (!isAxiosError<unknown>(cause) || cause.response?.status !== 429) return null;
  const headers = cause.response.headers as Record<string, unknown> | undefined;
  const raw = headers?.["retry-after"];
  const seconds = typeof raw === "string" || typeof raw === "number" ? Number(raw) : Number.NaN;
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null;
}

/**
 * Raft's own sentence for a failed request, from the refusal's code only: the
 * server's text is never shown (it stays the server's), and nothing from the
 * request is echoed.
 */
export function feishuBridgeErrorMessageId(cause: unknown): MessageId {
  if (!isAxiosError<unknown>(cause)) return "settings.feishuBridge.error.generic";
  const code = refusalCode(cause);
  if (code !== null && Object.hasOwn(FEISHU_BRIDGE_ERROR_MESSAGE_ID, code)) return FEISHU_BRIDGE_ERROR_MESSAGE_ID[code]!;
  if (cause.response?.status === 429) return "settings.feishuBridge.error.rateLimited";
  return "settings.feishuBridge.error.generic";
}
