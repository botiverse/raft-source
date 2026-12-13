import { SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS as SHARED_SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS } from "../feature-flag-taxonomy";

/**
 * Migrating an agent to Raft hosted (task #16), on top of Pro and
 * antiproton_hosted_runtime. Server-stage, default off, no rules: it
 * opens per server once the whole flow (completion included) has shipped.
 */
export const AGENT_MIGRATION_HOSTED_FEATURE_FLAG_KEY = "agent_migration_hosted_v0";
/**
 * Batch migration confirm card (#wg-agent-migration:#31): an agent prepares up
 * to 10 moves to other Computers on one card, a person checks and confirms them
 * once, and the server runs them one at a time. Server-scoped, not seeded;
 * missing = off (on under staging's default-on). While off, the batch routes
 * answer 404 FEATURE_DISABLED, prepare refuses, and the executor claims no
 * batch (a running one waits, it is not failed).
 */
export const AGENT_MIGRATION_BATCH_FEATURE_FLAG_KEY = "agent_migration_batch_v0";
/**
 * Two-pass agent migration (#wg-agent-migration:#32 §C): the source copies the
 * workspace once while the agent still runs, then stops it and sends only what
 * changed. Server-scoped, not seeded, default off and kept off under staging's
 * default-on (featureFlagDefaultPolicy) until every part has shipped. Read at
 * migration start only; a move also needs both Computers to advertise
 * AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY / AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY.
 */
export const AGENT_MIGRATION_PRECOPY_FEATURE_FLAG_KEY = "agent_migration_precopy_v0";
/**
 * Agent migration bundle encryption (#wg-agent-migration:#35 §6.3): a move
 * whose two Computers both advertise AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY
 * and whose target is a Computer (never hosted, §6.4) is encrypted end to end.
 * Server-scoped, seeded off with a kill switch column (its migration), and kept
 * off under staging's default-on (featureFlagDefaultPolicy) until its security
 * review. Read at migration start only; the decision stays with the row, so
 * turning it off changes only moves that start afterwards.
 */
export const AGENT_MIGRATION_BUNDLE_ENCRYPTION_FEATURE_FLAG_KEY = "agent_migration_bundle_encryption";
/** Hosted agent runtime on antiproton (raft-agent-provider.v1). Server-stage, default off. */
export const ANTIPROTON_HOSTED_RUNTIME_FEATURE_FLAG_KEY = "antiproton_hosted_runtime";
export const SERVER_LABS_UI_FEATURE_FLAG_KEY = "server_labs_ui_v0";
/** Data export (#triage:#512, dataExport.ts). Off by default everywhere (FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS): every route and every runner batch reads it. */
export const DATA_EXPORT_FEATURE_FLAG_KEY = "data_export_v0";
/**
 * Agent Lounge v0 (#proj-chat:#15): one public conversation per agent where
 * every non-guest human of the Server talks with that agent. Other agents may
 * read it but never take part. Server-scoped, not seeded; missing = off, and
 * while off the open route answers 404.
 */
export const AGENT_LOUNGE_FEATURE_FLAG_KEY = "agent_lounge_v0";
/**
 * The mobile App's tab bar drawn from the person's phone-and-tablet places (`mobilePlaces` on sidebar-order,
 * #proj-mobile:#329), and Apps in it (#proj-mobile:#455). The App reads both; the web reads them only inside the
 * App (isHostShell), where an App's Add to / Remove from navigation bar on the Apps page and its details writes
 * `mobilePlaces` and `mobileBarCount` instead of the desktop list (web features/apps/useAppNavigationBar.ts).
 * Server-scoped. Apps in the bar read tab_bar_apps_v1 (#proj-workspace:#502/#503) on mobile 1.35.0+ and on the
 * web only when the App declared `hostBar=apps` (web embed.ts), which 1.34.0 never does (the retired v0 flag was
 * deleted from production so 1.34.0 always evaluates it false). Both stay off under staging's default-on
 * (featureFlagDefaultPolicy).
 */
export const TAB_BAR_PLACES_FEATURE_FLAG_KEY = "tab_bar_places_v0";
export const TAB_BAR_APPS_FEATURE_FLAG_KEY = "tab_bar_apps_v1";
/**
 * RFC 085 prepared-request cards (`request:prepare`): an agent prepares an
 * operation on the delegable list for a named person to confirm. Evaluated on
 * the preparing agent's server, server-scoped, not seeded; missing = off.
 * While off, prepare refuses the type with the same answer as a card type the
 * server doesn't know. Cards already posted keep working (commit, decline,
 * withdraw, expiry): the flag gates preparing only.
 */
export const PREPARED_REQUEST_CARD_FEATURE_FLAG_KEY = "prepared_request_card_v0";
/**
 * The `channel:invite_external` card (#wg-rbac:#123, RFC 085 §5's
 * exception): an agent in a joint channel its server hosts prepares an
 * invite of people outside the server, which a host owner or admin sends
 * from the existing dialog. Evaluated on the preparing agent's server,
 * server-scoped, not seeded; missing = off. Gates preparing (off: refused
 * as a card type the server doesn't know) and marking a card executed; a
 * posted card can still be declined.
 */
export const EXTERNAL_INVITE_CARD_FEATURE_FLAG_KEY = "external_invite_card_v0";
/**
 * The `agent:create_external` card (#raft-architecture:#64, proposal v3): an
 * agent proposes a new external agent, a person confirms it, and with
 * `runBy: "proposer"` the proposing agent claims the new agent's login.
 * Evaluated on the preparing agent's server, server-scoped, not seeded;
 * missing = off. Gates preparing (off: refused as a card type the server
 * doesn't know) and the claim (off: unclaimed handoffs can't be claimed); a
 * posted card can still be closed or withdrawn. Kept off on staging
 * (FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS) while under security review.
 */
export const AGENT_CREATE_EXTERNAL_CARD_FEATURE_FLAG_KEY = "agent_create_external_card_v0";
/**
 * App release notes (#proj-apps:#111, docs/raft-app/release-notes.md): an App's
 * developers write a short note per update; people and agents read the ones
 * they may see. Server-scoped, not seeded; missing = off, and a
 * FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS entry keeps it off on staging too.
 * Writing (add, withdraw) is evaluated on the App's own Server and refused
 * with APP_RELEASE_NOTES_UNAVAILABLE while off; reading on the reader's Server,
 * where off answers an empty list marked `available: false`.
 */
export const APP_RELEASE_NOTES_FEATURE_FLAG_KEY = "app_release_notes_v0";
/**
 * App Admin review digest (#proj-apps:#111): while App Admin's review queues
 * have items, Botiverse's human owners and admins get at most one email an
 * hour saying how many wait (counts and ages only), with a link to App Admin
 * (packages/server/src/services/appAdminReviewDigest.ts). Server-scoped,
 * evaluated on Botiverse (PLATFORM_SERVER_ID), not seeded; missing = off, and
 * a FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS entry keeps it off on staging too.
 */
export const APP_ADMIN_REVIEW_DIGEST_FEATURE_FLAG_KEY = "app_admin_review_digest_v0";
/**
 * Emergency hold of web Computer upgrades for one platform (10-24, #proj-o11y:ae66286a).
 * Server-scoped; missing = not held, so shipping it
 * changes nothing. On for a server: its Computers on that OS get no Upgrade button and no
 * Server-sent upgrade (policy reason `platform_held`); the page shows the manual commands, and
 * an upgrade request is refused with `COMPUTER_UPGRADE_PAUSED_FOR_PLATFORM`.
 */
export const REMOTE_COMPUTER_UPGRADE_PLATFORM_HOLD_FEATURE_FLAG_KEYS = {
  linux: "remote_computer_upgrade_hold_linux",
  macos: "remote_computer_upgrade_hold_macos",
  windows: "remote_computer_upgrade_hold_windows",
} as const;
/**
 * #140 upgrade prefetch (./computerUpgradePrefetch): the Server sends
 * `computer:upgrade:prefetch` to this server's Computers that can take it.
 * Server-scoped, not seeded; missing = off. Our own servers first; wider once
 * the download failures of web upgrades are seen to drop.
 */
export const COMPUTER_UPGRADE_PREFETCH_FEATURE_FLAG_KEY = "computer_upgrade_prefetch_v0";
/** "Same physical machine" grouping of Computers: the Server asks for, stores and shows a per-server host hash. Server-scoped, default off. */
export const COMPUTER_HOST_IDENTITY_FEATURE_FLAG_KEY = "computer_host_identity_v0";
/**
 * View Context (agentContextView.ts): a person can open the model context an
 * agent message was produced from. Server-scoped, default off; missing = off.
 * The Server also needs a Computer advertising `agent-context-view:v0`.
 */
export const AGENT_CONTEXT_VIEW_FEATURE_FLAG_KEY = "agent_context_view_v0";
/**
 * Experimental Codex Realtime WebRTC voice calls (#oar-raft:#97): on, an
 * authorized caller (server owner/admin or agent creator, never guest or
 * ordinary non-creator member) can open a direct browser <-> OpenAI WebRTC
 * voice session attached to an already-running Codex OAR session on a
 * Computer that advertises `agent:codex-realtime-voice:v1`. Server-scoped,
 * default off, not seeded; missing = off and kept off under staging's
 * default-on (FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS) until real-machine
 * active-turn + handoff verification and security review pass.
 */
export const CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY = "codex_realtime_voice_v0";
/**
 * Composer voice dictation (#raft-feature-flag:#24): streaming speech-to-text
 * in the message composer via holt-live (`/v1/permits` + `/v1/stream`).
 * Server-scoped, default off, not seeded; missing = off.
 */
export const VOICE_DICTATION_FEATURE_FLAG_KEY = "voice_dictation_v1";
/**
 * Composer voice dictation accelerator routing (#wg-live:#26, #wg-live:#66):
 * when on, the flag variant supplies the accelerator WebSocket URL directly,
 * either bare (`wss://live-accel.raft.build/v1/stream`, all countries at 100%)
 * or prefixed with a country/session-split scope (`<countries|all>[:<0..100>]
 * <ws:// or wss:// url>`, e.g. `cn:100 wss://live-accel.raft.build/v1/stream`)
 * evaluated against `requestIngress(req).country` and per-session bucketing.
 * Eligible permit responses return that URL with `fallbackUrl` set to the
 * direct holt-live URL. Default off, not seeded; missing/unparseable/unmatched
 * fails closed to direct.
 */
export const VOICE_DICTATION_VIA_ACCEL_FLAG_KEY = "dictation_via_accel_v0";
/**
 * Composer voice dictation raw RFC 6716 Opus upload (#wg-live:#41): when on for
 * the Server/caller, `POST /api/voice/dictation/permits` advertises
 * `clientPolicy.audioCodecs: ["opus", "pcm16"]` so capable Web/Desktop
 * (`WebCodecs AudioEncoder`) and Mobile (`#wg-live:#39`) clients stream raw
 * Opus packets. Off / missing / kill-switch emits `["pcm16"]` (fail-closed to
 * PCM16) for staged rollout and instant rollback without client redeploy.
 * Default off in production, not seeded; missing = off.
 */
export const VOICE_DICTATION_OPUS_FLAG_KEY = "dictation_opus_v0";
/**
 * Composer voice dictation weak-network HTTP whole-utterance fallback
 * (#wg-live:#42): when on for the Server/caller, `POST /api/voice/dictation/permits`
 * advertises `clientPolicy.httpFallback: true` on `v: 2` permits and accepts
 * `v: 2, mode: "http"` permits targeting `https://.../v1/dictate`. Off /
 * missing / kill-switch / evaluation error emits `clientPolicy.httpFallback: false`
 * and refuses `mode: "http"` requests with `404 voice_dictation_http_fallback_disabled`
 * (never reusing `voice_dictation_disabled`, so clients only abandon fallback).
 * Default off in production, not seeded; missing = off.
 */
export const VOICE_DICTATION_HTTP_FALLBACK_FLAG_KEY = "dictation_http_fallback_v0";
/**
 * Composer voice dictation reusable 1-hour WebSocket token ("dictation v3",
 * #wg-live:#62): when on for the Server/caller, `POST /api/voice/dictation/permits`
 * advertises `clientPolicy.reusablePermit: true` on `v: 2` permits and accepts
 * `v: 2, reusable: true` requests targeting `wss://.../v1/stream` (never with
 * `mode: "http"` or per-utterance context; daily seconds quota stays enforced
 * per stream on `start` by `holt-live`'s shared `DictationQuota` DO using the
 * same `quota_scope` and `daily_limit_seconds`). Off / missing / kill-switch /
 * evaluation error emits `clientPolicy.reusablePermit: false` and refuses
 * `reusable: true` requests with `404 voice_dictation_reusable_disabled`
 * (never reusing `voice_dictation_disabled`, so clients smoothly fall back to
 * single-use `v: 2` permits). Default off in production, not seeded; missing = off.
 */
export const VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY = "dictation_reusable_permit_v0";
/**
 * Composer voice dictation user personal dictionary + local post-send edit
 * learning (#wg-live:#47): per-user dictionary entries injected into holt-live
 * `permit.hot` (up to 40 <= 20 cp, weight 4) and `context.terms` (up to 80
 * <= 60 cp), managed via `/api/voice/dictation/dictionary`.
 * Default off in production, not seeded; missing = off.
 * When off, writes (`POST` / `PATCH`) and permit injection are disabled, while
 * `GET` (view/export) and `DELETE` (single & clear-all) remain available so
 * users always retain access and deletion rights over existing entries.
 */
export const VOICE_DICTATION_DICTIONARY_FLAG_KEY = "voice_dictation_dictionary_v0";
/**
 * Raft-internal built-in voice dictation switch (#wg-live:#67): when on for a
 * Server/caller, `POST /api/voice/dictation/permits` (`v: 2` WS/HTTP/reusable)
 * mints permits using Raft's built-in `@holtjs/live` core and returns Raft's
 * own `/api/voice/live/v1/{stream,dictate}` URLs (`streamUrlSource: "internal"`),
 * and `POST /api/voice/dictation/feedback` records internal sessions into Raft's
 * own telemetry sink without calling Botiverse's hosted `holt-live`.
 *
 * Strict deploy/rollback ordering: ALWAYS deploy a server build serving
 * `/api/voice/live/*` BEFORE turning this flag on, and ALWAYS turn this flag
 * off BEFORE rolling back to an older server image.
 *
 * Server-scoped, default off on cloud (listed in FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS);
 * auto-enabled on `source-available` self-hosted deployments when `SONIOX_API_KEY`
 * is configured and no external `holt-live` dictation credentials exist.
 */
export const VOICE_DICTATION_INTERNAL_FLAG_KEY = "dictation_internal_v0";
/**
 * Internal-only voice dictation bad-case sample opt-in (#wg-call:#6): when on
 * for a Server, members may explicitly opt in on a negative dictation feedback
 * submission (`rating: "bad"`, `sample.consent: true`) to forward that single
 * raw/refined/sent sample to holt-live's 7-day internal review store.
 * Server-scoped, default off, not seeded; missing = off (Raft server strips
 * `sample` before forwarding for all other servers).
 */
export const VOICE_FEEDBACK_SAMPLE_FLAG_KEY = "voice_feedback_sample_v0";
/**
 * Rollout of a raised Computer version floor (COMPUTER_MIN_SUPPORTED_VERSION /
 * COMPUTER_MIN_VERSION_ENFORCE_AT on the server, above the built-in 1.0.53):
 * past the deadline, agents on Computers between the built-in floor and the
 * raised one are held only while this is on for their server. Not an
 * emergency stop: the built-in floor is always enforced. Server-scoped;
 * missing = off.
 */
export const COMPUTER_VERSION_ENFORCEMENT_FEATURE_FLAG_KEY = "computer_version_enforcement";
/**
 * #432: stop Computers refused below the built-in version floor for good. On,
 * the `/daemon/connect` handshake answers a machine that is version-refused
 * and has had no accepted connection for N days (COMPUTER_VERSION_STOP_REFUSED_AFTER_DAYS,
 * default 7) with 401 `computer_revoked` (Computer key) or
 * `legacy_machine_key_migrated` (legacy key), which Computers 1.0.4-1.0.52
 * and 1.0.x daemons take as final. A handshake that names a supported version
 * (Raft-Computer-Version, Computer 1.54.0+) passes. Irreversible for the
 * client: a stopped Computer recovers only by upgrading to 1.54.0+ or
 * re-running setup, even if the flag goes off again
 * (docs/operations/computer-version-floor.md). Global (evaluateGlobalFeatureFlag);
 * missing = off, kept off on staging too (FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS).
 * Turning it on needs a human's approval (artin).
 */
export const COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY = "computer_version_stop_refused_v1";
export const PUBLIC_SERVER_FEATURE_FLAG_KEY = "public_server_v0";
/**
 * App prompt text consent (task #4, #proj-apps): an app's name, description
 * and When to use reach a Server's agents only as the revision its admin
 * confirmed, and a published app's edits wait for marketplace review.
 * Server-scoped, default off. While off for a Server it behaves as before:
 * agents read the app's current text and every change counts as confirmed.
 */
export const APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY = "app_prompt_text_consent";
/**
 * MCP App accounts (rfcs/087-mcp-app-accounts.md §10): members' own (personal)
 * Connections. Server-scoped, default off, not seeded; missing = off. The web
 * reads it before any App view to let members open an MCP App's detail (R15).
 * Settings › App authorizations always exists; the flag gates only its
 * Connected accounts section and the Apps page's link to the page. Every App
 * view also answers it as `personalAccounts`.
 */
export const MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY = "mcp_personal_accounts";
/**
 * The MCP account-request card (#wg-apps-ux:#49 item 4, design acct-10): a refused call's
 * connect card addressed to one person, "{agent} wants to use your {app} account". Server-scoped,
 * default off, not seeded; missing = off. Off: the card stays today's open one. Turned on once the
 * clients draw the addressed card ("Not now" / "Use my account" for the addressee only): an older
 * client shows an addressed card's picker to everyone. Needs `mcp_personal_accounts` too.
 */
export const MCP_ACCOUNT_REQUEST_CARD_FEATURE_FLAG_KEY = "mcp_account_request_card";
/**
 * The MCP account model (#wg-apps-ux:#61, page "MCP 账号结构"): an App has only accounts (one
 * shared, one per person), an Agent uses exactly one or none, exclusions are per (App, Agent).
 * Server-scoped, default off, not seeded; missing = off (the old connections / default / pins
 * rule). Turned on per Server only after scripts/mcp-account-backfill.ts and
 * scripts/mcp-account-diff.ts ran on it with `unexplained = 0`. Owner: AppFather; touches
 * permissions: yes (who may use whose account).
 */
export const MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY = "mcp_account_model";
/**
 * MCP App sign-in finished by the desktop app (#proj-desktop:#63): the start route accepts
 * `appCompletion` (system browser, loopback, PKCE proof at completion). Server-scoped, default off,
 * not seeded; missing = off. Off: a start with `appCompletion` is refused with
 * `managed_mcp_app_completion_unavailable` and the desktop falls back to Open in Browser; sign-ins
 * already waiting for the app cannot complete. Turn on only after every replica runs the release
 * that registers the attempt cleanup task.
 */
export const MCP_DESKTOP_APP_COMPLETION_FEATURE_FLAG_KEY = "mcp_desktop_app_completion";
/**
 * Workspace Artifacts (docs/development/workspace-artifacts.md): Artifacts as a
 * native Raft object (metadata and permissions in the `app_artifacts` schema).
 * No longer a rollout flag: the Server answers this key by whether its
 * deployment runs Artifacts (object storage and the content origin
 * configured), the same for every server, and never from Feature Flag Admin.
 * Clients keep evaluating the key to know whether to show Artifacts; where the
 * answer is off, Artifact links stay plain links and nothing of it is shown.
 */
export const WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY = "workspace_artifacts_v0";
/**
 * Task v2 conversations (#wg-task-v2). Retired: task v2 is the only task
 * implementation and no Server code reads this flag. Older App builds and web
 * tabs still evaluate it by key to pick their task UI, so the Server answers
 * it from the deployment, always on (services/featureFlagService.ts), never
 * from a Feature Flag Admin row.
 */
export const TASK_V2_CONVERSATIONS_FEATURE_FLAG_KEY = "task_v2_conversations_v0";
/**
 * Retired flag keys that the Server answers directly from deployment runtime
 * configuration (`answerFlagFromDeployment` / `answerAppFlagFromDeployment`)
 * rather than reading Feature Flag Admin rows, rules, kill switches, or defaults.
 */
export const DEPLOYMENT_ANSWERED_FEATURE_FLAG_KEYS = [
  WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY,
  TASK_V2_CONVERSATIONS_FEATURE_FLAG_KEY,
] as const;

export function isDeploymentAnsweredFeatureFlagKey(key: string): boolean {
  return (DEPLOYMENT_ANSWERED_FEATURE_FLAG_KEYS as readonly string[]).includes(key);
}
/**
 * Interactive link cards (RFC 076 §9). Retired on the server
 * (#raft-architecture:#32): the batched read always sends version 2 to a
 * card.v2 client whose App declared it, and prepare and execute are never
 * gated. Only the web still reads this key, to choose the batched read over
 * the GET; its Feature Flag Admin row stays on until the web stops reading it.
 */
export const INTERACTIVE_LINK_CARDS_FEATURE_FLAG_KEY = "interactive_link_cards";
/**
 * Link cards that update themselves (services/linkCardChangedHints.ts;
 * docs/development/app-link-previews.md, "Telling Raft a card changed").
 * Server-randomized, default off, not seeded: a missing flag or any evaluation
 * failure reads as off. Evaluated on the reader's Server, when a read records
 * its reader and again when a nudge would go to them: while off there, no
 * reader is recorded and no `link_card.changed` is sent there. The App's
 * `POST /api/oauth/link-preview/changed` is not gated (an App has no one
 * Server): it answers as usual and its changes reach only Servers with it on.
 */
export const LINK_CARD_CHANGED_HINTS_FEATURE_FLAG_KEY = "link_card_changed_hints";
/**
 * Adding Pro seats in place (task #10, #proj-commercial). Server-scoped,
 * default off; a missing flag or an evaluation failure reads as off. On: when
 * Create Agent, Invite or Guest → member runs out of seats, an owner adds
 * seats in a dialog and the action carries on. Off: the at-limit notice and
 * the link to Plan & Billing, as before.
 */
export const PRO_SEAT_ADD_FEATURE_FLAG_KEY = "pro_seat_add";
/**
 * Prepaid Pro paid once with Alipay (task #19, #proj-commercial;
 * docs/billing/prepaid-pro.md): an owner buys 1 or 12 months of Pro for a
 * Server, no auto-renewal. Server-scoped, default off; a missing flag or an
 * evaluation failure reads as off. Gates the offer and starting a prepaid
 * checkout only: time already paid for keeps granting Pro until it runs out,
 * and a paid checkout is recorded, whatever this says.
 */
export const PRO_PREPAID_FEATURE_FLAG_KEY = "pro_prepaid";
// `action_card_spec` (action cards rendered from `presentation.card`) has no
// constant: nothing in this repo reads it. The server builds and sends the
// card whatever it says, and the web renders every card from its spec. The
// App and older desktop builds still evaluate it by key to decide whether to
// render the card, so its row in Feature Flag Admin stays on; do not delete
// the row while they do.

/**
 * Mobile Activity inbox in place (#triage:#245): the mobile client updates
 * Activity rows in place and reconciles with an inbox read sent as
 * `X-Raft-Fetch-Reason: inplace_reconcile`. User-scoped (evaluated per user),
 * default off, no rules (migration 0679); the server reads it nowhere.
 */
export const MOBILE_INBOX_INPLACE_FEATURE_FLAG_KEY = "mobile_inbox_inplace_v0";

/**
 * Raft Desktop: one page per server in the main window (#proj-desktop:#56,
 * apps/desktop/src/main/serverViews.ts), Canary and Stable alike. User-scoped
 * (the web evaluates it with no server, so every server and device of the
 * account gets one answer: it changes the whole window, not one server),
 * default off, no rules; the row is registered through Feature Flag Admin, not
 * a migration (absent, the server answers off with missing_flag). On only
 * through allow rules, internal accounts first. Write user rules or audiences of users
 * only: with no server in the evaluation, a server rule never matches. Default-on waits for the
 * desktop.memory numbers (Tenny 8b175630).
 * Also a Lab (DESKTOP_SERVER_VIEWS_LAB_KEY, Tenny 56d0c854): the flag's `lab`
 * rule matches when ANY server the person belongs to as a full member (not a
 * guest) has the lab on (MEMBER_SERVERS_LAB_FEATURE_FLAG_KEYS). The stages
 * before `lab` still decide first: a user rule (on, or off as a per-person kill
 * switch), a platform rule, an audience rule; the flag's kill switch or
 * disabled bit turns it off for everyone. The server stores and evaluates it
 * and reads it nowhere. The web reports a definite answer to the shell
 * (DesktopServerViewsFlagBridge), which keeps it per person and applies it at
 * the next launch, on and off alike. Any definite off (the plain default
 * included) wins over the local server-views.json switch, which can turn it
 * on in Canary and development builds only. A missing flag or a failed evaluation reports
 * nothing (the kept answer stays).
 */
export const DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY = "desktop_server_views_v0";
/** The Lab of DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY (`lab_definitions.key`; the row and the flag's `lab` rule are made in FFA). */
export const DESKTOP_SERVER_VIEWS_LAB_KEY = "desktop_server_views";

/**
 * Flags whose `lab` rules are read across the person's servers: the lab keys
 * that count are those on in ANY server the evaluated user belongs to as a
 * full member (owner, admin, member; never guest), whether or not the
 * evaluation names a server, so the person gets one answer. Only for
 * user-scoped flags that change something account-wide. Every other flag reads
 * `lab` rules for the evaluated server only (none without a server).
 *
 * Request each key in this list on its own, never batched with other flags in
 * one `/feature-flags/evaluate` call: a failed read of these Labs fails the
 * whole request (500), so every other flag in the batch would get no answer too.
 */
export const MEMBER_SERVERS_LAB_FEATURE_FLAG_KEYS: ReadonlySet<string> = new Set([
  DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY,
]);

/**
 * The Feishu bridge (design "飞书 bridge MVP"): its settings card in
 * Settings › IM bridges, its routes and its workers. Production turns it on
 * per plan with the same rules as `slack_bridge_v0`.
 */
export const FEISHU_BRIDGE_FEATURE_FLAG_KEY = "feishu_bridge_v0";

export const SLACK_BRIDGE_FEATURE_FLAG_KEYS = {
  master: "slack_bridge_v0",
  // Retained as legacy identifiers for mixed-version rollout; no current runtime gate.
  attachmentTransfer: "slack_attachment_transfer",
  reactionSync: "slack_reaction_sync",
} as const;

/**
 * Product capabilities are the only Slack Bridge flags that should be shown
 * in a user-facing Feature Flag Admin surface. Internal implementation fuses
 * remain code-owned and fail-closed, but are not operator-facing products.
 */
export const SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS = SHARED_SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS;

export const SLACK_BRIDGE_INTERNAL_FEATURE_FLAG_KEYS = [] as const;

export type SlackBridgeProductFeatureFlagKey =
  (typeof SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS)[keyof typeof SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS];

export function isSlackBridgeProductFeatureFlagKey(
  key: string,
): key is SlackBridgeProductFeatureFlagKey {
  return (Object.values(SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS) as string[]).includes(key);
}

export type SlackBridgeFeatureFlagKey =
  (typeof SLACK_BRIDGE_FEATURE_FLAG_KEYS)[keyof typeof SLACK_BRIDGE_FEATURE_FLAG_KEYS];

export * from "./featureFlagRolloutGuardrail";
export * from "./featureFlagClientRules";
export * from "./featureFlagDefaultPolicy";


/**
 * The continuation pilot (#wg-ax:#5; owner Sage): a held `raft message send`
 * pauses as a continuation, asking the agent whether to send it as it is,
 * write a new message, not send it, or (once the server suggests it) send it
 * anyway, instead of saving a draft. Server-scoped, default off, no rules; a
 * missing flag or an evaluation failure reads as off. The Server reports it in
 * the agent context (`features.continuationsPilot`), which the CLI reads when
 * a send is held, so turning it on needs no daemon change or agent restart.
 * It also gates the continuation answer tool: the Server sends it on
 * `agent:start` as `AgentConfig.continuationTool`, and the daemon adds a local
 * `answer_continuation` tool to the launch's managed MCP server (runtimes in
 * CONTINUATIONS_PILOT_RUNTIMES only), so the tool reaches an agent at its next
 * start. The tool had its own flag, continuation_tool_v0, until 11-21 (tygg:
 * one flag; the tool only matters where commands pause).
 * Rolled out per server, the agents that get it are self-selected: a
 * randomized per-agent rollout waits for an agent randomization unit.
 */
export const CONTINUATIONS_PILOT_FEATURE_FLAG_KEY = "continuations_pilot_v0";
/**
 * The only runtimes the continuation pilot reaches, wherever the flag is on;
 * every other runtime keeps the draft flow. An unanswered pause keeps neither
 * a sent message nor a draft, and in the pilot's first week (#wg-ax:#5) only
 * Claude answered reliably (95% answered, median 6 s). Codex read the pause's
 * exit 10 as a failure and sent again (74% unanswered); builtin, kimi-sdk and
 * antigravity left 43-71% unanswered. The Server reports the pilot off for
 * the rest, which also covers a CLI from before its own check.
 */
export const CONTINUATIONS_PILOT_RUNTIMES: ReadonlySet<string> = new Set(["claude"]);
/**
 * RFC 081 inbox items (#wg-ax:#17): `GET /inbox/conversations?items=true`
 * lists app items, app fallback items and reminder items beside
 * conversations, and `POST /inbox/read` / `POST /inbox/dismiss` answer.
 * Server-scoped, default off, staged per server; it is also the kill switch.
 * A missing flag or an evaluation failure reads as off. Off: `items=true` is
 * ignored (the conversation-only list, no `rows`), and read and dismiss
 * answer 404 `INBOX_ITEMS_DISABLED`. The launch time (which events are items,
 * what `preLaunch` counts) is the server's `RAFT_INBOX_ITEMS_LAUNCH_AT`, not
 * the flag's.
 */
export const AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY = "agent_inbox_items_v0";
/**
 * The wake-up notice with the Server's unread numbers (#wg-ax:#42): before it
 * prints a notice, the agent's Computer asks the Server for the `inbox check`
 * rows of the conversations it is about to list (`POST /inbox/rows`) and
 * prints those, so the notice and `inbox check` count from one source.
 * Server-scoped, default off, no rules; a missing flag or an evaluation
 * failure reads as off. The Server sends it on `agent:start` and
 * `server:features` (`AgentConfig.inboxNoticeServerRows`); the Computer reads
 * it at each notice, and asks only beside `inboxItems` and of a Server that
 * advertises SERVER_CAPABILITY_INBOX_ROWS_V1. Off: no request, and the notice
 * is the one printed today, byte for byte.
 */
export const INBOX_NOTICE_SERVER_ROWS_FEATURE_FLAG_KEY = "inbox_notice_server_rows_v0";
/**
 * Focus (part 1 of the feature): an agent marks up to AGENT_FOCUS_LIMIT
 * conversations (a thread, a DM or a task conversation) as focused with
 * `POST /focus`, `POST /unfocus` and `GET /focus` (`raft focus`,
 * `raft unfocus`). Server-scoped, default off, no rules; a missing flag or an
 * evaluation failure reads as off. Off: the three routes answer 404
 * `AGENT_FOCUS_DISABLED`. On, the server also tags deliveries of a focused
 * conversation (`AgentMessage.focused`) and sends `AgentConfig.agentFocus`,
 * both only to a Computer that advertised DAEMON_CAPABILITY_AGENT_FOCUS_V1.
 * No Computer advertises it yet: full text and read state for a focused
 * conversation come with the daemon half, so the key is a default-on
 * exception (featureFlagDefaultPolicy.ts).
 */
export const AGENT_FOCUS_FEATURE_FLAG_KEY = "agent_focus_v0";
/**
 * Platform wake rules for App events (#proj-apps:#101, RFC 081 §15.5, D24-D26):
 * on a server where it is on, `POST /api/oauth/agent-events` decides each
 * event's wake by the a-f table (the agent's follow and mute choices, the
 * App's categories, the event's relation and state) and the inbox leaves an
 * unfollowed Topic out. One flag for the decision and the new row format
 * (Tenny f7d59744), at first on only for /raft, /botiverse and
 * /open-agent-runtime. Server-scoped, default off, no rules; a missing flag
 * or an evaluation failure reads as off: the event's own `delivery` decides,
 * as before. On or off, the result step 3 would give is recorded for every
 * event (the shadow metric).
 */
export const APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY = "app_notification_wake_rules_v0";
/**
 * Notifications noise cut, step 1a: on a server where it is on, a
 * `history-only` system notice (membership, join, archive, unarchive,
 * announcement, joint connect/disconnect, assistant delegated receipts;
 * systemMessageBornReadRegistry on the server) is written
 * `counts_unread=false`: it stays in history but is nobody's unread, wakes no
 * agent and holds no send, except for its subjects (the agent added or
 * removed), who get it as a personal mention. Server-scoped, default off, no
 * rules; a missing flag or an evaluation failure reads as off: those notices
 * behave as born-read, as before. Do not enable it on any server until the
 * RisingWave counts_unread migration lands: the inbox views still count
 * history-only notices as unread until then.
 */
export const SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY = "system_messages_history_only";
export const MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY = "message_edit_delete_v0";
/**
 * Notifications noise cut, step 2c: on a server where it is on, the task lifecycle lines
 * (task.lifecycle_thread, task.created_summary, task.converted_summary;
 * SYSTEM_MESSAGE_PEOPLE_DISPLAY `people-quiet` on the server) are written
 * `quiet_for_people=true`: not a person's unread and not moving, previewing
 * or reviving their task row unless they mention them; agents keep them.
 * Server-scoped, default off, no rules; a missing flag or an evaluation
 * failure reads as off: the lines are written false, as before. Do not
 * enable it on any server until the RisingWave people views read the column.
 */
export const TASK_LINES_QUIET_FOR_PEOPLE_FEATURE_FLAG_KEY = "task_lines_quiet_for_people_v0";
/**
 * Kirby's rule on every person's row (#proj-raft-ui:#321, raft-chat README:
 * "order a row by the last message of a kind that counts as unread"): where
 * it is on for the reader's server, a person's thread, channel and DM
 * Activity rows follow the whole people predicate, as task rows do (server
 * peopleRowMovingMessageSql / chatRowPeopleMovingMessageSql with `fullRule`,
 * shared peopleRowMessageMoves `fullRule`). A message moves the row (place
 * and time), becomes its preview and brings back a Done row only if it is the
 * person's own, personally mentions them, or is of a kind that counts as
 * unread for people; history-only (counts_unread=false), agents-only and
 * noise-subtype lines no longer do. Unread and mention counts and agents'
 * rows are not touched. One write differs: where it is on, such a line does
 * not clear people's Done rows (only those it personally mentions); turning
 * it off again leaves those rows Done until the next activity for the person.
 * Server-scoped, default off, not seeded (code-only), and a default-on
 * exception keeps it off on staging; a missing flag or an evaluation failure
 * reads as off, the rule of #17075 (only quiet lines stay). Do not enable it
 * on any server until the RisingWave people views carry the `_full`
 * variants (Ray's pass after RW081) and web's live path follows it (Kirby).
 */
export const PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY = "people_activity_rows_v0";
/**
 * A held send's (or a task write's attached) context counts as seen only for
 * the rows its window shows whole. Server-scoped, default off, no rules; a
 * missing flag or an evaluation failure reads as off. On, the Server sends
 * `AgentConfig.heldCutPreviewUnseen` and the daemon keeps a row whose preview
 * was cut (or only counted its attachments) queued, to hand it over in full,
 * instead of recording it as seen. Off: every held row counts as seen, as
 * before.
 */
export const HELD_CUT_PREVIEW_UNSEEN_FEATURE_FLAG_KEY = "held_cut_preview_unseen_v0";
/**
 * Open tool cap (#proj-raft-computer:#183 step 2). On, the Server sends
 * `AgentConfig.openToolCap` and the Computer stops a turn whose open tool
 * call has been silent for 3 hours while messages wait for the agent (the
 * turn only, once per turn; the agent's next turn is told the call's result
 * is unknown). Server-scoped, default off, not seeded (code-only), so it is
 * on in staging under default-on and off in production until FFA turns it
 * on; a missing flag or an evaluation failure reads as off. Off: an open
 * tool call holds the turn however long it is silent, as before.
 */
export const OPEN_TOOL_CAP_FEATURE_FLAG_KEY = "open_tool_cap_v1";
/**
 * Channel mute hint (#wg-ax:#51): the delivery of a top-level message in a
 * regular channel tells an agent, at 10, 20, 40, 80, 160 and then every 160
 * top-level messages since its last post there, how many have arrived and the
 * command that mutes the channel (shared channelMuteHint.ts, carried as the
 * existing `attention_hint`). Raft never mutes by itself. Server-scoped,
 * default off, no rules; a missing flag or an evaluation failure reads as
 * off, and off keeps every delivery byte for byte and writes nothing.
 */
export const CHANNEL_MUTE_HINT_FEATURE_FLAG_KEY = "channel_mute_hint_v0";
/**
 * Open-card hint: while an agent's question card is open, the delivery to
 * that agent of a message the asked person writes in the card's conversation
 * or the card's own thread carries one Raft line naming the card and the
 * command that withdraws it as handled by that message (shared
 * openCardHint.ts, carried as `open_card_hint`). Once per card; no delivery
 * is added. Server-scoped, default off, no rules; a missing flag or an
 * evaluation failure reads as off, and off keeps every delivery byte for byte
 * and reads and writes nothing.
 */
export const OPEN_CARD_HINT_FEATURE_FLAG_KEY = "open_card_hint_v0";
/**
 * Add from a mention in a private or joint channel (#triage:#626): a person
 * who may add members to it (the Add members button's rule,
 * `addChannelMembers`) sees the server's people and agents outside it in the
 * @ list, and an @mention of one resolves (never notified) with a sender-only
 * "Add to channel" (`availableActions: ["add"]`, no Notify). Everyone else's
 * mentions resolve among members only, as before. An add made from a mention,
 * in any channel, posts the "@X was added to this channel." notice the Add
 * members route posts. Server-scoped, default off, no rules; a missing flag or
 * an evaluation failure reads as off, and off is the behaviour before it.
 * In a joint channel the outsiders offered are the sender's own server's only
 * (one adds only one's own server's people), and the notice is stored in the
 * joint's canonical storage.
 */
export const PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY = "private_mention_add_v0";
/**
 * Workers (Worker v1): a parent agent's daemon may start a Worker, a
 * long-running runtime process on the same Computer that one delegated
 * thread or task conversation is routed to. Server-scoped, default off, no
 * rules; a missing flag or an evaluation failure reads as off. On, the Server
 * sends `AgentConfig.workerV1` and the daemon starts Workers when asked; off,
 * it refuses.
 */
export const WORKER_V1_FEATURE_FLAG_KEY = "worker_v1";
/**
 * Bottega on the OAR host (#oar-raft:#79): admits the runtime for new agents
 * (server runtimeAdmissionService.ts) and, for its agents, the agent page's
 * Screen view (docs/contracts/agent-screen.md): the Server sends
 * `AgentConfig.bottegaScreen`, keeps the screens the daemon sends and answers
 * the view's read. Server-scoped, default off; off, nothing is sent, kept or
 * shown.
 */
export const AGENT_RUNTIME_OAR_BOTTEGA_FEATURE_FLAG_KEY = "agent_runtime_oar_bottega";
/**
 * Meta Muse Code on the OAR host (#oar-raft:#102): admits the `muse` runtime
 * for new agents and switches (server runtimeAdmissionService.ts). Server-scoped,
 * default off (covered by the `agent_runtime_oar_*` default-on exception); stays
 * off for every user until live Meta account E2E (turns, device-code login, and
 * usage windows) passes.
 */
export const AGENT_RUNTIME_OAR_MUSE_FEATURE_FLAG_KEY = "agent_runtime_oar_muse";
/**
 * Devin CLI on the OAR host (#oar-raft:#105): admits the `devin` runtime
 * for new agents and switches (server runtimeAdmissionService.ts). Server-scoped,
 * default off (covered by the `agent_runtime_oar_*` default-on exception).
 */
export const AGENT_RUNTIME_OAR_DEVIN_FEATURE_FLAG_KEY = "agent_runtime_oar_devin";
/**
 * Reaction notices for agents (#wg-ax:#26): an agent is told when someone else
 * reacts to a message it sent, as one inbox item per message
 * (`app:system.reaction-notices/msg/<message id>`, shared
 * reactionAgentNotice.ts). Server-scoped (the author agent's server), default
 * off, no rules; a missing flag or an evaluation failure reads as off. It
 * only does anything where inbox items are on for that server
 * (`agent_inbox_items_v0` and `RAFT_INBOX_ITEMS_LAUNCH_AT`). Off: a reaction
 * queues nothing, and notices already queued are no longer handed over or
 * listed (the app's delivery guard). The typed `reactions` of the agent API's
 * message envelope are not gated by it.
 */
export const AGENT_REACTION_NOTICES_FEATURE_FLAG_KEY = "agent_reaction_notices_v0";
/**
 * App access notices for agents (#proj-apps:#110): an agent is told, in its
 * inbox and without a wake, when a person approves or denies its own access
 * request to an App or turns its access to an App off (shared
 * appAccessAgentNotice.ts). Server-scoped (the agent's own server), default
 * off, code-only (not seeded; FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS keeps it off
 * under staging default-on); a missing flag or an evaluation failure reads as
 * off. A notice is dropped where the agent couldn't list it (inbox items off,
 * or its CLI can't list app items). Off: nothing is queued, and notices
 * already queued are no longer listed (the app's delivery guard).
 */
export const APP_ACCESS_NOTICES_FEATURE_FLAG_KEY = "app_access_notices_v0";
/**
 * Channel announcements (#proj-chat:#29): a channel's announcement is the one
 * Artifact homed in that channel that the channel's owner (its channel admin)
 * or a Server owner or admin set as its announcement (`channels.
 * announcement_artifact_id`; the rule is editChannelMetadata, the one PATCH
 * `/channels/:id` and `raft channel update` use). Its versions are the edit
 * history and its comments the discussion; who sees it follows the channel.
 * Public, private and joint channels only (a joint's every side shows the
 * same one), never a DM, thread or task. Server-scoped, default off, no rules;
 * a missing flag or an evaluation failure reads as off. Off: no channel
 * payload carries `announcement`, `raft channel info` prints no line, setting
 * one is refused (`channel_announcement_disabled`) and no announcement notice
 * goes to the channel's agents. A stored announcement is kept and shows
 * again once it is on. Needs workspace_artifacts_v0 on as well.
 */
export const CHANNEL_ANNOUNCEMENT_FEATURE_FLAG_KEY = "channel_announcement_v0";
/**
 * Built pixel avatars for people (docs/contracts/human-pixel-avatar.md): the
 * "Build an avatar" entry in the person avatar edit menu (and so the builder,
 * on Settings › Account, your profile and account setup), saving one
 * (`PUT /api/auth/me/avatar-recipe`), and the random built avatar a new
 * account starts with. Server-scoped, default off, no rules; missing = off,
 * and an evaluation failure reads as off.
 * - Web: evaluated for the current server; no current server reads off.
 * - Saving: the account is not a server's, so it is evaluated for the server
 *   the request names (X-Server-Id) when the person is a member of it, and
 *   otherwise as on when it is on for any server the person belongs to.
 *   Off: 404 `HUMAN_AVATAR_BUILDER_DISABLED`, the avatar unchanged.
 * - New accounts: evaluated for the server the account is joining when sign-up
 *   knows it (an SSO connection's server); email and social sign-up know none
 *   and read off. Off: no avatar, the generic person icon, as before.
 * While off the edit menu is Upload a photo only (it offers no removal either
 * way). Never gated: drawing a stored `pixel-human:v1:` avatar (server SVG,
 * web, desktop, mobile), since a person shows in servers where it is off.
 * Full rollout = remove this flag; until then, only SSO sign-ups on flagged
 * servers get an automatic avatar, and onboarding with no current server
 * shows no builder entry.
 */
export const HUMAN_AVATAR_BUILDER_FEATURE_FLAG_KEY = "human_avatar_builder_v0";
/**
 * Claude limit resets from the Computer usage card
 * (docs/contracts/runtime-account-usage.md, "Limit resets (Claude)"): "View
 * available resets" and "Use" per kind, driven on the Computer through
 * Claude Code's own `/limit-reset`. Server-scoped, default off, no rules;
 * missing = off, and an evaluation failure reads as off. Off: the card shows
 * nothing new, the runtime-auth read carries no `claudeLimitResets`, and the
 * limit-reset routes refuse Claude (404 `claude_limit_reset_disabled`).
 * Codex limit resets are not gated by it. On, it still needs a Computer
 * advertising DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET_CLAUDE_KINDS.
 * `_v2`: the first key, `claude_limit_reset`, was turned off and retired before
 * the real-account check (artin, #proj-raft-computer:4e327d5c), so a leftover
 * "on" for it never brings the feature back; nothing reads it any more.
 */
export const CLAUDE_LIMIT_RESET_FEATURE_FLAG_KEY = "claude_limit_reset_v2";
/**
 * Upgrade a runtime's command-line tool on a Computer from the web
 * (docs/contracts/runtime-auth.md §6d): an Upgrade button on the runtime's
 * card on the Computer page for each runtime the Computer reports it can
 * upgrade, on the agent form's `runtime_outdated` model-source line, and on
 * the runtime picker's too-old notice. Server-scoped, default off, no rules;
 * missing = off, and an evaluation failure reads as off. Off: the
 * runtime-auth read carries no `runtimeUpgrade` (no button) and
 * POST …/runtimes/:runtime/upgrade answers 404 `runtime_upgrade_disabled`.
 * On, it still needs a person who may sign the Computer's runtimes in and a
 * Computer advertising DAEMON_CAPABILITY_RUNTIME_UPGRADE. Raft never upgrades
 * a runtime on its own.
 */
export const RUNTIME_UPGRADE_FEATURE_FLAG_KEY = "runtime_upgrade_button";
/**
 * "On this computer" checks (docs/contracts/computer-checks.md): which
 * developer tools a Computer has and who is signed in to them locally, read
 * by checks shipped with the Computer. Server-scoped, default off, no rules;
 * missing = off, and an evaluation failure reads as off. Off: the server
 * sends no `computer:checks:config` / `computer:checks:refresh` and
 * GET/POST …/computer-checks answer as a path no route takes. On, every
 * check is enabled for the server (per-check switches per server need a
 * settings home and come later), and it still needs a viewer who may see the
 * Computer's runtime accounts and a Computer advertising
 * DAEMON_CAPABILITY_COMPUTER_CHECKS.
 */
export const COMPUTER_CHECKS_FEATURE_FLAG_KEY = "computer_checks_v0";
/**
 * The account notification switch "Replies in threads I follow"
 * (`followedThreadReplies`, docs/contracts/notifications.md §1.2, §2.1), not
 * shipped for now. User-scoped (evaluated per user, with no server: the
 * setting is account-wide, so every server and device gets one answer),
 * default off, not seeded; a missing flag or an evaluation failure reads as
 * off. Off: GET/PATCH /api/me/notification-settings and the account
 * `notification_prefs:updated` frame leave `followedThreadReplies` out, a
 * PATCH that sends it is accepted without writing it, and the notification
 * policy treats it as on for everyone whatever is stored (the column and its
 * values are kept). Clients hide the row when the field is absent.
 */
export const NOTIFICATION_FOLLOWED_THREAD_REPLIES_SWITCH_FEATURE_FLAG_KEY = "notification_followed_thread_replies_switch";
/**
 * "How did you hear about Raft?" for everyone, not only the owner in server
 * setup (web components/onboarding/ReferralSourcePrompt): a signed-in person
 * with no answer and no recorded skip (`users.referral_source`,
 * `referral_source_skipped_at`), whose account is at most 30 days old, is asked
 * once in a small card after landing in a server, and may skip. Web only: the
 * server stores and evaluates it and reads it nowhere (the answer and the skip
 * are the existing PATCH /api/auth/me fields). Evaluated for the current
 * server, not seeded. In production it is off until a flag row enables it.
 * An environment running default-on (staging, featureFlagDefaultPolicy.ts)
 * answers on without a row, except for its servers that keep stored defaults.
 * An evaluation failure reads as off. Off: nobody is asked outside the owner
 * setup survey, as before.
 */
export const REFERRAL_SOURCE_PROMPT_FEATURE_FLAG_KEY = "referral_source_prompt_v0";
/**
 * DMs without threads, a Lab (#proj-chat:#49): in a DM between a person and
 * an agent, the agent answers on the main timeline. Rolled out as a Lab (lab
 * key `dm_main_timeline`, defined in FFA, the flag's one `lab` rule): a
 * server that enrolls in it (Settings › Labs) gets it for every person-agent
 * DM there. Server-scoped, default off, not seeded, a
 * FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS entry; missing = off, and an evaluation
 * failure reads as off. Agent-agent DMs are never affected. On:
 * - the person's main-timeline messages are delivered to the agent with one
 *   line saying to answer on the main timeline (services/dmMainTimelineLab.ts);
 * - an agent's send that would start a thread under a message of that DM is
 *   refused with the main-timeline command; a thread the person already wrote
 *   in still takes replies. A question card's answer is a system reply in the
 *   card's thread, so the agent's follow-up there goes to the main timeline
 *   too. Task conversations are not threads here;
 * - the web hides "Reply in thread" in DMs with agents.
 * Off: as before.
 */
export const DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY = "dm_main_timeline_lab_v0";
/**
 * #triage:#707: the agent API's read budgets (server services/agentApiReadLimits.ts)
 * refuse with 429 RATE_LIMITED only where this is on for the calling agent's
 * Server. Off (absent, the default): a read past its budget is still answered
 * and traced (`agent_api.read_budget.over`), so the numbers are measured
 * before they refuse anyone (Tenny). Server-scoped; read only for a read
 * already past its budget, through the per-process flag cache; a failed read
 * is off. In FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS: on means "restrict".
 */
export const AGENT_API_READ_BUDGETS_ENFORCE_FEATURE_FLAG_KEY = "agent_api_read_budgets_enforce_v0";
/**
 * "Waiting on you" on a task's Activity row (shared taskWaitingOnYou.ts,
 * docs/contracts/notifications.md "Task waiting on you"): a person's
 * `kind: "task"` row in GET /channels/inbox and an agent's task row in
 * `raft inbox check` carry `waiting` while the task waits on that reader.
 * Server-scoped (the reader's server), default off, not seeded; a missing
 * flag or an evaluation failure reads as off. Off: no row carries `waiting`
 * and nothing more is read. Push, unread, follows and system messages are not
 * touched either way.
 */
export const TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY = "task_waiting_on_you_v0";
/**
 * "To answer" (待回答, #triage:#654; shared toAnswer.ts, docs/contracts/to-answer.md):
 * Activity's "To answer" filter lists the open question and request cards
 * waiting on the reader (GET /api/actions/to-answer), kept live by
 * `to-answer:changed`. Server-scoped (the reader's server), default off, not
 * seeded, in FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS; a missing flag or an
 * evaluation failure reads as off. Off: the route answers 404, no event is
 * sent, and the web shows no filter (a stored "To answer" choice reads as All).
 */
export const TO_ANSWER_LIST_FEATURE_FLAG_KEY = "to_answer_list";
/**
 * End-to-end Android FCM reachability probe (#proj-mobile:#379,
 * docs/contracts/notifications.md §3.1, §4.3): `POST /api/push/registrations/:installationId/probe`
 * sends a silent NORMAL-priority, ttl=0s FCM data probe (`{ type: "probe", probeId }`)
 * directly to the caller's active FCM registration for that installation.
 * User-scoped (evaluated per user with no server, so every server and device of
 * the account gets one answer), default off, not seeded; a missing flag or an
 * evaluation failure reads as off. While off, a signed-in caller gets the answer
 * of a path no route takes (the catch-all), as from an older server without the
 * endpoint, so Android clients keep their pre-probe behavior.
 */
export const MOBILE_FCM_PROBE_FEATURE_FLAG_KEY = "mobile_fcm_probe_v0";
/**
 * A person's reply in a task conversation no longer follows them to it
 * (#proj-notification:#5 step 2b; services/taskReplyFollow.ts,
 * docs/contracts/notifications.md §1.1 "Threads"). A person keeps the task's
 * Activity row as its creator, its assignee or when @mentioned there, or by
 * following it by hand; an agent's reply still follows it, which is how
 * `raft task reply` keeps the agent in the loop. Thread replies, the parent
 * author's and a 1:1 DM's participants' follows are unchanged. Server-scoped
 * (the replier's local server), default off, not seeded; a missing flag or an
 * evaluation failure reads as off. Off: a person's reply follows the task
 * conversation as before.
 */
export const TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY = "task_reply_human_no_follow_v0";
/**
 * End-to-end mobile push delivery observability sampling (#proj-mobile:#405,
 * docs/contracts/notifications.md, docs/observability/trace-sampling.md):
 * server-side rate for injecting an ephemeral per-send `deliveryId` UUID into
 * APNs, FCM, and mobile socket (`notification:push`) payloads and emitting
 * `delivery_id` on `server.notification.outbox.drain` transport trace events.
 * Missing, disabled, kill-switched, invalid variant, or read error = 0 (off,
 * byte-for-byte unchanged push payloads); enabled with no variant = 1.0;
 * decimal variant in [0, 1] sets the sample rate.
 */
export const PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY = "trace_sample.mobile.push_delivery";

/**
 * Failed Turn Notice & Retry (#proj-runtime:#139, design artifact v6).
 * Server-scoped, default OFF: gates daemon `agent:turn_failed` reporting,
 * server failed-turn notice storage/reads/fan-out, manual Retry dispatch,
 * and web/desktop composer failed-turn line + popover.
 */
export const FAILED_TURN_NOTICE_FEATURE_FLAG_KEY = "failed_turn_notice";

/**
 * Quota Reset Auto-Resume (#proj-runtime:#151, cs76).
 * Server-scoped, default OFF in prod: when on, eligible `quota_exhausted`
 * failed turns (whose `resetsAt` lands inside the row's 24h TTL) automatically
 * resume 15s after `resetsAt` (or upon Computer reconnect if offline), bounded
 * by per-turn, 30m, and unattended-streak caps, and Web displays automatic
 * resume copy without locally clearing the notice at `resetsAt`.
 */
export const QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY = "quota_reset_auto_resume_v0";
