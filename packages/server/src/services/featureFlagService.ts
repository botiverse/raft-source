import { createHash, randomUUID } from "node:crypto";
import { isInTransaction } from "../db/ambientTransaction";
import { asc, eq, inArray, isNull, ne, sql, and, or } from "drizzle-orm";
import { answerFlagFromDeployment, deploymentAnswerOf } from "./deploymentAnsweredFlags";
import { getDb, type DatabaseExecutor, type DatabaseTransaction } from "../db/index";
import {
  featureFlagConfigVersions,
  featureFlagAudienceMembers,
  featureFlagAudiences,
  featureFlagRules,
  featureFlags,
  labDefinitions,
  servers,
  serverLabAccess,
  serverLabEnrollments,
  serverMembers,
} from "../db/schema";
import { getServerBillingEntitlements, type ServerBillingEntitlement } from "./planService";
import {
  AGENT_FOCUS_FEATURE_FLAG_KEY as SHARED_AGENT_FOCUS_FEATURE_FLAG_KEY,
  APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY as SHARED_APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY,
  AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY as SHARED_AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY,
  APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY as SHARED_APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY,
  CLAUDE_LIMIT_RESET_FEATURE_FLAG_KEY as SHARED_CLAUDE_LIMIT_RESET_FEATURE_FLAG_KEY,
  WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY as SHARED_WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY,
  DATA_EXPORT_FEATURE_FLAG_KEY as SHARED_DATA_EXPORT_FEATURE_FLAG_KEY,
  MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY as SHARED_MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY,
  PUBLIC_SERVER_FEATURE_FLAG_KEY as SHARED_PUBLIC_SERVER_FEATURE_FLAG_KEY,
  PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY as SHARED_PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY,
  SERVER_LABS_UI_FEATURE_FLAG_KEY as SHARED_SERVER_LABS_UI_FEATURE_FLAG_KEY,
  MEMBER_SERVERS_LAB_FEATURE_FLAG_KEYS,
  TASK_V2_CONVERSATIONS_FEATURE_FLAG_KEY,
  clientRuleShapeError,
  currentDate,
  featureFlagDefaultPolicyFromEnv,
  findClientRuleBypassConflicts,
  type FeatureFlagDefaultPolicy,
  type FeatureFlagClientFacts,
  type FeatureFlagClientRuleBypassConflict,
  type FeatureFlagRuleForConflictCheck,
  type FeatureFlagRuleShapeInput,
} from "@botiverse/raft-shared";
import {
  FEATURE_FLAG_RULE_STAGE_ORDER,
  computeFeatureFlagBucket,
  evaluateFeatureFlagRow,
  evaluatePreAuthFeatureFlagRow,
  type FeatureFlagRuleRowInput,
} from "@botiverse/raft-shared/feature-flag-evaluation";

/**
 * Task v2 is the only task implementation; nothing on the Server reads
 * `task_v2_conversations_v0`. Older App builds and web tabs still evaluate it
 * by key to pick their task UI: answer it from the deployment, always on,
 * whatever its Feature Flag Admin row says (or whether it still exists).
 * Registered here so every process that evaluates flags answers it.
 */
answerFlagFromDeployment(TASK_V2_CONVERSATIONS_FEATURE_FLAG_KEY, () => true);

export const FEATURE_FLAG_CONFIG_SCOPE_GLOBAL = "global";
/** Task #4 (#proj-apps): see APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY in packages/shared. */
export const APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY = SHARED_APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY;
/** Claude limit resets on the Computer usage card: see CLAUDE_LIMIT_RESET_FEATURE_FLAG_KEY in packages/shared. */
export const CLAUDE_LIMIT_RESET_FEATURE_FLAG_KEY = SHARED_CLAUDE_LIMIT_RESET_FEATURE_FLAG_KEY;
/**
 * The server's switch for GET /api/sync/changes (#triage:458d78f1). The web
 * always pulls (from its first reconnect); the mobile flag
 * (mobile_sync_changes_v0) only stops a client at its next reconnect, and
 * older clients never read it. This is the one switch that stops the web. Server-scoped; absent =
 * served. The flag's kill_switch, or the flag turned off, answers 404 to every
 * client on that server, which then falls back to its full reloads. Read
 * through the per-process flag cache, so it adds no query per request.
 */
export const SYNC_CHANGES_API_FEATURE_FLAG_KEY = "sync_changes_api";
/**
 * #triage:#244 (sync inbox rows, PR1): GET /api/sync/changes also sends
 * `inbox_row` changes and `inboxReset` to a request naming the `inbox_row`
 * capability (services/syncInboxRows.ts). Server-scoped; absent = off. Off, or
 * no capability: the response is exactly as before. Read through the per-process
 * flag cache like SYNC_CHANGES_API_FEATURE_FLAG_KEY.
 */
export const SYNC_INBOX_ROWS_FEATURE_FLAG_KEY = "sync_inbox_rows_v0";
/**
 * Staging only, a testing aid for client teams (#proj-mobile:#163): on for a
 * server (a server rule naming it), its capable sync pulls hold every
 * inbox_row (retryAfterMs, then inboxReset held_too_long after
 * SYNC_INBOX_HOLD_MS), as while RisingWave lags. Read only where
 * DEPLOYMENT_ENV=staging: on any other deployment the flag is never read,
 * whatever its rules. Server-scoped; absent = off; a failed read is off. In
 * FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS, so staging's default-on does not turn it
 * on for every server.
 */
export const SYNC_INBOX_STAGING_HELD_FEATURE_FLAG_KEY = "sync_inbox_staging_held_v0";
/**
 * Closed-server purge (services/closedServerPurge.ts), randomization unit
 * `server`, evaluated per closed server by the hourly job. On with no variant
 * or variant `count`: the server is counted (nothing is deleted). Variant
 * `delete` from a server rule naming it (evaluation reason `server_rule`),
 * and only that: the server is purged for good
 * (services/closedServerPurgeDelete.ts); `delete` as the default variant or
 * from any other rule is counted, not purged. Missing, disabled, kill
 * switch, or any other variant: not touched.
 */
export const CLOSED_SERVER_PURGE_FEATURE_FLAG_KEY = "closed_server_purge";
/**
 * Full-session access token lifetime (#proj-desktop:#54, services/accessTokenTtlConfig.ts).
 * User-scoped, default OFF (`15m`), in FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS so
 * staging stays at `15m` too. Missing, disabled, kill-switch, unrecognized
 * variant, or read error all fail closed to `15m`. Enabled with no variant:
 * `24h`; an explicit variant (`15m`, `30m`, `1h`, `2h`, `4h`, `6h`, `12h`,
 * `24h`, or integer seconds within `[900, 86400]`) picks a bounded TTL without
 * a deploy. Never applies to `device` sessions (always `15m`).
 */
export const FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY = "full_session_access_token_ttl_v0";
export const ATTACHMENT_PREVIEW_UNIFIED_FEATURE_FLAG_KEY = "attachment_preview_unified_v0";
export const ONBOARDING_OWNER_WIZARD_FEATURE_FLAG_KEY = "onboarding_owner_wizard_v0";
/**
 * Data export (#triage:#512, services/dataExport/): see DATA_EXPORT_FEATURE_FLAG_KEY
 * in packages/shared. Evaluated with the requester and, for a server export,
 * the server; default OFF, not seeded, and a FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS
 * entry, so only allow rules turn it on. While off every data export route
 * answers 404 and a running export stops at its next batch (failed,
 * `export_disabled`). A failed read is off.
 */
export const DATA_EXPORT_FEATURE_FLAG_KEY = SHARED_DATA_EXPORT_FEATURE_FLAG_KEY;
/** Workspace Artifacts: see WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY in packages/shared. */
export const WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY = SHARED_WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY;
/** RFC 081 inbox items: see AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY in packages/shared. */
export const AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY = SHARED_AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY;
/** Focus: see AGENT_FOCUS_FEATURE_FLAG_KEY in packages/shared. */
export const AGENT_FOCUS_FEATURE_FLAG_KEY = SHARED_AGENT_FOCUS_FEATURE_FLAG_KEY;
/** App notification wake rules: see APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY in packages/shared. */
export const APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY = SHARED_APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY;
export const PUBLIC_SERVER_FEATURE_FLAG_KEY = SHARED_PUBLIC_SERVER_FEATURE_FLAG_KEY;
/** End-to-end mobile push delivery observability sampling: see PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY in packages/shared. */
export const PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY = SHARED_PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY;
export const SERVER_LABS_UI_FEATURE_FLAG_KEY = SHARED_SERVER_LABS_UI_FEATURE_FLAG_KEY;
/**
 * DM reply placement prompt (#triage:#540): on a server with task
 * conversations, agents are told that in a DM with one person they confirm
 * taking work, ask what they need and send the result on the DM's own
 * timeline, not in a thread or the task's conversation. Prompt text only.
 * Server-scoped, default OFF: evaluated at each agent start and sent to the
 * daemon as `AgentConfig.dmReplyPlacement`, and read by `GET /context` for an
 * external agent's guide; a missing flag or any evaluation failure leaves the
 * prompt unchanged.
 */
export const DM_REPLY_PLACEMENT_FEATURE_FLAG_KEY = "dm_reply_placement_prompt";

/**
 * Recent search's server timeline walk also walks the viewer's visible joint
 * conversations (message_server_timeline.conversation_id, 0764), whose
 * messages live in the joint storage server. Server-scoped (the searched
 * server), default off, seeded by 0764 with no rules; a failed read is off.
 * Turn on only after `db:backfill-message-server-timeline --conversation-id`
 * reported 0 missing / 0 divergent over the whole timeline AND
 * idx_message_server_timeline_conversation_created is valid; with the index
 * missing the joint lane is an unbudgeted scan. Rollout: staging, then
 * production backfill+verify, on for our own servers, default on, then the
 * flag and the off path are removed in the following release. The row's
 * description (0764) says the same for the flag admin.
 */
export const SEARCH_JOINT_CONVERSATION_WALK_FEATURE_FLAG_KEY = "search_joint_conversation_walk_v0";

/**
 * RFC 072 §7 passive AX ("peripheral vision": command-guidance holds and
 * context-scoped thread evidence). Server-scoped, default OFF: evaluated at
 * each agent start and sent to the daemon as `AgentConfig.passiveAx`; a
 * missing flag or any evaluation failure leaves it off. The daemon composes
 * it with its local `RAFT_PASSIVE_AX=0` kill switch and hands the result to
 * the CLI through the context-generation record (task #359).
 */
export const PASSIVE_AX_FEATURE_FLAG_KEY = "passive_ax";

/**
 * Codex Access choice (task #113, services/codexAccessGate.ts). Server-scoped
 * (the agent's server), default OFF, not seeded; a missing flag or a failed
 * read is off. Off: the Codex runtime form (create and edit, v2 and v3) has
 * no `codexAccess` field, and a save that sets or changes
 * runtimeConfig.codexAccess is refused (`codex_access_unavailable`); keeping
 * a stored choice or clearing it to All Access still saves. Starting and
 * moving an agent are not gated by it.
 */
export const CODEX_ACCESS_FEATURE_FLAG_KEY = "codex_access_v0";

/**
 * Channel-to-joint conversion's online move (step 3 of the online move
 * redesign). Server-scoped (the source channel's server), not seeded; its
 * stored default is on in production since 11-24 (FFA config 703, #wg-rbac:#100),
 * and staging's default-on turns it on too (no longer an exception). On: a
 * conversion start prepares the canonical channel, every thread and task
 * conversation and the task numbering in its own bounded
 * transaction and leaves the job in phase `online_move` with no fence, so
 * the channel keeps taking writes (new root messages are stored in the
 * canonical channel). Off, or a failed read: today's fenced conversion. Read
 * once per start, before the conversion lock.
 */
export const CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY = "channel_conversion_online_move_v1";

/**
 * An external invite's connection of a private channel rides the online move
 * (channel_conversion_online_move_v1) instead of the fenced conversion.
 * Server-scoped (the host server: the channel's), not seeded; stored default
 * on in production since 11-24 (FFA config 703), and on under staging's
 * default-on (no longer an exception). A connect moves online only with both
 * this and channel_conversion_online_move_v1 on for the host; either off, or a failed
 * read: today's fenced conversion. Read once per reservation, before its
 * transaction (isExternalConnectOnlineMoveEnabled). A retry of a restored
 * failed conversion is fenced whatever it says.
 */
export const EXTERNAL_CONNECT_ONLINE_MOVE_FEATURE_FLAG_KEY = "external_connect_online_move_v1";

/**
 * The online move's gated switch (#wg-rbac:#114 PR c): a short transaction
 * sets a writer gate, verify transactions recheck the move in chunks, and the
 * switch itself does a fixed amount of work whatever the thread count.
 * Server-scoped, not seeded; stored default on in production since 11-25
 * 05:29Z (every replica runs the gate), and on under staging's default-on (no
 * longer an exception). Off, or a failed read: today's switch, in one
 * transaction. Read once per switch attempt, before its transactions.
 */
export const CHANNEL_CONVERSION_ONLINE_GATED_SWITCH_FEATURE_FLAG_KEY = "channel_conversion_online_gated_switch_v1";

/**
 * Native compaction at a turn end past a size threshold (#proj-runtime:#54
 * phase 3). Server-scoped, default OFF: evaluated at each agent start and
 * sent as `AgentConfig.turnEndCompaction` (also answered by
 * `server:features`). With it on, a session whose last model request carried
 * more than 250k tokens, on a model with a window of at least 400k, compacts
 * with the runtime's own compaction at a turn end where nothing is running,
 * held or queued. Rolled out per server and checked against the bench chain
 * before it becomes the default. Sent only to a daemon that advertised
 * `turn-end-compaction:v2` (#proj-runtime:#67, agentOrchestrator
 * `gateMachineServerFeatures`): Computers from 1.0.69 obey the flag without
 * the compaction fixes that capability names, so they stay off.
 */
export const TURN_END_COMPACTION_FEATURE_FLAG_KEY = "turn_end_compaction";

/**
 * Ending a silent turn (task #triage:#496). Server-scoped, default OFF:
 * evaluated at each agent start and sent as `AgentConfig.silentTurnEnd` (also
 * answered by `server:features`). With it on, the OAR host ends a turn that
 * has produced no record for 60 minutes with no tool open, no sub-agent
 * running, nothing held and no delivery waiting, and shows why. Every
 * Computer records `daemon.runtime.stall.silent_turn_ended` either way
 * (`mode = would_end` with it off), so the count is known before it opens
 * to every server.
 */
export const SILENT_TURN_END_FEATURE_FLAG_KEY = "silent_turn_end";

/**
 * Activity Log entry for a wake recycle (task #triage:#657, RFC 070).
 * Server-scoped, default OFF: evaluated at each agent start and sent as
 * `AgentConfig.wakeRecycleActivityEntry` (also answered by
 * `server:features`). With it on, a start that retires the prior session at a
 * wake (cold: woken after idle; warm: stopped at a turn end for its size)
 * shows one system entry at the start of the turn the fresh session opens,
 * so a reader can tell which turns ran on a rebuilt context. Off, only the
 * `daemon.agent.wake_recycle` telemetry records it. Changes nothing the
 * agent sees.
 */
export const WAKE_RECYCLE_ACTIVITY_ENTRY_FEATURE_FLAG_KEY = "wake_recycle_activity_entry";

/**
 * Warm wake recycle (#proj-runtime:#54, RFC 070 §6.5). Server-scoped, default
 * OFF: evaluated at each agent start and sent as `AgentConfig.wakeRecycleWarm`
 * (also answered by `server:features`). With it on, a session whose last
 * model request carried more than 250k tokens, on a model with a window of
 * at least 400k, is stopped at a clean turn end (after two quiet minutes; at
 * once past 500k) and starts fresh with a briefing at its next wake, whatever
 * the gap. Independent of OAR summary wake recycle, the tier gate and
 * `turn_end_compaction`. The daemon's `RAFT_WAKE_RECYCLE=0` stays a local off
 * switch.
 */
export const WAKE_RECYCLE_WARM_FEATURE_FLAG_KEY = "wake_recycle_warm";

/**
 * Encryption at rest on writes to `agents.runtime_config` and `agents.env_vars`
 * (#proj-runtime:#79). Global default OFF (and in FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS):
 * decrypt-on-read ships first so rolling deploys and rollbacks stay safe while
 * older replicas cannot decrypt ciphertext. Once the build is stable past the
 * rollback window, operators flip `defaultEnabled: true` in FFA (audit-logged,
 * `randomizationUnit: "server"`) before running the backfill script.
 */
export const AGENT_SECRET_ENCRYPTION_WRITE_FEATURE_FLAG_KEY = "agent_secret_encryption_write_v1";

/**
 * Staged cross-replica Redis sealing for `agent:start` and `agent:config`
 * (#proj-runtime:#79). Global default OFF (and in FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS):
 *   - off / missing: receive-only (opens sealed frames if received, still accepts
 *     legacy unsealed frames, sends unsealed)
 *   - on (defaultVariant unset or "seal"): seals on send, accepts both on receive
 *   - on (defaultVariant = "strict"): seals on send AND refuses unsealed on receive
 * Flipped in FFA (`randomizationUnit: "server"`) without redeploying once all
 * replicas understand sealed frames.
 */
export const REPLICA_SEAL_AGENT_CONFIG_FEATURE_FLAG_KEY = "replica_seal_agent_config_v1";

/**
 * RFC 060 OAR host, one flag per runtime that also has a legacy driver
 * (grok, cursor, pi), so each runtime rolls out on its own. Codex
 * (#raft-architecture:#32), Antigravity (#oar-raft:#46), and OpenCode
 * (#oar-raft:#46) no longer have code-side flags: Codex runs on the OAR host
 * wherever the Computer advertises `runtime-host:oar:codex`, Antigravity
 * wherever it advertises `runtime-host:oar` (older Computers without
 * Antigravity OAR hand it back), and OpenCode wherever it advertises
 * `runtime-host:oar:opencode` (Windows and older CLIs stay on the legacy
 * driver). Server-scoped, default OFF: a missing flag or any evaluation failure
 * leaves it off. Evaluated at each agent start for the agent's runtime and sent
 * as `AgentConfig.runtimeHost = "oar"`, and only to a daemon that advertised
 * `runtime-host:oar` (an older Computer keeps its drivers); the daemon still
 * runs a start it cannot host on its drivers. A flag change takes effect at
 * the agent's next start, never on a running session.
 * `RAFT_AGENT_RUNTIME_OAR_DISABLED` turns every runtime off on this server.
 */
export const AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS = {
  grok: "agent_runtime_oar_grok",
  // #oar-raft:#10: Cursor through the Cursor SDK, only from a Computer that
  // advertises `runtime-host:oar:cursor` (Linux, non-SEA, SDK present). Keep
  // it off until OAR runs Cursor in a per-session child process that takes
  // the launch environment (daemon/src/agentHost/README.md, "Cursor").
  cursor: "agent_runtime_oar_cursor",
  // #oar-raft:#48, #oar-raft:#64: Pi via OAR subprocess RPC (`projectTrusted: false`),
  // from a Computer that advertises `runtime-host:oar:pi` (Linux/macOS/Windows, non-SEA, non-Electron).
  pi: "agent_runtime_oar_pi",
  // #oar-raft:#48, #oar-raft:#64: Claude Code via OAR generic launch path (OAR 0.123+),
  // from a Computer that advertises `runtime-host:oar:claude` (Linux/macOS/Windows).
  // Default off; prod rollout requires explicit approval.
  claude: "agent_runtime_oar_claude",
  // #oar-raft:#66: Kimi Code (`kimi-sdk`) via OAR KAP adapter (OAR 0.130.0+)
  // backed by the pinned native standalone `kimi` binary (#oar-raft:#65), from
  // a Computer that advertises `runtime-host:oar:kimi`. Default off; rolls out
  // internal servers -> 10% -> wider via user feedback loop.
  "kimi-sdk": "agent_runtime_oar_kimi",
  // No flag for the runtimes that run only on the OAR host (Qwen Code,
  // Qoder, DeepSeek Harness): whether one can be used is what the agent's Computer reports, not
  // a server switch (xxchan, #proj-runtime:a5762001).
} as const;
/**
 * #oar-raft:#64: Windows-only server-scoped OAR rollout flag for OpenCode.
 * Linux/macOS OpenCode already runs on OAR unconditionally via
 * `runtime-host:oar:opencode` (#oar-raft:#46); Windows Computers advertise
 * `runtime-host:oar:opencode:win32` instead so Windows rolls out at 10% first.
 */
export const OPENCODE_WINDOWS_OAR_FEATURE_FLAG_KEY = "agent_runtime_oar_opencode_windows" as const;
/**
 * #proj-raft-computer:#152: Windows-only server-scoped OAR rollout flag for
 * Grok Build. Default off (covered by `agent_runtime_oar_*` in
 * `FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS`); read on every agent start so turning
 * it off routes the next start back to the legacy Grok driver. Linux/macOS keep
 * `runtime-host:oar:grok` behind `agent_runtime_oar_grok`.
 */
export const GROK_WINDOWS_OAR_FEATURE_FLAG_KEY = "agent_runtime_oar_grok_windows" as const;
export type AgentRuntimeOarFeatureFlagKey =
  | (typeof AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS)[keyof typeof AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS]
  | typeof OPENCODE_WINDOWS_OAR_FEATURE_FLAG_KEY
  | typeof GROK_WINDOWS_OAR_FEATURE_FLAG_KEY;
export const AGENT_RUNTIME_OAR_DISABLED_ENV = "RAFT_AGENT_RUNTIME_OAR_DISABLED";

/** The OAR host flag for a runtime, or null for a runtime the OAR host does not run. */
export function agentRuntimeOarFeatureFlagKey(runtime: string | null | undefined): AgentRuntimeOarFeatureFlagKey | null {
  return Object.prototype.hasOwnProperty.call(AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS, runtime ?? "")
    ? AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS[runtime as keyof typeof AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS]
    : null;
}

/** The server-wide kill switch: any value but empty, 0, false or off. */
export function agentRuntimeOarDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[AGENT_RUNTIME_OAR_DISABLED_ENV]?.trim().toLowerCase();
  return raw !== undefined && raw !== "" && raw !== "0" && raw !== "false" && raw !== "off";
}

/**
 * Task #255: staging default-on. Only where `DEPLOYMENT_ENV` is exactly
 * "staging": `FEATURE_FLAGS_DEFAULT_ON` ("true"/"1") turns
 * the final `default_enabled` fallback ON, and a key with no row ON, unless
 * the key is in FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS
 * (packages/shared/src/featureFlagDefaultPolicy.ts). Kill switch,
 * enabled=false and every matching rule still win. The pre-auth evaluator
 * flips only the default of marked rows: a missing row cannot be marked
 * pre_auth_evaluable, so it stays off there.
 * Read per evaluation batch so tests can inject an env.
 */
export function featureFlagDefaultPolicy(env: NodeJS.ProcessEnv = process.env): FeatureFlagDefaultPolicy {
  const policy = featureFlagDefaultPolicyFromEnv(env);
  // Staging only: anywhere else (production, unset) the variable changes nothing, so one var set in the wrong
  // config can't turn every flag on.
  return env.DEPLOYMENT_ENV === "staging" ? policy : { ...policy, defaultOn: false };
}

/** The startup line (server.ts) when default-on is active, so it shows in staging's logs; null when it is off. */
export function featureFlagDefaultPolicyStartupLine(env: NodeJS.ProcessEnv = process.env): string | null {
  const policy = featureFlagDefaultPolicy(env);
  if (!policy.defaultOn) return null;
  return "[Slock] Feature flags default ON (staging, task #255)";
}

/**
 * RFC 075 v4 personal assistant. Server-scoped, default OFF: a missing flag or
 * any evaluation failure hides "my assistant", refuses creating one, and keeps
 * every assistant-only read refused. (Replaces RFC 074's never-configured
 * `identity_borrowing`.)
 */
export const PERSONAL_ASSISTANT_FEATURE_FLAG_KEY = "personal_assistant";

/**
 * The personal assistant's WeChat bridge (design "微信接入 Ottie" v8,
 * services/wechatBridgeService.ts). User-scoped (evaluated with the person and
 * the server), default OFF, effective only while `personal_assistant` is also
 * on for the server and WECHAT_BRIDGE_CREDENTIAL_ENCRYPTION_KEY is set. Not
 * seeded. While off, /api/servers/:id/assistant/wechat answers
 * `available: false` and refuses a new binding (404). A missing flag or any
 * evaluation failure reads as off.
 */
export const ASSISTANT_WECHAT_FEATURE_FLAG_KEY = "assistant_wechat_v0";

/**
 * Reminder app gray rollout. Server-scoped, default OFF. When on, the legacy
 * `raft reminder schedule|update|snooze` writes are refused with
 * `reminders_moved_to_app` (list, log and cancel stay; queued legacy reminders
 * still fire), and agent start sends `AgentConfig.reminderApp` so a current
 * Computer replaces the prompt's Reminders section. A missing flag or any
 * evaluation failure leaves everything as it was.
 */
export const REMINDER_APP_FEATURE_FLAG_KEY = "reminder_app";

/**
 * Vault app gray rollout. Server-scoped, default OFF. When on, agent start
 * sends `AgentConfig.vaultApp` so a current Computer adds the Vault line to
 * the credential section. A missing flag or any evaluation failure leaves it
 * off.
 */
export const VAULT_APP_FEATURE_FLAG_KEY = "vault_app";

/**
 * Hosted Cindy (step 4, #raft-antiproton:8008c6f0). Server-scoped, default
 * OFF, effective only while `antiproton_hosted_runtime` is also on: the
 * onboarding agent may be a hosted (Antiproton) agent and is briefed once its
 * workspace import lands, with no computer involved.
 */
export const ANTIPROTON_CINDY_FEATURE_FLAG_KEY = "antiproton_cindy";

/**
 * Hosted-agent model choice (tygg, #raft-antiproton:c4acc0a7). Server-scoped,
 * default OFF. While off, Raft decides the model: every hosted agent starts on
 * DeepSeek Flash, the web shows no model picker, and a request naming another
 * model is refused. Allowed servers pick from the provider's list as before.
 * A missing flag or any evaluation failure reads as off.
 */
export const ANTIPROTON_MODEL_PICKER_FEATURE_FLAG_KEY = "antiproton_model_picker";

/**
 * #wg-rbac:#27 runner credential reconcile on reconnect: a daemon's first
 * `ready` (runner-credential-reconcile:v1) revokes its Machine's runner
 * credentials it does not hold (revokeRunnerCredentialsNotHeld). Server-scoped
 * (the Machine's server), default OFF: the kill switch for a path that
 * revokes credentials on every reconnect. Missing or failing reads as off.
 * While off, a claiming first `ready` only counts what it would revoke
 * (countRunnerCredentialsNotHeld) and logs the counts per Machine.
 */
export const RUNNER_CREDENTIAL_RECONCILE_FEATURE_FLAG_KEY = "runner_credential_reconcile";

/**
 * #proj-runtime:#62 repeated-wake guard (agentRepeatedWakeGuard.ts): with it
 * on, an agent woken REPEATED_WAKE_THRESHOLD turns in a row by the same
 * message with no progress has its process stopped (the agent stays on), that
 * message is left out of its next starts' catch-up until a person starts it,
 * and its owner is told once. Server-scoped, default OFF: off (or failing to
 * read) only records `server.agent.repeated_wake` with `enforced: false`.
 */
export const AGENT_REPEATED_WAKE_GUARD_FEATURE_FLAG_KEY = "agent_repeated_wake_guard";

/**
 * Account-mode Login with Raft (RFC 079 phase 3a, decision Q12): the global
 * master kill switch once an App has switched (an App never leaves account
 * mode, D16); single-App suspension lives on `oauth_clients.account_login_suspended_at`
 * (RFC 079 §8.4) and both converge in `evaluateAccountLoginGate`. An account-mode
 * token has no Server, so the flag is evaluated with the token's person only
 * (randomization unit `user`), never a Server: on for everyone through its
 * default, for testers through user rules, off for everyone through its kill
 * switch. Default OFF, not seeded: a missing flag or any evaluation failure
 * reads as off. While off for a person, every account-mode token of theirs is
 * invalid (each identity endpoint answers the 401 of an unknown token;
 * services/oauthAccountLogin.ts), and account-mode logins are refused (phase 3a
 * PR 3). Server-mode logins and tokens never read it.
 */
export const OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY = "oauth_account_login";

/**
 * SSO v1 (rfcs/083-server-sso.md §8). Server-randomized, default OFF, not
 * seeded: a missing flag or any evaluation failure reads as off. While off
 * for a Server, its /api/servers/:id/sso routes answer 404 and no SSO
 * connection of it signs anyone in. The v2 offboarding needs account
 * deletion, which is always on (`account_deletion_v0` retired, #raft-architecture:#32).
 */
export const SERVER_SSO_FEATURE_FLAG_KEY = "server_sso_v1";

/**
 * MCP App accounts (rfcs/087-mcp-app-accounts.md §10): members' own (personal) Connections.
 * Server-randomized, default OFF, not seeded: a missing flag or any evaluation failure reads as off
 * (services/managedMcpPersonalAccounts.ts). While off for a Server, writing an App's
 * `members_can_connect`, starting or completing a personal sign-in and writing personal grants
 * through the agents API are refused; reads, revoking (DELETE) and the audit events are not
 * flagged, and with no personal Connections admission is unchanged.
 */
export const MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY = SHARED_MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY;

/**
 * "Require SSO" reviewed by the platform (RFC 083 §6.2): requiring SSO manages
 * the whole account of everyone on the Server's verified domains, so it is
 * open only to an organization a human at Raft has checked owns those people
 * (Warden, #proj-sso:44d9831f). Server-randomized, default OFF, not seeded:
 * reviewing a Server is a server allow rule. While off for a Server, its owner
 * cannot turn `required` on, and a `required` already on manages no one; SSO
 * sign-in, domains and auto-join are untouched. An unreadable flag keeps an
 * existing requirement enforced, as `server_sso_v1` does. The review covers
 * the domains the Server has then; one it verifies later is re-checked by hand.
 */
export const SERVER_SSO_REQUIRED_FEATURE_FLAG_KEY = "server_sso_required_v1";

/**
 * Reconciler step 13 (F9): after a daemon `ready`, the server wakes the agents
 * on that Computer whose wake a restart lost (AgentOrchestrator
 * `startReadyOwedWakePass`). Server-scoped (the Computer's server, create it
 * with randomization unit `server`), DEFAULT ON and not seeded: no flag row
 * reads as on, as `attachment_preview_unified_v0` does, because it is a kill
 * switch over behaviour that ships on. A row that evaluates off (disabled,
 * kill switch, a server rule) turns the wake off on the next `ready` without a
 * deploy; every `ready` reads it. Any evaluation failure reads as off, so a
 * broken flag store never adds wakes.
 */
export const READY_WAKE_LOST_DELIVERIES_FEATURE_FLAG_KEY = "ready_wake_lost_deliveries";
/** RaftBench overview enrollment switch (server-scoped, default off; paired with web RAFTBENCH_OVERVIEW_FLAG_KEY). */
export const RAFTBENCH_OVERVIEW_FEATURE_FLAG_KEY = "raftbench_overview_v0";
/** RaftBench first-pass triage runner switch (raftbench/triageRunner.ts). */
export const RAFTBENCH_TRIAGE_FEATURE_FLAG_KEY = "raftbench_triage_v0";
/** Host-scoped computed joint-channel source-exit mode (services/jointHumanMembershipAccess.ts). */
export const JOINT_SOURCE_EXIT_FEATURE_FLAG_KEY = "joint_source_exit_v1";
/**
 * App step-up with a legacy passkey on the web (services/appStepUpService.ts,
 * docs/contracts/app-web-step-up.md). By person (randomization unit `user`),
 * default OFF, not seeded: a missing flag or any evaluation failure reads as
 * off. While off for a person, POST /api/auth/app-login/step-up/start answers
 * 404 `not_enabled` (the app falls back to "Open on the web") and every other
 * step-up route answers as for an unknown request or code.
 */
export const APP_WEB_STEP_UP_FEATURE_FLAG_KEY = "app_web_step_up_v1";
/** Global platform gate requiring legacy 1.14.x mobile OAuth clients to upgrade (services/legacyMobileOAuthUpgrade.ts). */
export const LEGACY_MOBILE_OAUTH_UPGRADE_REQUIRED_FEATURE_FLAG_KEY = "legacy_mobile_oauth_upgrade_required_v0";

const FEATURE_FLAG_LOCK_NAMESPACE = 0x46464c47; // "FFLG"
const FEATURE_FLAG_CONFIG_VERSION_LOCK_NAMESPACE = 0x46464356; // "FFCV"
const FEATURE_FLAG_CONFIG_VERSION_LOCK_KEY = 0;
const RULE_STAGE_ORDER = FEATURE_FLAG_RULE_STAGE_ORDER;
const LAB_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const AUDIENCE_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/;

export class FeatureFlagRuleValidationError extends Error {
  override readonly name = "FeatureFlagRuleValidationError";
}

export class FeatureFlagConfigVersionConflictError extends Error {
  override readonly name = "FeatureFlagConfigVersionConflictError";

  constructor(readonly currentVersion: number) {
    super("Feature flag config version changed.");
  }
}

export class FeatureFlagServerRuleAlreadyExistsError extends Error {
  override readonly name = "FeatureFlagServerRuleAlreadyExistsError";
}

export class FeatureFlagPlatformRuleAlreadyExistsError extends Error {
  override readonly name = "FeatureFlagPlatformRuleAlreadyExistsError";
}

export type FeatureFlagRandomizationUnit = "user" | "server";
export type FeatureFlagPlatform = "web" | "mobile";
// `client` stage definitions are shared with the Feature Flag Admin (task #1144).
export {
  FEATURE_FLAG_CLIENT_BUILD_TYPES,
  FEATURE_FLAG_CLIENT_OS_VALUES,
  clientRuleConstraintsSatisfied,
  findClientRuleBypassConflicts,
  parseFeatureFlagClientFacts,
  type FeatureFlagClientBuildType,
  type FeatureFlagClientFacts,
  type FeatureFlagClientOs,
} from "@botiverse/raft-shared";
export type FeatureFlagRuleStage = (typeof RULE_STAGE_ORDER)[number];
export type FeatureFlagRuleDecision = "allow" | "deny";
export type FeatureFlagOperatorActor = {
  type: "human" | "agent";
  id: string;
};

export type FeatureFlagReason =
  | "missing_flag"
  | "kill_switch"
  | "flag_disabled"
  | "missing_user_unit"
  | "missing_server_unit"
  | "user_rule"
  | "platform_rule"
  | "client_rule"
  | "server_rule"
  | "audience_rule"
  | "lab_rule"
  | "plan_rule"
  | "percentage_rule"
  | "default";

export interface FeatureFlagEvaluation {
  key: string;
  enabled: boolean;
  reason: FeatureFlagReason;
  variant?: string;
}

export interface EvaluateFeatureFlagInput {
  key: string;
  userId?: string | null;
  serverId?: string | null;
  platform?: FeatureFlagPlatform | null;
  client?: FeatureFlagClientFacts | null;
}

type FeatureFlagRow = typeof featureFlags.$inferSelect;
type FeatureFlagRuleRow = typeof featureFlagRules.$inferSelect;
type EffectiveLabKeysByServer = ReadonlyMap<string, ReadonlySet<string>>;

type FeatureFlagEvaluationPreload = {
  matchingAudienceKeysByIdentity: ReadonlyMap<string, ReadonlySet<string>>;
  effectiveLabKeysByServer: EffectiveLabKeysByServer;
  /** MEMBER_SERVERS_LAB_FEATURE_FLAG_KEYS: lab keys on in any server each user is a full member of. */
  memberServersLabKeysByUser: ReadonlyMap<string, ReadonlySet<string>>;
  billingEntitlementByServer: ReadonlyMap<string, ServerBillingEntitlement>;
  now: Date;
};

function featureFlagLockKey(flagKey: string): number {
  const digest = createHash("sha256").update(flagKey).digest();
  return digest.readInt32BE(0);
}

/**
 * Global serialization point for authoritative rollout writers. Callers that
 * also need a per-flag lock must acquire this lock first on every code path.
 */
export async function acquireFeatureFlagConfigVersionLock(tx: DatabaseTransaction): Promise<void> {
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(
      ${FEATURE_FLAG_CONFIG_VERSION_LOCK_NAMESPACE},
      ${FEATURE_FLAG_CONFIG_VERSION_LOCK_KEY}
    )
  `);
}

/** Shared per-flag lock used by both legacy mutations and the rollout writer. */
export async function acquireFeatureFlagLock(tx: DatabaseTransaction, flagKey: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${FEATURE_FLAG_LOCK_NAMESPACE}, ${featureFlagLockKey(flagKey)})`);
}

/** Pin an authority-affecting flag while a transaction writes its data. Shared
 * readers coexist; rollout mutations use the exclusive counterpart above. */
export async function acquireFeatureFlagReadLock(tx: DatabaseExecutor, flagKey: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${FEATURE_FLAG_LOCK_NAMESPACE}, ${featureFlagLockKey(flagKey)})`);
}

export async function withFeatureFlagLock<T>(
  flagKey: string,
  fn: (tx: DatabaseTransaction) => Promise<T>,
): Promise<T> {
  const db = getDb();
  return db.transaction(async (tx) => {
    await acquireFeatureFlagLock(tx, flagKey);
    return fn(tx);
  });
}

export async function getFeatureFlagConfigVersion(executor: DatabaseExecutor = getDb()): Promise<number> {
  const [row] = await executor
    .select({ version: featureFlagConfigVersions.version })
    .from(featureFlagConfigVersions)
    .where(eq(featureFlagConfigVersions.scope, FEATURE_FLAG_CONFIG_SCOPE_GLOBAL));
  return row?.version ?? 0;
}

export async function bumpFeatureFlagConfigVersion(
  input: {
    updatedBy?: string | null;
    lastAuditEventId?: string | null;
  } = {},
  executor: DatabaseExecutor = getDb(),
): Promise<number> {
  const now = new Date();
  const [row] = await executor
    .insert(featureFlagConfigVersions)
    .values({
      scope: FEATURE_FLAG_CONFIG_SCOPE_GLOBAL,
      version: 1,
      updatedAt: now,
      updatedBy: input.updatedBy ?? null,
      lastAuditEventId: input.lastAuditEventId ?? null,
    })
    .onConflictDoUpdate({
      target: featureFlagConfigVersions.scope,
      set: {
        version: sql`${featureFlagConfigVersions.version} + 1`,
        updatedAt: now,
        updatedBy: input.updatedBy ?? null,
        lastAuditEventId: input.lastAuditEventId ?? null,
      },
    })
    .returning({ version: featureFlagConfigVersions.version });
  return row.version;
}

export { computeFeatureFlagBucket };

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/** App-level mirror of the `client` CHECK constraints (shared with the Feature Flag Admin). */
export function assertClientRuleShape(input: FeatureFlagRuleShapeInput): void {
  const error = clientRuleShapeError(input);
  if (error) throw new FeatureFlagRuleValidationError(error);
}

/**
 * Rejects a write that INTRODUCES a client-rule bypass (see findClientRuleBypassConflicts): a later stage
 * or the default that could grant the flag to a client failing a client allow rule. Conflicts that already
 * existed before the write do not block it, so narrowing and cleanup stay possible (same contract as the
 * Feature Flag Admin and the rollout guardrail). Checked in both directions.
 */
async function assertNoNewClientRuleBypass(
  tx: DatabaseTransaction,
  flagKey: string,
  before: FeatureFlagRuleForConflictCheck[],
  after: FeatureFlagRuleForConflictCheck[],
  defaultEnabledAfter?: boolean,
): Promise<void> {
  const [flag] = await tx.select({ defaultEnabled: featureFlags.defaultEnabled }).from(featureFlags).where(eq(featureFlags.key, flagKey));
  const defaultEnabledBefore = flag?.defaultEnabled ?? false;
  const conflictKey = (conflict: FeatureFlagClientRuleBypassConflict) =>
    `${conflict.kind}|${conflict.clientRuleId}|${conflict.bypassRuleId ?? ""}|${conflict.serverId ?? ""}`;
  const existing = new Set(
    findClientRuleBypassConflicts({ rules: before, defaultEnabled: defaultEnabledBefore }).map(conflictKey),
  );
  const conflict = findClientRuleBypassConflicts({
    rules: after,
    defaultEnabled: defaultEnabledAfter ?? defaultEnabledBefore,
  }).find((candidate) => !existing.has(conflictKey(candidate)));
  if (!conflict) return;
  const bypass = conflict.kind === "default_enabled"
    ? "the flag's defaultEnabled"
    : `${conflict.kind.replace("_", " ")} rule ${conflict.bypassRuleId}${conflict.serverId ? ` (server ${conflict.serverId})` : ""}`;
  throw new FeatureFlagRuleValidationError(
    `Client allow rule ${conflict.clientRuleId} would be bypassed by ${bypass}: a client that fails the client `
      + "rule would fall through and still get the flag.",
  );
}

function conflictCheckRows(rows: FeatureFlagRuleRow[]): FeatureFlagRuleForConflictCheck[] {
  return rows.map((row) => ({
    id: row.id,
    stage: row.stage,
    decision: row.decision,
    values: asStringArray(row.values),
    percentageBasisPoints: row.percentageBasisPoints,
  }));
}

function assertLabRuleShape(input: {
  flagKey: string;
  stage: FeatureFlagRuleStage;
  values: string[];
  percentageBasisPoints: number | null;
  variant: string | null;
}): void {
  if (input.stage !== "lab") return;
  if (input.flagKey === SERVER_LABS_UI_FEATURE_FLAG_KEY) {
    throw new FeatureFlagRuleValidationError(
      "server_labs_ui_v0 cannot use Lab feature-flag rules because it gates the Labs UI itself.",
    );
  }
  if (
    input.values.length === 0
    || input.values.some((labKey) => !LAB_KEY_RE.test(labKey))
    || new Set(input.values).size !== input.values.length
  ) {
    throw new FeatureFlagRuleValidationError("Lab feature-flag rules require one or more unique valid lab keys.");
  }
  if (input.percentageBasisPoints !== null) {
    throw new FeatureFlagRuleValidationError("Lab feature-flag rules cannot set percentageBasisPoints.");
  }
  if (input.variant !== null) {
    throw new FeatureFlagRuleValidationError("Lab feature-flag rule variants are not supported in v1.");
  }
}

function assertAudienceRuleShape(input: {
  stage: FeatureFlagRuleStage;
  values: string[];
  percentageBasisPoints: number | null;
  variant: string | null;
}): void {
  if (input.stage !== "audience") return;
  if (
    input.values.length === 0
    || input.values.some((key) => !AUDIENCE_KEY_RE.test(key))
    || new Set(input.values).size !== input.values.length
  ) {
    throw new FeatureFlagRuleValidationError("Audience rules require one or more unique valid audience keys.");
  }
  if (input.percentageBasisPoints !== null || input.variant !== null) {
    throw new FeatureFlagRuleValidationError("Audience rules cannot set percentageBasisPoints or variants.");
  }
}

async function assertEnabledAudienceKeys(
  executor: DatabaseExecutor,
  stage: FeatureFlagRuleStage,
  values: string[],
): Promise<void> {
  if (stage !== "audience") return;
  const rows = await executor
    .select({ key: featureFlagAudiences.key })
    .from(featureFlagAudiences)
    .innerJoin(featureFlagAudienceMembers, eq(featureFlagAudienceMembers.audienceKey, featureFlagAudiences.key))
    .where(and(
      inArray(featureFlagAudiences.key, values),
      eq(featureFlagAudiences.enabled, true),
    ));
  const found = new Set(rows.map((row) => row.key));
  if (values.some((key) => !found.has(key))) {
    throw new FeatureFlagRuleValidationError("Audience rules may reference only enabled, non-empty audiences.");
  }
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();

function toEvaluatableRuleRow(row: FeatureFlagRuleRow): FeatureFlagRuleRowInput {
  return {
    id: row.id,
    stage: row.stage,
    priority: row.priority,
    decision: row.decision,
    values: asStringArray(row.values),
    percentageBasisPoints: row.percentageBasisPoints,
    variant: row.variant,
    clientOs: row.clientOs == null ? null : asStringArray(row.clientOs),
    minClientBuild: row.minClientBuild,
    clientBuildTypes: row.clientBuildTypes == null ? null : asStringArray(row.clientBuildTypes),
    createdAt: row.createdAt,
  };
}

function matchingAudienceKeysForInput(
  input: Pick<EvaluateFeatureFlagInput, "userId" | "serverId">,
  matchingAudienceKeysByIdentity: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlySet<string> {
  const userMatches = input.userId ? matchingAudienceKeysByIdentity.get(`user:${input.userId}`) : undefined;
  const serverMatches = input.serverId ? matchingAudienceKeysByIdentity.get(`server:${input.serverId}`) : undefined;
  if (!userMatches && !serverMatches) return EMPTY_STRING_SET;
  if (userMatches && !serverMatches) return userMatches;
  if (!userMatches && serverMatches) return serverMatches;
  const combined = new Set<string>(userMatches);
  for (const key of serverMatches!) combined.add(key);
  return combined;
}

function evaluateFlagRow(
  flag: FeatureFlagRow | null,
  rules: readonly FeatureFlagRuleRowInput[],
  input: EvaluateFeatureFlagInput,
  preload: FeatureFlagEvaluationPreload,
  defaultPolicy: FeatureFlagDefaultPolicy,
): FeatureFlagEvaluation {
  const evaluated = evaluateFeatureFlagRow({
    flag,
    rules,
    input,
    cohorts: {
      matchingAudienceKeys: matchingAudienceKeysForInput(input, preload.matchingAudienceKeysByIdentity),
      lab: MEMBER_SERVERS_LAB_FEATURE_FLAG_KEYS.has(input.key)
        ? {
            status: "ready",
            acrossMemberServers: true,
            effectiveLabKeys: (input.userId ? preload.memberServersLabKeysByUser.get(input.userId) : undefined)
              ?? EMPTY_STRING_SET,
          }
        : {
            status: "ready",
            effectiveLabKeys: (input.serverId ? preload.effectiveLabKeysByServer.get(input.serverId) : undefined)
              ?? EMPTY_STRING_SET,
          },
      plan: {
        status: "ready",
        entitlementPlan: (input.serverId ? preload.billingEntitlementByServer.get(input.serverId)?.plan : undefined)
          ?? null,
        now: preload.now,
      },
    },
    defaultPolicy,
  });
  return {
    key: evaluated.key,
    enabled: evaluated.enabled,
    reason: evaluated.reason,
    ...(evaluated.variant ? { variant: evaluated.variant } : {}),
  };
}

function distinctRuleValues(rules: FeatureFlagRuleRow[], stage: FeatureFlagRuleStage): string[] {
  return [...new Set(
    rules
      .filter((rule) => rule.stage === stage)
      .flatMap((rule) => asStringArray(rule.values)),
  )];
}

async function preloadEffectiveLabKeysByServer(
  executor: DatabaseExecutor,
  serverIds: string[],
  labKeys: string[],
): Promise<Map<string, Set<string>>> {
  const effectiveByServer = new Map<string, Set<string>>();
  if (serverIds.length === 0 || labKeys.length === 0) return effectiveByServer;

  try {
    // Inside a transaction (evaluateFeatureFlag(..., tx)) the read runs in a
    // savepoint: the catch below continues, and a failed statement would
    // otherwise have aborted the caller's transaction (25P02 on its next query).
    const readLabRows = (reader: DatabaseExecutor) => reader
      .select({
        serverId: serverLabEnrollments.serverId,
        labKey: serverLabEnrollments.labKey,
      })
      .from(serverLabEnrollments)
      .innerJoin(
        serverLabAccess,
        and(
          eq(serverLabAccess.serverId, serverLabEnrollments.serverId),
          eq(serverLabAccess.enabled, true),
        ),
      )
      .innerJoin(
        labDefinitions,
        and(
          eq(labDefinitions.key, serverLabEnrollments.labKey),
          eq(labDefinitions.state, "open"),
        ),
      )
      .where(and(
        inArray(serverLabEnrollments.serverId, serverIds),
        inArray(serverLabEnrollments.labKey, labKeys),
        eq(serverLabEnrollments.enabled, true),
      ));
    const rows = isInTransaction()
      ? await executor.transaction((savepoint) => readLabRows(savepoint))
      : await readLabRows(executor);

    for (const row of rows) {
      const labKeysForServer = effectiveByServer.get(row.serverId) ?? new Set<string>();
      labKeysForServer.add(row.labKey);
      effectiveByServer.set(row.serverId, labKeysForServer);
    }
  } catch (error) {
    console.warn("[feature-flag-lab-preload] treating unavailable Lab cohort data as no-match", {
      error: error instanceof Error ? error.message : "unknown",
    });
  }
  return effectiveByServer;
}

/**
 * For MEMBER_SERVERS_LAB_FEATURE_FLAG_KEYS: per user, the lab keys (of
 * `labKeys`) that are on in at least one live server where the user is a full
 * member (owner, admin or member; a guest's servers never count). On means as
 * for a server's own evaluation: Labs access on, the lab open, the server
 * enrolled. One query for the whole batch.
 *
 * Unlike preloadEffectiveLabKeysByServer, a failed read is not swallowed into
 * "no lab": it fails the evaluation, so the caller gets no answer rather than a
 * definite off (the web then reports nothing and the desktop keeps what it had).
 */
async function preloadMemberServersLabKeysByUser(
  executor: DatabaseExecutor,
  userIds: string[],
  labKeys: string[],
): Promise<Map<string, Set<string>>> {
  const byUser = new Map<string, Set<string>>();
  if (userIds.length === 0 || labKeys.length === 0) return byUser;
  const rows = await executor
    .selectDistinct({
      userId: serverMembers.userId,
      labKey: serverLabEnrollments.labKey,
    })
    .from(serverMembers)
    .innerJoin(servers, and(
      eq(servers.id, serverMembers.serverId),
      isNull(servers.deletedAt),
      ne(servers.kind, "joint_storage"),
    ))
    .innerJoin(serverLabEnrollments, and(
      eq(serverLabEnrollments.serverId, serverMembers.serverId),
      eq(serverLabEnrollments.enabled, true),
      inArray(serverLabEnrollments.labKey, labKeys),
    ))
    .innerJoin(serverLabAccess, and(
      eq(serverLabAccess.serverId, serverMembers.serverId),
      eq(serverLabAccess.enabled, true),
    ))
    .innerJoin(labDefinitions, and(
      eq(labDefinitions.key, serverLabEnrollments.labKey),
      eq(labDefinitions.state, "open"),
    ))
    .where(and(
      inArray(serverMembers.userId, userIds),
      ne(serverMembers.role, "guest"),
    ));
  for (const row of rows) {
    const keys = byUser.get(row.userId) ?? new Set<string>();
    keys.add(row.labKey);
    byUser.set(row.userId, keys);
  }
  return byUser;
}

async function preloadMatchingAudienceKeysByIdentity(
  executor: DatabaseExecutor,
  audienceKeys: string[],
  userIds: string[],
  serverIds: string[],
): Promise<Map<string, Set<string>>> {
  const matches = new Map<string, Set<string>>();
  if (audienceKeys.length === 0 || (userIds.length === 0 && serverIds.length === 0)) return matches;
  const identityClauses = [
    ...(userIds.length > 0
      ? [and(eq(featureFlagAudienceMembers.kind, "user"), inArray(featureFlagAudienceMembers.targetId, userIds))]
      : []),
    ...(serverIds.length > 0
      ? [and(eq(featureFlagAudienceMembers.kind, "server"), inArray(featureFlagAudienceMembers.targetId, serverIds))]
      : []),
  ];
  const rows = await executor
    .select({
      audienceKey: featureFlagAudienceMembers.audienceKey,
      kind: featureFlagAudienceMembers.kind,
      targetId: featureFlagAudienceMembers.targetId,
    })
    .from(featureFlagAudienceMembers)
    .innerJoin(featureFlagAudiences, and(
      eq(featureFlagAudiences.key, featureFlagAudienceMembers.audienceKey),
      eq(featureFlagAudiences.enabled, true),
    ))
    .where(and(
      inArray(featureFlagAudienceMembers.audienceKey, audienceKeys),
      or(...identityClauses),
    ));
  for (const row of rows) {
    const identity = `${row.kind}:${row.targetId}`;
    const keys = matches.get(identity) ?? new Set<string>();
    keys.add(row.audienceKey);
    matches.set(identity, keys);
  }
  return matches;
}

/**
 * CONTRACT: one evaluation per input, positionally aligned with `inputs`.
 *
 * Batching here is about LOADING, not about answering. Flag rows, rules and the
 * audience/lab/plan preloads are fetched once for the whole batch (still a fixed
 * number of queries regardless of batch size), but the decision itself is a pure
 * function of (flag row, rules, identity) and is computed separately for every
 * input. A batch may therefore mix keys, users, servers and platforms freely.
 *
 * This used to collapse the batch by key and answer each key from whichever
 * input appeared first, which silently returned another identity's answer for a
 * per-server rollout. Evaluating per input is what the parameter type already
 * promises; collapsing was the bug.
 */
export async function evaluateFeatureFlags(
  inputs: EvaluateFeatureFlagInput[],
  executor: DatabaseExecutor = getDb(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<FeatureFlagEvaluation[]> {
  // Keys the deployment answers itself (deploymentAnsweredFlags.ts): never read from Feature Flag Admin.
  const answered = inputs.map((input) => deploymentAnswerOf(input.key));
  if (answered.some((enabled) => enabled !== undefined)) {
    const asked = inputs.filter((_, index) => answered[index] === undefined);
    const evaluated = asked.length > 0 ? await evaluateFeatureFlags(asked, executor) : [];
    let next = 0;
    // `default`: a reason clients already know (they decode it), and the nearest: no rule decided.
    return inputs.map((input, index) => {
      const enabled = answered[index];
      return enabled === undefined ? evaluated[next++]! : { key: input.key, enabled, reason: "default" as const };
    });
  }
  const keys = [...new Set(inputs.map((input) => input.key).filter(Boolean))];
  if (keys.length === 0) {
    return inputs.map((input) => ({ key: input.key, enabled: false, reason: "missing_flag" as const }));
  }
  const now = currentDate();

  const flagRows = await executor
    .select()
    .from(featureFlags)
    .where(inArray(featureFlags.key, keys));
  const flagByKey = new Map(flagRows.map((flag) => [flag.key, flag]));
  const ruleRows = flagRows.length > 0
    ? await executor
        .select()
        .from(featureFlagRules)
        .where(inArray(featureFlagRules.flagKey, flagRows.map((flag) => flag.key)))
        .orderBy(asc(featureFlagRules.priority), asc(featureFlagRules.createdAt), asc(featureFlagRules.id))
    : [];
  const rulesByKey = new Map<string, FeatureFlagRuleRowInput[]>();
  for (const rule of ruleRows) {
    const list = rulesByKey.get(rule.flagKey) ?? [];
    list.push(toEvaluatableRuleRow(rule));
    rulesByKey.set(rule.flagKey, list);
  }

  const audienceKeys = distinctRuleValues(ruleRows, "audience");
  const audienceFlagKeys = new Set(ruleRows.filter((rule) => rule.stage === "audience").map((rule) => rule.flagKey));
  const audienceInputs = inputs.filter((input) => audienceFlagKeys.has(input.key));
  const audienceUserIds = [...new Set(audienceInputs.map((input) => input.userId).filter((id): id is string => Boolean(id)))];
  const audienceServerIds = [...new Set(audienceInputs.map((input) => input.serverId).filter((id): id is string => Boolean(id)))];
  const matchingAudienceKeysByIdentity = await preloadMatchingAudienceKeysByIdentity(
    executor,
    audienceKeys,
    audienceUserIds,
    audienceServerIds,
  );

  const labKeys = distinctRuleValues(ruleRows, "lab");
  const labFlagKeys = new Set(ruleRows.filter((rule) => rule.stage === "lab").map((rule) => rule.flagKey));
  const labServerIds = [...new Set(inputs
    .filter((input) => labFlagKeys.has(input.key) && !MEMBER_SERVERS_LAB_FEATURE_FLAG_KEYS.has(input.key))
    .map((input) => input.serverId)
    .filter((serverId): serverId is string => Boolean(serverId)))];
  const effectiveLabKeysByServer = await preloadEffectiveLabKeysByServer(executor, labServerIds, labKeys);
  const memberServersLabInputs = inputs.filter((input) => (
    labFlagKeys.has(input.key) && MEMBER_SERVERS_LAB_FEATURE_FLAG_KEYS.has(input.key)
  ));
  const memberServersLabKeysByUser = await preloadMemberServersLabKeysByUser(
    executor,
    [...new Set(memberServersLabInputs.map((input) => input.userId).filter((id): id is string => Boolean(id)))],
    distinctRuleValues(ruleRows.filter((rule) => MEMBER_SERVERS_LAB_FEATURE_FLAG_KEYS.has(rule.flagKey)), "lab"),
  );

  const planFlagKeys = new Set(ruleRows.filter((rule) => rule.stage === "plan").map((rule) => rule.flagKey));
  const planServerIds = [...new Set(inputs
    .filter((input) => planFlagKeys.has(input.key))
    .map((input) => input.serverId)
    .filter((serverId): serverId is string => Boolean(serverId)))];
  const billingEntitlementByServer = await getServerBillingEntitlements(executor, planServerIds, now);
  const preload: FeatureFlagEvaluationPreload = {
    matchingAudienceKeysByIdentity,
    effectiveLabKeysByServer,
    memberServersLabKeysByUser,
    billingEntitlementByServer,
    now,
  };
  const defaultPolicy = featureFlagDefaultPolicy(env);

  return inputs.map((input) => {
    const key = input.key;
    const evaluation = evaluateFlagRow(
      flagByKey.get(key) ?? null,
      rulesByKey.get(key) ?? [],
      input,
      preload,
      defaultPolicy,
    );
    return evaluation;
  });
}

export async function evaluateFeatureFlag(
  input: EvaluateFeatureFlagInput,
  executor: DatabaseExecutor = getDb(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<FeatureFlagEvaluation> {
  const [evaluation] = await evaluateFeatureFlags([input], executor, env);
  return evaluation ?? { key: input.key, enabled: false, reason: "missing_flag" };
}

/**
 * Task #205: the before-login answer for the public GET /api/public/feature-flags. There is no user
 * and no server, so only a flag's kill switch, enabled bit, `platform` rules and default can decide.
 * Only flags marked `pre_auth_evaluable` are read, and only their `platform` rules are loaded, so the
 * query itself never touches a user, server, audience, lab or plan rule. Every other key (unmarked,
 * missing, disabled) answers false, and the caller cannot tell which.
 * Task #255: the default step follows FEATURE_FLAGS_DEFAULT_ON too.
 */
export async function evaluatePreAuthFeatureFlags(
  keys: string[],
  platform: FeatureFlagPlatform | null,
  executor: DatabaseExecutor = getDb(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, boolean>> {
  const uniqueKeys = [...new Set(keys)];
  const result: Record<string, boolean> = Object.fromEntries(uniqueKeys.map((key) => [key, false]));
  if (uniqueKeys.length === 0) return result;

  const flagRows = await executor
    .select()
    .from(featureFlags)
    .where(and(inArray(featureFlags.key, uniqueKeys), eq(featureFlags.preAuthEvaluable, true)));
  const platformRules = flagRows.length > 0 && platform
    ? await executor
        .select()
        .from(featureFlagRules)
        .where(and(
          inArray(featureFlagRules.flagKey, flagRows.map((flag) => flag.key)),
          eq(featureFlagRules.stage, "platform"),
        ))
        .orderBy(asc(featureFlagRules.priority), asc(featureFlagRules.createdAt), asc(featureFlagRules.id))
    : [];

  const platformRulesByKey = new Map<string, FeatureFlagRuleRowInput[]>();
  for (const rule of platformRules) {
    const list = platformRulesByKey.get(rule.flagKey) ?? [];
    list.push(toEvaluatableRuleRow(rule));
    platformRulesByKey.set(rule.flagKey, list);
  }

  const defaultPolicy = featureFlagDefaultPolicy(env);
  for (const flag of flagRows) {
    result[flag.key] = evaluatePreAuthFeatureFlagRow({
      key: flag.key,
      flag,
      platformRules: platformRulesByKey.get(flag.key) ?? [],
      platform,
      defaultPolicy,
    }).enabled;
  }
  return result;
}

export async function listFeatureFlags(executor: DatabaseExecutor = getDb()) {
  return executor.select().from(featureFlags).orderBy(asc(featureFlags.key));
}

export async function getFeatureFlag(key: string, executor: DatabaseExecutor = getDb()) {
  const [flag] = await executor.select().from(featureFlags).where(eq(featureFlags.key, key));
  return flag ?? null;
}

export async function createFeatureFlag(input: {
  key: string;
  description?: string | null;
  enabled?: boolean;
  killSwitch?: boolean;
  randomizationUnit: FeatureFlagRandomizationUnit;
  defaultEnabled?: boolean;
  defaultVariant?: string | null;
  salt?: string;
}) {
  return withFeatureFlagLock(input.key, async (tx) => {
    const [created] = await tx.insert(featureFlags).values({
      key: input.key,
      description: input.description ?? null,
      enabled: input.enabled ?? true,
      killSwitch: input.killSwitch ?? false,
      randomizationUnit: input.randomizationUnit,
      defaultEnabled: input.defaultEnabled ?? false,
      defaultVariant: input.defaultVariant ?? null,
      salt: input.salt ?? randomUUID(),
    }).returning();
    await bumpFeatureFlagConfigVersion({ updatedBy: "legacy-server-admin" }, tx);
    return created;
  });
}

export async function updateFeatureFlag(
  key: string,
  patch: Partial<Omit<typeof featureFlags.$inferInsert, "key" | "createdAt">>,
) {
  return withFeatureFlagLock(key, async (tx) => {
    if (patch.defaultEnabled === true) {
      const rules = await tx.select().from(featureFlagRules).where(eq(featureFlagRules.flagKey, key));
      await assertNoNewClientRuleBypass(tx, key, conflictCheckRows(rules), conflictCheckRows(rules), true);
    }
    const [updated] = await tx
      .update(featureFlags)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(featureFlags.key, key))
      .returning();
    if (updated) {
      await bumpFeatureFlagConfigVersion({ updatedBy: "legacy-server-admin" }, tx);
    }
    return updated ?? null;
  });
}

export async function deleteFeatureFlag(key: string) {
  return withFeatureFlagLock(key, async (tx) => {
    const rows = await tx.delete(featureFlags).where(eq(featureFlags.key, key)).returning({ key: featureFlags.key });
    if (rows.length > 0) {
      await bumpFeatureFlagConfigVersion({ updatedBy: "legacy-server-admin" }, tx);
    }
    return rows.length > 0;
  });
}

export async function listFeatureFlagRules(flagKey: string, executor: DatabaseExecutor = getDb()) {
  return executor
    .select()
    .from(featureFlagRules)
    .where(eq(featureFlagRules.flagKey, flagKey))
    .orderBy(
      asc(featureFlagRules.stage),
      asc(featureFlagRules.priority),
      asc(featureFlagRules.createdAt),
      asc(featureFlagRules.id),
    );
}

export async function createFirstServerAllowFeatureFlagRule(input: {
  flagKey: string;
  serverIds: string[];
  expectedConfigVersion: number;
  actor: FeatureFlagOperatorActor;
  auditEventId?: string | null;
  /** Runs under this writer's exclusive flag lock, before anything is written;
   * throwing refuses the rule. For a flag whose data writers pin it with
   * acquireFeatureFlagReadLock, the check sees no in-flight writer. */
  preflight?: (tx: DatabaseTransaction, serverIds: readonly string[]) => Promise<void>;
}) {
  const db = getDb();
  const serverIds = [...new Set(input.serverIds)].sort();
  if (serverIds.length === 0) {
    throw new FeatureFlagRuleValidationError("First server allow rule requires one or more server ids.");
  }
  return db.transaction(async (tx) => {
    await acquireFeatureFlagConfigVersionLock(tx);
    await acquireFeatureFlagLock(tx, input.flagKey);

    const currentVersion = await getFeatureFlagConfigVersion(tx);
    if (currentVersion !== input.expectedConfigVersion) {
      throw new FeatureFlagConfigVersionConflictError(currentVersion);
    }

    const [flag] = await tx
      .select({ key: featureFlags.key })
      .from(featureFlags)
      .where(eq(featureFlags.key, input.flagKey))
      .limit(1)
      .for("update");
    if (!flag) return null;
    await input.preflight?.(tx, serverIds);

    const existingRules = await tx
      .select()
      .from(featureFlagRules)
      .where(eq(featureFlagRules.flagKey, input.flagKey))
      .orderBy(
        asc(featureFlagRules.stage),
        asc(featureFlagRules.priority),
        asc(featureFlagRules.createdAt),
        asc(featureFlagRules.id),
      )
      .for("update");
    if (existingRules.some((rule) => rule.stage === "server")) {
      throw new FeatureFlagServerRuleAlreadyExistsError(
        "A server rule already exists; only the first server allow rule can be created through this helper.",
      );
    }
    await assertNoNewClientRuleBypass(tx, input.flagKey, conflictCheckRows(existingRules), [
      ...conflictCheckRows(existingRules),
      { id: "(new rule)", stage: "server", decision: "allow", values: serverIds },
    ]);

    const [created] = await tx.insert(featureFlagRules).values({
      flagKey: input.flagKey,
      stage: "server",
      priority: 0,
      decision: "allow",
      values: serverIds,
      percentageBasisPoints: null,
      variant: null,
    }).returning();
    const configVersion = await bumpFeatureFlagConfigVersion({
      updatedBy: `operator:${input.actor.type}:${input.actor.id}`,
      lastAuditEventId: input.auditEventId ?? null,
    }, tx);
    return { rule: created, configVersion };
  });
}

/**
 * Dedicated production operator seam for the Apple web-only rollout. This
 * cannot accept a caller-selected platform, values list, decision, priority,
 * default, or variant: the only possible mutation is the first canonical
 * platform allow rule with values=["web"].
 */
export async function createFirstWebPlatformAllowFeatureFlagRule(input: {
  flagKey: string;
  expectedConfigVersion: number;
  actor: FeatureFlagOperatorActor;
  auditEventId?: string | null;
}) {
  const db = getDb();
  return db.transaction(async (tx) => {
    await acquireFeatureFlagConfigVersionLock(tx);
    await acquireFeatureFlagLock(tx, input.flagKey);

    const currentVersion = await getFeatureFlagConfigVersion(tx);
    if (currentVersion !== input.expectedConfigVersion) {
      throw new FeatureFlagConfigVersionConflictError(currentVersion);
    }

    const [flag] = await tx
      .select({ key: featureFlags.key })
      .from(featureFlags)
      .where(eq(featureFlags.key, input.flagKey))
      .limit(1)
      .for("update");
    if (!flag) return null;

    const existingRules = await tx
      .select({ id: featureFlagRules.id })
      .from(featureFlagRules)
      .where(and(
        eq(featureFlagRules.flagKey, input.flagKey),
        eq(featureFlagRules.stage, "platform"),
      ))
      .limit(1)
      .for("update");
    if (existingRules.length > 0) {
      throw new FeatureFlagPlatformRuleAlreadyExistsError(
        "A platform rule already exists; only the first web platform allow rule can be created through this helper.",
      );
    }

    const [created] = await tx.insert(featureFlagRules).values({
      flagKey: input.flagKey,
      stage: "platform",
      priority: 0,
      decision: "allow",
      values: ["web"],
      percentageBasisPoints: null,
      variant: null,
    }).returning();
    const configVersion = await bumpFeatureFlagConfigVersion({
      updatedBy: `operator:${input.actor.type}:${input.actor.id}`,
      lastAuditEventId: input.auditEventId ?? null,
    }, tx);
    return { rule: created, configVersion };
  });
}

export async function createFeatureFlagRule(input: {
  flagKey: string;
  stage: FeatureFlagRuleStage;
  priority?: number;
  decision: FeatureFlagRuleDecision;
  values?: string[];
  percentageBasisPoints?: number | null;
  variant?: string | null;
  clientOs?: string[] | null;
  minClientBuild?: number | null;
  clientBuildTypes?: string[] | null;
}) {
  const values = input.values ?? [];
  assertClientRuleShape({
    stage: input.stage,
    values,
    percentageBasisPoints: input.percentageBasisPoints ?? null,
    variant: input.variant ?? null,
    clientOs: input.clientOs ?? null,
    minClientBuild: input.minClientBuild ?? null,
    clientBuildTypes: input.clientBuildTypes ?? null,
  });
  assertLabRuleShape({
    flagKey: input.flagKey,
    stage: input.stage,
    values,
    percentageBasisPoints: input.percentageBasisPoints ?? null,
    variant: input.variant ?? null,
  });
  return withFeatureFlagLock(input.flagKey, async (tx) => {
    assertAudienceRuleShape({
      stage: input.stage,
      values,
      percentageBasisPoints: input.percentageBasisPoints ?? null,
      variant: input.variant ?? null,
    });
    await assertEnabledAudienceKeys(tx, input.stage, values);
    const existing = await tx.select().from(featureFlagRules).where(eq(featureFlagRules.flagKey, input.flagKey));
    await assertNoNewClientRuleBypass(tx, input.flagKey, conflictCheckRows(existing), [
      ...conflictCheckRows(existing),
      {
        id: "(new rule)",
        stage: input.stage,
        decision: input.decision,
        values,
        percentageBasisPoints: input.percentageBasisPoints ?? null,
      },
    ]);
    const [created] = await tx.insert(featureFlagRules).values({
      flagKey: input.flagKey,
      stage: input.stage,
      priority: input.priority ?? 0,
      decision: input.decision,
      values: [...new Set(values)],
      percentageBasisPoints: input.percentageBasisPoints ?? null,
      variant: input.variant ?? null,
      clientOs: input.clientOs ?? null,
      minClientBuild: input.minClientBuild ?? null,
      clientBuildTypes: input.clientBuildTypes ?? null,
    }).returning();
    await bumpFeatureFlagConfigVersion({ updatedBy: "legacy-server-admin" }, tx);
    return created;
  });
}

export async function updateFeatureFlagRule(
  flagKey: string,
  ruleId: string,
  patch: Partial<Omit<typeof featureFlagRules.$inferInsert, "id" | "flagKey" | "createdAt">>,
) {
  return withFeatureFlagLock(flagKey, async (tx) => {
    const [current] = await tx
      .select()
      .from(featureFlagRules)
      .where(and(eq(featureFlagRules.flagKey, flagKey), eq(featureFlagRules.id, ruleId)));
    if (!current) return null;
    assertLabRuleShape({
      flagKey,
      stage: patch.stage ?? current.stage,
      values: patch.values ?? asStringArray(current.values),
      percentageBasisPoints: patch.percentageBasisPoints === undefined
        ? current.percentageBasisPoints
        : patch.percentageBasisPoints,
      variant: patch.variant === undefined ? current.variant : patch.variant,
    });
    const nextStage = patch.stage ?? current.stage;
    const nextValues = patch.values ?? asStringArray(current.values);
    assertAudienceRuleShape({
      stage: nextStage,
      values: nextValues,
      percentageBasisPoints: patch.percentageBasisPoints === undefined
        ? current.percentageBasisPoints
        : patch.percentageBasisPoints,
      variant: patch.variant === undefined ? current.variant : patch.variant,
    });
    assertClientRuleShape({
      stage: nextStage,
      values: nextValues,
      percentageBasisPoints: patch.percentageBasisPoints === undefined
        ? current.percentageBasisPoints
        : patch.percentageBasisPoints,
      variant: patch.variant === undefined ? current.variant : patch.variant,
      clientOs: patch.clientOs === undefined
        ? (current.clientOs == null ? null : asStringArray(current.clientOs))
        : (patch.clientOs as string[] | null),
      minClientBuild: patch.minClientBuild === undefined ? current.minClientBuild : patch.minClientBuild,
      clientBuildTypes: patch.clientBuildTypes === undefined
        ? (current.clientBuildTypes == null ? null : asStringArray(current.clientBuildTypes))
        : (patch.clientBuildTypes as string[] | null),
    });
    await assertEnabledAudienceKeys(tx, nextStage, nextValues);
    const siblings = await tx.select().from(featureFlagRules).where(eq(featureFlagRules.flagKey, flagKey));
    await assertNoNewClientRuleBypass(tx, flagKey, conflictCheckRows(siblings), conflictCheckRows(siblings).map((row) => (
      row.id === ruleId
        ? {
          ...row,
          stage: nextStage,
          decision: patch.decision ?? current.decision,
          values: nextValues,
          percentageBasisPoints: patch.percentageBasisPoints === undefined
            ? current.percentageBasisPoints
            : patch.percentageBasisPoints,
        }
        : row
    )));
    const normalizedPatch = patch.values === undefined
      ? patch
      : { ...patch, values: [...new Set(patch.values as string[])] };
    const [updated] = await tx
      .update(featureFlagRules)
      .set({ ...normalizedPatch, updatedAt: new Date() })
      .where(and(eq(featureFlagRules.flagKey, flagKey), eq(featureFlagRules.id, ruleId)))
      .returning();
    if (updated) {
      await bumpFeatureFlagConfigVersion({ updatedBy: "legacy-server-admin" }, tx);
    }
    return updated ?? null;
  });
}

export async function deleteFeatureFlagRule(flagKey: string, ruleId: string) {
  return withFeatureFlagLock(flagKey, async (tx) => {
    const rows = await tx
      .delete(featureFlagRules)
      .where(and(eq(featureFlagRules.flagKey, flagKey), eq(featureFlagRules.id, ruleId)))
      .returning({ id: featureFlagRules.id });
    if (rows.length > 0) {
      await bumpFeatureFlagConfigVersion({ updatedBy: "legacy-server-admin" }, tx);
    }
    return rows.length > 0;
  });
}

export async function setFeatureFlagKillSwitch(key: string, killSwitch: boolean) {
  return updateFeatureFlag(key, { killSwitch });
}
