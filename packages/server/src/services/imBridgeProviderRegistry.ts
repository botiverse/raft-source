import { and, asc, eq, inArray } from "drizzle-orm";

import {
  IM_BRIDGE_PROVIDER_DISPLAY_NAMES,
  IM_BRIDGE_PROVIDER_IDS,
  IM_BRIDGE_PROVIDER_USER_CAPABILITIES,
  imBridgeLinkReason,
  imBridgeLinkStatus,
  isImBridgeProviderId,
  type ImBridgeConnectionSummary,
  type ImBridgeLink,
  type ImBridgeLinkChangedReason,
  type ImBridgeProviderEntry,
  type ImBridgeProviderId,
  type ImBridgeProviderUserCapabilities,
  type ImBridgesOverviewResponse,
} from "@botiverse/raft-shared";

import { getDb, type Database } from "../db/index";
import { externalAppRegistrations, externalChannelBindings, type messages, serverMembers } from "../db/schema";
import { addTraceEvent } from "../tracing/semanticTrace";
import { filterChannelIdsVisibleToHuman } from "./channelService";
import type { PreparedBindingWrite } from "./externalBridgeChannelExclusivity";

// IM bridges as one feature with providers (#botiverse-raft-IM-bridge:#87, ia-proposal §6.3): one adapter per
// provider over that provider's existing control plane, and the overview across them (`GET /api/im-bridges`).
// The adapters only read through each control plane's own `load` (its role checks, its member filtering); the
// links come from `external_channel_bindings`, which both providers share.
//
// Rules this file keeps:
// - Guests are refused (both providers' rule today); members read, owners and admins manage.
// - Links and their count are only those the provider's own read shows the viewer (a member: channels they can
//   open; Slack: also Slack channels whose visibility it can establish now), joined to the stored bindings for
//   their ids and states. A provider whose read fails lists none.
// - Nothing secret is returned: no credential, callback URL or App ID; a provider's reason codes only.
// - A provider whose state can't be read gets `error: "unavailable"`; the overview still answers.

export interface ImBridgeAuthority {
  serverId: string;
  requestingUserId: string;
  now: Date;
}

export type ImBridgeViewerRole = "manager" | "member";

export interface ImBridgeViewer extends ImBridgeAuthority {
  role: ImBridgeViewerRole;
}

/** A live binding (active, paused or quarantined) as stored. */
export interface ImBridgeStoredLink {
  provider: ImBridgeProviderId;
  bindingId: string;
  bindingEpoch: number;
  raftChannelId: string;
  providerConversationId: string;
  state: "active" | "paused" | "quarantined";
  stateReason: string | null;
}

export interface ImBridgeProviderSummary {
  /** Null: not connected. */
  connection: Omit<ImBridgeConnectionSummary, "linkCount"> | null;
  /**
   * The links the provider's own read shows this viewer, by Raft channel and IM conversation. Its rules can be
   * narrower than the Raft channel filter (Slack also drops a private Slack channel whose visibility it can't
   * establish now), so the overview lists only these.
   */
  visibleLinks: ReadonlyArray<{ raftChannelId: string; providerConversationId: string; bindingEpoch: number }>;
  /**
   * The bindings behind those links, from the same read: id to epoch and state. A stored row is listed only when
   * the provider's read saw that very binding at that epoch and state (a pair unlinked and relinked, or changed,
   * between the two reads is left out until the next refresh; peng #18630).
   */
  visibleBindings: ReadonlyMap<string, { bindingEpoch: number; state: string }>;
  /** The IM's names of linked conversations, by provider conversation id (what the adapter could read). */
  remoteNames: ReadonlyMap<string, string>;
  /**
   * A connection that can't list or link conversations until it is fixed (Feishu reauthorization, Slack back at
   * OAuth): its health reason. Null when linking can go ahead (a warning about another pair does not block).
   */
  linkingBlockedReason?: string | null;
}

/**
 * The stored links the provider's read showed, as that read saw them: the same Raft channel, IM conversation,
 * binding, epoch and state. Anything else (hidden from this viewer, or changed between the two reads) is left out.
 */
export function providerVisibleLinks(stored: readonly ImBridgeStoredLink[], summary: ImBridgeProviderSummary): ImBridgeStoredLink[] {
  const visible = new Set(summary.visibleLinks.map((link) => `${link.raftChannelId}\u0000${link.providerConversationId}\u0000${link.bindingEpoch}`));
  return stored.filter((link) => {
    const binding = summary.visibleBindings.get(link.bindingId);
    return binding?.bindingEpoch === link.bindingEpoch && binding.state === link.state
      && visible.has(`${link.raftChannelId}\u0000${link.providerConversationId}\u0000${link.bindingEpoch}`);
  });
}

/** A Raft channel as a provider adapter needs it. */
export interface ImBridgeChannelTarget {
  id: string;
  type: string;
  archived: boolean;
}

/** A conversation of the IM, as offered for one Raft channel. */
export interface ImBridgeConversationOption {
  id: string;
  name: string | null;
  available: boolean;
  unavailableReason: string | null;
  current: boolean;
}

/** The system messages a change committed (Feishu's pairing notices), broadcast by the route after commit. */
export interface ImBridgeChannelChange {
  notices: Array<typeof messages.$inferSelect>;
  /** The binding as this request's own write left it (id and epoch), when the provider knows it. */
  binding?: { id: string; bindingEpoch: number };
}

/**
 * Linking one Raft channel (ia-proposal §6.2). Every method checks its own provider's rules (role, channel access,
 * the conversation) through the provider's control plane, as that provider's settings routes do.
 */
export interface ImBridgeChannelLinkOperations {
  /** The kinds of Raft channel this provider links (a joint channel's host: Slack only). */
  canLinkChannelType(type: string): boolean;
  /** The IM's conversations for this channel; `links` are this provider's live links on the server. */
  listConversations(viewer: ImBridgeViewer, channel: ImBridgeChannelTarget, links: readonly ImBridgeStoredLink[]): Promise<ImBridgeConversationOption[]>;
  /** Save the link (not enabled yet); the caller has checked the channel has no other link. */
  /** Saves only this pair; answers its binding as the provider committed it. */
  pair(viewer: ImBridgeViewer, channel: ImBridgeChannelTarget, conversationId: string): Promise<ImBridgeChannelChange & {
    binding: { id: string; bindingEpoch: number };
  }>;
  /** The first enable of a link that waits; `waitingReason` when it did not pass (the link keeps waiting). */
  /** Only this binding is checked and turned on (never another channel's pair). */
  enable(viewer: ImBridgeViewer, link: ImBridgeStoredLink): Promise<ImBridgeChannelChange & { waitingReason: string | null }>;
  unlink(viewer: ImBridgeViewer, link: ImBridgeStoredLink): Promise<ImBridgeChannelChange>;
  /**
   * `pair` and `unlink` as one write each, the provider's reads done, for the one transaction that replaces a
   * channel's link, within a provider or across two (#87 option A; PreparedBindingWrite gives the lock order). A
   * link that is no longer `link` (id and epoch, under its lock) refuses as `link_changed`.
   */
  preparePair(viewer: ImBridgeViewer, channel: ImBridgeChannelTarget, conversationId: string): Promise<PreparedBindingWrite<ImBridgeChannelChange & {
    binding: { id: string; bindingEpoch: number };
  }>>;
  prepareUnlink(viewer: ImBridgeViewer, link: ImBridgeStoredLink): Promise<PreparedBindingWrite<ImBridgeChannelChange & {
    binding: { id: string; bindingEpoch: number };
  }>>;
  /** Only where the provider pauses one link (capabilities.pausable). */
  pause?(viewer: ImBridgeViewer, link: ImBridgeStoredLink): Promise<ImBridgeChannelChange>;
  resume?(viewer: ImBridgeViewer, link: ImBridgeStoredLink): Promise<ImBridgeChannelChange>;
}

export interface ImBridgeProviderAdapter {
  readonly id: ImBridgeProviderId;
  /** Channel-level linking (PR 2); absent: this provider is linked only from its own settings. */
  readonly channelLinks?: ImBridgeChannelLinkOperations;
  /** The provider's flag for this server; false when it can't be read. */
  isEnabled(input: { serverId: string; now: Date }): Promise<boolean>;
  /** The defaults, adjusted for this server's flags. */
  capabilities(input: { serverId: string }): Promise<ImBridgeProviderUserCapabilities>;
  /** Reads through the provider's control plane; throws when it can't (the overview marks the provider). */
  summarize(viewer: ImBridgeViewer): Promise<ImBridgeProviderSummary>;
}

export type ImBridgeErrorCode =
  | "not_authorized"
  | "invalid_request"
  | "manager_required"
  | "channel_not_found"
  | "channel_unavailable"
  | "channel_already_linked"
  | "provider_disabled"
  | "provider_not_connected"
  | "provider_unavailable"
  | "not_linked"
  | "pause_unsupported"
  | "provider_needs_attention"
  | "link_changed"
  | "conversation_linked_elsewhere"
  | "conversation_unavailable"
  | "feishu_group_msg_statement_required";

export class ImBridgeError extends Error {
  /** `reason`: only on `link_changed` (`ImBridgeLinkChangedReason`), said beside the refusal's code. */
  constructor(readonly code: ImBridgeErrorCode, readonly reason?: ImBridgeLinkChangedReason) {
    super(`IM bridges: ${code}`);
    this.name = "ImBridgeError";
  }
}

export interface ImBridgeProviderRegistry {
  adapter(id: ImBridgeProviderId): ImBridgeProviderAdapter | null;
  overview(authority: ImBridgeAuthority): Promise<ImBridgesOverviewResponse>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const LIVE_BINDING_STATES = ["active", "paused", "quarantined"] as const;

/** Owner or admin: manager; any other member but a guest: member; else refused. */
export async function resolveImBridgeViewer(db: Database, authority: ImBridgeAuthority): Promise<ImBridgeViewer> {
  if (!UUID_PATTERN.test(authority.serverId) || !UUID_PATTERN.test(authority.requestingUserId)) {
    throw new ImBridgeError("invalid_request");
  }
  const [membership] = await db.select({ role: serverMembers.role }).from(serverMembers)
    .where(and(eq(serverMembers.serverId, authority.serverId), eq(serverMembers.userId, authority.requestingUserId)))
    .limit(1);
  const role = membership?.role ?? null;
  if (!role || role === "guest") throw new ImBridgeError("not_authorized");
  return { ...authority, role: role === "owner" || role === "admin" ? "manager" : "member" };
}

/** The server's live bindings of these providers, oldest first; a member's only of channels they can open. */
export async function listImBridgeStoredLinks(
  db: Database,
  viewer: ImBridgeViewer,
  providers: readonly ImBridgeProviderId[],
): Promise<ImBridgeStoredLink[]> {
  if (providers.length === 0) return [];
  const rows = await db.select({
    provider: externalAppRegistrations.provider,
    bindingId: externalChannelBindings.id,
    bindingEpoch: externalChannelBindings.bindingEpoch,
    raftChannelId: externalChannelBindings.channelId,
    providerConversationId: externalChannelBindings.providerConversationId,
    state: externalChannelBindings.state,
    stateReason: externalChannelBindings.stateReason,
  }).from(externalChannelBindings)
    .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
    .where(and(
      eq(externalChannelBindings.serverId, viewer.serverId),
      inArray(externalChannelBindings.state, [...LIVE_BINDING_STATES]),
      inArray(externalAppRegistrations.provider, [...providers]),
    ))
    .orderBy(asc(externalChannelBindings.createdAt), asc(externalChannelBindings.id));
  const live = rows.filter((row): row is typeof row & { state: ImBridgeStoredLink["state"] } => row.state !== "revoked");
  if (viewer.role === "manager") return live;
  const visible = await filterChannelIdsVisibleToHuman(
    viewer.serverId, viewer.requestingUserId, [...new Set(live.map((row) => row.raftChannelId))], db,
  );
  return live.filter((row) => visible.has(row.raftChannelId));
}

/** One binding of this server by id, whatever its state (a channel-level change reads back what it committed). */
export async function readImBridgeBinding(
  db: Database,
  serverId: string,
  bindingId: string,
): Promise<(Omit<ImBridgeStoredLink, "state"> & { state: ImBridgeStoredLink["state"] | "revoked" }) | null> {
  const [row] = await db.select({
    provider: externalAppRegistrations.provider,
    bindingId: externalChannelBindings.id,
    bindingEpoch: externalChannelBindings.bindingEpoch,
    raftChannelId: externalChannelBindings.channelId,
    providerConversationId: externalChannelBindings.providerConversationId,
    state: externalChannelBindings.state,
    stateReason: externalChannelBindings.stateReason,
  }).from(externalChannelBindings)
    .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
    .where(and(eq(externalChannelBindings.serverId, serverId), eq(externalChannelBindings.id, bindingId)))
    .limit(1);
  if (!row || !isImBridgeProviderId(row.provider)) return null;
  return { ...row, provider: row.provider };
}

export function createImBridgeProviderRegistry(input: {
  adapters: readonly ImBridgeProviderAdapter[];
  db?: Database;
}): ImBridgeProviderRegistry {
  const byId = new Map(input.adapters.map((adapter) => [adapter.id, adapter]));
  const database = () => input.db ?? getDb();

  const enabledOf = async (adapter: ImBridgeProviderAdapter | undefined, authority: ImBridgeAuthority) => {
    if (!adapter) return false;
    try {
      return await adapter.isEnabled({ serverId: authority.serverId, now: authority.now });
    } catch {
      return false;
    }
  };

  return {
    adapter: (id) => byId.get(id) ?? null,

    async overview(authority) {
      const db = database();
      const viewer = await resolveImBridgeViewer(db, authority);
      // Every provider Raft knows is listed, in a fixed order; one without an adapter (not configured here) is off.
      // fanout-ok: one flag read per provider Raft knows (two).
      const enabled = await Promise.all(IM_BRIDGE_PROVIDER_IDS.map((id) => enabledOf(byId.get(id), authority)));
      const enabledIds = IM_BRIDGE_PROVIDER_IDS.filter((_id, index) => enabled[index]);
      const stored = await listImBridgeStoredLinks(db, viewer, enabledIds);

      // fanout-ok: one entry per provider Raft knows (two), each one provider read.
      const entries = await Promise.all(IM_BRIDGE_PROVIDER_IDS.map(async (id, index): Promise<{
        entry: ImBridgeProviderEntry;
        links: ImBridgeLink[];
      }> => {
        const adapter = byId.get(id);
        let capabilities: ImBridgeProviderUserCapabilities = IM_BRIDGE_PROVIDER_USER_CAPABILITIES[id];
        if (adapter) {
          try {
            capabilities = await adapter.capabilities({ serverId: viewer.serverId });
          } catch {
            // The defaults: a flag-gated direction is off in them.
          }
        }
        const base = {
          id,
          displayName: IM_BRIDGE_PROVIDER_DISPLAY_NAMES[id],
          enabled: enabled[index]!,
          canManage: viewer.role === "manager",
          capabilities,
        };
        if (!adapter || !enabled[index]) return { entry: { ...base, connection: null, error: null }, links: [] };
        let summary: ImBridgeProviderSummary;
        try {
          summary = await adapter.summarize(viewer);
        } catch (error) {
          // Only the kind: a provider's error can carry its own text. None of its links: their visibility is its read's.
          addTraceEvent("im_bridges.overview.provider_unavailable", {
            provider: id,
            reason: error instanceof Error ? error.name : "error",
          });
          return { entry: { ...base, connection: null, error: "unavailable" }, links: [] };
        }
        const links = providerVisibleLinks(stored.filter((link) => link.provider === id), summary)
          .map((link) => ({
            provider: link.provider,
            raftChannelId: link.raftChannelId,
            remoteConversation: { id: link.providerConversationId, name: summary.remoteNames.get(link.providerConversationId) ?? null },
            status: imBridgeLinkStatus(link.state, link.stateReason),
            reason: imBridgeLinkReason(link.stateReason),
            bindingId: link.bindingId,
            bindingEpoch: link.bindingEpoch,
          }));
        return {
          entry: { ...base, connection: summary.connection ? { ...summary.connection, linkCount: links.length } : null, error: null },
          links,
        };
      }));
      return { providers: entries.map(({ entry }) => entry), links: entries.flatMap((entry) => entry.links) };
    },
  };
}
