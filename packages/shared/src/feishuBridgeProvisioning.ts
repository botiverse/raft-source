import { z } from "zod";
import { lazySchema } from "./lazySchema";

// The Feishu bridge's settings API (design "飞书 bridge MVP" v5, 1.1-1.3),
// under the literal prefix /api/im-bridges/feishu/provisioning. Its own
// contract, not the Slack bridge's: a customer enters their self-built app's
// credentials, Raft stores them sealed and never returns them. A response
// names the App ID and company name, whether each credential is set (and
// when), the callback URL and its verification, and the channel pairs.

export const FEISHU_BRIDGE_PROVISIONING_PROTOCOL_VERSION = 1 as const;

export const FEISHU_BRIDGE_CREDENTIAL_PURPOSES = [
  "feishu_app_secret",
  "feishu_encrypt_key",
  "feishu_verification_token",
] as const;
export type FeishuBridgeCredentialPurpose = (typeof FEISHU_BRIDGE_CREDENTIAL_PURPOSES)[number];

/** Design 1.1: App ID `cli_` + 1-64 letters or digits. */
export const FEISHU_APP_ID_PATTERN = /^cli_[A-Za-z0-9]{1,64}$/u;

const positiveSafeIntegerSchema = lazySchema("feishuPositiveSafeIntegerSchema", () => z.number().int().positive().max(Number.MAX_SAFE_INTEGER));
const isoDateSchema = lazySchema("feishuIsoDateSchema", () => z.string().datetime({ offset: true }));
const displayNameSchema = lazySchema("feishuDisplayNameSchema", () => z.string().max(200));
const chatIdSchema = lazySchema("feishuChatIdSchema", () => z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u));
/** A credential as entered: 1 to 256 bytes (checked again on the server). */
const credentialSchema = lazySchema("feishuCredentialSchema", () => z.string().min(1).max(256));

export const feishuBridgeConnectRequestSchema = lazySchema("feishuBridgeConnectRequestSchema", () => z.strictObject({
  appId: z.string().regex(FEISHU_APP_ID_PATTERN),
  appSecret: credentialSchema,
  encryptKey: credentialSchema,
  verificationToken: credentialSchema,
}));

/**
 * Replace any of the three; at least one. Names the connection the person saw
 * (registration and connection epoch): a form left open across a disconnect
 * and a new connection is refused, never applied to the new one.
 */
export const feishuBridgeReplaceCredentialsRequestSchema = lazySchema("feishuBridgeReplaceCredentialsRequestSchema", () => z.strictObject({
  expectedRegistrationId: z.string().uuid(),
  expectedConnectionEpoch: positiveSafeIntegerSchema,
  appSecret: credentialSchema.optional(),
  encryptKey: credentialSchema.optional(),
  verificationToken: credentialSchema.optional(),
}).refine((value) => value.appSecret !== undefined || value.encryptKey !== undefined || value.verificationToken !== undefined));

/** The connection the person saw: a new connection starts at epoch 1 again, so the registration is named too. */
export const feishuBridgeDisconnectRequestSchema = lazySchema("feishuBridgeDisconnectRequestSchema", () => z.strictObject({
  expectedRegistrationId: z.string().uuid(),
  expectedConnectionEpoch: positiveSafeIntegerSchema,
}));

export const feishuBridgeChannelPairRequestSchema = lazySchema("feishuBridgeChannelPairRequestSchema", () => z.strictObject({
  raftChannelId: z.string().uuid(),
  feishuChatId: chatIdSchema,
}));

/** Unpair, pause and resume name one pair at its current epoch. */
export const feishuBridgeChannelPairChangeRequestSchema = lazySchema("feishuBridgeChannelPairChangeRequestSchema", () => z.strictObject({
  bindingId: z.string().uuid(),
  expectedBindingEpoch: positiveSafeIntegerSchema,
}));

/** Design 1.1 step 5: at most this many pairs are checked (and enabled) in one request. */
export const FEISHU_BRIDGE_PAIR_CHECK_LIMIT = 20;

/**
 * Preflight (and enable) names the connection the person saw and the pairs they chose, each at the
 * epoch they saw: a pair that moved since is reported, never checked or enabled.
 */
export const feishuBridgePairCheckRequestSchema = lazySchema("feishuBridgePairCheckRequestSchema", () => z.strictObject({
  expectedRegistrationId: z.string().uuid(),
  expectedConnectionEpoch: positiveSafeIntegerSchema,
  pairs: z.array(feishuBridgeChannelPairChangeRequestSchema).min(1).max(FEISHU_BRIDGE_PAIR_CHECK_LIMIT),
}));

/**
 * Enable (first time only; design 1.1 step 5): as preflight, plus the owner's or admin's statement
 * that Feishu approved `im:message.group_msg`, which no API can show. The server records who stated it.
 */
export const feishuBridgeEnableRequestSchema = lazySchema("feishuBridgeEnableRequestSchema", () => z.strictObject({
  expectedRegistrationId: z.string().uuid(),
  expectedConnectionEpoch: positiveSafeIntegerSchema,
  pairs: z.array(feishuBridgeChannelPairChangeRequestSchema).min(1).max(FEISHU_BRIDGE_PAIR_CHECK_LIMIT),
  groupMsgApprovalConfirmed: z.literal(true),
}));

/**
 * The owner's or admin's statement that Feishu approved `im:message.group_msg` for the connected app, made once per
 * connection (Tenny, #botiverse-raft-IM-bridge:367b2938 bcc9e2f2): no API can show the approval. Recorded as an
 * audit row on the connection (who and when); a reconnection (new connection epoch) needs it again. Linking a
 * channel from channel settings enables with it instead of asking again; the per-pair enable above still takes
 * its own statement.
 */
export const feishuBridgeGroupMsgStatementRequestSchema = lazySchema("feishuBridgeGroupMsgStatementRequestSchema", () => z.strictObject({
  expectedRegistrationId: z.string().uuid(),
  expectedConnectionEpoch: positiveSafeIntegerSchema,
  groupMsgApprovalConfirmed: z.literal(true),
}));

export const feishuBridgeGroupMsgStatementSchema = lazySchema("feishuBridgeGroupMsgStatementSchema", () => z.strictObject({
  /** Who stated it (a server owner or admin at the time). */
  byUserId: z.string().uuid(),
  at: isoDateSchema,
}));

/** `POST /provisioning/group-msg-statement`'s answer. */
export const feishuBridgeGroupMsgStatementResponseSchema = lazySchema("feishuBridgeGroupMsgStatementResponseSchema", () => z.strictObject({
  statement: feishuBridgeGroupMsgStatementSchema,
}));

/**
 * One pair's result: `passed` (preflight), `enabled`, or why it stays waiting: an external group, the
 * bot not in the group, not checked for sure (a failed or unclear read: try again), changed since the
 * person saw it, its Raft channel no longer pairable (archived, say), or Feishu outbound stopped
 * during the request (the pairs not reached yet).
 */
export const FEISHU_BRIDGE_PAIR_CHECK_RESULTS = [
  "passed", "enabled", "external", "bot_not_in_chat", "unverified", "state_changed", "channel_unavailable", "outbound_unavailable",
] as const;
export type FeishuBridgePairCheckResult = (typeof FEISHU_BRIDGE_PAIR_CHECK_RESULTS)[number];

/**
 * Scopes a connection can lack while still working (the feature that needs one is skipped): `im:resource` uploads
 * Raft's files to Feishu; `im:message:readonly` downloads the files of messages the bot received (② inbound);
 * `im:chat:readonly` reads the group's member list (names, and who an `@` in Raft can reach; #82).
 */
export const FEISHU_BRIDGE_OPTIONAL_SCOPES = ["im:resource", "im:message:readonly", "im:chat:readonly"] as const;
/** The scope outbound notes name when the group member list was refused (Feishu takes any of a few; this is setup's). */
export const FEISHU_BRIDGE_MEMBERS_SCOPE = "im:chat:readonly" as const;

export const feishuBridgeCredentialStatusSchema = lazySchema("feishuBridgeCredentialStatusSchema", () => z.strictObject({
  purpose: z.enum(FEISHU_BRIDGE_CREDENTIAL_PURPOSES),
  set: z.boolean(),
  updatedAt: isoDateSchema.nullable(),
  /** Encrypt Key or Token replaced and not yet proven by a verified Feishu callback (1.2). */
  awaitingVerification: z.boolean(),
}));

export const feishuBridgeChannelPairSchema = lazySchema("feishuBridgeChannelPairSchema", () => z.strictObject({
  bindingId: z.string().uuid(),
  bindingEpoch: positiveSafeIntegerSchema,
  raftChannelId: z.string().uuid(),
  feishuChatId: chatIdSchema,
  state: z.enum(["active", "paused", "quarantined"]),
  stateReason: z.string().max(160).nullable(),
}));

export const feishuBridgeConnectionSchema = lazySchema("feishuBridgeConnectionSchema", () => z.strictObject({
  registrationId: z.string().uuid(),
  appId: z.string().regex(FEISHU_APP_ID_PATTERN),
  tenantName: displayNameSchema.nullable(),
  installState: z.enum(["active", "reauth_required"]),
  connectionEpoch: positiveSafeIntegerSchema,
  /** Managers only (null for members): where Feishu sends events, and whether it answered the challenge. */
  callbackUrl: z.string().url().nullable(),
  callbackVerifiedAt: isoDateSchema.nullable(),
  /** Managers only (empty for members). */
  credentials: z.array(feishuBridgeCredentialStatusSchema),
}));

export const feishuBridgeProvisioningResponseSchema = lazySchema("feishuBridgeProvisioningResponseSchema", () => z.strictObject({
  protocolVersion: z.literal(FEISHU_BRIDGE_PROVISIONING_PROTOCOL_VERSION),
  viewer: z.enum(["manager", "member"]),
  /** Null while this server has no active Feishu connection. */
  connection: feishuBridgeConnectionSchema.nullable(),
  /** A member sees only the pairs of channels they can open. */
  pairs: z.array(feishuBridgeChannelPairSchema),
  /**
   * Managers only (F6b): whether this server can send to Feishu yet (F5's outbound runtime). A first
   * enable waits for it; absent reads as false.
   */
  outboundReady: z.boolean().optional(),
}));

/**
 * The query a page adds to `GET /provisioning/outbound-notes` to be told about the inbound read scope too
 * (`im:message:readonly`). Without it the answer is the one a page from before ② inbound parses strictly: its
 * `missingScopes` holds `im:resource` at most (peng, Tenny #18045: old pages stay online through a deploy).
 */
export const FEISHU_BRIDGE_OUTBOUND_NOTES_READ_SCOPE_QUERY = "readScope=1" as const;
/** The same for the group member list's scope (`im:chat:readonly`, #82): a page that predates it never gets it. */
export const FEISHU_BRIDGE_OUTBOUND_NOTES_MEMBERS_SCOPE_QUERY = "membersScope=1" as const;

/**
 * `GET /provisioning/outbound-notes`, managers only (②, #botiverse-raft-IM-bridge:#81). Its own read, so a page that
 * predates it still parses the provisioning answer strictly (peng #17986).
 * - `missingScopes`: Feishu scopes the app was last seen to lack (its latest real call that needs one was refused for
 *   it); the part that needs it is skipped until the owner adds it and publishes a version. `im:message:readonly`
 *   only when asked for (FEISHU_BRIDGE_OUTBOUND_NOTES_READ_SCOPE_QUERY), `im:chat:readonly` likewise
 *   (FEISHU_BRIDGE_OUTBOUND_NOTES_MEMBERS_SCOPE_QUERY).
 * - `unsentFiles`: messages of the last 7 days (newest first, at most 20, in channels the reader can open) sent to
 *   Feishu without some of their files: file messages that still had not gone at the end of their follow-up budget
 *   (Tenny #17986). No file name or Feishu id.
 */
export const feishuBridgeOutboundNotesResponseSchema = lazySchema("feishuBridgeOutboundNotesResponseSchema", () => z.strictObject({
  missingScopes: z.array(z.enum(FEISHU_BRIDGE_OPTIONAL_SCOPES)),
  unsentFiles: z.array(z.strictObject({
    deliveryId: z.string().uuid(),
    raftChannelId: z.string().uuid(),
    files: z.number().int().min(1).max(100),
    since: isoDateSchema,
  })).max(20),
}));
export type FeishuBridgeOutboundNotesResponse = z.infer<typeof feishuBridgeOutboundNotesResponseSchema>;

/** The groups the bot is in that can be paired (tenant-internal only; external groups are not listed). */
export const feishuBridgeChatsResponseSchema = lazySchema("feishuBridgeChatsResponseSchema", () => z.strictObject({
  chats: z.array(z.strictObject({
    chatId: chatIdSchema,
    name: displayNameSchema.nullable(),
    paired: z.boolean(),
  })),
}));

/** Preflight's and enable's answer: the state after, and one result per pair asked about, in request order. */
export const feishuBridgePairCheckResponseSchema = lazySchema("feishuBridgePairCheckResponseSchema", () => z.strictObject({
  provisioning: feishuBridgeProvisioningResponseSchema,
  results: z.array(z.strictObject({
    bindingId: z.string().uuid(),
    result: z.enum(FEISHU_BRIDGE_PAIR_CHECK_RESULTS),
  })),
}));

/** F5b's owner read of a Feishu queue head that waits on a person (routes/feishuBridge.ts listDeliveries). */
export const FEISHU_BRIDGE_DELIVERY_ISSUE_KINDS = ["awaiting_authorization", "outcome_unknown", "failed"] as const;

/**
 * GET .../provisioning/deliveries (owner or admin; F5b, shown by F6d): a page of problem heads, in queueing
 * order, and the cursor of the next page (a page may be empty and still have one). No message text, name or
 * Feishu id; `reason` is a code, never Feishu's text.
 */
export const feishuBridgeDeliveriesResponseSchema = lazySchema("feishuBridgeDeliveriesResponseSchema", () => z.strictObject({
  deliveries: z.array(z.strictObject({
    deliveryId: z.string().uuid(),
    bindingId: z.string().uuid(),
    bindingEpoch: positiveSafeIntegerSchema,
    raftChannelId: z.string().uuid(),
    kind: z.enum(FEISHU_BRIDGE_DELIVERY_ISSUE_KINDS),
    /** First possible send (outcome unknown), queueing (awaiting authorization), last change (failed). */
    since: isoDateSchema,
    providerAttempts: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    leaseGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    reason: z.string().max(1000).nullable(),
    retryRequested: z.boolean(),
    skipRequested: z.boolean(),
  })),
  nextAfter: z.string().min(1).max(200).nullable(),
}));

export type FeishuBridgeConnectRequest = z.infer<typeof feishuBridgeConnectRequestSchema>;
export type FeishuBridgeReplaceCredentialsRequest = z.infer<typeof feishuBridgeReplaceCredentialsRequestSchema>;
export type FeishuBridgeChannelPairRequest = z.infer<typeof feishuBridgeChannelPairRequestSchema>;
export type FeishuBridgeChannelPairChangeRequest = z.infer<typeof feishuBridgeChannelPairChangeRequestSchema>;
export type FeishuBridgeProvisioningResponse = z.infer<typeof feishuBridgeProvisioningResponseSchema>;
export type FeishuBridgeChatsResponse = z.infer<typeof feishuBridgeChatsResponseSchema>;
export type FeishuBridgeChannelPair = z.infer<typeof feishuBridgeChannelPairSchema>;
export type FeishuBridgePairCheckRequest = z.infer<typeof feishuBridgePairCheckRequestSchema>;
export type FeishuBridgeEnableRequest = z.infer<typeof feishuBridgeEnableRequestSchema>;
export type FeishuBridgePairCheckResponse = z.infer<typeof feishuBridgePairCheckResponseSchema>;
export type FeishuBridgeDeliveriesResponse = z.infer<typeof feishuBridgeDeliveriesResponseSchema>;
export type FeishuBridgeDeliveryIssue = FeishuBridgeDeliveriesResponse["deliveries"][number];
export type FeishuBridgeGroupMsgStatementRequest = z.infer<typeof feishuBridgeGroupMsgStatementRequestSchema>;
export type FeishuBridgeGroupMsgStatement = z.infer<typeof feishuBridgeGroupMsgStatementSchema>;
