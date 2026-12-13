import { z } from "zod";
import { feishuBridgeGroupMsgStatementSchema } from "./feishuBridgeProvisioning";
import { lazySchema } from "./lazySchema";

// IM bridges as one feature with providers (#botiverse-raft-IM-bridge:#87,
// ia-proposal §1, §4, §6): the shared contract of `GET /api/im-bridges`, the
// overview across providers, and each provider's user-visible capability
// table. A provider's own setup API stays under /api/im-bridges/<provider>.
//
// The capability table here is what a person is told (which actions a page
// offers, and the "what syncs" table). It is separate from
// `externalProviderCapabilities`, which the message paths read: neither
// should change because the other did.

export const IM_BRIDGE_PROVIDER_IDS = ["slack", "feishu"] as const;
export type ImBridgeProviderId = (typeof IM_BRIDGE_PROVIDER_IDS)[number];

/** One direction pair of a sync capability: Raft to the IM, and the IM to Raft. */
export interface ImBridgeSyncDirections {
  readonly toIm: boolean;
  readonly fromIm: boolean;
}

/** What a provider's bridge lets a person do and what it syncs, as a page shows it. */
export interface ImBridgeProviderUserCapabilities {
  /** One linked channel can be paused and resumed (else it is only linked or unlinked). */
  readonly pausable: boolean;
  /** The connection has a list of messages waiting on a person (send again / skip). */
  readonly deliveriesList: boolean;
  /** The connection is renewed by signing in to the IM again (OAuth). */
  readonly reauthorize: boolean;
  /** The connection is renewed by entering new app credentials. */
  readonly replaceCredentials: boolean;
  readonly files: ImBridgeSyncDirections;
  readonly reactions: ImBridgeSyncDirections;
  readonly edits: ImBridgeSyncDirections;
  readonly deletes: ImBridgeSyncDirections;
  readonly threads: ImBridgeSyncDirections;
  readonly mentions: ImBridgeSyncDirections;
}

const both = { toIm: true, fromIm: true } as const;
const neither = { toIm: false, fromIm: false } as const;

/**
 * The defaults per provider (gap list of 2026-12-08, staging 27d680c5). Where a flag gates a direction (Feishu's
 * inbound files: `feishu_bridge_inbound_files_v0`) the default is off and the server turns it on per server in
 * `GET /api/im-bridges`.
 */
export const IM_BRIDGE_PROVIDER_USER_CAPABILITIES: Readonly<Record<ImBridgeProviderId, ImBridgeProviderUserCapabilities>> = {
  slack: {
    pausable: false,
    deliveriesList: false,
    reauthorize: true,
    replaceCredentials: false,
    files: both,
    reactions: both,
    // Slack edits reach Raft; a Raft edit reaches Slack only for cards (not ordinary messages).
    edits: { toIm: false, fromIm: true },
    deletes: neither,
    threads: both,
    mentions: both,
  },
  feishu: {
    pausable: true,
    deliveriesList: true,
    reauthorize: false,
    replaceCredentials: true,
    // Feishu files reach Raft only with `feishu_bridge_inbound_files_v0` on (default off): the server widens this
    // per server, so a flag it can't read leaves it off.
    files: { toIm: true, fromIm: false },
    reactions: both,
    edits: neither,
    deletes: neither,
    threads: both,
    mentions: both,
  },
};

/** English names; a client localizes by `id` and falls back to this. */
export const IM_BRIDGE_PROVIDER_DISPLAY_NAMES: Readonly<Record<ImBridgeProviderId, string>> = {
  slack: "Slack",
  feishu: "Feishu",
};

export function isImBridgeProviderId(value: unknown): value is ImBridgeProviderId {
  return typeof value === "string" && (IM_BRIDGE_PROVIDER_IDS as readonly string[]).includes(value);
}

/**
 * A connection as the overview names it: `setting_up` (connected to the IM but its own setup is not finished:
 * Slack's OAuth, Feishu's callback URL), `connected`, or `needs_attention` (a person has to act: renew the
 * authorization or credentials, add a permission, resolve a stuck channel).
 */
export const IM_BRIDGE_CONNECTION_STATES = ["setting_up", "connected", "needs_attention"] as const;
export type ImBridgeConnectionState = (typeof IM_BRIDGE_CONNECTION_STATES)[number];

export const IM_BRIDGE_HEALTH_STATES = ["healthy", "degraded", "unverified"] as const;
export type ImBridgeHealthState = (typeof IM_BRIDGE_HEALTH_STATES)[number];

/**
 * A linked channel's status: `syncing`, `pending` (saved, waiting for its first enable), `paused` (by a person
 * or by the IM side: `reason` says which), `stuck` (quarantined: an operator or a recovery step must act).
 */
export const IM_BRIDGE_LINK_STATUSES = ["syncing", "pending", "paused", "stuck"] as const;
export type ImBridgeLinkStatus = (typeof IM_BRIDGE_LINK_STATUSES)[number];

/** Why a provider's summary is missing from an overview: only that provider's entry carries it. */
export const IM_BRIDGE_PROVIDER_ERRORS = ["unavailable"] as const;

// Responses are parsed leniently: a key this build doesn't know is dropped, never refused, so a later server can add a
// field without breaking a client already in someone's browser or phone (Tenny, #18676). Requests stay strict.
const reasonCodeSchema = lazySchema("imBridgeReasonCodeSchema", () => z.string().regex(/^[a-z][a-z0-9_.:-]{0,159}$/u));
const syncDirectionsSchema = lazySchema("imBridgeSyncDirectionsSchema", () => z.object({ toIm: z.boolean(), fromIm: z.boolean() }));

export const imBridgeProviderUserCapabilitiesSchema = lazySchema("imBridgeProviderUserCapabilitiesSchema", () => z.object({
  pausable: z.boolean(),
  deliveriesList: z.boolean(),
  reauthorize: z.boolean(),
  replaceCredentials: z.boolean(),
  files: syncDirectionsSchema,
  reactions: syncDirectionsSchema,
  edits: syncDirectionsSchema,
  deletes: syncDirectionsSchema,
  threads: syncDirectionsSchema,
  mentions: syncDirectionsSchema,
}));

export const imBridgeConnectionSummarySchema = lazySchema("imBridgeConnectionSummarySchema", () => z.object({
  state: z.enum(IM_BRIDGE_CONNECTION_STATES),
  /** The Slack workspace's or Feishu company's name, when known. */
  accountName: z.string().max(200).nullable(),
  health: z.object({
    state: z.enum(IM_BRIDGE_HEALTH_STATES),
    /** A provider's own reason code (`healthy`, `reauth_required`, `permission_missing`, ...); a client maps it to words. */
    reason: reasonCodeSchema,
  }),
  /** Linked channels of this provider the caller can see (as `links`). */
  linkCount: z.number().int().nonnegative(),
  /**
   * Feishu only: who stated, and when, that Feishu approved `im:message.group_msg` for this connection (null: no one
   * yet; linking a channel from channel settings then asks for it on the connection first). Absent for other providers.
   */
  groupMsgStatement: z.object(feishuBridgeGroupMsgStatementSchema.shape).nullable().optional(),
  /**
   * Feishu only: which connection this summary describes (its registration, and the epoch a reconnect or credential
   * replacement bumps). `accountName`, `health` and `groupMsgStatement` are all of exactly this pair, so a page
   * that holds another connection (read before or after) knows this summary is not about it. Absent for other providers.
   */
  registrationId: z.string().uuid().optional(),
  connectionEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}));

export const imBridgeProviderEntrySchema = lazySchema("imBridgeProviderEntrySchema", () => z.object({
  id: z.enum(IM_BRIDGE_PROVIDER_IDS),
  displayName: z.string().min(1).max(80),
  /** The provider's flag is on for this server. Off: no connection, no links, and its setup API refuses. */
  enabled: z.boolean(),
  /** The caller may change this provider's connection and links (a server owner or admin). */
  canManage: z.boolean(),
  capabilities: imBridgeProviderUserCapabilitiesSchema,
  /** Null: not connected (or the flag is off, or `error` is set). */
  connection: imBridgeConnectionSummarySchema.nullable(),
  /** Set when this provider's state could not be read; the rest of the overview still is. */
  error: z.enum(IM_BRIDGE_PROVIDER_ERRORS).nullable(),
}));

export const imBridgeLinkSchema = lazySchema("imBridgeLinkSchema", () => z.object({
  provider: z.enum(IM_BRIDGE_PROVIDER_IDS),
  raftChannelId: z.string().uuid(),
  remoteConversation: z.object({
    id: z.string().min(1).max(256),
    /** Null when the IM could not be asked (its summary failed, or a member reads Feishu, whose names only managers read). */
    name: z.string().max(200).nullable(),
  }),
  status: z.enum(IM_BRIDGE_LINK_STATUSES),
  /** The stored reason (`manager_paused`, `provisioning_preflight_pending`, ...); null while syncing normally. */
  reason: z.string().max(160).nullable(),
  bindingId: z.string().uuid(),
  bindingEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}));

/** `GET /api/im-bridges`: every provider Raft knows (flag on or not) and the channels linked on this server. */
export const imBridgesOverviewResponseSchema = lazySchema("imBridgesOverviewResponseSchema", () => z.object({
  providers: z.array(imBridgeProviderEntrySchema).max(IM_BRIDGE_PROVIDER_IDS.length),
  /** Only the links of providers whose flag is on, and, for a member, only of channels they can open. */
  links: z.array(imBridgeLinkSchema).max(5000),
}));

export type ImBridgeConnectionSummary = z.infer<typeof imBridgeConnectionSummarySchema>;
export type ImBridgeProviderEntry = z.infer<typeof imBridgeProviderEntrySchema>;
export type ImBridgeLink = z.infer<typeof imBridgeLinkSchema>;
export type ImBridgesOverviewResponse = z.infer<typeof imBridgesOverviewResponseSchema>;

/**
 * The stored reasons of a link saved and never enabled: waiting for its check (both providers), or Slack's checked
 * and waiting for its first enable.
 */
export const IM_BRIDGE_PENDING_REASONS: readonly string[] = ["provisioning_preflight_pending", "provisioning_preflight_passed"];
/** The binding state and reason as a link status. */
export function imBridgeLinkStatus(state: "active" | "paused" | "quarantined", reason: string | null): ImBridgeLinkStatus {
  if (state === "active") return "syncing";
  if (state === "quarantined") return "stuck";
  return reason !== null && IM_BRIDGE_PENDING_REASONS.includes(reason) ? "pending" : "paused";
}
/** A stored reason as a link carries it: free text in the table, at most 160 characters on the wire. */
export function imBridgeLinkReason(reason: string | null): string | null {
  return reason === null ? null : reason.slice(0, 160);
}

// Channel-level endpoints (#botiverse-raft-IM-bridge:#87, ia-proposal §6.2): one Raft channel and its IM link, for
// channel settings and the new-channel dialog on every client. One Raft channel links at most one IM conversation,
// across providers.

/** Why a provider can't link this channel now. */
/**
 * Why a provider can't link this channel now. `needs_attention`: the connection must be fixed first (reauthorize,
 * replace credentials; `attentionReason` names it), on the provider's connection page. `unavailable`: its state
 * could not be read this time (try again).
 */
export const IM_BRIDGE_CHANNEL_UNUSABLE_REASONS = ["disabled", "not_connected", "setting_up", "needs_attention", "unavailable", "channel_kind"] as const;

export const imBridgeChannelProviderSchema = lazySchema("imBridgeChannelProviderSchema", () => z.object({
  id: z.enum(IM_BRIDGE_PROVIDER_IDS),
  displayName: z.string().min(1).max(80),
  /** The provider is on, connected and set up, and can link this kind of channel. */
  usable: z.boolean(),
  unusableReason: z.enum(IM_BRIDGE_CHANNEL_UNUSABLE_REASONS).nullable(),
  /** With `needs_attention`: the connection's health reason (as in the overview), e.g. `reauth_required`. */
  attentionReason: z.string().max(160).nullable(),
  accountName: z.string().max(200).nullable(),
  /** Where to list this provider's conversations for this channel (managers, usable providers only); else null. */
  conversationsPath: z.string().max(300).nullable(),
  capabilities: imBridgeProviderUserCapabilitiesSchema,
}));

/** `GET /api/channels/:id/im-bridge`. */
export const imBridgeChannelStateResponseSchema = lazySchema("imBridgeChannelStateResponseSchema", () => z.object({
  channelId: z.string().uuid(),
  /** The caller may link, unlink, pause and resume (a server owner or admin who can open the channel). */
  canManage: z.boolean(),
  link: imBridgeLinkSchema.nullable(),
  providers: z.array(imBridgeChannelProviderSchema).max(IM_BRIDGE_PROVIDER_IDS.length),
}));

/**
 * `PUT /api/channels/:id/im-bridge`: link the channel to this conversation (pair, check and enable, server side).
 * `replaces`: the link the person saw and is changing (its binding id and epoch), any provider: the old link is
 * removed and the new one saved in one transaction, or nothing changes. A link that is no longer that one answers
 * 409 `im_bridge_link_changed`. Absent: the channel must have no link (or already this one). Added for #87 option A;
 * a server from before it refuses the key (400), so servers ship first. That 409 may carry `reason`
 * (`IM_BRIDGE_LINK_CHANGED_REASONS`): `connection_changed` when the link is as it was but the new conversation's
 * connection changed while the change was made (a Feishu reconnect: confirm its access again). Additive; without it,
 * someone else changed the link.
 */
export const IM_BRIDGE_LINK_CHANGED_REASONS = ["connection_changed"] as const;
export type ImBridgeLinkChangedReason = (typeof IM_BRIDGE_LINK_CHANGED_REASONS)[number];

export const imBridgeChannelLinkRequestSchema = lazySchema("imBridgeChannelLinkRequestSchema", () => z.strictObject({
  provider: z.enum(IM_BRIDGE_PROVIDER_IDS),
  conversationId: z.string().trim().min(1).max(256),
  replaces: z.strictObject({
    bindingId: z.string().uuid(),
    bindingEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }).optional(),
}));

/**
 * `DELETE /api/channels/:id/im-bridge` and `POST .../pause|resume`: the link the person saw (its binding id and
 * epoch). A link that is no longer that one answers 409 `im_bridge_link_changed` and nothing is changed. Optional
 * (absent: the channel's current link), so a client can always take a link down.
 */
export const imBridgeChannelLinkChangeRequestSchema = lazySchema("imBridgeChannelLinkChangeRequestSchema", () => z.strictObject({
  expectedBindingId: z.string().uuid().optional(),
  expectedBindingEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}));

/**
 * What a channel-level change did: `linked` (now syncing: a new link, or a waiting one enabled), `waiting` (linked, but its first enable did not
 * pass: `waitingReason` says why, and the same PUT tries again), `unchanged` (already so), `unlinked`, `paused`,
 * `resumed`.
 */
export const IM_BRIDGE_CHANNEL_LINK_OUTCOMES = ["linked", "waiting", "unchanged", "unlinked", "paused", "resumed"] as const;

export const imBridgeChannelLinkResponseSchema = lazySchema("imBridgeChannelLinkResponseSchema", () => z.object({
  outcome: z.enum(IM_BRIDGE_CHANNEL_LINK_OUTCOMES),
  /** A provider's reason code (`bot_not_in_chat`, `external`, `callback_unverified`, `preflight_failed`, ...). */
  waitingReason: reasonCodeSchema.nullable(),
  link: imBridgeLinkSchema.nullable(),
}));

/** `GET /api/channels/:id/im-bridge/conversations?provider=`: the IM's conversations this channel could link. */
export const imBridgeConversationsResponseSchema = lazySchema("imBridgeConversationsResponseSchema", () => z.object({
  provider: z.enum(IM_BRIDGE_PROVIDER_IDS),
  conversations: z.array(z.object({
    id: z.string().min(1).max(256),
    name: z.string().max(200).nullable(),
    /** Can be chosen for this channel (or is already its link). */
    available: z.boolean(),
    /** `linked_elsewhere` (another Raft channel has it), `not_member` (the app/bot is not in it), ... */
    unavailableReason: reasonCodeSchema.nullable(),
    /** This channel's current link. */
    current: z.boolean(),
  })).max(2000),
}));

export type ImBridgeChannelProvider = z.infer<typeof imBridgeChannelProviderSchema>;
export type ImBridgeChannelStateResponse = z.infer<typeof imBridgeChannelStateResponseSchema>;
export type ImBridgeChannelLinkRequest = z.infer<typeof imBridgeChannelLinkRequestSchema>;
export type ImBridgeChannelLinkResponse = z.infer<typeof imBridgeChannelLinkResponseSchema>;
export type ImBridgeConversationsResponse = z.infer<typeof imBridgeConversationsResponseSchema>;
export type ImBridgeChannelLinkOutcome = (typeof IM_BRIDGE_CHANNEL_LINK_OUTCOMES)[number];
