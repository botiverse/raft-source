import { eq } from "drizzle-orm";

import {
  IM_BRIDGE_PROVIDER_USER_CAPABILITIES,
  projectSlackBridgeHealth,
  type ImBridgeConnectionSummary,
  type ImBridgeHealthState,
  type SlackBridgeHealthState,
} from "@botiverse/raft-shared";

import { getDb, type Database } from "../db/index";
import { externalAppIngressEndpoints, externalChannelBindings } from "../db/schema";
import type { FeishuBridgeRouteDependencies } from "../routes/feishuBridge";
import { slackBridgeProvisioningReady, type SlackBridgeRouteDependencies } from "../routes/slackBridge";
import { evaluateFeatureFlag, FEISHU_BRIDGE_INBOUND_FILES_FEATURE_FLAG_KEY } from "./featureFlagService";
import { currentFeishuConnection, FeishuBridgeConnectionChangedError, FeishuBridgeError, type FeishuBridgeErrorCode, latestFeishuGroupMsgStatement } from "./feishuBridgeControlPlane";
import {
  ImBridgeError,
  type ImBridgeChannelLinkOperations,
  type ImBridgeProviderAdapter,
  type ImBridgeProviderSummary,
  type ImBridgeStoredLink,
  type ImBridgeViewer,
} from "./imBridgeProviderRegistry";
import {
  SlackBridgeBindingChangedError,
  slackBridgeChannelPairFailureReason,
  SlackBridgeConversationTakenError,
  SlackBridgeConversationUnavailableError,
  SlackBridgeEnableWaitError,
} from "./slackBridgeProvisioningControlPlane";

// The Slack and Feishu adapters of the IM bridge provider registry (imBridgeProviderRegistry.ts): each reads its
// provider's existing control plane, as the provider's own settings route does, and names the connection in the
// shared overview's words. Neither changes what the provider's own routes do.

type ConnectionWithoutCount = Omit<ImBridgeConnectionSummary, "linkCount">;

/** A provider's routes or control plane are not configured in this process. */
export class ImBridgeProviderUnavailableError extends Error {
  constructor(provider: string) {
    super(`IM bridge provider unavailable: ${provider}`);
    this.name = "ImBridgeProviderUnavailableError";
  }
}

/** Slack's reason on a pair that passed preflight and waits for its first enable. */
const SLACK_PREFLIGHT_PASSED_REASON = "provisioning_preflight_passed";

const SLACK_HEALTH: Record<SlackBridgeHealthState, ImBridgeHealthState> = {
  connected: "healthy",
  degraded: "degraded",
  unverified: "unverified",
  // A revoked credential with the install still present: a person must reauthorize.
  disconnected: "degraded",
};

/**
 * Slack (ia-proposal §6.2): one channel's link on the server, limited to that channel's own pair throughout
 * (peng, Tenny #18631): the save adds only this pair (`addChannelPair`: no other pair is revoked, so two channels
 * linked at once both stand), and preflight and the first enable see only this binding (a pair waiting in another
 * channel is neither checked nor turned on). The settings page keeps its workspace-wide save and enable.
 */
type SlackBindingStateReader = (bindingId: string) => Promise<{ state: string; stateReason: string | null; bindingEpoch: number } | null>;

/** A channel's own Slack link to remove: that very binding (id and epoch, matched under its lock). */
function slackRemoval(link: ImBridgeStoredLink) {
  return {
    raftChannelId: link.raftChannelId,
    slackChannelId: link.providerConversationId,
    expectedBindingEpoch: link.bindingEpoch,
    expectedBindingId: link.bindingId,
  };
}

function slackLinkChanged(error: unknown): never {
  if (error instanceof SlackBridgeBindingChangedError) throw new ImBridgeError("link_changed");
  throw error;
}

/** Another Raft channel holds the (visible, selectable) Slack channel: the shared words, as Feishu's write says it. */
function slackConversationTaken(error: unknown): never {
  if (error instanceof SlackBridgeConversationTakenError) throw new ImBridgeError("conversation_linked_elsewhere");
  if (error instanceof SlackBridgeConversationUnavailableError) throw new ImBridgeError("conversation_unavailable");
  throw error;
}

function slackChannelLinks(dependencies: SlackBridgeRouteDependencies | undefined, bindingState: SlackBindingStateReader): ImBridgeChannelLinkOperations {
  const provisioning = () => {
    if (!slackBridgeProvisioningReady(dependencies)) throw new ImBridgeError("provider_unavailable");
    return dependencies.provisioning;
  };
  const authority = (viewer: ImBridgeViewer) => ({ serverId: viewer.serverId, requestingUserId: viewer.requestingUserId, now: viewer.now });
  const connectedSnapshot = async (viewer: ImBridgeViewer) => {
    const { snapshot } = await provisioning().load(authority(viewer));
    if (snapshot.stage === "connect" || snapshot.stage === "oauth") throw new ImBridgeError("provider_not_connected");
    return snapshot;
  };
  return {
    // Ordinary channels and a joint channel's host (listSlackBridgeRaftConversationTargets); the save checks it.
    canLinkChannelType: (type) => type === "channel" || type === "private" || type === "joint",
    async listConversations(viewer, channel, links) {
      const snapshot = await connectedSnapshot(viewer);
      const current = links.find((link) => link.raftChannelId === channel.id)?.providerConversationId ?? null;
      const taken = new Set(links.filter((link) => link.raftChannelId !== channel.id).map((link) => link.providerConversationId));
      return snapshot.slackChannels.map((conversation) => {
        const reason = taken.has(conversation.id)
          ? "linked_elsewhere"
          : slackBridgeChannelPairFailureReason({ type: channel.type }, { privacyClass: conversation.privacyClass ?? "public", isMember: conversation.isMember });
        return {
          id: conversation.id,
          name: conversation.name,
          available: conversation.id === current || reason === null,
          unavailableReason: conversation.id === current ? null : reason,
          current: conversation.id === current,
        };
      });
    },
    async pair(viewer, channel, conversationId) {
      const control = provisioning();
      if (typeof control.addChannelPair !== "function") throw new ImBridgeError("provider_unavailable");
      const { binding } = await control.addChannelPair({ ...authority(viewer), pair: { raftChannelId: channel.id, slackChannelId: conversationId } })
        .catch(slackConversationTaken);
      return { notices: [], binding };
    },
    async preparePair(viewer, channel, conversationId) {
      const control = provisioning();
      if (typeof control.prepareAddChannelPair !== "function") throw new ImBridgeError("provider_unavailable");
      const prepared = await control.prepareAddChannelPair({ ...authority(viewer), pair: { raftChannelId: channel.id, slackChannelId: conversationId } });
      return {
        advisoryLocks: prepared.advisoryLocks,
        lock: prepared.lock,
        write: async (tx) => ({ notices: [], binding: await prepared.write(tx).catch(slackConversationTaken) }),
      };
    },
    async prepareUnlink(viewer, link) {
      const control = provisioning();
      if (typeof control.prepareRemoveChannelPair !== "function") throw new ImBridgeError("provider_unavailable");
      const prepared = await control.prepareRemoveChannelPair({ ...authority(viewer), pair: slackRemoval(link) });
      return {
        advisoryLocks: prepared.advisoryLocks,
        lock: prepared.lock,
        write: async (tx) => ({ notices: [], binding: await prepared.write(tx).catch(slackLinkChanged) }),
      };
    },
    async enable(viewer, link) {
      // This binding at this epoch, from preflight through the enable transaction's lock (a pair removed and added
      // again is a later incarnation at a higher epoch, and is refused as changed). A scoped refusal throws its own
      // pair's reason; a call that returns is read through this binding's own row only, never the workspace answer.
      const scope = { bindingId: link.bindingId, expectedBindingEpoch: link.bindingEpoch };
      const enabledAnswer = { notices: [], waitingReason: null, binding: { id: link.bindingId, bindingEpoch: link.bindingEpoch } };
      /** This binding as it stands now: on (Slack's activation keeps the epoch), still waiting, or changed. */
      const standing = async (): Promise<"active" | "passed" | "waiting"> => {
        const row = await bindingState(link.bindingId);
        if (row?.bindingEpoch !== link.bindingEpoch) throw new ImBridgeError("link_changed");
        if (row.state === "active") return "active";
        return row.state === "paused" && row.stateReason === SLACK_PREFLIGHT_PASSED_REASON ? "passed" : "waiting";
      };
      try {
        await provisioning().runPreflight({ ...authority(viewer), binding: scope });
      } catch (error) {
        if (error instanceof SlackBridgeEnableWaitError) return { notices: [], waitingReason: error.waitingReason };
        // Turned on meanwhile by another request (the scope wants a pair still waiting): that is this binding on.
        if (error instanceof SlackBridgeBindingChangedError) {
          if (await standing() === "active") return enabledAnswer;
          throw new ImBridgeError("link_changed");
        }
        throw error;
      }
      const afterPreflight = await standing();
      if (afterPreflight === "active") return enabledAnswer;
      if (afterPreflight === "waiting") return { notices: [], waitingReason: "preflight_pending" };
      try {
        await provisioning().enable({ ...authority(viewer), binding: scope });
      } catch (error) {
        if (error instanceof SlackBridgeEnableWaitError) return { notices: [], waitingReason: error.waitingReason };
        if (error instanceof SlackBridgeBindingChangedError) {
          if (await standing() === "active") return enabledAnswer;
          throw new ImBridgeError("link_changed");
        }
        throw error;
      }
      return await standing() === "active" ? enabledAnswer : { notices: [], waitingReason: "preflight_pending" };
    },
    async unlink(viewer, link) {
      const control = provisioning();
      if (typeof control.removeChannelPair !== "function") throw new ImBridgeError("provider_unavailable");
      // That very binding at the epoch named, matched under its lock; answered as the removal wrote it.
      const { binding } = await control.removeChannelPair({ ...authority(viewer), pair: slackRemoval(link) }).catch(slackLinkChanged);
      return { notices: [], binding };
    },
    // No pause for one Slack channel (capabilities.pausable false; ia-proposal §8 item 4).
  };
}

export function createSlackImBridgeAdapter(
  dependencies: SlackBridgeRouteDependencies | undefined,
  options: { db?: Database; bindingState?: SlackBindingStateReader } = {},
): ImBridgeProviderAdapter {
  const bindingState: SlackBindingStateReader = options.bindingState ?? (async (bindingId) => {
    const [row] = await (options.db ?? getDb()).select({
      state: externalChannelBindings.state,
      stateReason: externalChannelBindings.stateReason,
      bindingEpoch: externalChannelBindings.bindingEpoch,
    })
      .from(externalChannelBindings).where(eq(externalChannelBindings.id, bindingId)).limit(1);
    return row ?? null;
  });
  return {
    id: "slack",
    channelLinks: slackChannelLinks(dependencies, bindingState),
    async isEnabled({ serverId, now }) {
      if (!dependencies || typeof dependencies.isLaunchEnabled !== "function") return false;
      return dependencies.isLaunchEnabled({ serverId, now });
    },
    async capabilities() {
      return IM_BRIDGE_PROVIDER_USER_CAPABILITIES.slack;
    },
    async summarize(viewer): Promise<ImBridgeProviderSummary> {
      if (!slackBridgeProvisioningReady(dependencies)) throw new ImBridgeProviderUnavailableError("slack");
      // The settings page's own read (its role check and member filter), with the delivery health its projection uses.
      const { snapshot } = await dependencies.provisioning.load({
        serverId: viewer.serverId,
        requestingUserId: viewer.requestingUserId,
        now: viewer.now,
        includeDeliveryHealth: true,
        includePairDeliveryHealth: true,
        // As the settings page asks: whether a private channel's setup needs the workspace reauthorized.
        includePrivateAuthorizerHint: true,
      });
      const remoteNames = new Map(snapshot.slackChannels.map((channel) => [channel.id, channel.name]));
      const projected = snapshot.rawHealth ? projectSlackBridgeHealth(snapshot.rawHealth) : null;
      let connection: ConnectionWithoutCount | null;
      // Back at OAuth with a workspace connected: its channels can't be listed or paired until it is reauthorized.
      let linkingBlockedReason: string | null = null;
      if (snapshot.stage === "connect") {
        connection = null;
      } else if (snapshot.stage === "oauth" && (!projected || projected.reason === "install_missing" || projected.reason === "oauth_pending")) {
        // The first authorization, not finished yet.
        connection = {
          state: "setting_up",
          accountName: snapshot.workspaceName,
          health: { state: "unverified", reason: "oauth_pending" },
        };
      } else if (snapshot.stage === "oauth") {
        // A connected workspace back at `oauth`: its authorization must be renewed (reauth_required, a revoked credential...).
        connection = {
          state: "needs_attention",
          accountName: snapshot.workspaceName,
          health: { state: "degraded", reason: projected!.reason },
        };
        linkingBlockedReason = projected!.reason;
      } else {
        const health = projected
          ? { state: SLACK_HEALTH[projected.state], reason: projected.reason }
          : { state: "unverified" as const, reason: "verification_required" };
        connection = {
          state: snapshot.needsSlackReauthorization || health.state === "degraded" ? "needs_attention" : "connected",
          accountName: snapshot.workspaceName,
          health,
        };
      }
      // Only the pairs Slack's own read shows this viewer: channels they can open, and Slack channels whose
      // visibility it can establish now (a private one without current evidence is left out).
      // Each with its epoch, and the bindings behind them (Slack's raw health lists exactly these) from the same read.
      const visibleLinks = snapshot.channelPairs.flatMap((pair) => pair.bindingEpoch === undefined ? [] : [{
        raftChannelId: pair.raftChannelId,
        providerConversationId: pair.slackChannelId,
        bindingEpoch: pair.bindingEpoch,
      }]);
      const visibleBindings = new Map((snapshot.rawHealth?.bindings ?? [])
        .map((binding) => [binding.id, { bindingEpoch: binding.bindingEpoch, state: binding.state }] as const));
      return { connection, visibleLinks, visibleBindings, remoteNames, linkingBlockedReason };
    },
  };
}

/** A first enable Feishu refused for now: the link keeps waiting, and the same request tries again later. */
const FEISHU_ENABLE_WAITS: ReadonlySet<FeishuBridgeErrorCode> = new Set([
  "callback_unverified",
  "outbound_unavailable",
  "pair_check_rate_limited",
  "membership_unverified",
  "provider_unavailable",
]);

/**
 * Feishu (ia-proposal §6.2): pair, then the first enable with the connection's group_msg statement (Tenny,
 * #botiverse-raft-IM-bridge:367b2938 bcc9e2f2). Without a statement on the connection nothing is paired:
 * `feishu_group_msg_statement_required`, so a page asks for it on the connection. Pause and resume as the card's.
 */
function feishuChannelLinks(
  dependencies: FeishuBridgeRouteDependencies | null | undefined,
  database: () => Database,
): ImBridgeChannelLinkOperations {
  const controlPlane = () => {
    if (!dependencies) throw new ImBridgeError("provider_unavailable");
    return dependencies.controlPlane;
  };
  const authority = (viewer: ImBridgeViewer) => ({ serverId: viewer.serverId, requestingUserId: viewer.requestingUserId });
  const connectionWithStatement = async (viewer: ImBridgeViewer) => {
    const state = await controlPlane().load(authority(viewer));
    if (!state.connection) throw new ImBridgeError("provider_not_connected");
    const statement = await latestFeishuGroupMsgStatement(database(), {
      serverId: viewer.serverId,
      registrationId: state.connection.registrationId,
      connectionEpoch: state.connection.connectionEpoch,
    });
    if (!statement) throw new ImBridgeError("feishu_group_msg_statement_required");
    return { connection: state.connection, statement };
  };
  /** The connection and the statement checked for it, which a pair is then written for (and only for). */
  const statedConnection = async (viewer: ImBridgeViewer) => {
    const { connection, statement } = await connectionWithStatement(viewer);
    return { registrationId: connection.registrationId, connectionEpoch: connection.connectionEpoch, groupMsgStatementEventId: statement.auditEventId };
  };
  /**
   * The group chosen, refused: another channel's (said once readChat showed it), or one this app can't read or pair
   * (hidden, gone, external: one answer). Anything else goes on as it is.
   */
  const chosenGroup = (error: unknown): unknown => {
    if (error instanceof FeishuBridgeError && error.code === "chat_already_paired") return new ImBridgeError("conversation_linked_elsewhere");
    if (error instanceof FeishuBridgeError && error.code === "chat_unavailable") return new ImBridgeError("conversation_unavailable");
    return error;
  };
  /** Feishu's refusals in the shared words a channel's client acts on: refresh, or fix the connection. */
  const shared = (error: unknown): never => {
    // The connection changed while a pair was made: said apart, so the person confirms it again (Kirby, #87).
    if (error instanceof FeishuBridgeConnectionChangedError) throw new ImBridgeError("link_changed", "connection_changed");
    if (error instanceof FeishuBridgeError && error.code === "state_changed") throw new ImBridgeError("link_changed");
    if (error instanceof FeishuBridgeError && error.code === "reauth_required") throw new ImBridgeError("provider_needs_attention");
    throw error;
  };
  const pairChange = (kind: "unpair" | "pause" | "resume") => async (viewer: ImBridgeViewer, link: { bindingId: string; bindingEpoch: number }) => {
    const mutation = await controlPlane()[kind]({ ...authority(viewer), bindingId: link.bindingId, expectedBindingEpoch: link.bindingEpoch })
      .catch(shared);
    return { notices: mutation.notices, ...(mutation.binding ? { binding: mutation.binding } : {}) };
  };
  return {
    canLinkChannelType: (type) => type === "channel" || type === "private",
    async listConversations(viewer, channel, links) {
      const { chats } = await controlPlane().listChats(authority(viewer));
      const current = links.find((link) => link.raftChannelId === channel.id)?.providerConversationId ?? null;
      return chats.map((chat) => ({
        id: chat.chatId,
        name: chat.name,
        available: chat.chatId === current || !chat.paired,
        unavailableReason: chat.chatId !== current && chat.paired ? "linked_elsewhere" : null,
        current: chat.chatId === current,
      }));
    },
    async pair(viewer, channel, conversationId) {
      const mutation = await controlPlane().pair({ ...authority(viewer), raftChannelId: channel.id, feishuChatId: conversationId, expectedConnection: await statedConnection(viewer) })
        .catch((error: unknown) => {
          if (error instanceof FeishuBridgeError && error.code === "reauth_required") throw new ImBridgeError("provider_needs_attention");
          throw chosenGroup(error);
        });
      // The binding as the pair's own transaction wrote it (never taken from the later read in its answer).
      if (!mutation.binding) throw new ImBridgeError("provider_unavailable");
      return { notices: mutation.notices, binding: mutation.binding };
    },
    async preparePair(viewer, channel, conversationId) {
      // The pair is written for the very connection whose statement was checked (peng #18680): a reconnect since
      // refuses it, before or inside the transaction, and a replace then changes nothing.
      const prepared = await controlPlane().preparePair({ ...authority(viewer), raftChannelId: channel.id, feishuChatId: conversationId, expectedConnection: await statedConnection(viewer) })
        .catch((error: unknown) => shared(chosenGroup(error)));
      return {
        advisoryLocks: prepared.advisoryLocks,
        lock: prepared.lock,
        write: (tx) => prepared.write(tx).catch((error: unknown) => shared(chosenGroup(error))),
      };
    },
    async prepareUnlink(viewer, link) {
      const prepared = await controlPlane().prepareUnpair({ ...authority(viewer), bindingId: link.bindingId, expectedBindingEpoch: link.bindingEpoch })
        .catch(shared);
      return { advisoryLocks: prepared.advisoryLocks, lock: prepared.lock, write: (tx) => prepared.write(tx).catch(shared) };
    },
    async enable(viewer, link) {
      const { connection, statement } = await connectionWithStatement(viewer);
      try {
        const enabled = await controlPlane().enable({
          ...authority(viewer),
          expectedRegistrationId: connection.registrationId,
          expectedConnectionEpoch: connection.connectionEpoch,
          pairs: [{ bindingId: link.bindingId, expectedBindingEpoch: link.bindingEpoch }],
          groupMsgApprovalConfirmed: true,
          groupMsgStatementEventId: statement.auditEventId,
        });
        const result = enabled.results.find((entry) => entry.bindingId === link.bindingId)?.result ?? "unverified";
        // The pair moved since it was named (or its statement is for another connection): refresh, don't replay.
        if (result === "state_changed") throw new ImBridgeError("link_changed");
        // Enabled under the binding's lock at the named epoch, which moved on by one.
        if (result === "enabled") return { notices: enabled.notices, waitingReason: null, binding: { id: link.bindingId, bindingEpoch: link.bindingEpoch + 1 } };
        return { notices: enabled.notices, waitingReason: result };
      } catch (error) {
        if (error instanceof FeishuBridgeError && FEISHU_ENABLE_WAITS.has(error.code)) return { notices: [], waitingReason: error.code };
        if (error instanceof FeishuBridgeError && error.code === "reauth_required") throw new ImBridgeError("provider_needs_attention");
        throw error;
      }
    },
    unlink: pairChange("unpair"),
    pause: pairChange("pause"),
    resume: pairChange("resume"),
  };
}

/**
 * One read of the Feishu connection's summary, all of the pair (registration, epoch) `load` returned: the
 * statement is read for that pair, the scopes only while it is still current, and the callback check and the
 * groups' names (read by registration alone) count only if that pair is still the current one after them, for every
 * role. Null: the connection changed between the reads.
 */
async function readFeishuSummary(
  controlPlane: FeishuBridgeRouteDependencies["controlPlane"],
  authority: { serverId: string; requestingUserId: string },
  viewer: ImBridgeViewer,
  database: () => Database,
): Promise<ImBridgeProviderSummary | null> {
  const state = await controlPlane.load(authority);
  const connection = state.connection;
  if (!connection) return { connection: null, visibleLinks: [], visibleBindings: new Map(), remoteNames: new Map() };
  // The statement of exactly the connection this read returned (its registration and epoch), never a later one.
  const statement = await latestFeishuGroupMsgStatement(database(), {
    serverId: viewer.serverId,
    registrationId: connection.registrationId,
    connectionEpoch: connection.connectionEpoch,
  });
  const groupMsgStatement = statement ? { byUserId: statement.byUserId, at: statement.at } : null;
  // Feishu's own read already holds a member to the channels they can open.
  const visibleLinks = state.pairs.map((pair) => ({ raftChannelId: pair.raftChannelId, providerConversationId: pair.feishuChatId, bindingEpoch: pair.bindingEpoch }));
  const visibleBindings = new Map(state.pairs.map((pair) => [pair.bindingId, { bindingEpoch: pair.bindingEpoch, state: pair.state }] as const));

  // Whether Feishu has verified the callback URL: the setup's last step. Only the time is read, never the URL.
  const [endpoint] = await database().select({ state: externalAppIngressEndpoints.state, urlVerifiedAt: externalAppIngressEndpoints.urlVerifiedAt })
    .from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.registrationId, connection.registrationId)).limit(1);
  const callbackVerified = endpoint?.state === "active" && endpoint.urlVerifiedAt !== null;

  // Managers only, as the settings page: the scopes the app lacks, and the groups' names (both best effort).
  let missingScopes = 0;
  const remoteNames = new Map<string, string>();
  if (viewer.role === "manager") {
    const expected = { registrationId: connection.registrationId, connectionEpoch: connection.connectionEpoch };
    const [notes, chats] = await Promise.all([
      controlPlane.outboundNotes({ ...authority, readScope: true, membersScope: true, expected }).catch((error: unknown) => {
        if (error instanceof FeishuBridgeError && error.code === "state_changed") return "changed" as const;
        return null;
      }),
      connection.installState === "active" ? controlPlane.listChats(authority).catch(() => null) : Promise.resolve(null),
    ]);
    if (notes === "changed") return null;
    missingScopes = notes?.missingScopes.length ?? 0;
    for (const chat of chats?.chats ?? []) if (chat.name) remoteNames.set(chat.chatId, chat.name);
  }

  // A same-app reconnect keeps the registration and resets its callback check: only the epoch tells them apart.
  const now = await currentFeishuConnection(database(), viewer.serverId);
  if (now?.registrationId !== connection.registrationId || now.connectionEpoch !== connection.connectionEpoch) return null;

  const accountName = connection.tenantName;
  let summary: ConnectionWithoutCount;
  if (connection.installState === "reauth_required") {
    summary = { state: "needs_attention", accountName, health: { state: "degraded", reason: "reauth_required" } };
  } else if (!callbackVerified) {
    summary = { state: "setting_up", accountName, health: { state: "unverified", reason: "callback_unverified" } };
  } else if (missingScopes > 0) {
    summary = { state: "needs_attention", accountName, health: { state: "degraded", reason: "permission_missing" } };
  } else if (state.pairs.some((pair) => pair.state === "quarantined")) {
    summary = { state: "needs_attention", accountName, health: { state: "degraded", reason: "binding_quarantined" } };
  } else if (state.pairs.length === 0) {
    summary = { state: "connected", accountName, health: { state: "unverified", reason: "binding_required" } };
  } else {
    summary = { state: "connected", accountName, health: { state: "healthy", reason: "healthy" } };
  }
  return {
    connection: { ...summary, groupMsgStatement, registrationId: connection.registrationId, connectionEpoch: connection.connectionEpoch },
    visibleLinks,
    visibleBindings,
    remoteNames,
    // Feishu refuses listing and pairing until the App Secret is replaced or reauthorized.
    linkingBlockedReason: connection.installState === "reauth_required" ? "reauth_required" : null,
  };
}

export function createFeishuImBridgeAdapter(
  dependencies: FeishuBridgeRouteDependencies | null | undefined,
  options: { db?: Database } = {},
): ImBridgeProviderAdapter {
  const database = () => options.db ?? getDb();
  return {
    id: "feishu",
    channelLinks: feishuChannelLinks(dependencies, database),
    async isEnabled({ serverId }) {
      if (!dependencies) return false;
      return dependencies.isLaunchEnabled({ serverId });
    },
    async capabilities({ serverId }) {
      const defaults = IM_BRIDGE_PROVIDER_USER_CAPABILITIES.feishu;
      // Feishu files reach Raft only with `feishu_bridge_inbound_files_v0` on for the server (inbound worker's gate);
      // a flag that can't be read is off.
      let inboundFiles = false;
      try {
        inboundFiles = (await evaluateFeatureFlag({ key: FEISHU_BRIDGE_INBOUND_FILES_FEATURE_FLAG_KEY, serverId }, database())).enabled;
      } catch {
        inboundFiles = false;
      }
      return { ...defaults, files: { toIm: defaults.files.toIm, fromIm: inboundFiles } };
    },
    async summarize(viewer): Promise<ImBridgeProviderSummary> {
      if (!dependencies) throw new ImBridgeProviderUnavailableError("feishu");
      const { controlPlane } = dependencies;
      const authority = { serverId: viewer.serverId, requestingUserId: viewer.requestingUserId };
      // Everything in a summary is of the one connection (registration and epoch) the first read returned. A
      // reconnect or replaced app between the reads is read again once; still changing, the entry is unavailable.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const summary = await readFeishuSummary(controlPlane, authority, viewer, database);
        if (summary) return summary;
      }
      throw new ImBridgeProviderUnavailableError("feishu");
    },
  };
}
