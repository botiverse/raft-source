/**
 * Server feature flags for the web, per tab and per server.
 *
 * - Every registered key is evaluated in one batch per server
 *   (POST /feature-flags/evaluate) the first time something asks; all
 *   consumers share the answer. Until it lands every flag reads off
 *   ("loading"); a first evaluation that fails twice resolves "undetermined"
 *   (still off).
 * - Re-read on return: when the page becomes visible again or the window gets
 *   focus, the currently active server is evaluated again if its last
 *   evaluation (answer or final failure) is more than
 *   SERVER_FEATURE_FLAG_STALE_MS old (startServerFeatureFlagRefreshOnFocus,
 *   started by App while signed in). Non-active servers are not bulk-refreshed
 *   on focus; switching back to one whose evaluation is stale triggers a
 *   non-blocking re-read, and live changes reach open tabs via
 *   `server:features-changed` and socket reconnects. A server with an
 *   evaluation in flight is skipped, so focus and visibilitychange firing
 *   together send one request.
 * - A failed re-evaluation keeps the previous values: once a server has a
 *   resolved answer, no refresh (this one, Settings, RaftBench) replaces it
 *   with the fail-closed "undetermined" one. The next re-read on return waits
 *   another SERVER_FEATURE_FLAG_STALE_MS.
 * - Off -> on applies at once. On -> off from the re-read on return never
 *   tears down UI in use: a mounted useServerFeatureFlag consumer that already
 *   rendered the flag on keeps reading it on until it unmounts or its server
 *   changes; new mounts and plain reads (readServerFeatureFlag) see off.
 *   Paths someone asked for apply both ways at once and release those holds:
 *   refreshServerFeatureFlags (Settings after a Labs change, RaftBench's
 *   rollout check), a Labs readback, logout.
 * - An answer is published only while it is current: a logout (session
 *   generation) or a newer refresh of the same server (server generation)
 *   discards one still in flight, and so does leaving the server for the
 *   re-read on return.
 * - Re-read on change: `server:features-changed` (a flag affecting that server
 *   may have changed) and every socket reconnect (the notice isn't replayed)
 *   re-read the servers this tab already evaluated, after a random wait of up
 *   to SERVER_FEATURES_CHANGED_JITTER_MS so the tabs a global change reaches
 *   don't all ask at once (store/featureFlagRealtimeSync.ts). Same rules as the
 *   re-read on return, whatever the age of the last answer.
 */
import {
  WORKER_V1_FEATURE_FLAG_KEY, AGENT_RUNTIME_OAR_BOTTEGA_FEATURE_FLAG_KEY,
  AGENT_CONTEXT_VIEW_FEATURE_FLAG_KEY,
  CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY,
  PRO_SEAT_ADD_FEATURE_FLAG_KEY,
  PRO_PREPAID_FEATURE_FLAG_KEY,
  AGENT_MIGRATION_HOSTED_FEATURE_FLAG_KEY,
  APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY,
  INTERACTIVE_LINK_CARDS_FEATURE_FLAG_KEY,
  MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY,
  ANTIPROTON_HOSTED_RUNTIME_FEATURE_FLAG_KEY,
  CHANNEL_ANNOUNCEMENT_FEATURE_FLAG_KEY,
  CLAUDE_LIMIT_RESET_FEATURE_FLAG_KEY, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY,
  DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY,
  HUMAN_AVATAR_BUILDER_FEATURE_FLAG_KEY,
  PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY,
  PUBLIC_SERVER_FEATURE_FLAG_KEY,
  REFERRAL_SOURCE_PROMPT_FEATURE_FLAG_KEY,
  SERVER_LABS_UI_FEATURE_FLAG_KEY,
  TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY,
  TO_ANSWER_LIST_FEATURE_FLAG_KEY,
  SLACK_BRIDGE_FEATURE_FLAG_KEYS, FEISHU_BRIDGE_FEATURE_FLAG_KEY,
  VOICE_DICTATION_DICTIONARY_FLAG_KEY, VOICE_DICTATION_FEATURE_FLAG_KEY, VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY, VOICE_FEEDBACK_SAMPLE_FLAG_KEY,
  WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, TAB_BAR_APPS_FEATURE_FLAG_KEY, TAB_BAR_PLACES_FEATURE_FLAG_KEY,
  clearClockTimeout,
  currentRandomUnit,
  currentTimeMs,
  setClockTimeout,
} from "@botiverse/raft-shared";
import { useCallback, useRef, useSyncExternalStore } from "react";

import api from "../api/client";
import { isHostPageInForeground } from "./autoReadActivity";
import { isServerLabEffectivelyEnabled } from "../utils/serverLabsSettings";
import type { ServerLabSettingsReadback } from "../utils/serverLabsSettings";
import { useServerStore } from "./serverStore";

/** RaftBench pilot: default off; enroll only the approved server ID via rollout controls. */
export const RAFTBENCH_OVERVIEW_FLAG_KEY = "raftbench_overview_v0";

/**
 * Chat object windows (#proj-workspace:#377): in Raft Desktop (with
 * facts.objectWindows), channels, DMs and threads can open in standalone object
 * windows (features/objectWindows). Web (desktop renderer) only: the server
 * stores and evaluates the flag and reads it nowhere. Server-scoped, default
 * off, no rules (migration chat_object_window_flag). Off, or in a browser:
 * existing in-window navigation, as before.
 */
export const CHAT_OBJECT_WINDOW_FLAG_KEY = "chat_object_window_v0";

/**
 * Agent Lounge v0 (#proj-chat:30a58e4d): an agent's Lounge (zh 会客厅), the
 * one public conversation where the server's members talk with that agent.
 * Per server. Default off: no Lounge row under an agent's DM, no Lounge
 * button on the DM page or the profile, and the server answers 404 for it.
 */
export const AGENT_LOUNGE_FLAG_KEY = "agent_lounge_v0";

/**
 * Activity inbox refresh, step 3a (#triage:#244, Tenny): a persisted read of a
 * row Activity already lists leaves that row as the read made it, without the
 * GET /api/channels/inbox re-read (inboxInPlaceUnread readPersistedSkipsReread).
 * Only `read_persisted`; live messages and thread replies still re-read, and
 * so does a read of a row the list does not show. Web only: the server stores
 * and evaluates it and reads it nowhere. Server-scoped, default off, no rules
 * (migration inbox_read_inplace_flag); turning it on needs a human's approval.
 * Off: every persisted read re-reads, as before.
 */
export const INBOX_READ_INPLACE_FLAG_KEY = "inbox_read_inplace_v1";

/**
 * Sync Core 1B (#raft-architecture:#61): shadow-compare mobile's Kotlin merge with mergeIncomingMessage and report
 * differences (store/messageMergeShadow.ts); the TS merge always applies. Web only, code-only (no row: off in
 * production, on under staging's default-on). Off: the package is never downloaded.
 */
export const MESSAGE_SYNC_CORE_SHADOW_FLAG_KEY = "message_sync_core_shadow_web_v0";

/**
 * Which one action a phone's conversation head shows beside ⋯ (artin, 2026-11-25, after Nova's comparison
 * #proj-analytics:#57; task #proj-raft-ui:#306). The flag the mobile App reads too (its
 * PhoneConversationHeaderActionConfig): its `variant` is the order to try, comma-separated (`tasks,details`: Tasks,
 * Details where the head has no Tasks), headFit `parsePhoneHeadOrder`. Server-scoped, default off. Off, or with no
 * variant the head knows: Search, as before (#16464).
 */
export const MOBILE_PHONE_HEADER_ACTION_FLAG_KEY = "mobile_phone_header_action_v0";

/**
 * The expanded composer's live Markdown editor (#triage:#671, step 1 of
 * #triage:#668): Markdown source drawn as it will be sent (CodeMirror 6,
 * features/composer/liveMarkdown*), loaded when the composer expands, on
 * devices with a fine pointer only. Web only, code-only (no row), and kept
 * off on staging's default-on too (featureFlagDefaultPolicy) until the
 * real-device input method and dictation tests pass; turning it on is a
 * human's call. Off: the textarea, as before. The text kept and sent is the
 * same Markdown either way.
 */
export const COMPOSER_LIVE_MARKDOWN_FLAG_KEY = "composer_live_markdown_v0";

/**
 * The workspace tabs shell (#proj-workspace:#479, design thread
 * #proj-workspace:4a79be72): objects open as tabs and panes in the main area.
 * Read only through workspace/workspaceTabsFlag.ts, by the shell entry (openObject.ts), the
 * App-in-main-area entry (useRailAppsInMainFlagState) and the person's places (railPlaces.ts
 * useRailPlacesOn); nothing else branches on it. The person's places on the desktop rail
 * (task #415; `rail_places_v0` until it folded in here, #proj-workspace:#500): the rail reads
 * their own list on this server (railPlacesStore) with More, Edit navigation bar, Move up /
 * Move down / Remove, Apps as places, and (outside the mobile App, where the tab_bar_* flags
 * decide) Add to / Remove from navigation bar on the Apps page and an App's details; off, or
 * while it loads, the rail of v1.38.3 (SortableRailTabs, the account's one order), the list
 * untouched on the server. Web
 * only, code-only (no row: off in production), and kept off on staging's
 * default-on too (featureFlagDefaultPolicy) while the shell is half built.
 * Off: everything opens where it opens today. Phase 1 reads it nowhere yet:
 * openObject forwards to today's openers either way.
 */
export const WORKSPACE_TABS_FLAG_KEY = "workspace_tabs_v0";

/**
 * MCP App accounts in the shared / personal account model (#wg-apps-ux:#61; shared MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY):
 * App detail › 账号, the Agent's 应用 rows and Settings › 我授权的账号 read the model's routes
 * (components/settings/mcpApps/accountModel). Server-scoped, default off. Off, or a route answering 404
 * `managed_mcp_account_model_off`: the older accounts UI, unchanged.
 */
export const MCP_ACCOUNT_MODEL_FLAG_KEY = MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY;

export {
  DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY,
  HUMAN_AVATAR_BUILDER_FEATURE_FLAG_KEY,
  MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY,
  PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY,
  PRO_SEAT_ADD_FEATURE_FLAG_KEY,
  PRO_PREPAID_FEATURE_FLAG_KEY,
  APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY,
  INTERACTIVE_LINK_CARDS_FEATURE_FLAG_KEY,
  REFERRAL_SOURCE_PROMPT_FEATURE_FLAG_KEY,
  VOICE_DICTATION_DICTIONARY_FLAG_KEY, VOICE_DICTATION_FEATURE_FLAG_KEY, VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY, VOICE_FEEDBACK_SAMPLE_FLAG_KEY,
};

const SERVER_FEATURE_FLAG_REGISTRY = {
  // View Context (shared agentContextView.ts). The web reads it for
  // Administration's View Context access section (owners and admins grant an
  // agent other agents' context); its routes answer 404 while it is off.
  agentContextView: AGENT_CONTEXT_VIEW_FEATURE_FLAG_KEY,
  agentLounge: AGENT_LOUNGE_FLAG_KEY,
  agentMigrationHosted: AGENT_MIGRATION_HOSTED_FEATURE_FLAG_KEY,
  // Experimental Codex Realtime WebRTC voice calls (#oar-raft:#97): direct
  // browser <-> OpenAI WebRTC call attached to a live Codex OAR session, for
  // server owners/admins and the agent's creator.
  codexRealtimeVoice: CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY,
  antiprotonHostedRuntime: ANTIPROTON_HOSTED_RUNTIME_FEATURE_FLAG_KEY,
  appPromptTextConsent: APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY,
  // Channel announcements (#proj-chat:#29): the strip under the channel header
  // and the Announcement row in channel details (components/channel/
  // ChannelAnnouncement*). Off: neither, and no announcement is read.
  channelAnnouncement: CHANNEL_ANNOUNCEMENT_FEATURE_FLAG_KEY,
  // Claude limit resets on the Computer usage card (RuntimeAccountUsageChip,
  // features/computer/ClaudeLimitResetsDialog): Use a limit reset (read, then
  // use one kind), where the Computer also advertises the Claude driver. Off:
  // nothing new on the card; the server refuses Claude resets too.
  claudeLimitReset: CLAUDE_LIMIT_RESET_FEATURE_FLAG_KEY,
  // DMs without threads, a Lab (#proj-chat:#49): no "Reply in thread" in the
  // viewer's DMs with agents (MessageItem); an existing thread still opens
  // from its replies badge. Off: as before.
  dmMainTimelineLab: DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY,
  // Built pixel avatars for people: "Build an avatar" in the avatar edit menu
  // (HumanAvatarEditMenu), read for the current server. Off: Upload a photo
  // only. A stored built avatar draws whatever this reads.
  humanAvatarBuilder: HUMAN_AVATAR_BUILDER_FEATURE_FLAG_KEY,
  inboxReadInPlace: INBOX_READ_INPLACE_FLAG_KEY,
  messageSyncCoreShadow: MESSAGE_SYNC_CORE_SHADOW_FLAG_KEY, // See MESSAGE_SYNC_CORE_SHADOW_FLAG_KEY.
  // Interactive link cards (RFC 076): App links read in one batched v2 read
  // per message (components/message/useAppLinkPreviews.ts). Off: the GET.
  interactiveLinkCards: INTERACTIVE_LINK_CARDS_FEATURE_FLAG_KEY,
  // MCP App accounts (RFC 087): members open an MCP App's detail, with their
  // own accounts in it (features/apps/IntegrationsSection, R15), the
  // Connected accounts section of Settings › App authorizations, and the
  // Apps page's link to that page. Off: only App managers open an App's
  // detail; App authorizations still opens, with Link previews alone.
  mcpPersonalAccounts: MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY,
  // The MCP account model (see MCP_ACCOUNT_MODEL_FLAG_KEY): members open an MCP App's detail too.
  mcpAccountModel: MCP_ACCOUNT_MODEL_FLAG_KEY,
  messageEditDelete: MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, // Delete (then edit) your own message (#proj-chat:#55). Off: no menu item, no request.
  // Add from a mention in a private channel (#triage:#626): whoever may add
  // members there sees the server's people and agents outside it in the @
  // list (features/composer/MessageInput). Off: members only, as before; the
  // server then resolves among members only too.
  privateMentionAdd: PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY,
  raftbenchOverview: RAFTBENCH_OVERVIEW_FLAG_KEY,
  // Apps in the phone's navigation bar, read inside the mobile App only and only with `hostBar=apps` (tab_bar_apps_v1,
  // shared TAB_BAR_PLACES_FEATURE_FLAG_KEY; features/apps/useAppNavigationBar.ts).
  tabBarPlaces: TAB_BAR_PLACES_FEATURE_FLAG_KEY, tabBarApps: TAB_BAR_APPS_FEATURE_FLAG_KEY,
  // The action beside ⋯ on a phone's conversation head (useChannelHeadToggles): see MOBILE_PHONE_HEADER_ACTION_FLAG_KEY.
  phoneHeaderAction: MOBILE_PHONE_HEADER_ACTION_FLAG_KEY,
  // A person's thread, channel and DM rows by the whole people predicate
  // (shared peopleRowMessageMoves `fullRule`, #proj-raft-ui:#321): read
  // outside React by both live paths (store/quietLine.ts peopleActivityRowsOn).
  // Off: only quiet lines leave those rows, as before.
  peopleActivityRows: PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY,
  // Adding Pro seats in place from Create Agent, Invite and Guest → member.
  proSeatAdd: PRO_SEAT_ADD_FEATURE_FLAG_KEY,
  // Prepaid Pro paid once with Alipay (task #19): its choice in the upgrade dialog.
  proPrepaid: PRO_PREPAID_FEATURE_FLAG_KEY,
  // "How did you hear about Raft?" asked once of a new account outside the
  // owner setup survey (components/onboarding/ReferralSourcePrompt). Off: no card.
  referralSourcePrompt: REFERRAL_SOURCE_PROMPT_FEATURE_FLAG_KEY,
  publicServer: PUBLIC_SERVER_FEATURE_FLAG_KEY,
  serverLabsUi: SERVER_LABS_UI_FEATURE_FLAG_KEY,
  slackBridge: SLACK_BRIDGE_FEATURE_FLAG_KEYS.master,
  feishuBridge: FEISHU_BRIDGE_FEATURE_FLAG_KEY, // The Feishu card in Settings › IM bridges.
  // "Waiting on you" on a task's Activity row (shared taskWaitingOnYou.ts): the
  // server marks the rows (`waiting`); the web reads the flag only to re-read a
  // listed task row when `task:updated` hands the task to the reader
  // (utils/taskWaiting.ts). Off: no row carries it, and nothing is re-read.
  taskWaitingOnYou: TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY,
  // Activity's "To answer" filter (#triage:#654; store/toAnswerStore.ts): the
  // cards waiting on the person. Off: no menu choice, a kept choice reads as
  // All, and nothing is fetched.
  toAnswerList: TO_ANSWER_LIST_FEATURE_FLAG_KEY,
  // The expanded composer's live Markdown editor: see COMPOSER_LIVE_MARKDOWN_FLAG_KEY.
  composerLiveMarkdown: COMPOSER_LIVE_MARKDOWN_FLAG_KEY,
  // Channels, DMs and threads in object windows of their own (#proj-workspace:#377).
  chatObjectWindow: CHAT_OBJECT_WINDOW_FLAG_KEY,
  // Composer voice dictation (#raft-feature-flag:#24, #wg-live:#47, #wg-live:#62): default off in prod, not seeded.
  voiceDictation: VOICE_DICTATION_FEATURE_FLAG_KEY,
  voiceDictationDictionary: VOICE_DICTATION_DICTIONARY_FLAG_KEY,
  voiceDictationReusablePermit: VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY,
  // Internal-only voice dictation bad-case sample opt-in (#wg-call:#6): server-scoped, default off.
  voiceFeedbackSample: VOICE_FEEDBACK_SAMPLE_FLAG_KEY,
  workspaceArtifacts: WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY,
  // The workspace tabs shell: see WORKSPACE_TABS_FLAG_KEY.
  workspaceTabs: WORKSPACE_TABS_FLAG_KEY,
  // Worker v1 (docs/contracts/worker-snapshot.md): the agent page's Activity
  // tab titles its sub-agents view "Workers" and lists the agent's Workers
  // first, with Stop. Off: the view exactly as before, and the Workers routes
  // answer 404.
  workerV1: WORKER_V1_FEATURE_FLAG_KEY,
  failedTurnNotice: FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, // Failed Turn Notice & Retry (#proj-runtime:#139); off: no reads, no UI.
  quotaResetAutoResume: QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY, // Quota Reset Auto-Resume (#proj-runtime:#151); off: existing local expiry and reset copy.
  bottegaScreen: AGENT_RUNTIME_OAR_BOTTEGA_FEATURE_FLAG_KEY, // A Bottega agent's Screen tab (docs/contracts/agent-screen.md); off: no tab, the route 404s.
} as const;

export const REGISTERED_SERVER_FEATURE_FLAG_KEYS = Object.freeze(
  Object.values(SERVER_FEATURE_FLAG_REGISTRY).sort(),
);

export type RegisteredServerFeatureFlagKey =
  (typeof REGISTERED_SERVER_FEATURE_FLAG_KEYS)[number];

export type ServerFeatureFlagResolution = "loading" | "resolved" | "undetermined";
export type ServerFeatureFlagState =
  | "loading"
  | "enabled"
  | "disabled"
  | "undetermined";

type FeatureFlagEvaluateResponse = {
  evaluations: Array<{ key: string; enabled: boolean; variant?: string }>;
};

export type ServerFeatureFlagSnapshot = Readonly<{
  serverId: string | null;
  resolved: boolean;
  resolution: ServerFeatureFlagResolution;
  values: Readonly<Record<string, boolean>>;
  /** The variant of each flag on that has one (the rule's that turned it on, else the flag's default), trimmed. */
  variants: Readonly<Record<string, string>>;
}>;

const NO_VARIANTS: Readonly<Record<string, string>> = Object.freeze({});

const noServerSnapshot: ServerFeatureFlagSnapshot = Object.freeze({
  serverId: null,
  resolved: false,
  resolution: "loading",
  values: Object.freeze({}),
  variants: NO_VARIANTS,
});

/**
 * How old a server's last evaluation may get before focus/return re-reads it.
 * Live updates arrive via `server:features-changed` and socket reconnects, so
 * focus re-reads are a 30-minute safety net rather than a 5-minute poll.
 */
export const SERVER_FEATURE_FLAG_STALE_MS = 30 * 60_000;

const snapshots = new Map<string, ServerFeatureFlagSnapshot>();
const pending = new Map<string, Promise<ServerFeatureFlagSnapshot>>();
const serverGenerations = new Map<string, number>();
const labDerivedValues = new Map<string, Readonly<Record<string, boolean>>>();
/** When each server's last evaluation answered or finally failed (ms). */
const evaluatedAt = new Map<string, number>();
/** Per server: keys the re-read on return turned off; consumers that showed them on keep them. */
const heldOnKeys = new Map<string, ReadonlySet<string>>();
/** Per server: the variant each held key had while on, which its consumers keep reading with it. */
const heldVariants = new Map<string, Readonly<Record<string, string>>>();
const listeners = new Set<() => void>();
let generation = 0;
let retryBackoffMs = 250;

function disabledValues(): Readonly<Record<string, boolean>> {
  return Object.freeze(Object.fromEntries(
    REGISTERED_SERVER_FEATURE_FLAG_KEYS.map((key) => [key, false]),
  ));
}

function unresolvedSnapshot(serverId: string): ServerFeatureFlagSnapshot {
  const existing = snapshots.get(serverId);
  if (existing) return existing;
  const created = Object.freeze({
    serverId,
    resolved: false,
    resolution: "loading",
    values: disabledValues(),
    variants: NO_VARIANTS,
  });
  snapshots.set(serverId, created);
  return created;
}

function publish(snapshot: ServerFeatureFlagSnapshot): void {
  if (!snapshot.serverId) return;
  heldOnKeys.delete(snapshot.serverId);
  heldVariants.delete(snapshot.serverId);
  snapshots.set(snapshot.serverId, applyLabDerivedValues(snapshot));
  for (const listener of listeners) listener();
}

/**
 * The re-read on return: off -> on applies; on -> off is held for consumers
 * that already showed the flag on (header). An unchanged answer publishes
 * nothing, so every flag consumer (each message row) does not re-render.
 */
function publishReRead(snapshot: ServerFeatureFlagSnapshot): void {
  if (!snapshot.serverId) return;
  const previous = snapshots.get(snapshot.serverId);
  const next = applyLabDerivedValues(snapshot);
  const held = new Set(heldOnKeys.get(snapshot.serverId));
  const variants: Record<string, string> = { ...heldVariants.get(snapshot.serverId) };
  let changed = previous?.resolution !== next.resolution;
  for (const key of REGISTERED_SERVER_FEATURE_FLAG_KEYS) {
    const on = next.values[key] === true;
    // A flag that stays on with another variant is a change too (it applies at once, as off -> on does).
    if (on && previous?.values[key] === true && previous.variants[key] !== next.variants[key]) changed = true;
    if ((previous?.values[key] === true) === on) continue;
    changed = true;
    if (on) {
      held.delete(key);
      delete variants[key];
    } else {
      held.add(key);
      const variant = previous?.variants[key];
      if (variant) variants[key] = variant;
    }
  }
  if (!changed) return;
  if (held.size > 0) heldOnKeys.set(snapshot.serverId, held);
  else heldOnKeys.delete(snapshot.serverId);
  if (Object.keys(variants).length > 0) heldVariants.set(snapshot.serverId, Object.freeze(variants));
  else heldVariants.delete(snapshot.serverId);
  snapshots.set(snapshot.serverId, next);
  for (const listener of listeners) listener();
}

function applyLabDerivedValues(snapshot: ServerFeatureFlagSnapshot): ServerFeatureFlagSnapshot {
  if (!snapshot.serverId) return snapshot;
  const derived = labDerivedValues.get(snapshot.serverId);
  if (!derived) return snapshot;
  return Object.freeze({
    serverId: snapshot.serverId,
    resolved: snapshot.resolved,
    resolution: snapshot.resolution,
    values: Object.freeze({
      ...snapshot.values,
      ...derived,
    }),
    variants: snapshot.variants,
  });
}

function getServerGeneration(serverId: string): number {
  return serverGenerations.get(serverId) ?? 0;
}

function isJoinedServer(serverId: string): boolean {
  const { current, servers } = useServerStore.getState();
  return current?.id === serverId || servers.some((server) => server.id === serverId);
}

function bumpServerGeneration(serverId: string): number {
  const next = getServerGeneration(serverId) + 1;
  serverGenerations.set(serverId, next);
  return next;
}

function waitForRetryBackoff(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setClockTimeout(resolve, ms);
  });
}

async function evaluateRegisteredServerFeatureFlags(
  serverId: string,
): Promise<ServerFeatureFlagSnapshot> {
  const response = await api.post<FeatureFlagEvaluateResponse>("/feature-flags/evaluate", {
    serverId,
    platform: "web",
    keys: REGISTERED_SERVER_FEATURE_FLAG_KEYS,
  });
  const values = Object.fromEntries(
    REGISTERED_SERVER_FEATURE_FLAG_KEYS.map((key) => [key, false]),
  );
  const variants: Record<string, string> = {};
  for (const evaluation of response.data.evaluations) {
    if (Object.hasOwn(values, evaluation.key)) {
      values[evaluation.key] = evaluation.enabled === true;
      const variant = typeof evaluation.variant === "string" ? evaluation.variant.trim() : "";
      if (evaluation.enabled === true && variant) variants[evaluation.key] = variant;
    }
  }
  return Object.freeze({
    serverId,
    resolved: true,
    resolution: "resolved",
    values: Object.freeze(values),
    variants: Object.freeze(variants),
  });
}

function undeterminedSnapshot(serverId: string): ServerFeatureFlagSnapshot {
  return Object.freeze({
    serverId,
    resolved: true,
    resolution: "undetermined",
    values: disabledValues(),
    variants: NO_VARIANTS,
  });
}

export function subscribeServerFeatureFlags(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getServerFeatureFlagSnapshot(
  serverId: string | null | undefined,
): ServerFeatureFlagSnapshot {
  return serverId ? unresolvedSnapshot(serverId) : noServerSnapshot;
}

export function prefetchServerFeatureFlags(
  serverId: string | null | undefined,
): Promise<ServerFeatureFlagSnapshot> {
  return prefetchServerFeatureFlagsInternal(serverId, false);
}

function prefetchServerFeatureFlagsInternal(
  serverId: string | null | undefined,
  forceRefresh: boolean,
  reReadOnReturn = false,
): Promise<ServerFeatureFlagSnapshot> {
  if (!serverId) return Promise.resolve(noServerSnapshot);

  const cached = snapshots.get(serverId);
  if (!forceRefresh && cached?.resolved) {
    const at = evaluatedAt.get(serverId);
    if (
      at !== undefined
      && currentTimeMs() - at > SERVER_FEATURE_FLAG_STALE_MS
      && !pending.has(serverId)
      && isJoinedServer(serverId)
    ) {
      void prefetchServerFeatureFlagsInternal(serverId, true, true);
    }
    return Promise.resolve(cached);
  }

  const inFlight = pending.get(serverId);
  if (!forceRefresh && inFlight) return inFlight;

  const requestGeneration = generation;
  const requestServerGeneration = getServerGeneration(serverId);
  const requestRetryBackoffMs = retryBackoffMs;
  const isCurrent = () =>
    generation === requestGeneration && getServerGeneration(serverId) === requestServerGeneration;
  const request = evaluateRegisteredServerFeatureFlags(serverId).catch(async () => {
    await waitForRetryBackoff(requestRetryBackoffMs);
    if (!isCurrent()) return undeterminedSnapshot(serverId);
    return evaluateRegisteredServerFeatureFlags(serverId);
  }).catch(() => {
    const previous = snapshots.get(serverId);
    if (previous?.resolution === "resolved") {
      console.warn("[serverFeatureFlags] re-evaluation failed; keeping the previous values", {
        serverId,
      });
      return previous;
    }
    console.warn("[serverFeatureFlags] evaluation failed; keeping registered flags fail-closed", {
      serverId,
    });
    return undeterminedSnapshot(serverId);
  }).then((snapshot) => {
    if (isCurrent() && (!reReadOnReturn || isJoinedServer(serverId))) {
      evaluatedAt.set(serverId, currentTimeMs());
      if (snapshot !== snapshots.get(serverId)) {
        if (reReadOnReturn) publishReRead(snapshot);
        else publish(snapshot);
      }
    }
    return snapshot;
  }).finally(() => {
    if (pending.get(serverId) === request) pending.delete(serverId);
  });

  pending.set(serverId, request);
  return request;
}

export function refreshServerFeatureFlags(
  serverId: string | null | undefined,
): Promise<ServerFeatureFlagSnapshot> {
  if (!serverId) return Promise.resolve(noServerSnapshot);
  bumpServerGeneration(serverId);
  pending.delete(serverId);
  return prefetchServerFeatureFlagsInternal(serverId, true);
}

/** Re-evaluate only the active joined server when its last evaluation is stale (header). */
function reReadStaleServerFeatureFlags(): void {
  if (document.visibilityState !== "visible" || !isHostPageInForeground()) return;
  const activeServerId = useServerStore.getState().current?.id;
  if (!activeServerId) return;
  const at = evaluatedAt.get(activeServerId);
  if (at === undefined || currentTimeMs() - at <= SERVER_FEATURE_FLAG_STALE_MS) return;
  if (pending.has(activeServerId) || !isJoinedServer(activeServerId)) return;
  void prefetchServerFeatureFlagsInternal(activeServerId, true, true);
}

/**
 * The longest random wait before a re-read on change. A change to a kill
 * switch, a default or a plan/lab rule reaches every connection at nearly the
 * same moment; spreading the re-reads keeps the evaluator from taking them all
 * in one burst (Tenny's review of #11281). The wait is the point, so it is a
 * timer.
 */
export const SERVER_FEATURES_CHANGED_JITTER_MS = 10_000;
/** Per server: the re-read on change already waiting; more notices meanwhile join it. */
const changeReReadTimers = new Map<string, unknown>();

function reReadChangedServerFeatureFlags(serverId: string): void {
  changeReReadTimers.delete(serverId);
  // Never evaluated in this tab: the first ask reads the current flags anyway.
  if (!evaluatedAt.has(serverId) || !isJoinedServer(serverId)) return;
  // An answer still in flight may predate the change, but it may also be a
  // refresh someone asked for (Settings after a Labs change) that must land:
  // let it, then read again.
  const inFlight = pending.get(serverId);
  if (inFlight) {
    void inFlight.finally(() => reReadChangedServerFeatureFlags(serverId));
    return;
  }
  void prefetchServerFeatureFlagsInternal(serverId, true, true);
}

/** `server:features-changed` for one server: re-read it after the random wait. */
export function scheduleServerFeatureFlagsReReadOnChange(
  serverId: string,
  random: () => number = currentRandomUnit,
): void {
  if (changeReReadTimers.has(serverId) || !evaluatedAt.has(serverId) || !isJoinedServer(serverId)) return;
  const wait = Math.floor(random() * SERVER_FEATURES_CHANGED_JITTER_MS);
  changeReReadTimers.set(serverId, setClockTimeout(() => reReadChangedServerFeatureFlags(serverId), wait));
}

/** A socket reconnect: notices sent while it was down are lost, so re-read every evaluated server. */
export function scheduleAllServerFeatureFlagsReReadOnReconnect(random: () => number = currentRandomUnit): void {
  for (const serverId of evaluatedAt.keys()) scheduleServerFeatureFlagsReReadOnChange(serverId, random);
}

function clearChangeReReadTimers(): void {
  for (const timer of changeReReadTimers.values()) clearClockTimeout(timer);
  changeReReadTimers.clear();
}

/** Re-read stale server flags when the page comes back (App, once signed in). Returns its stop. */
export function startServerFeatureFlagRefreshOnFocus(): () => void {
  document.addEventListener("visibilitychange", reReadStaleServerFeatureFlags);
  window.addEventListener("focus", reReadStaleServerFeatureFlags);
  return () => {
    document.removeEventListener("visibilitychange", reReadStaleServerFeatureFlags);
    window.removeEventListener("focus", reReadStaleServerFeatureFlags);
  };
}

export function publishServerFeatureFlagValuesFromLabsReadback(
  readback: ServerLabSettingsReadback,
): void {
  const snapshot = getServerFeatureFlagSnapshot(readback.serverId);
  const values: Record<string, boolean> = { ...snapshot.values };
  const previous = labDerivedValues.get(readback.serverId);
  const derived: Record<string, boolean> = {};
  if (previous) {
    for (const key of Object.keys(previous)) {
      values[key] = false;
      derived[key] = false;
    }
  }
  for (const lab of readback.labs) {
    if (Object.hasOwn(values, lab.key)) {
      const enabled = isServerLabEffectivelyEnabled(readback.masterEnabled, lab);
      values[lab.key] = enabled;
      derived[lab.key] = enabled;
    }
  }
  const touched = Object.keys(derived).length > 0;
  if (touched) {
    labDerivedValues.set(readback.serverId, Object.freeze(derived));
  } else {
    labDerivedValues.delete(readback.serverId);
  }
  if (!touched && !previous) return;
  publish(Object.freeze({
    serverId: readback.serverId,
    resolved: snapshot.resolved,
    resolution: snapshot.resolution,
    values: Object.freeze(values),
    variants: snapshot.variants,
  }));
}

export function readServerFeatureFlagState(
  serverId: string | null | undefined,
  key: RegisteredServerFeatureFlagKey,
): ServerFeatureFlagState {
  const snapshot = getServerFeatureFlagSnapshot(serverId);
  const derived = serverId ? labDerivedValues.get(serverId) : undefined;
  if (derived && Object.hasOwn(derived, key)) {
    return derived[key] === true ? "enabled" : "disabled";
  }
  if (!snapshot.resolved) return "loading";
  if (snapshot.resolution === "undetermined") return "undetermined";
  return snapshot.values[key] === true ? "enabled" : "disabled";
}

export function readServerFeatureFlag(
  serverId: string | null | undefined,
  key: RegisteredServerFeatureFlagKey,
): boolean {
  const snapshot = getServerFeatureFlagSnapshot(serverId);
  return snapshot.values[key] === true;
}

export function useServerFeatureFlag(
  key: RegisteredServerFeatureFlagKey,
  options: { prefetch?: boolean; serverId?: string | null } = {},
): {
  resolved: boolean;
  enabled: boolean;
  state: ServerFeatureFlagState;
  /** The flag's variant (held on: the one it had while on); null where it has none. Read it only while `enabled`. */
  variant: string | null;
} {
  const currentServerId = useServerStore((state) => state.current?.id ?? null);
  // A page that acts on a Server other than the current one (an install
  // target picked on the page) reads that Server's flags.
  const serverId = options.serverId !== undefined ? options.serverId : currentServerId;
  const subscribe = useCallback((listener: () => void) => {
    const unsubscribe = subscribeServerFeatureFlags(listener);
    if (options.prefetch !== false) void prefetchServerFeatureFlags(serverId);
    return unsubscribe;
  }, [options.prefetch, serverId]);
  const snapshot = useSyncExternalStore(
    subscribe,
    () => getServerFeatureFlagSnapshot(serverId),
    () => noServerSnapshot,
  );
  // The server and key this consumer last rendered on: an on -> off from the
  // re-read on return stays on for it until it unmounts (header).
  const shownOn = useRef<string | null>(null);
  const consumer = serverId ? `${serverId}\n${key}` : null;
  const live = snapshot.values[key] === true;
  const held = !live && !!serverId && shownOn.current === consumer
    && heldOnKeys.get(serverId)?.has(key) === true;
  shownOn.current = live || held ? consumer : null;
  // Off and not held, `enabled` is false and this is not read; held, it is the variant the flag had while on.
  const variant = (live ? snapshot.variants[key] : serverId ? heldVariants.get(serverId)?.[key] : undefined) ?? null;

  return {
    resolved: snapshot.resolved,
    enabled: live || held,
    state: held ? "enabled" : readServerFeatureFlagState(serverId, key),
    variant,
  };
}

export function resetServerFeatureFlagsForSession(): void {
  generation += 1;
  clearChangeReReadTimers();
  pending.clear();
  snapshots.clear();
  serverGenerations.clear();
  labDerivedValues.clear();
  evaluatedAt.clear();
  heldOnKeys.clear();
  heldVariants.clear();
  for (const listener of listeners) listener();
}

export function resetServerFeatureFlagsForTests(): void {
  retryBackoffMs = 250;
  resetServerFeatureFlagsForSession();
}

/** Seed one resolved flag for component tests without going through HTTP. */
export function setServerFeatureFlagForTests(
  serverId: string,
  key: RegisteredServerFeatureFlagKey,
  enabled: boolean,
  variant?: string,
): void {
  const snapshot = getServerFeatureFlagSnapshot(serverId);
  const values = Object.freeze({ ...snapshot.values, [key]: enabled });
  const variants: Record<string, string> = { ...snapshot.variants };
  delete variants[key];
  if (enabled && variant) variants[key] = variant;
  publish(Object.freeze({
    serverId,
    resolved: true,
    resolution: "resolved",
    values,
    variants: Object.freeze(variants),
  }));
}

/** Marks a server's flags as already answered (none on), so no evaluate request is made. */
export function resolveServerFeatureFlagsForTests(serverId: string): void {
  publish(Object.freeze({
    serverId,
    resolved: true,
    resolution: "resolved",
    values: getServerFeatureFlagSnapshot(serverId).values,
    variants: getServerFeatureFlagSnapshot(serverId).variants,
  }));
}

export function setServerFeatureFlagRetryBackoffForTests(ms: number): void {
  retryBackoffMs = ms;
}
