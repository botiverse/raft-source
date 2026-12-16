/**
 * Task #255: staging "default-on" for feature flags.
 *
 * When an environment sets `FEATURE_FLAGS_DEFAULT_ON` (truthy: "true" or "1"),
 * the LAST step of flag evaluation, the stored `default_enabled` fallback,
 * answers ON, and so does a key with no row at all (Tenny: newly merged flags
 * must work on staging without creating rows; evaluate a missing row as
 * `{ key, defaultEnabled: false }`). Nothing else moves: the kill switch,
 * `enabled = false`, every matching rule (deny rules included) and the
 * missing-randomization-unit guard still decide before the fallback is read.
 * The pre-auth evaluator only answers rows marked pre_auth_evaluable, so a
 * missing row stays off there.
 *
 * A key listed in FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS (with the reason) keeps
 * the stored default. No server is exempt (Tenny, task #255): a server that
 * needs a flag off adds a deny rule for it in FFA.
 *
 * The API honours the variable only where DEPLOYMENT_ENV is "staging"
 * (featureFlagDefaultPolicy in featureFlagService.ts); the Worker's production
 * config is pinned and does not carry it.
 *
 * Pure and env-free on purpose: the API server reads process.env and the
 * Feature Flag Admin Worker reads its own Worker vars, then both call
 * `featureFlagDefaultPolicyFromEnv` / `describeEffectiveDefault`. Imported by
 * the Worker through the `@botiverse/raft-shared/feature-flag-default-policy`
 * leaf, so it must not import anything.
 */

export const FEATURE_FLAGS_DEFAULT_ON_ENV = "FEATURE_FLAGS_DEFAULT_ON";

/** Entries whose key ends with this suffix match every flag key starting with the rest. */
export const FEATURE_FLAG_DEFAULT_ON_PREFIX_WILDCARD = "*";

/**
 * Flags whose fallback must never flip under default-on, with the reason.
 * A key ending in `*` is a prefix entry (`antiproton_*` covers every
 * `antiproton_` flag). Under default-on a key with no row turns on too, so a
 * code-only ("not seeded; missing = off") flag that must stay off belongs
 * here: run packages/server/scripts/feature-flags-default-on-diff.ts first.
 *
 * Rule for adding one (Tenny, task #255): a flag is an exception only if on
 * means "stop" or "restrict"; it deletes data or locks people out; it costs
 * money; it is under security review; or it needs something staging does not
 * have (an external service or credential, a data prerequisite, a peer that is
 * not ready). Anything else is on by default on staging.
 */
export const FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS: Record<string, string> = {
  // Inverted or emergency switches: ON means "stop" or "restrict".
  legacy_mobile_oauth_upgrade_required_v0: "inverted: on forces old mobile clients to upgrade",
  // Minimum supported mobile build gates. The variant is an integer build number (1.20.0 = 12000000), set only
  // through the default variant; no per-server rules.
  mobile_min_build_android_v1: "inverted: on blocks Android builds below the default variant's build number",
  mobile_min_build_ios_v1: "inverted: on blocks iOS builds below the default variant's build number",
  remote_computer_upgrade_hold_linux: "inverted: on holds Linux Computer upgrades",
  remote_computer_upgrade_hold_macos: "inverted: on holds macOS Computer upgrades",
  remote_computer_upgrade_hold_windows: "inverted: on holds Windows Computer upgrades",
  dm_main_timeline_lab_v0: "restrict: on refuses agents' new threads in every person-agent DM of the server; a Lab, on only for servers enrolled in it (#proj-chat:#49)",
  computer_version_enforcement: "restrict: on holds agents on Computers below a raised version floor (the built-in floor holds regardless)",
  computer_version_stop_refused_v1: "stop: on makes Computers refused below the version floor for days stop reconnecting for good (irreversible for those clients); a human turns it on (#432)",
  runner_credential_reconcile_count_only: "emergency: evidence mode for runner credential reconcile, toggled by hand",
  agent_api_read_budgets_enforce_v0: "restrict: on answers 429 to agent API reads past their per-route budget; off only traces them (#triage:#707)",
  search_text_match_count_gate_v0: "restrict: on answers relevance searches over the counted match cap newest first and cuts every search's deadline on the server to 18 s; off only traces the count (one capped count per ranked search, up to 2 s) (#raft-architecture:#73)",
  sync_inbox_staging_held_v0: "restrict, staging testing aid: on holds every inbox_row of a capable sync pull, then resets held_too_long",
  risingwave_read_alternate_v0: "needs what staging may not have: on moves every main RisingWave read to RISINGWAVE_ALTERNATE_DATABASE_URL (#proj-deploy:#93); a human flips it in production",
  // Destructive, or can lock people out.
  closed_server_purge: "destructive: purges closed servers' data",
  runner_credential_reconcile: "destructive: revokes runner credentials on every daemon reconnect",
  agent_repeated_wake_guard: "stop: ends the process of an agent woken repeatedly by one message (#proj-runtime:#62); count-only until a human turns it on",
  account_deletion_v0: "destructive: lets people schedule deleting their account",
  server_sso_required_v1: "lockout: requires SSO sign-in for a server's members",
  auth_second_factor_v1: "lockout: enrols and enforces a second sign-in factor",
  joint_source_exit_v1: "operator-only: turned on only by activate-joint-source-exit.ts after its guarded checks (first server rule, then defaultEnabled for all servers via apply-default-on); never flip the default in the admin, it skips the no-live-source check",
  // Billing or paid calls.
  pro_seat_add: "billing: adds paid Pro seats",
  llm_translation_v0: "billing: paid LLM translation calls",
  voice_dictation_v1: "billing: paid streaming speech-to-text calls through holt-live; needs HOLT_LIVE_DICTATION_API_TOKEN and Origin allowlist",
  pro_prepaid: "billing: starts prepaid Pro checkouts through Alipay",
  // External services, credentials or public indexing.
  dictation_via_accel_v0: "external: routes dictation WebSocket through the accelerator URL configured in the flag variant (bare ws/wss URL or '<scope> <url>'); rolls out via allow rules and country/session-split variant after relay readiness checks (#wg-live:#26, #wg-live:#66)",
  dictation_internal_v0: "rollout: switches composer voice dictation to Raft's built-in /api/voice/live/v1/{stream,dictate} engine (#wg-live:#67); deploy image BEFORE turning on and turn off BEFORE image rollback",
  mobile_push_fcm_v0: "external: sends through FCM and needs its credentials",
  slack_bridge_v0: "external: Slack bridge needs Slack app credentials",
  slack_attachment_transfer: "external: works only through the Slack bridge (an exception above)",
  feishu_bridge_v0: "external: Feishu bridge needs a customer's Feishu self-built app credentials",
  feishu_bridge_auto_reconcile_v0: "external: resends to Feishu by uuid; on only after staging confirms a repeated uuid returns the original message (design 8.5 item 8)",
  feishu_bridge_inbound_files_v0: "rollout: hands Feishu files off as feishu.v2, which replicas of the release before cannot read; on only after every replica runs the release that reads it (docs/operations/feishu-bridge.md 4.5)",
  agent_migration_hosted_v0: "external: needs the hosted runtime, as antiproton_*",
  vault_app: "external: staging has no Vault app registered, so on would offer an app that is not there",
  "antiproton_*": "external: Antiproton hosted runtime and models need hosted credentials",
  "agent_runtime_oar_*": "external: OAR runtime host needs daemons that advertise it",
  grok_runtime_v0: "external: Grok runtime needs provider credentials",
  public_server_v0: "external: makes servers publicly reachable",
  // Data or legal prerequisites that a deploy does not satisfy.
  search_joint_conversation_walk_v0: "data: only after the 0764 conversation_id backfill verified 0/0 and its index is valid",
  reminder_app: "data: staging has no Reminder app, so on makes the built-in reminder commands refuse; lift once staging registers its own Reminder app",
  public_visitor_id_v0: "legal: cookie banner and visitor id only once the privacy policy and banner copy are published",
  mcp_account_model: "data: the MCP account model reads managed_mcp_app_accounts/exclusions, so only after its backfill ran and the diff counts 0 unexplained (#wg-apps-ux:#61); turned on per server by rule",
  // Activity's "To answer" list (#triage:#654) is on for every Server and the server and web no longer read this key;
  // the entry keeps the App's reading of it unchanged on staging until the record is deleted.
  to_answer_list: "kept only for mobile App versions that still read it; code checks removed, #raft-feature-flag:#122",
  // Under staged acceptance: stays off until its acceptance is read.
  agent_migration_bundle_encryption: "security review: bundle encryption's server half (#wg-agent-migration:#35 part 2); on per server only after the review and the internal end-to-end move",
  agent_migration_precopy_v0: "rollout: the two-pass move ships in parts (#wg-agent-migration:#32 PLAN-twopass) and needs bundle encryption's server half; on per server only after the internal end-to-end move",
  composer_live_markdown_v0: "acceptance: the expanded composer's live Markdown editor; on only after the real-device input method and dictation tests pass, a human's call (#triage:#671)",
  // Both halves exist (Computers advertise agent:focus-v1) and the focused-body size limits are in the code
  // (16 KB a message, 32 KB a write, set from production message sizes; docs/contracts/agent-focus.md, "Size limits").
  // Stays off for every production server, our own included, until the scripted staging test passes on both agent
  // hosts and the limits' telemetry is confirmed arriving from staging ("Not done"). On staging it is turned on per
  // server through the flag admin for that test; lift this once both hold.
  // Staged rollout: on first only for three servers, widened after a day of shadow data (Tenny f7d59744).
  // Notifications noise cut step 1a: the RisingWave inbox views do not read messages.counts_unread yet.
  message_edit_delete_v0: "data: enable per server after the body revision and history migrations, mobile client support and unread projections are ready",
  system_messages_history_only: "data: do not enable on any server until the RisingWave counts_unread migration lands (the inbox views still count history-only notices as unread); then on per server through allow rules",
  // Notifications noise cut step 2c: the RisingWave people views do not read messages.quiet_for_people yet.
  // Remove once Ray's staging rebuild is read back (Tenny ad0a8670).
  task_lines_quiet_for_people_v0: "data: do not enable on any server until the RisingWave people views read messages.quiet_for_people (Ray's rebuild readback); then a person turns it on per server through allow rules",
  // Kirby's rule on thread, channel and DM rows (#proj-raft-ui:#321): a read-side flag whose peers are not ready.
  people_activity_rows_v0: "needs a peer that is not ready: the RisingWave people views carry the full-rule latest/preview/Done variants only after Ray's pass after RW081, and web's live path follows it only after Kirby's change; then on per server through allow rules",
  // Activity stage 3 (#raft-architecture:#67 §6): stated to inbox_row.v2 clients as inboxRows.streamOnly.
  activity_stream_only_v0: "needs a peer that is not ready: on tells inbox_row.v2 clients to drop their Activity list re-reads, and no client follows the stream-only cases yet; remove once web and the app pass them, then on per server through allow rules",
  app_notification_wake_rules_v0: "rollout: on only through allow rules, first /raft, /botiverse and /open-agent-runtime, widened from the shadow wake data (RFC 081 §15.9)",
  desktop_server_views_v0: "rollout: Raft Desktop one page per server, per person through allow rules, internal accounts first; default-on waits for the desktop.memory numbers (Tenny, #proj-desktop:#56)",
  agent_focus_v0: "acceptance: off for every production server, our own included, until the scripted staging test passes on both agent hosts and the size-limit telemetry is confirmed arriving from staging (docs/contracts/agent-focus.md, Not done)",
  // Worker v1 lands in phases (host, routing, scope checks, CLI, hand-back): a Worker started before the
  // proxy's scope checks would act as its parent everywhere. On per server through the flag admin until done.
  worker_v1: "half built: off for every server under default-on until Worker v1's scope checks and hand-back land; turned on per server through the flag admin",
  // The workspace tabs shell lands in phases (#proj-workspace:#479): on before the shell and its modules exist
  // would open objects in a shell that is not there.
  workspace_tabs_v0: "half built: the workspace tabs shell lands in phases; off under default-on until it is complete, then on per server through the flag admin",
  // The phone's navigation bar learns Apps in phases (#proj-mobile:#455): mobile 1.35.0+ and the web
  // (only with `hostBar=apps`) read tab_bar_apps_v1 alongside tab_bar_places_v0 (#proj-workspace:#502/#503).
  tab_bar_apps_v1: "half built: Apps in the phone navigation bar land in phases (#proj-mobile:#455, #proj-workspace:#503); on per server through the flag admin",
  // Under security review: stays off until the review closes.
  prepared_request_card_v0: "security: runs a request with the presser's authority; staged review (RFC 085)",
  external_invite_card_v0: "security: an agent prepares an invite of people outside the server; on per server after Tenny/Warden review and a real staging invite (#wg-rbac:#123)",
  agent_create_external_card_v0: "security: an agent proposes an external agent and gets its login; on per server after Warden's review and the staging walk-through (#raft-architecture:#64)",
  data_export_v0: "security: copies personal and server data out of Raft; under Tenny/Warden review; on only through allow rules",
  message_gen_ui_v0: "security: under security review: agent-written JSX runs in Sprout's sandbox inside the message list, and Sprout is days old; on per server only through allow rules (#proj-chat:#74)",
  // Rolled out per server: a new agent-facing notice whose text is under AX review (#proj-apps:#110).
  app_access_notices_v0: "rollout: agent-facing App access notices; on per server through allow rules once their text is reviewed (#proj-apps:#110)",
  app_release_notes_v0: "security: App-written text shown to people and agents of other servers; on per server through allow rules once App Admin review (PR 2) ships and Tenny/Warden reviewed it (#proj-apps:#111)",
  app_admin_review_digest_v0: "external: emails Botiverse's owners and admins about App Admin's review queues; on through an allow rule for Botiverse once Tenny/Warden reviewed it (#proj-apps:#111)",
  full_session_access_token_ttl_v0: "security: extends full-session access token lifetime beyond 15m; stays off until the attachment query-token channel is closed and human approval is recorded (#proj-desktop:#54)",
  codex_realtime_voice_v0: "security: experimental Codex Realtime WebRTC voice calls attached directly to a live Codex session (#oar-raft:#97); stays off until Warden security review and real-machine active-turn + background-handoff verification pass, then enabled per server by rule",
  pi_google_ai_ultra_v0: "pilot: external Pi Google AI Ultra sign-in (#proj-runtime:#163, pilot ends 2027-01-09); stays off until real personal Ultra subscription sign-in and inference are verified, then enabled per server by rule",
  // Protocol or worker-version gates: on before the other side is ready breaks old peers.
  sidebar_mark_all_read_v0: "protocol: only after every read worker supports the mark-all-read mutation",
  agent_activity_kernel_arbitration_v0: "protocol: default-dark gate for kernel-arbitrated agent activity serving-map writes",
  apple_web_login_v0: "protocol: gated by a required platform rule that a default-on would bypass",
  social_completion_binding: "protocol: refuses social sign-in completions from web bundles that do not post the binding cookie",
  agent_secret_encryption_write_v1: "protocol: seals agent secrets on DB write; stays off during rolling deploy and rollback window until all replicas can decrypt (#proj-runtime:#79)",
  replica_seal_agent_config_v1: "protocol: seals agent:start and agent:config across Redis; stays off during rolling deploy until all replicas can open sealed frames (#proj-runtime:#79)",
  // Retired: kept only for rolling upgrades.
  wiki_v0: "retired",
  slack_reaction_sync: "retired",
};

export type FeatureFlagDefaultPolicy = {
  /** FEATURE_FLAGS_DEFAULT_ON is truthy in this environment. */
  defaultOn: boolean;
};

export type EffectiveDefaultSource =
  /** default-on is off here, or the stored default is already on. */
  | "stored"
  /** default-on flipped a stored off to on. */
  | "default_on"
  /** default-on is set but the key is an exception. */
  | "exception";

export type EffectiveDefault = {
  enabled: boolean;
  source: EffectiveDefaultSource;
  /** The exception reason when `source` is "exception". */
  reason?: string;
};

export type FeatureFlagDefaultRow = { key: string; defaultEnabled: boolean };

/** "true" or "1" (case- and whitespace-insensitive). Anything else, including unset, is off. */
export function parseFeatureFlagsDefaultOn(raw: string | null | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === "true" || value === "1";
}

/** Reads FEATURE_FLAGS_DEFAULT_ON from a plain env record (process.env or a Worker `env`). */
export function featureFlagDefaultPolicyFromEnv(
  env: Readonly<Record<string, string | undefined>> | null | undefined,
): FeatureFlagDefaultPolicy {
  return { defaultOn: parseFeatureFlagsDefaultOn(env?.[FEATURE_FLAGS_DEFAULT_ON_ENV]) };
}

/** The exception reason for a key (exact entry first, then the longest prefix entry), or null. */
export function featureFlagDefaultOnException(key: string): string | null {
  if (Object.prototype.hasOwnProperty.call(FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS, key)) {
    return FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS[key] ?? null;
  }
  let best: { prefix: string; reason: string } | null = null;
  for (const [entry, reason] of Object.entries(FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS)) {
    if (!entry.endsWith(FEATURE_FLAG_DEFAULT_ON_PREFIX_WILDCARD)) continue;
    const prefix = entry.slice(0, -FEATURE_FLAG_DEFAULT_ON_PREFIX_WILDCARD.length);
    // An empty prefix would exempt everything; never treat a bare "*" as a match.
    if (prefix.length === 0 || !key.startsWith(prefix)) continue;
    if (!best || prefix.length > best.prefix.length) best = { prefix, reason };
  }
  return best?.reason ?? null;
}

/** The fallback a flag row answers at the end of evaluation, and why. */
export function describeEffectiveDefault(row: FeatureFlagDefaultRow, policy: FeatureFlagDefaultPolicy): EffectiveDefault {
  if (!policy.defaultOn || row.defaultEnabled) return { enabled: row.defaultEnabled, source: "stored" };
  const reason = featureFlagDefaultOnException(row.key);
  if (reason !== null) return { enabled: row.defaultEnabled, source: "exception", reason };
  return { enabled: true, source: "default_on" };
}

export function effectiveDefaultEnabled(row: FeatureFlagDefaultRow, policy: FeatureFlagDefaultPolicy): boolean {
  return describeEffectiveDefault(row, policy).enabled;
}
