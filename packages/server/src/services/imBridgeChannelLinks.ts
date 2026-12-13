import { and, eq, sql } from "drizzle-orm";

import {
  asServerId,
  IM_BRIDGE_PROVIDER_DISPLAY_NAMES,
  IM_BRIDGE_PROVIDER_IDS,
  IM_BRIDGE_PROVIDER_USER_CAPABILITIES,
  imBridgeLinkReason,
  imBridgeLinkStatus,
  type ImBridgeChannelLinkOutcome,
  type ImBridgeChannelLinkRequest,
  type ImBridgeChannelProvider,
  type ImBridgeChannelStateResponse,
  type ImBridgeLink,
  type ImBridgeProviderId,
} from "@botiverse/raft-shared";

import { getDb, type Database } from "../db/index";
import { channels, externalChannelBindings, serverMembers } from "../db/schema";
import { addTraceEvent } from "../tracing/semanticTrace";
import { canUserAccessChannel } from "./channelService";
import {
  ImBridgeError,
  listImBridgeStoredLinks,
  providerVisibleLinks,
  readImBridgeBinding,
  resolveImBridgeViewer,
  type ImBridgeAuthority,
  type ImBridgeChannelChange,
  type ImBridgeChannelLinkOperations,
  type ImBridgeChannelTarget,
  type ImBridgeConversationOption,
  type ImBridgeProviderAdapter,
  type ImBridgeProviderRegistry,
  type ImBridgeProviderSummary,
  type ImBridgeStoredLink,
  type ImBridgeViewer,
} from "./imBridgeProviderRegistry";
import { ExternalAppControlPlaneError } from "./externalAppControlPlaneService";
import { lockBridgeChannels } from "./externalBridgeChannelExclusivity";
import { FeishuBridgeError } from "./feishuBridgeControlPlane";
import { recordIntegrationAuditEventBestEffort } from "./integrationAuditService";

// One Raft channel and its IM link, any provider (#botiverse-raft-IM-bridge:#87, ia-proposal §6.2): what channel
// settings and the new-channel dialog call on every client, in place of each provider's own pairing steps.
//
// Rules this file keeps:
// - Permission: a server owner or admin who can open the channel changes it (the stricter of today's two rules:
//   both providers' pairing needs owner or admin, and Slack's save also checks the person can open the channel).
//   Any member but a guest who can open the channel reads it.
// - One Raft channel, at most one IM conversation across providers: a channel linked elsewhere is refused with
//   `im_bridge_channel_already_linked` here; each provider's own writer still checks it under its locks
//   (externalBridgeChannelExclusivity.ts).
// - Idempotent: linking the conversation the channel already has changes nothing, or finishes its first enable.
// - Changing a link (`replaces`, #87 option A) is one transaction, within a provider or across two: the old link
//   goes and the new one is saved together, or nothing changes. Then the new link's first enable, as any new link.
// - Linking and resuming need the provider's flag on; unlinking and pausing only take something away and stay
//   open with it off (the Feishu routes' rule).
// - Every change is audited as `im_bridge.link_*` with its provider (gap list row 19), after it commits.

export interface ImBridgeChannelLinkResult extends ImBridgeChannelChange {
  outcome: ImBridgeChannelLinkOutcome;
  waitingReason: string | null;
  link: ImBridgeLink | null;
}

/** The link the person saw, when the client sends it: a link that is no longer that one is `link_changed`. */
export interface ImBridgeExpectedLink {
  expectedBindingId?: string;
  expectedBindingEpoch?: number;
}

export interface ImBridgeChannelLinks {
  state(authority: ImBridgeAuthority, channelId: string): Promise<ImBridgeChannelStateResponse>;
  conversations(authority: ImBridgeAuthority, channelId: string, provider: ImBridgeProviderId): Promise<ImBridgeConversationOption[]>;
  link(authority: ImBridgeAuthority, channelId: string, input: ImBridgeChannelLinkRequest): Promise<ImBridgeChannelLinkResult>;
  unlink(authority: ImBridgeAuthority, channelId: string, input: ImBridgeExpectedLink): Promise<ImBridgeChannelLinkResult>;
  pause(authority: ImBridgeAuthority, channelId: string, input: ImBridgeExpectedLink): Promise<ImBridgeChannelLinkResult>;
  resume(authority: ImBridgeAuthority, channelId: string, input: ImBridgeExpectedLink): Promise<ImBridgeChannelLinkResult>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** A provider's or the shared layer's refusal, by its code; null for anything else (a fault, rethrown). */
function refusalCode(error: unknown): string | null {
  if (error instanceof ImBridgeError || error instanceof FeishuBridgeError || error instanceof ExternalAppControlPlaneError) {
    return String(error.code).slice(0, 80);
  }
  return null;
}

function linkView(link: ImBridgeStoredLink, name: string | null = null): ImBridgeLink {
  return {
    provider: link.provider,
    raftChannelId: link.raftChannelId,
    remoteConversation: { id: link.providerConversationId, name },
    status: imBridgeLinkStatus(link.state, link.stateReason),
    reason: imBridgeLinkReason(link.stateReason),
    bindingId: link.bindingId,
    bindingEpoch: link.bindingEpoch,
  };
}

export function createImBridgeChannelLinks(input: { registry: ImBridgeProviderRegistry; db?: Database }): ImBridgeChannelLinks {
  const database = () => input.db ?? getDb();

  /** The channel, when it is in the caller's server and they can open it; else not found (never says which). */
  const readChannel = async (viewer: ImBridgeViewer, channelId: string): Promise<ImBridgeChannelTarget> => {
    if (!UUID_PATTERN.test(channelId)) throw new ImBridgeError("channel_not_found");
    const [row] = await database().select({ id: channels.id, type: channels.type, archivedAt: channels.archivedAt, deletedAt: channels.deletedAt })
      .from(channels).where(and(eq(channels.id, channelId), eq(channels.serverId, viewer.serverId))).limit(1);
    if (!row || row.deletedAt) throw new ImBridgeError("channel_not_found");
    if (!await canUserAccessChannel(row.id, viewer.requestingUserId, asServerId(viewer.serverId), { executor: database() })) {
      throw new ImBridgeError("channel_not_found");
    }
    return { id: row.id, type: row.type, archived: row.archivedAt !== null };
  };

  /** This channel's live link, any provider (flag on or off: a link can always be seen and taken down). */
  const currentLink = async (viewer: ImBridgeViewer, channelId: string): Promise<ImBridgeStoredLink | null> => {
    const links = await listImBridgeStoredLinks(database(), viewer, IM_BRIDGE_PROVIDER_IDS);
    return links.find((link) => link.raftChannelId === channelId) ?? null;
  };

  const adapterOf = (provider: ImBridgeProviderId): { adapter: ImBridgeProviderAdapter; ops: ImBridgeChannelLinkOperations } => {
    const adapter = input.registry.adapter(provider);
    if (!adapter?.channelLinks) throw new ImBridgeError("provider_unavailable");
    return { adapter, ops: adapter.channelLinks };
  };

  const requireEnabled = async (adapter: ImBridgeProviderAdapter, viewer: ImBridgeViewer) => {
    let enabled = false;
    try {
      enabled = await adapter.isEnabled({ serverId: viewer.serverId, now: viewer.now });
    } catch {
      enabled = false;
    }
    if (!enabled) throw new ImBridgeError("provider_disabled");
  };

  const manager = async (authority: ImBridgeAuthority, channelId: string) => {
    const viewer = await resolveImBridgeViewer(database(), authority);
    if (viewer.role !== "manager") throw new ImBridgeError("manager_required");
    const channel = await readChannel(viewer, channelId);
    return { viewer, channel };
  };

  const audit = async (
    eventType: "im_bridge.link_created" | "im_bridge.link_removed" | "im_bridge.link_paused" | "im_bridge.link_resumed",
    viewer: ImBridgeViewer,
    link: ImBridgeStoredLink,
    /** A link created in place of another (a change of link): the binding it replaced. */
    replacedBindingId?: string,
  ) => {
    // After the provider committed the change (its own transaction): best effort, as the change already stands.
    await recordIntegrationAuditEventBestEffort({
      serverId: viewer.serverId,
      eventType,
      outcome: "success",
      source: "web",
      actor: { type: "human", id: viewer.requestingUserId },
      target: { type: "external_channel_binding", id: link.bindingId },
      metadata: {
        provider: link.provider,
        bindingId: link.bindingId,
        channelId: link.raftChannelId,
        providerConversationId: link.providerConversationId,
        bindingEpoch: link.bindingEpoch,
        ...(replacedBindingId ? { replacedBindingId } : {}),
      },
    }, database());
  };

  /** The link the person saw is still this one (id and epoch), when they sent it. */
  const requireExpected = (link: ImBridgeStoredLink, expected: ImBridgeExpectedLink) => {
    if ((expected.expectedBindingId !== undefined && expected.expectedBindingId !== link.bindingId)
      || (expected.expectedBindingEpoch !== undefined && expected.expectedBindingEpoch !== link.bindingEpoch)) {
      throw new ImBridgeError("link_changed");
    }
  };

  /**
   * The binding a change committed, read back by its id at the epoch that change wrote: null when it has moved on
   * since (another change already landed). After a provider commit this never refuses: the change stands, and the
   * caller answers without a link so the client refreshes.
   */
  const readBack = async (viewer: ImBridgeViewer, channelId: string, binding: { id: string; bindingEpoch: number }): Promise<ImBridgeStoredLink | null> => {
    const row = await readImBridgeBinding(database(), viewer.serverId, binding.id);
    if (!row || row.state === "revoked" || row.raftChannelId !== channelId || row.bindingEpoch !== binding.bindingEpoch) return null;
    return { ...row, state: row.state };
  };

  /**
   * A link as a change's answer shows it: through the same rule as GET (the provider's own read must show this
   * binding, at this epoch and state, to the caller), with its name; null when it doesn't or the read fails, and
   * the client reads GET (Tenny #18631).
   */
  const shown = async (viewer: ImBridgeViewer, link: ImBridgeStoredLink | null): Promise<ImBridgeLink | null> => {
    if (!link) return null;
    const adapter = input.registry.adapter(link.provider);
    if (!adapter) return null;
    try {
      const summary = await adapter.summarize(viewer);
      if (providerVisibleLinks([link], summary).length !== 1) return null;
      return linkView(link, summary.remoteNames.get(link.providerConversationId) ?? null);
    } catch {
      return null;
    }
  };

  /**
   * The provider's own readiness to list and link (peng #18631): a connection that must be fixed first answers
   * `provider_needs_attention`, so the client offers the connection's recovery instead of a picker that fails.
   */
  const requireReady = async (adapter: ImBridgeProviderAdapter, viewer: ImBridgeViewer) => {
    let summary: ImBridgeProviderSummary;
    try {
      summary = await adapter.summarize(viewer);
    } catch {
      throw new ImBridgeError("provider_unavailable");
    }
    if (!summary.connection) throw new ImBridgeError("provider_not_connected");
    if (summary.linkingBlockedReason) throw new ImBridgeError("provider_needs_attention");
  };

  /**
   * The link the person saw goes and the new one comes in one transaction (#87 option A), within a provider or
   * across two: both providers keep their links in this database (`external_channel_bindings`), and each write is
   * prepared first with its reads done (the IM's own included), so the transaction only writes. Both writes' own
   * checks run inside it after the locks; any refusal rolls both back and the channel keeps the link it had.
   */
  const replace = async (viewer: ImBridgeViewer, channel: ImBridgeChannelTarget, old: ImBridgeStoredLink, request: ImBridgeChannelLinkRequest) => {
    const removal = await adapterOf(old.provider).ops.prepareUnlink(viewer, old);
    const pairing = await adapterOf(request.provider).ops.preparePair(viewer, channel, request.conversationId);
    return database().transaction(async (tx) => {
      // The lock order of PreparedBindingWrite (externalBridgeChannelExclusivity.ts).
      const keys = [...new Set([...removal.advisoryLocks, ...pairing.advisoryLocks])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const key of keys) await tx.execute(sql`SELECT pg_advisory_xact_lock(${key.toString()}::bigint)`);
      const [membership] = await tx.select({ role: serverMembers.role }).from(serverMembers)
        .where(and(eq(serverMembers.serverId, viewer.serverId), eq(serverMembers.userId, viewer.requestingUserId)))
        .for("update").limit(1);
      if (membership?.role !== "owner" && membership?.role !== "admin") throw new ImBridgeError("manager_required");
      await lockBridgeChannels(tx, { serverId: viewer.serverId, channelIds: [channel.id], mode: "pair" });
      // Each provider's connection rows in one fixed order (by provider), whichever way the change goes (peng #18680).
      const byProvider = [{ provider: old.provider, write: removal }, { provider: request.provider, write: pairing }]
        .sort((a, b) => a.provider.localeCompare(b.provider));
      for (const { write } of byProvider) await write.lock(tx);
      // Under the channel's lock, the link the person saw is still this channel's at that epoch (Tenny 499a4831 ①);
      // each removal checks it again under its own row lock.
      const [row] = await tx.select({
        channelId: externalChannelBindings.channelId,
        state: externalChannelBindings.state,
        bindingEpoch: externalChannelBindings.bindingEpoch,
      }).from(externalChannelBindings)
        .where(and(eq(externalChannelBindings.id, old.bindingId), eq(externalChannelBindings.serverId, viewer.serverId)))
        .for("update").limit(1);
      if (!row || row.channelId !== channel.id || row.state === "revoked" || row.bindingEpoch !== old.bindingEpoch) {
        throw new ImBridgeError("link_changed");
      }
      const removed = await removal.write(tx);
      const paired = await pairing.write(tx);
      return { removed, paired };
    });
  };

  const pauseOrResume = (kind: "pause" | "resume") => async (
    authority: ImBridgeAuthority,
    channelId: string,
    request: ImBridgeExpectedLink,
  ): Promise<ImBridgeChannelLinkResult> => {
    const { viewer, channel } = await manager(authority, channelId);
    const link = await currentLink(viewer, channel.id);
    if (!link) throw new ImBridgeError("not_linked");
    requireExpected(link, request);
    const { adapter, ops } = adapterOf(link.provider);
    const change = ops[kind];
    if (!change) throw new ImBridgeError("pause_unsupported");
    if (kind === "resume") await requireEnabled(adapter, viewer);
    const status = imBridgeLinkStatus(link.state, link.stateReason);
    // Already so: nothing to do (a pending link is enabled by PUT, not resumed).
    if ((kind === "pause" && status === "paused") || (kind === "resume" && status === "syncing")) {
      return { outcome: "unchanged", waitingReason: null, link: await shown(viewer, link), notices: [] };
    }
    // This binding at this epoch: the provider refuses it if it moved since (link_changed).
    const result = await change(viewer, link);
    // Audited as this request's own write left it (its id and new epoch), never as a later read finds it.
    const written = result.binding ?? { id: link.bindingId, bindingEpoch: link.bindingEpoch };
    await audit(kind === "pause" ? "im_bridge.link_paused" : "im_bridge.link_resumed", viewer, { ...link, bindingEpoch: written.bindingEpoch });
    const after = result.binding ? await readBack(viewer, channel.id, result.binding) : null;
    return { outcome: kind === "pause" ? "paused" : "resumed", waitingReason: null, link: await shown(viewer, after), notices: result.notices };
  };

  return {
    async state(authority, channelId) {
      const viewer = await resolveImBridgeViewer(database(), authority);
      const channel = await readChannel(viewer, channelId);
      const stored = await currentLink(viewer, channel.id);
      // The link is shown only when its provider's own read shows it to this viewer (the overview's rule): a Slack
      // pair whose private channel the viewer has no visibility evidence for is left out, and so is any link whose
      // provider's read failed. Read even with the flag off, since a link stays visible and removable then.
      let shownLink: ImBridgeLink | null = null;
      const summarizeFor = async (adapter: ImBridgeProviderAdapter, id: ImBridgeProviderId) => {
        try {
          const summary = await adapter.summarize(viewer);
          // The very binding the provider's read saw (same id, epoch and state); one changed between the reads waits for a refresh.
          if (stored?.provider === id && providerVisibleLinks([stored], summary).length === 1) {
            shownLink = linkView(stored, summary.remoteNames.get(stored.providerConversationId) ?? null);
          }
          return summary;
        } catch (error) {
          addTraceEvent("im_bridges.channel_state.provider_unavailable", { provider: id, reason: error instanceof Error ? error.name : "error" });
          return null;
        }
      };
      // fanout-ok: one entry per provider Raft knows (two), each one provider read.
      const providers = await Promise.all(IM_BRIDGE_PROVIDER_IDS.map(async (id): Promise<ImBridgeChannelProvider> => {
        const adapter = input.registry.adapter(id);
        const base = {
          id,
          displayName: IM_BRIDGE_PROVIDER_DISPLAY_NAMES[id],
          attentionReason: null,
          accountName: null,
          conversationsPath: null,
          capabilities: IM_BRIDGE_PROVIDER_USER_CAPABILITIES[id],
        };
        const unusable = (reason: NonNullable<ImBridgeChannelProvider["unusableReason"]>, extra: Partial<ImBridgeChannelProvider> = {}) =>
          ({ ...base, ...extra, usable: false, unusableReason: reason });
        if (!adapter?.channelLinks) return unusable("unavailable");
        let enabled = false;
        try {
          enabled = await adapter.isEnabled({ serverId: viewer.serverId, now: viewer.now });
        } catch {
          enabled = false;
        }
        if (!enabled) {
          if (stored?.provider === id) await summarizeFor(adapter, id);
          return unusable("disabled");
        }
        let capabilities = base.capabilities;
        try {
          capabilities = await adapter.capabilities({ serverId: viewer.serverId });
        } catch {
          // The defaults: a flag-gated direction is off in them.
        }
        const summary = await summarizeFor(adapter, id);
        if (!summary) return unusable("unavailable", { capabilities });
        const accountName = summary.connection?.accountName ?? null;
        if (!summary.connection) return unusable("not_connected", { capabilities });
        if (summary.connection.state === "setting_up") return unusable("setting_up", { capabilities, accountName });
        if (summary.linkingBlockedReason) {
          return unusable("needs_attention", { capabilities, accountName, attentionReason: summary.linkingBlockedReason.slice(0, 160) });
        }
        if (!adapter.channelLinks.canLinkChannelType(channel.type) || channel.archived) return unusable("channel_kind", { capabilities, accountName });
        return {
          ...base,
          capabilities,
          accountName,
          usable: true,
          unusableReason: null,
          conversationsPath: viewer.role === "manager" ? `/api/channels/${channel.id}/im-bridge/conversations?provider=${id}` : null,
        };
      }));
      return { channelId: channel.id, canManage: viewer.role === "manager", link: shownLink, providers };
    },

    async conversations(authority, channelId, provider) {
      const { viewer, channel } = await manager(authority, channelId);
      const { adapter, ops } = adapterOf(provider);
      await requireEnabled(adapter, viewer);
      await requireReady(adapter, viewer);
      const links = (await listImBridgeStoredLinks(database(), viewer, [provider]));
      return ops.listConversations(viewer, channel, links);
    },

    async link(authority, channelId, request) {
      const { viewer, channel } = await manager(authority, channelId);
      const { adapter, ops } = adapterOf(request.provider);
      await requireEnabled(adapter, viewer);
      if (channel.archived || !ops.canLinkChannelType(channel.type)) throw new ImBridgeError("channel_unavailable");
      const notices: ImBridgeChannelChange["notices"] = [];
      let link = await currentLink(viewer, channel.id);
      const isRequested = link?.provider === request.provider && link.providerConversationId === request.conversationId;
      // A change of link names the one it replaces. Already the requested one (a retry after it landed): as any link.
      const replacing = request.replaces && !isRequested ? link : null;
      if (request.replaces && !isRequested
        && (!link || link.bindingId !== request.replaces.bindingId || link.bindingEpoch !== request.replaces.bindingEpoch)) {
        throw new ImBridgeError("link_changed");
      }
      if (link && !isRequested && !replacing) throw new ImBridgeError("channel_already_linked");
      // A connection that has to be fixed first answers so, for a new pair and for a retry of a waiting one alike.
      if (!link || replacing || imBridgeLinkStatus(link.state, link.stateReason) === "pending") await requireReady(adapter, viewer);
      let created = false;
      if (!link || replacing) {
        // Only this pair is saved (and, changing a link, only the one it replaces removed). Its binding is the one
        // this request's own write created (id and epoch), never whichever row a later read finds.
        let paired: ImBridgeChannelChange & { binding: { id: string; bindingEpoch: number } };
        if (replacing) {
          const replaced = await replace(viewer, channel, replacing, request);
          notices.push(...replaced.removed.notices);
          await audit("im_bridge.link_removed", viewer, { ...replacing, bindingEpoch: replaced.removed.binding.bindingEpoch });
          paired = replaced.paired;
        } else {
          paired = await ops.pair(viewer, channel, request.conversationId);
        }
        notices.push(...paired.notices);
        created = true;
        await audit("im_bridge.link_created", viewer, {
          provider: request.provider,
          bindingId: paired.binding.id,
          bindingEpoch: paired.binding.bindingEpoch,
          raftChannelId: channel.id,
          providerConversationId: request.conversationId,
          state: "paused",
          stateReason: null,
        }, replacing?.bindingId);
        link = await readBack(viewer, channel.id, paired.binding);
        // Already changed by someone else: the pair stands; the client refreshes rather than replays.
        if (!link) return { outcome: "waiting", waitingReason: "link_changed", link: null, notices };
      }
      const status = imBridgeLinkStatus(link.state, link.stateReason);
      if (status !== "pending") {
        const view = await shown(viewer, link);
        if (!created) return { outcome: "unchanged", waitingReason: null, link: view, notices };
        return status === "syncing"
          ? { outcome: "linked", waitingReason: null, link: view, notices }
          : { outcome: "waiting", waitingReason: imBridgeLinkReason(link.stateReason) ?? "not_enabled", link: view, notices };
      }
      // The first enable of this binding at this epoch only; `linked` only once this very binding syncs. When this
      // request has just paired, a refusal here is not the answer: the pair stands (saved and audited), so it waits
      // with the refusal's code, and the same PUT (or a refresh) goes on from there.
      let enabled: Awaited<ReturnType<ImBridgeChannelLinkOperations["enable"]>>;
      try {
        enabled = await ops.enable(viewer, link);
      } catch (error) {
        const code = created ? refusalCode(error) : null;
        if (code === null) throw error;
        return { outcome: "waiting", waitingReason: code, link: await shown(viewer, link), notices };
      }
      notices.push(...enabled.notices);
      if (enabled.waitingReason !== null || !enabled.binding) {
        const waiting = await readBack(viewer, channel.id, { id: link.bindingId, bindingEpoch: link.bindingEpoch });
        return { outcome: "waiting", waitingReason: enabled.waitingReason ?? "not_enabled", link: await shown(viewer, waiting), notices };
      }
      const after = await readBack(viewer, channel.id, enabled.binding);
      if (after && imBridgeLinkStatus(after.state, after.stateReason) === "syncing") {
        return { outcome: "linked", waitingReason: null, link: await shown(viewer, after), notices };
      }
      return { outcome: "waiting", waitingReason: "link_changed", link: null, notices };
    },

    async unlink(authority, channelId, request) {
      const { viewer, channel } = await manager(authority, channelId);
      const link = await currentLink(viewer, channel.id);
      if (!link) return { outcome: "unchanged", waitingReason: null, link: null, notices: [] };
      // A delayed or retried disconnect never takes down a link the person did not see.
      requireExpected(link, request);
      const { ops } = adapterOf(link.provider);
      const result = await ops.unlink(viewer, link);
      await audit("im_bridge.link_removed", viewer, { ...link, bindingEpoch: result.binding?.bindingEpoch ?? link.bindingEpoch });
      // No link in the answer: whatever the channel has now is read through GET (the provider's visibility rule).
      return { outcome: "unlinked", waitingReason: null, link: null, notices: result.notices };
    },

    pause: pauseOrResume("pause"),
    resume: pauseOrResume("resume"),
  };
}
