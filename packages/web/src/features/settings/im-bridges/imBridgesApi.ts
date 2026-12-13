import { isAxiosError } from "axios";
import {
  feishuBridgeGroupMsgStatementResponseSchema,
  imBridgeChannelLinkResponseSchema,
  imBridgeChannelStateResponseSchema,
  imBridgeConversationsResponseSchema,
  imBridgesOverviewResponseSchema,
} from "@botiverse/raft-shared";
import type {
  FeishuBridgeGroupMsgStatement,
  ImBridgeChannelLinkRequest,
  ImBridgeChannelLinkResponse,
  ImBridgeChannelStateResponse,
  ImBridgeConversationsResponse,
  ImBridgeLink,
  ImBridgeProviderId,
  ImBridgesOverviewResponse,
} from "@botiverse/raft-shared";
import api from "../../../api/client";

// IM bridges as one feature (#botiverse-raft-IM-bridge:#87; server slock#18630, #18631): the overview a settings
// page draws once (`GET /api/im-bridges`), one channel's link (`/api/channels/:id/im-bridge`), and Feishu's
// group_msg statement on its connection. Every answer is parsed with the shared strict schema. These reads ask the
// IMs, so they are for Settings and an open dialog only, never a frequent path (a channel header reads the
// channel's stored `bridge`, Tenny).

export interface ImBridgesHttpClient {
  get(url: string, config?: { timeout?: number }): Promise<{ data: unknown }>;
  post(url: string, body?: unknown): Promise<{ data: unknown }>;
  put(url: string, body?: unknown): Promise<{ data: unknown }>;
  delete(url: string, config?: { data?: unknown }): Promise<{ data: unknown }>;
}

/** The link a person saw: DELETE, pause and resume name it, and a newer one answers 409 `im_bridge_link_changed`. */
export type ImBridgeLinkRef = Pick<ImBridgeLink, "bindingId" | "bindingEpoch">;

export interface ImBridgesClient {
  overview(): Promise<ImBridgesOverviewResponse>;
  channelState(channelId: string): Promise<ImBridgeChannelStateResponse>;
  conversations(channelId: string, provider: ImBridgeProviderId): Promise<ImBridgeConversationsResponse>;
  /**
   * Pair, check and first enable in one idempotent request: the same request enables a waiting link again.
   * `replaces`: the link the person saw, removed in the same transaction (a newer one answers 409 `link_changed`).
   */
  link(channelId: string, request: ImBridgeChannelLinkRequest): Promise<ImBridgeChannelLinkResponse>;
  unlink(channelId: string, seen: ImBridgeLinkRef): Promise<ImBridgeChannelLinkResponse>;
  pause(channelId: string, seen: ImBridgeLinkRef): Promise<ImBridgeChannelLinkResponse>;
  resume(channelId: string, seen: ImBridgeLinkRef): Promise<ImBridgeChannelLinkResponse>;
  /** Feishu: an owner's or admin's statement that Feishu approved `im:message.group_msg`, once per connection. */
  stateFeishuGroupMsgApproval(connection: { registrationId: string; connectionEpoch: number }): Promise<FeishuBridgeGroupMsgStatement>;
}

/** Long enough for the server's provider reads (each provider is asked once). */
const READ_TIMEOUT_MS = 20_000;

const channelPath = (channelId: string) => `/channels/${encodeURIComponent(channelId)}/im-bridge`;
/** Always the binding id and epoch the person saw (Tenny): a change never acts on a link they didn't see. */
const seenBody = (seen: ImBridgeLinkRef) => ({ expectedBindingId: seen.bindingId, expectedBindingEpoch: seen.bindingEpoch });

export function createImBridgesClient(client: ImBridgesHttpClient = api): ImBridgesClient {
  const change = (response: { data: unknown }) => imBridgeChannelLinkResponseSchema.parse(response.data);
  return {
    overview: async () => imBridgesOverviewResponseSchema.parse((await client.get("/im-bridges", { timeout: READ_TIMEOUT_MS })).data),
    channelState: async (channelId) => imBridgeChannelStateResponseSchema.parse(
      (await client.get(channelPath(channelId), { timeout: READ_TIMEOUT_MS })).data,
    ),
    conversations: async (channelId, provider) => imBridgeConversationsResponseSchema.parse(
      (await client.get(`${channelPath(channelId)}/conversations?provider=${encodeURIComponent(provider)}`, { timeout: READ_TIMEOUT_MS })).data,
    ),
    link: async (channelId, request) => change(await client.put(channelPath(channelId), request)),
    unlink: async (channelId, seen) => change(await client.delete(channelPath(channelId), { data: seenBody(seen) })),
    pause: async (channelId, seen) => change(await client.post(`${channelPath(channelId)}/pause`, seenBody(seen))),
    resume: async (channelId, seen) => change(await client.post(`${channelPath(channelId)}/resume`, seenBody(seen))),
    stateFeishuGroupMsgApproval: async (connection) => feishuBridgeGroupMsgStatementResponseSchema.parse(
      (await client.post("/im-bridges/feishu/provisioning/group-msg-statement", {
        expectedRegistrationId: connection.registrationId,
        expectedConnectionEpoch: connection.connectionEpoch,
        groupMsgApprovalConfirmed: true,
      })).data,
    ).statement,
  };
}

export const imBridgesClient = createImBridgesClient();

/** The refusal's code (`im_bridge_link_changed`, `feishu_group_msg_statement_required`, ...), or null. */
export function imBridgeRefusalCode(cause: unknown): string | null {
  if (!isAxiosError(cause)) return null;
  const data: unknown = cause.response?.data;
  if (data && typeof data === "object" && "code" in data && typeof data.code === "string") return data.code;
  return null;
}

/** Someone else changed this channel's link since it was read: read again, never redo the change (v3 4.5). */
export function isImBridgeLinkChanged(cause: unknown): boolean {
  return imBridgeRefusalCode(cause) === "im_bridge_link_changed";
}

/**
 * The conversation chosen can't be had (the link shown is as it was): `taken`, another channel's (409
 * `im_bridge_conversation_linked_elsewhere`); `unavailable`, hidden from this connection or not there at all, said as
 * one (409 `im_bridge_conversation_unavailable`). Either way: choose another (Kirby, #87).
 */
export function imBridgeConversationRefusal(cause: unknown): "taken" | "unavailable" | null {
  const code = imBridgeRefusalCode(cause);
  if (code === "im_bridge_conversation_linked_elsewhere") return "taken";
  if (code === "im_bridge_conversation_unavailable") return "unavailable";
  return null;
}

/**
 * The link is as it was, but the new conversation's connection changed while the change was made (a Feishu
 * reconnect, `reason: connection_changed` on the 409): confirm its access again, then change the link (Kirby, #87).
 */
export function isImBridgeConnectionChanged(cause: unknown): boolean {
  if (!isImBridgeLinkChanged(cause) || !isAxiosError(cause)) return false;
  const data: unknown = cause.response?.data;
  return !!data && typeof data === "object" && "reason" in data && data.reason === "connection_changed";
}

/** The provider's connection must be fixed first (v3 4.3 and §1.6 group 2): open its connection page. */
export function isImBridgeConnectionRefusal(cause: unknown): boolean {
  const code = imBridgeRefusalCode(cause);
  return code === "im_bridge_provider_needs_attention" || code === "feishu_group_msg_statement_required";
}
