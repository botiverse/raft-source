import { primaryAvailability } from "./db/primaryAvailability";
import { Registry, Counter, Gauge, Histogram, collectDefaultMetrics } from "prom-client";
import express from "express";
import type { TraceDeploymentIdentity } from "./tracing/traceDeploymentIdentity";
import { readBuildIdentityStatus, SERVER_VERSION, type BuildIdentityStatus } from "./version";

// Dedicated registry (avoids polluting the global default)
export const register = new Registry();

const INITIAL_BUILD_IDENTITY = readBuildIdentityStatus();

/**
 * `service_version` label value: on `release/v*` and `candidate/v*` branches
 * (where `release-candidate.yml` stamps `package.json`), emit the exact semver
 * (`1.30.0`). On non-release branches such as `staging` (where `package.json`
 * is not stamped per commit), emit `<branch>-<sha8>` (e.g. `staging-2a583382`)
 * so staging metrics do not stay stuck on an old `package.json` version and
 * side-by-side deploy panels distinguish consecutive staging builds. Falls back
 * to `serverVersion` when build identity env vars are absent (local dev/tests).
 */
export function serviceVersionLabel(
  status: BuildIdentityStatus,
  serverVersion: string = SERVER_VERSION,
): string {
  if (!status.ok) return serverVersion;
  const { branch, sha } = status.identity;
  if (/^(?:release|candidate)\/v\d+\.\d+\.\d+/i.test(branch)) {
    return serverVersion;
  }
  const safeBranch = branch.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "dev";
  return `${safeBranch}-${sha.slice(0, 8)}`;
}

// One value per process, so it adds no series: each task already has its own
// `service_instance_id`.
const BASE_DEFAULT_LABELS = {
  app: "slock-server",
  service_version: serviceVersionLabel(INITIAL_BUILD_IDENTITY),
};
register.setDefaultLabels(BASE_DEFAULT_LABELS);

export function configureMetricsDeploymentIdentity(identity: TraceDeploymentIdentity) {
  register.setDefaultLabels({
    ...BASE_DEFAULT_LABELS,
    service_instance_id: identity.serviceInstanceId,
    deployment_instance_source: identity.deploymentInstanceSource,
    deployment_identity_state: identity.deploymentIdentityState,
    ...(identity.ecsTaskId ? { ecs_task_id: identity.ecsTaskId } : {}),
  });
}

// Collect default Node.js metrics (event loop lag, heap, GC, active handles)
collectDefaultMetrics({ register, prefix: "slock_" });

/**
 * `git_sha` label value: the release commit from RAFT_RELEASE_SHA, or
 * "unknown" when the build identity is missing or invalid (dev, self-hosted).
 * One value per process, so one series per task.
 */
export function releaseShaLabel(status: BuildIdentityStatus): string {
  return status.ok ? status.identity.sha : "unknown";
}

/**
 * Presence marker for the private application metrics endpoint. `git_sha`
 * lets alert rules count the release commits serving at once
 * (#proj-sre:6e643496: more than two for 15 minutes opens a ticket).
 */
export const appMetricsInfo = new Gauge({
  name: "slock_app_metrics_info",
  help: "Constant 1 when the slock-server private application metrics endpoint is exporting metrics",
  labelNames: ["git_sha"] as const,
  registers: [register],
});
appMetricsInfo.set({ git_sha: releaseShaLabel(INITIAL_BUILD_IDENTITY) }, 1);

// Labels never include caller-supplied service names or Agent/token identifiers.
// First-party apps' operations (platform/tracing countAppOperation): `app`
// is the app's id, `operation` and `outcome` fixed strings in its code, so
// the series stay bounded.
export const appOperationsTotal = new Counter({
  name: "slock_app_operations_total",
  help: "First-party app operations by app, operation and outcome",
  labelNames: ["app", "operation", "outcome"] as const,
  registers: [register],
});

// Refusals by the shared guard for Raft's requests to an App's own servers
// (#proj-apps:#158; appOutboundRefusals.ts). `path`: `webhook` (postPublicHttps:
// App webhooks and the agent inbox push) or `link_preview` (previewHttp: link
// previews, domain proof, card actions). `reason`: `private_address` (a DNS
// answer, or the connected socket, outside the public-address rule),
// `dns_failed`, `redirect` (a 3xx, never followed), `tls`, `other` (any other
// failure of the exchange: connect, reset, timeout, an unusable endpoint). Both
// are fixed sets, every pair initialised to 0 so an alert sees the series; never
// the App, host or URL (those are on the `app.outbound_fetch.refused` log line).
export const appOutboundFetchRefusalsTotal = new Counter({
  name: "slock_app_outbound_fetch_refusals_total",
  help: "Requests to an App's own servers the outbound guard refused or that failed, by path and reason",
  labelNames: ["path", "reason"] as const,
  registers: [register],
});

// App events' wake decisions (#proj-apps:#101, RFC 081 §15.5, §15.9): one per
// new event from POST /api/oauth/agent-events. `flag`: whether
// app_notification_wake_rules_v0 decided it (`on`) or its own `delivery` did
// (`off`, `rule` "delivery"). `outcome`: what happened (wake, inbox, hidden).
// `shadow_outcome` / `shadow_rule`: what step 3's rules would decide, recorded
// either way, so the step-3 date comes from would-wake vs actual. Read the
// step-3 date from `flag="on"` only: Topics are followed automatically only
// where the flag is on, so where it is off no Topic is ever followed and the
// shadow result leans to inbox (an e becomes an f). All fixed sets; never
// the App's name (per-App data is on the event rows).
export const appEventWakeDecisionsTotal = new Counter({
  name: "slock_app_event_wake_decisions_total",
  help: "App agent events by wake decision: actual outcome and rule, and the shadow step-3 outcome and rule",
  labelNames: ["flag", "outcome", "rule", "shadow_outcome", "shadow_rule"] as const,
  registers: [register],
});

// Wakes that got past an agent's choices or the App's declaration and were
// held to the inbox by the 20-an-hour cap (D25), and Topics followed again by
// rule a's exception. `mode`: applied (flag on) or only in the shadow result.
export const appEventWakeCappedTotal = new Counter({
  name: "slock_app_event_wake_capped_total",
  help: "App agent events held to the inbox by the per-App, per-agent hourly cap on wakes past the agent's choices",
  labelNames: ["mode"] as const,
  registers: [register],
});
export const appEventTopicRefollowsTotal = new Counter({
  name: "slock_app_event_topic_refollows_total",
  help: "App Topics an agent had unfollowed, followed again by an event that mentioned, assigned or asked it to review",
  labelNames: ["mode"] as const,
  registers: [register],
});

// #proj-apps:#141: App agent events still undelivered (queued / delivering) 7
// days after they were created, found by the hourly maintenance sweep
// (agentAppEventsService.expireUndeliveredAgentAppEvents). One sweep runs per
// hour across replicas (maintenanceCycle.ts), so increase() over an hour is
// one run. `mode`: `dry_run` counts what a run would expire and changes
// nothing (the default, APP_EVENT_STALE_EXPIRY_MODE unset); `applied` counts
// what it marked `expired`. `agents` adds each run's distinct agents. Never
// an agent's or App's id (per-agent data is on the rows).
export const appEventStaleExpiryEventsTotal = new Counter({
  name: "slock_app_event_stale_expiry_events_total",
  help: "App agent events undelivered 7 days after creation, expired (applied) or only counted (dry_run) by the hourly sweep",
  labelNames: ["mode"] as const,
  registers: [register],
});
export const appEventStaleExpiryAgentsTotal = new Counter({
  name: "slock_app_event_stale_expiry_agents_total",
  help: "Distinct agents per hourly sweep run with App agent events undelivered 7 days after creation, summed over runs, by mode",
  labelNames: ["mode"] as const,
  registers: [register],
});

// #wg-ax:#81 step 3: a Raft system app's event whose text has a formatter
// (services/systemAppEventText.ts), each time its message is built for an
// agent (a push, a pull, an inbox read, a re-delivery: an event is counted
// more than once), by what went out. `outcome` (a closed set,
// SYSTEM_APP_EVENT_TEXT_OUTCOMES): `marked` (the marks went out), `mismatch`
// (the text rebuilt from the stored event is not the stored summary: the
// formatter or the writer changed, or the row was rewritten), `plain_text`
// (the formatter interpolated a plain string, which is a fault in it: watch
// for any), `redelivered` (a re-delivery, sent without marks), `unmarked`
// (the event stored no fields to rebuild it from, or a value in it has no
// token).
// `system_app` is one of the Server's own first-party apps (a closed set),
// never an installed App's key or name.
export const systemAppEventTextRecomputeTotal = new Counter({
  name: "slock_system_app_event_text_recompute_total",
  help: "Raft system app events whose text marks were recomputed when their message was built, by system app and outcome",
  labelNames: ["system_app", "outcome"] as const,
  registers: [register],
});

// New App events warned that step 3 (§15.9) will add them to the inbox
// without a wake: `code` relation_missing (none sent) or relation_unknown (one
// Raft doesn't know). Per-App counts are in the ingest span's
// `relation_warning`, never a label here.
export const appEventRelationWarningsTotal = new Counter({
  name: "slock_app_event_relation_warnings_total",
  help: "New App agent events warned that a coming release adds waking events without a relation to the inbox, by code",
  labelNames: ["code"] as const,
  registers: [register],
});

// App permission update notices (services/appPermissionUpdateNotices.ts): one
// per Server pass after a permission-updates:changed, by outcome (`none`:
// nothing waits, `sent`: rows inserted, `duplicate`: every row was already
// sent, `capped`: nothing sent and at least one notice held back by the
// 24-hour cap, `failed`: the pass threw; logged, the write it followed stands).
export const appPermissionUpdateNoticePassesTotal = new Counter({
  name: "slock_app_permission_update_notice_passes_total",
  help: "App permission update notice passes by outcome",
  labelNames: ["outcome"] as const,
  registers: [register],
});

// Each notice (one installation, one person) the 24-hour cap held back. Not
// lost: the Server's next pass after the window tells what still waits.
export const appPermissionUpdateNoticesCappedTotal = new Counter({
  name: "slock_app_permission_update_notices_capped_total",
  help: "App permission update notices held back by the per-installation, per-person 24-hour cap",
  registers: [register],
});

// Object files (services/objectFiles.ts): each deleted row's bytes, deleted
// (`deleted`) or left for the hourly sweep to try again (`failed`), by who
// tried (`after_commit`: the app's delete, `sweep`).
export const objectFileByteDeletesTotal = new Counter({
  name: "slock_object_file_byte_deletes_total",
  help: "Object file byte deletes by outcome and caller",
  labelNames: ["outcome", "caller"] as const,
  registers: [register],
});

// A Server the platform reviewed for "Require SSO" verified a domain for the first time
// (services/sso/ssoDomains.ts): an operator re-checks it. No labels, so it exists at 0 from start
// and the first increase is visible; which Server and domain is in the audit log.
export const ssoReviewedDomainVerifiedTotal = new Counter({
  name: "slock_sso_reviewed_domain_verified_total",
  help: "Domains verified for the first time by Servers whose Require SSO the platform reviewed",
  registers: [register],
});

// The audit row of an agent's Manual read (services/agentKnowledgeService.ts,
// recordAgentKnowledgeEvent), written after the read: `retried` when the first
// insert failed and the one retry wrote it, `failed` when both failed (the row
// is lost, the read was still answered; v1.64.0 audit L8). Both exported at 0
// from start-up, so increase() sees a task's first one.
export const agentKnowledgeAuditWriteFailuresTotal = new Counter({
  name: "slock_agent_knowledge_audit_write_failures_total",
  help: "Manual read audit inserts that failed once (retried) or twice (failed: row lost)",
  labelNames: ["outcome"] as const,
  registers: [register],
});
for (const outcome of ["retried", "failed"] as const) agentKnowledgeAuditWriteFailuresTotal.inc({ outcome }, 0);

export const agentJwtIssuanceCounter = new Counter({
  name: "slock_agent_jwt_issuance_total",
  help: "Agent audience JWT issuance outcomes by registered App and finite reason",
  labelNames: ["client_id", "outcome", "reason"] as const,
  registers: [register],
});

// Which verifier accepted or rejected an `sk_agent_*` key: `hmac` (fast
// path), `argon2` (legacy rows / secret unset / wrong key), or
// `argon2_rehmac` (the stored HMAC was from an older secret; argon2 accepted
// the key and the HMAC was rewritten). Tracks HMAC backfill coverage
// before the argon2 hash can be dropped.
export const agentCredentialVerifyTotal = new Counter({
  name: "slock_agent_credential_verify_total",
  help: "sk_agent_* key verifications by verifier path and outcome",
  labelNames: ["path", "outcome"] as const,
  registers: [register],
});

// #proj-deploy:#45: accepted agent-api keys by agent auth cache outcome:
// `hit` (answered from the shared cache, no auth queries), `miss` (looked up;
// `miss_reason` says why: absent | invalid | revoked | expired | error),
// `bypass` (cache off by flag, or no HMAC secret). `miss_reason` is "none"
// unless the outcome is `miss`. Refused keys are not counted.
export const agentCredentialAuthCacheTotal = new Counter({
  name: "slock_agent_credential_auth_cache_total",
  help: "Accepted sk_agent_* key authentications by auth cache outcome and miss reason (none unless outcome is miss)",
  labelNames: ["outcome", "miss_reason"] as const,
  registers: [register],
});

// #proj-deploy:#45: revocations whose agent auth cache counter increment did
// not land after inline retries (it keeps retrying for 30 s). Alert on > 0.
export const agentCredentialAuthCacheRevokeFailedTotal = new Counter({
  name: "slock_agent_credential_auth_cache_revoke_failed_total",
  help: "Agent credential revocations whose auth cache counter increment failed after retries",
  registers: [register],
});

// #wg-rbac:#79: claims of a Computer's key's first use
// (claimAgentCredentialFirstUse): `won` once per key across replicas.
export const agentCredentialFirstUseClaimTotal = new Counter({
  name: "slock_agent_credential_first_use_claim_total",
  help: "First-use claims of Computer-minted sk_agent_* keys by result",
  labelNames: ["result"] as const,
  registers: [register],
});

// Same paths as above for `sk_computer_*` keys on /daemon/connect and
// /internal/computer/*, counted per candidate row verified.
export const computerCredentialVerifyTotal = new Counter({
  name: "slock_computer_credential_verify_total",
  help: "sk_computer_* key verifications by verifier path and outcome",
  labelNames: ["path", "outcome"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Socket.io metrics
// ---------------------------------------------------------------------------

/** Currently connected Socket.io clients */
export const socketConnectedClients = new Gauge({
  name: "slock_socketio_connected_clients",
  help: "Number of currently connected Socket.io clients",
  labelNames: ["transport"] as const,
  registers: [register],
});

/** Total Socket.io disconnections by reason */
export const socketDisconnects = new Counter({
  name: "slock_socketio_disconnects_total",
  help: "Total Socket.io disconnections",
  labelNames: ["reason"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Reconnect admission (services/reconnectAdmission.ts): per task, since each
// task has its own `ecs_task_id`. `kind`: web (Socket.IO session) or
// computer (a Computer's ready reconcile). All stay at their idle values while the gate
// is off (slots 0).
// ---------------------------------------------------------------------------

export const reconnectAdmissionSlots = new Gauge({
  name: "slock_reconnect_admission_slots",
  help: "Reconnect admission slots configured on this task (0 = gate off); fleet total = sum over tasks",
  labelNames: ["kind"] as const,
  registers: [register],
});

export const reconnectAdmissionSlotsInUse = new Gauge({
  name: "slock_reconnect_admission_slots_in_use",
  help: "Reconnect admission slots currently taken by recovering sessions on this task",
  labelNames: ["kind"] as const,
  registers: [register],
});

export const reconnectAdmissionRefusedTotal = new Counter({
  name: "slock_reconnect_admission_refused_total",
  help: "Reconnects refused with server_busy (web 503, Computer 429); cause slots_full (every admission slot taken) or ip_pending (web: the client IP already holds a slot for a handshake not yet authenticated)",
  labelNames: ["kind", "cause"] as const,
  registers: [register],
});

export const attachmentUploadSpoolRefusedTotal = new Counter({
  name: "slock_attachment_upload_spool_refused_total",
  help: "Multipart attachment uploads answered 503 ATTACHMENT_UPLOAD_BUSY because the process's upload spool had no room (SLOCK_ATTACHMENT_UPLOAD_SPOOL_MAX_BYTES); route agent (single-file agent/daemon upload) or web (/api/attachments/upload)",
  labelNames: ["route"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Early send response (#proj-deploy:#67, services/sendEarlyResponse.ts): a send
// answered once committed leaves its broadcast and agent delivery running
// after the response. Per task, since each task has its own `ecs_task_id`.
// Both stay at 0 while SLOCK_SEND_EARLY_RESPONSE is off.
// ---------------------------------------------------------------------------

export const sendDetachedChainsInFlight = new Gauge({
  name: "slock_send_detached_chains_in_flight",
  help: "Committed sends whose post-commit work (broadcast, agent delivery prep, delivery) still runs after the response, on this task; waiting for their conversation's turn included",
  registers: [register],
});

export const sendDetachedChainsTotal = new Counter({
  name: "slock_send_detached_chains_total",
  help: "Post-commit chains of early-answered sends that ended, by outcome (ok, failed)",
  labelNames: ["outcome"] as const,
  registers: [register],
});

export const emailSuppressedTotal = new Counter({
  name: "slock_email_suppressed_total",
  help: "Outbound email recipients suppressed via SLOCK_SUPPRESS_EMAIL_RECIPIENTS (staging only), by email kind",
  labelNames: ["kind"] as const,
  registers: [register],
});

/**
 * Web: sockets that authenticated after their handshake's slot was already
 * given back (`after`: auth_cap, a CONNECT later than the 3 s auth cap; or
 * auth_refused, a second CONNECT on a connection auth refused once). They
 * recover without a slot; expected near 0 (the staging drill reads it).
 */
export const reconnectAdmissionLateAuthTotal = new Counter({
  name: "slock_reconnect_admission_late_auth_total",
  help: "Sockets authenticated after their handshake's reconnect admission slot was given back (they recover without a slot)",
  labelNames: ["kind", "after"] as const,
  registers: [register],
});

/** How long a slot was held, by why it was given back (recovered, cap, auth_cap, auth_refused, disconnect, ceiling, stale). */
export const reconnectAdmissionOccupancySeconds = new Histogram({
  name: "slock_reconnect_admission_occupancy_seconds",
  help: "Time a reconnect admission slot was held, by release reason",
  labelNames: ["kind", "release"] as const,
  buckets: [0.25, 0.5, 1, 2, 3, 5, 8, 15, 30, 60],
  registers: [register],
});

/** Daemon fallback: how long an accepted ready waited for a slot (0 when one was free). */
export const reconnectAdmissionWaitSeconds = new Histogram({
  name: "slock_reconnect_admission_wait_seconds",
  help: "Time an accepted ready waited for a reconnect admission slot",
  labelNames: ["kind"] as const,
  buckets: [0, 0.5, 1, 2, 5, 10, 20, 30, 60],
  registers: [register],
});

/** Daemon fallback: readies that waited the full time without a slot; their connection was closed (expected 0). */
export const reconnectAdmissionFallbackTimeoutsTotal = new Counter({
  name: "slock_reconnect_admission_fallback_timeouts_total",
  help: "Accepted readies that found no admission slot within the wait and were closed with 1013 admission_wait_timeout",
  labelNames: ["kind"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Disconnect projection cap (services/agentOrchestrator.ts
// applyMachineDisconnectProjection): per task, at most
// SLOCK_DISCONNECT_PROJECTION_CONCURRENCY (default 8) offline projections run
// at once; the rest wait in FIFO order, so a mass disconnect cannot take every
// database pool connection.
// ---------------------------------------------------------------------------

export const disconnectProjectionQueueDepth = new Gauge({
  name: "slock_disconnect_projection_queue_depth",
  help: "Machine disconnect projections waiting for a projection slot on this task",
  registers: [register],
});

/** Time from enqueue to slot acquired (0 when a slot was free). */
export const disconnectProjectionWaitSeconds = new Histogram({
  name: "slock_disconnect_projection_wait_seconds",
  help: "Time a machine disconnect projection waited for a projection slot",
  buckets: [0, 0.1, 0.5, 1, 2, 5, 10, 20, 30, 60],
  registers: [register],
});

export const disconnectProjectionDroppedTotal = new Counter({
  name: "slock_disconnect_projection_dropped_total",
  help: "Machine disconnect projections dropped after waiting for a slot, before any write; reason reowned (the owner lease names another task: the Computer is back elsewhere), superseded (a newer disconnect or a reconnect replaced the pending projection), reconnected_local (the Computer reconnected to this task)",
  labelNames: ["reason"] as const,
  registers: [register],
});
// Exported at 0 from start, so `increase()` counts a reason's first drops on a fresh task.
for (const reason of ["reowned", "superseded", "reconnected_local"] as const) disconnectProjectionDroppedTotal.inc({ reason }, 0);

/**
 * Notification retractions sent (a conversation was read): `transport` socket
 * (one per conversation, to every client socket of the reader), apns or fcm
 * (background push to a phone it alerted on), with the push `outcome`.
 */
export const notificationRetractsTotal = new Counter({
  name: "slock_notification_retracts_total",
  help: "Notification retractions sent, by transport and outcome",
  labelNames: ["transport", "outcome"] as const,
  registers: [register],
});

/**
 * A read left a user's phone badge stale (contract §7, read retraction):
 * the read lowered the badge below the last value the user's phones were
 * sent, the user has at least one phone, and no phone push carried the new
 * badge. `reason`: `not_shown` (none of the read conversations alerted on the
 * phone, so the 3-day shown-set rule sent no background push), `no_badge`
 * (the badge could not be read), `push_failed` (every retract push failed).
 */
export const notificationPhoneBadgeStaleTotal = new Counter({
  name: "slock_notification_phone_badge_stale_total",
  help: "Reads that left a phone badge stale (no phone push carried the lower badge), by reason",
  labelNames: ["reason"] as const,
  registers: [register],
});

/**
 * Android FCM reachability probes (`POST /api/push/registrations/:installationId/probe`,
 * docs/contracts/notifications.md §3.1): `status` is `sent` or `not_sent`, `reason` is
 * `none` on `sent` or the closed FcmProbeNotSentReason (`provider_not_configured`,
 * `rate_limited`, `token_unregistered`, `timeout`, `provider_error`). Closed sets only;
 * never device tokens or installation ids.
 */
export const fcmReachabilityProbesTotal = new Counter({
  name: "slock_fcm_reachability_probes_total",
  help: "Android FCM reachability probes by status and reason",
  labelNames: ["status", "reason"] as const,
  registers: [register],
});

/** Total sync:resume attempts and their outcomes */
/**
 * A `message` change_log row (messageChangeLog.ts) written after its change
 * committed failed (actionCardsService emitActionCardMessageUpdated): a
 * client that was away never re-reads that message through sync. Alert on
 * any increase.
 */
export const messageChangeLogWriteFailedTotal = new Counter({
  name: "slock_message_change_log_write_failed_total",
  help: "message change_log rows written after commit that failed",
  labelNames: ["writer"] as const, // action_card
  registers: [register],
});

export const syncResumeTotal = new Counter({
  name: "slock_socketio_sync_resume_total",
  help: "Total sync:resume requests",
  labelNames: ["outcome"] as const, // ok, error, has_more
  registers: [register],
});

/**
 * Messages one successful `sync:resume` response replayed (socket/syncResume.ts).
 * kind="page": seq above the client's lastSeq (at most RESUME_LIMIT, 500);
 * kind="late": at or below lastSeq but committed after the client's
 * sinceHorizon (at most SYNC_LATE_CAP, 500). Observed for both kinds on every
 * successful response, 0 included, so _count is responses served.
 */
export const syncResumeReplayedMessages = new Histogram({
  name: "slock_socketio_resume_replayed_messages",
  help: "Messages replayed by one sync:resume response, by kind",
  labelNames: ["kind"] as const, // page, late
  buckets: [0, 1, 5, 10, 25, 50, 100, 250, 500],
  registers: [register],
});

/**
 * `sync:resume` responses with `horizonReset: true`: more late messages
 * qualified than SYNC_LATE_CAP, so none were sent and the client must refetch
 * its visible scope instead of gap-filling.
 */
export const syncResumeHorizonResetTotal = new Counter({
  name: "slock_socketio_resume_horizon_reset_total",
  help: "sync:resume responses that could not gap-fill and told the client to refetch",
  registers: [register],
});

/**
 * slock_socketio_resume_replayed_messages{kind} and
 * slock_socketio_resume_horizon_reset_total for one successful sync:resume
 * response (socket/syncResume.ts). Never throws into the resume.
 */
export function observeSyncResumeReplay(input: { pageCount: number; lateCount: number; horizonReset: boolean }): void {
  observeMetricSafely(() => {
    syncResumeReplayedMessages.observe({ kind: "page" }, Math.max(0, input.pageCount));
    syncResumeReplayedMessages.observe({ kind: "late" }, Math.max(0, input.lateCount));
    if (input.horizonReset) syncResumeHorizonResetTotal.inc();
  });
}

/**
 * GET /api/sync/changes responses that told the client to reload its
 * snapshots instead of applying changes, by the closed SyncResetReason
 * (too_old, too_many, forced; packages/shared/src/syncChanges.ts).
 */
export const syncChangesResetTotal = new Counter({
  name: "slock_sync_changes_reset_total",
  help: "GET /api/sync/changes responses that required a snapshot reload, by reason",
  labelNames: ["reason"] as const,
  registers: [register],
});

/**
 * inbox_row capable pulls that told the client to retake the inbox snapshot
 * (inboxReset; services/syncInboxRows.ts), by reason and capability version
 * (1 or 2): too_many per version is the reading AndyLok's 12-15 review needs
 * (#raft-architecture:#69).
 */
export const syncInboxResetTotal = new Counter({
  name: "slock_sync_inbox_reset_total",
  help: "GET /api/sync/changes inbox_row responses with an inboxReset, by reason and capability version",
  labelNames: ["reason", "version"] as const,
  registers: [register],
});

/**
 * Age of the newest read_model_heartbeats row RisingWave shows (now minus its
 * created_at), probed every 5 s by each writer (services/readModelHeartbeat.ts,
 * #raft-architecture:#70): the end-to-end CDC freshness of the Activity read
 * model, and the #triage:#798 lag alert's signal. Past 15 s the inbox
 * snapshot answers no syncCursor.
 */
export const readModelHeartbeatAgeSeconds = new Gauge({
  name: "slock_read_model_heartbeat_age_seconds",
  help: "Age of the newest read-model heartbeat visible in RisingWave (seconds)",
  registers: [register],
});

/** Failed read-model heartbeat ticks, by step (write, prune, probe). */
export const readModelHeartbeatWriteFailuresTotal = new Counter({
  name: "slock_read_model_heartbeat_failures_total",
  help: "Failed read-model heartbeat writer steps, by site (write, prune, probe)",
  labelNames: ["site"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Redis metrics
// ---------------------------------------------------------------------------

/** Duration of syncMaxSeqFromRedis calls (hottest server→Redis path) */
export const redisSyncDuration = new Histogram({
  name: "slock_redis_sync_duration_seconds",
  help: "Latency of syncMaxSeqFromRedis calls",
  buckets: [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5],
  registers: [register],
});

/** Total Redis client errors by client name */
export const redisErrors = new Counter({
  name: "slock_redis_errors_total",
  help: "Total Redis client errors",
  labelNames: ["client"] as const, // redis, redis_pub, redis_sub, redis_replica_sub
  registers: [register],
});

/** Redis connection status per client (1=connected, 0=disconnected) */
export const redisConnected = new Gauge({
  name: "slock_redis_connected",
  help: "Redis connection status (1=connected, 0=disconnected)",
  labelNames: ["client"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// HTTP request metrics
// ---------------------------------------------------------------------------

/**
 * Total HTTP requests observed by the main Express app.
 * Labels intentionally stay low-cardinality so this can be safely expanded on.
 */
export const httpRequestsTotal = new Counter({
  name: "slock_http_requests_total",
  help: "Total HTTP requests handled by the main app",
  labelNames: ["route_pattern", "method", "status_bucket"] as const,
  registers: [register],
});

/**
 * HTTP requests by the way they came in (lib/requestIngress.ts): `cloudfront`
 * (carried our CloudFront's origin secret), `ga` (the Global Accelerator port),
 * `relay` (the Hong Kong relay) or `direct`: shows whether traffic bypasses
 * CloudFront and whether the secret reaches the server after a rotation.
 * `country` is requestIngress's country (a two-letter code): CloudFront-Viewer-
 * Country on `cloudfront`, the GeoLite2 lookup of the visitor's address on `ga`
 * and `relay` (lib/geoIp.ts; the PROXY-derived address for relay, never the
 * hop's), else `none` (a secret-failing direct request, or a ga/relay visitor
 * GeoIP can't place, including while no database is configured): about
 * 250 x 4 series.
 */
export const httpRequestsByIngressTotal = new Counter({
  name: "slock_http_requests_by_ingress_total",
  help: "HTTP requests handled by the main app, by ingress (cloudfront, direct, ga, relay) and viewer country (two-letter code from CloudFront on cloudfront or from GeoIP on ga and relay, or none when unknown)",
  labelNames: ["ingress", "country"] as const,
  registers: [register],
});

/**
 * Long-lived connections open on this replica right now, by `kind` (`app`: a
 * Socket.IO client of the web/desktop app; `computer`: a Computer's
 * /daemon/connect WebSocket, one per machine) and the same `ingress` and
 * `country` labels as slock_http_requests_by_ingress_total, decided once from
 * the connection's handshake/upgrade request. An aggregate with no account,
 * user or machine attached; country stays off spans (Tenny, #17426). Sizes the
 * #371 Hong Kong relay by its concurrent connections, and is what to alert on
 * when `ingress="relay"` connections drift from what the relay should carry.
 * A Computer connection counts while it is the machine's registered
 * connection (a replacement moves the count, never doubles it).
 */
export const longConnectionsByIngress = new Gauge({
  name: "slock_long_connections_by_ingress",
  help: "Open long-lived connections, by kind (app: Socket.IO, computer: /daemon/connect), ingress (cloudfront, direct, ga, relay) and viewer country (two-letter code from CloudFront on cloudfront or from GeoIP on ga and relay, or none when unknown)",
  labelNames: ["kind", "ingress", "country"] as const,
  registers: [register],
});

/**
 * Build date of the GeoLite2-City database the server loaded (lib/geoIp.ts),
 * as Unix seconds from the file's metadata; 0 while none is loaded (path
 * unset, file absent or unreadable). MaxMind's licence requires a stale copy
 * to be replaced within 30 days: alarm on `time() - this > 25 days` once the
 * refresh job exists (#371 open question 4; 0 then also means missing).
 */
export const geoIpDatabaseBuildTimestampSeconds = new Gauge({
  name: "slock_geoip_database_build_timestamp_seconds",
  help: "Build date (Unix seconds) of the loaded GeoLite2-City database, or 0 when none is loaded",
  registers: [register],
});

/**
 * Bytes the main app wrote to the socket for each request (headers and the
 * body as sent, so compressed), by the same `ingress` and `country` labels as
 * slock_http_requests_by_ingress_total. Sizes traffic per country for the
 * per-GB Hong Kong relay. Counted only on requests whose socket reports
 * bytesWritten; an aggregate with no account attached, so country stays off
 * the request span (Tenny, #17426).
 */
export const httpResponseBytesByIngressTotal = new Counter({
  name: "slock_http_response_bytes_by_ingress_total",
  help: "Bytes written to the socket for HTTP responses of the main app, by ingress and viewer country (two-letter code from CloudFront on cloudfront or from GeoIP on ga and relay, or none when unknown)",
  labelNames: ["ingress", "country"] as const,
  registers: [register],
});

/**
 * Responses that failed because RisingWave was unavailable: rw_overloaded,
 * rw_unconfigured, rw_read_failed (task #162). They stay 5xx in
 * slock_http_requests_total, so SLO v1 SLI 1 still counts them as unavailable;
 * this counter lets server-bug 5xx alerts subtract them and gives the
 * RisingWave-availability category its own alert. No user or server labels.
 */
export const risingWaveUnavailableResponsesTotal = new Counter({
  name: "slock_risingwave_unavailable_responses_total",
  help: "HTTP responses that failed because RisingWave was unavailable",
  labelNames: ["route_pattern", "code", "retryable"] as const,
  registers: [register],
});

/**
 * Responses served from the last good result because RisingWave was
 * overloaded (routes/rwStaleRead.ts), per surface.
 */
export const risingWaveStaleResponsesTotal = new Counter({
  name: "slock_risingwave_stale_responses_total",
  help: "Responses served from the last good result while RisingWave was overloaded",
  labelNames: ["surface"] as const,
  registers: [register],
});

/** Bodies not remembered by routes/rwStaleRead.ts because they exceeded RW_STALE_MAX_VALUE_BYTES. */
export const risingWaveStaleCacheSkippedTotal = new Counter({
  name: "slock_rw_stale_cache_skipped_total",
  help: "Response bodies too large to remember for the RisingWave stale fallback",
  labelNames: ["surface"] as const,
  registers: [register],
});

/** Size of each body remembered by routes/rwStaleRead.ts, per surface. */
export const risingWaveStaleCacheWriteBytes = new Histogram({
  name: "slock_rw_stale_cache_write_bytes",
  help: "Bytes of each response body remembered for the RisingWave stale fallback",
  labelNames: ["surface"] as const,
  buckets: [512, 2_048, 8_192, 32_768, 131_072, 524_288],
  registers: [register],
});

/**
 * End-to-end request duration for the main Express app.
 * Uses the same low-cardinality labels as request totals.
 * The 2 s bucket is the SLO v1 latency threshold (task #431): "share of /api
 * requests done within 2 s" reads le="2" directly.
 */
export const httpRequestDuration = new Histogram({
  name: "slock_http_request_duration_seconds",
  help: "End-to-end HTTP request duration for the main app",
  labelNames: ["route_pattern", "method", "status_bucket"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 2.5, 5, 10],
  registers: [register],
});

/**
 * SLO v1 SLI 4 (task #431): a message reaches the daemon within 60 s.
 * Counted per pending ack record (one per agent:deliver until it settles), not
 * per send, so 5 s ack retries do not inflate the denominator.
 * online_at_first_attempt: the target machine's socket was open on the
 * tracking replica when the record was created. SLI 4 uses "true" only; a
 * record created after a failed first send ("false") is an offline delivery.
 * Records live in replica memory: one that vanishes in a drain has no outcome,
 * so read SLI 4 as acked-within-60s / tracked, never acked / settled.
 * delivery_kind: "mention" for a tracked @mention (the daemon acks it only once
 * the agent has been told, which can wait for the current turn to end),
 * "plain" otherwise (acked on receipt). Split so the two ack semantics can be
 * read apart (task #432).
 */
export const agentDeliveryTrackedTotal = new Counter({
  name: "slock_agent_delivery_tracked_total",
  help: "Agent deliveries that started waiting for a daemon ack",
  labelNames: ["online_at_first_attempt", "delivery_kind", "daemon_version"] as const,
  registers: [register],
});

/**
 * First send to arrival at the daemon, measured from the record's first
 * attempt. Arrival is the daemon ack, or for a tracked mention the earlier
 * `daemon_pending` transition (the daemon has it and waits for the agent to be
 * told; its ack can wait for the end of the current turn). Observed once per
 * record (task #432).
 */
export const agentDeliveryAckSeconds = new Histogram({
  name: "slock_agent_delivery_ack_seconds",
  help: "Time from first agent:deliver attempt to the daemon ack",
  labelNames: ["online_at_first_attempt", "delivery_kind", "daemon_version"] as const,
  buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300],
  registers: [register],
});

/**
 * How each pending ack record ended: acked, gave_up (ack retries exhausted),
 * dropped (retry gate), routed (handed to the owning replica, which tracks it
 * again), terminal (mention terminal error or identity drift), agent_stopped,
 * converted_to_wake (daemon rejected delivery, server started the agent),
 * replica_shutdown, parked_expired (machine stayed offline past the parked
 * max age, 30 min), held_expired (a mention that reached the daemon was not
 * settled within 30 min; its arrival already counted), held_returned (a
 * Computer's delivery hold sent it where it waits instead: an app event back
 * to its queue, an ephemeral message dropped), held_overflow (handed back
 * past the hold's memory cap: dropped from memory, the durable inbox has it),
 * acked_after_gave_up
 * (the ack arrived within 10 min after this replica gave up: the daemon did
 * get it, so real non-delivery is gave_up minus acked_after_gave_up; an extra
 * event on an already-ended record, so leave it out of sums over outcomes).
 * conn_age (gave_up and dropped only, "n/a" otherwise): age of this replica's
 * connection to the machine when the record failed: "<1h", "1-6h", ">6h",
 * "none" if the machine is not connected here, or "unknown" for a connection
 * without a recorded connect time (hand-built test connections only).
 */
export const agentDeliveryOutcomesTotal = new Counter({
  name: "slock_agent_delivery_outcomes_total",
  help: "Outcomes of agent deliveries waiting for a daemon ack",
  labelNames: ["outcome", "online_at_first_attempt", "delivery_kind", "conn_age", "daemon_version"] as const,
  registers: [register],
});

type AgentDeliveryPendingCounts = Array<{ parked: boolean; daemonVersion: string; count: number }>;
let agentDeliveryPendingProvider: (() => AgentDeliveryPendingCounts) | null = null;

/** The orchestrator registers its pending-ack map here. */
export function provideAgentDeliveryPending(provider: () => AgentDeliveryPendingCounts): void {
  agentDeliveryPendingProvider = provider;
}

/** Detach on shutdown, only if this provider is still the registered one. */
export function releaseAgentDeliveryPending(provider: () => AgentDeliveryPendingCounts): void {
  if (agentDeliveryPendingProvider === provider) agentDeliveryPendingProvider = null;
}

/**
 * Delivery records currently waiting for a daemon ack on this replica, read at
 * scrape time. parked="true" counts records whose machine went offline; they
 * wait for that machine to re-register here and have no timer of their own.
 * Healthy in-flight is a handful; growth with uptime means records without an
 * outcome (their replica_shutdown count is never scraped).
 */
export const agentDeliveryPending = new Gauge({
  name: "slock_agent_delivery_pending",
  help: "Agent deliveries currently waiting for a daemon ack on this replica",
  labelNames: ["parked", "daemon_version"] as const,
  registers: [register],
  collect() {
    // Reset first: a version with no pending records left must not keep its
    // last value; and with no orchestrator attached (released at shutdown)
    // nothing is exported.
    this.reset();
    const counts = agentDeliveryPendingProvider?.();
    if (!counts) return;
    for (const entry of counts) {
      this.set({ parked: String(entry.parked), daemon_version: entry.daemonVersion }, entry.count);
    }
  },
});

// ---------------------------------------------------------------------------
// Message push latency and agent delivery segments
// (docs/observability/aws-prod-app-metrics-amp.md#message-push-latency)
// ---------------------------------------------------------------------------

/** Buckets shared by the push-latency histograms below (seconds). */
export const PUSH_LATENCY_BUCKETS_SECONDS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60];

/**
 * Receiver classes of slock_message_push_lag_seconds. `web`: the first
 * Socket.IO `message:new` emit of a persisted or system message; `agent`: the
 * first agent:deliver frame written to the daemon socket for a delivery
 * record; `desktop`: the `notification:desktop` emit; `web_push` and
 * `mobile_push` (APNs/FCM): the first provider send that succeeded for a
 * notification row. Closed set; never ids.
 */
export type MessagePushReceiver = "web" | "agent" | "mobile_push" | "desktop" | "web_push";

/**
 * Message createdAt to the server sending it to a receiver class, once per
 * message per receiver class (per delivery record for agents). createdAt is
 * the row's insert time, not its commit time, so a long transaction makes the
 * lag read slightly low.
 */
export const messagePushLagSeconds = new Histogram({
  name: "slock_message_push_lag_seconds",
  help: "Time from message createdAt to the server sending it to a receiver class",
  labelNames: ["receiver"] as const,
  buckets: PUSH_LATENCY_BUCKETS_SECONDS,
  registers: [register],
});

/**
 * Agent delivery queue segment: the delivery entering the ack-retry path on
 * this replica (sendAgentDeliveryWithAckRetry, or the routed command on the
 * owning replica) to its first agent:deliver frame written to the daemon
 * socket. Offline, parked and version-held time is in here. Observed once per
 * delivery record; a record never sent from this replica is not observed.
 */
export const agentDeliveryQueueSeconds = new Histogram({
  name: "slock_agent_delivery_queue_seconds",
  help: "Time from an agent delivery entering the send path to its first send to the daemon",
  labelNames: ["online_at_first_attempt", "delivery_kind"] as const,
  buckets: PUSH_LATENCY_BUCKETS_SECONDS,
  registers: [register],
});

/**
 * Agent delivery end to end: the message's createdAt to its arrival at the
 * daemon, at the same points and with the same once-per-record rule as
 * slock_agent_delivery_ack_seconds (the ack, or `daemon_pending` for a
 * tracked mention).
 */
export const agentDeliveryE2eSeconds = new Histogram({
  name: "slock_agent_delivery_e2e_seconds",
  help: "Time from message createdAt to the daemon ack of its agent delivery",
  labelNames: ["online_at_first_attempt", "delivery_kind"] as const,
  buckets: PUSH_LATENCY_BUCKETS_SECONDS,
  registers: [register],
});

/**
 * Agent start dispatch: the first agent:start frame written to the daemon
 * socket to the dispatch ending. outcome is the closed
 * AgentStartDispatchTerminalReason (acked, stopped, superseded,
 * machine_reassigned, retry_exhausted, stale_dispatch, computer_version_refused);
 * read outcome="acked"
 * for start-to-ack latency. human_start: the start was a person's explicit
 * start (agent:start `humanStart`), not an automatic wake. A dispatch never
 * sent from this replica, or handed to another replica, is not observed.
 */
export const agentWakeStartSeconds = new Histogram({
  name: "slock_agent_wake_start_seconds",
  help: "Time from the first agent:start send to the daemon ack (or other end) of the start dispatch",
  labelNames: ["outcome", "human_start"] as const,
  buckets: PUSH_LATENCY_BUCKETS_SECONDS,
  registers: [register],
});

/**
 * Seconds from `createdAt` to `nowMs`, or null when createdAt is missing or
 * unparseable (the observation is skipped). A createdAt in the future (clock
 * skew between the database and this replica) is clamped to 0 so the event is
 * still counted.
 */
export function secondsSince(createdAt: Date | string | number | null | undefined, nowMs: number): number | null {
  if (createdAt === null || createdAt === undefined || createdAt === "") return null;
  const ms = createdAt instanceof Date ? createdAt.getTime() : typeof createdAt === "number" ? createdAt : Date.parse(createdAt);
  if (!Number.isFinite(ms) || !Number.isFinite(nowMs)) return null;
  return Math.max(0, (nowMs - ms) / 1000);
}

/** Runs a metric observation; a metric must never throw into or change the path it measures. */
export function observeMetricSafely(observe: () => void): void {
  try {
    observe();
  } catch (error) {
    console.warn("[Metrics] observation failed:", error instanceof Error ? error.message : String(error));
  }
}

/** Observes slock_message_push_lag_seconds; skips a missing createdAt, never throws. */
export function observeMessagePushLag(
  receiver: MessagePushReceiver,
  createdAt: Date | string | number | null | undefined,
  nowMs: number = Date.now(),
): void {
  observeMetricSafely(() => {
    const seconds = secondsSince(createdAt, nowMs);
    if (seconds !== null) messagePushLagSeconds.observe({ receiver }, seconds);
  });
}

/**
 * A function that observes the push lag the first time it is called and does
 * nothing afterwards: one observation per message per receiver class however
 * many rooms or devices the send fans out to.
 */
export function oncePushLagObserver(
  receiver: MessagePushReceiver,
  createdAt: Date | string | number | null | undefined,
): () => void {
  let observed = false;
  return () => {
    if (observed) return;
    observed = true;
    observeMessagePushLag(receiver, createdAt);
  };
}

/**
 * `daemon_version` label value: the version the daemon reported, "unknown"
 * when none is known yet, "other" when it is not a plain semver-like string
 * (keeps cardinality to real versions). zhiqiang-zhou (#monitoring-alerts:
 * 1ad4e118): daemon-related metrics carry the real version so SLO rules can
 * exclude old daemons and readbacks can group by version.
 */
export function daemonVersionLabel(version: string | null | undefined): string {
  if (!version) return "unknown";
  return /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,32})?$/.test(version) ? version : "other";
}

/**
 * Machine websocket connections refused by this replica. A refusal never
 * becomes an HTTP request, so it is invisible to the request metrics above.
 * reason="draining": a connection that arrived after the drain started
 * (task #268). Post-deploy readouts report it beside SLO v1 SLI 3.
 */
/**
 * task #365 (RFC 071 terminal-failure breaker, dormant until it is enabled):
 * transitions of the spawn-error pause. `kind`: `spawn_error_counted` (a
 * proven never-created start paused automatic wakes), `retry_dispatched` /
 * `retry_refused` / `retry_error` (the retry sweep re-served a refused wake).
 * How many agents are paused right now is not measured (coverage gap).
 */
export const agentWakePauseTransitionsTotal = new Counter({
  name: "slock_agent_wake_pause_transitions_total",
  help: "Spawn-error wake pause transitions by kind",
  labelNames: ["kind"] as const,
  registers: [register],
});

/**
 * Task #440: cross-replica command routing and the owner lease that backs it.
 * Every label is a closed set (message_type is the protocol's message union).
 */
export const machineCommandRouteTotal = new Counter({
  name: "slock_machine_command_route_total",
  help: "Cross-replica machine command routing attempts by outcome, reason and message type",
  labelNames: ["outcome", "reason", "message_type"] as const,
  registers: [register],
});

export const machineOwnerRefreshTotal = new Counter({
  name: "slock_machine_owner_refresh_total",
  help: "Machine owner lease refreshes by the replica holding the socket, by trigger and result",
  labelNames: ["trigger", "result"] as const,
  registers: [register],
});

/**
 * Task #374: a live machine socket on this replica whose owner-lease refresh is
 * refused while another replica keeps renewing the lease, i.e. the same machine
 * key is connected twice. Counted once per connection. Observation only: no
 * connection is closed because of it yet.
 */
export const machineDuplicateConnectionsTotal = new Counter({
  name: "slock_machine_duplicate_connections_total",
  help: "Machine sockets that keep losing the owner lease to another replica that keeps renewing it, by daemon version",
  labelNames: ["daemon_version"] as const,
  registers: [register],
});

/**
 * Task #374 enforcement (behind SLOCK_MACHINE_DUPLICATE_CONNECTION_ENFORCEMENT):
 * `closed_older` when the refused older socket is closed, and `refused_held`
 * when a new connection is closed after opening because the winner still
 * holds the key. A refused
 * connection has not sent `ready`, so `daemon_version` on `refused_held` is the
 * version of the connection that was closed as the duplicate (nearly always
 * the one reconnecting).
 */
export const machineDuplicateConnectionActionsTotal = new Counter({
  name: "slock_machine_duplicate_connection_actions_total",
  help: "Duplicate machine connection enforcement: older sockets closed and reconnects refused while the winner holds the key",
  labelNames: ["action", "daemon_version"] as const,
  registers: [register],
});

export const machineConnectionsRefusedTotal = new Counter({
  name: "slock_machine_connections_refused_total",
  help: "Machine websocket connections refused by this replica",
  labelNames: ["reason", "daemon_version"] as const,
  registers: [register],
});

/**
 * Sockets of Computers refused below the built-in version floor that are kept
 * open and idle instead of closed (services/parkedRefusedConnections.ts):
 * those daemons reconnect at once after any close. Per replica.
 */
export const parkedRefusedConnections = new Gauge({
  name: "slock_machine_parked_refused_connections",
  help: "Version-refused Computer sockets currently parked (kept open, idle) on this replica",
  registers: [register],
});

/**
 * Parked version-refused sockets by outcome: `parked`, `replaced` (a newer
 * park on the same key closed it), `cap_exceeded` (not parked: closed 4005 as
 * before), `pong_timeout` (no inbound frame for 2 minutes: terminated),
 * `closed` (the socket closed, or shutdown closed it).
 */
export const parkedRefusedConnectionEventsTotal = new Counter({
  name: "slock_machine_parked_refused_connection_events_total",
  help: "Parked version-refused Computer sockets by outcome",
  labelNames: ["outcome"] as const,
  registers: [register],
});

/**
 * #432 handshake stop (services/computerHandshakeStop.ts, flag
 * computer_version_stop_refused_v1): `/daemon/connect` upgrades of a machine
 * refused below the version floor with no accepted connection for N days.
 * `mode`: `enforced` (flag on: answered 401) or `shadow` (flag off: only
 * counted, the response is as today). `outcome`: `computer_key` (401
 * computer_revoked), `legacy_daemon_1x` (401 legacy_machine_key_migrated;
 * 1.0.x daemons stay idle), `exempt_daemon_0x` / `exempt_daemon_unknown`
 * (legacy key of a 0.x or unknown daemon: never answered 401, parked as
 * today, only counted). Versions are on the trace event, never labels.
 */
export const computerHandshakeStopsTotal = new Counter({
  name: "slock_computer_handshake_stops_total",
  help: "Version-refused machines the handshake stop answers 401 (enforced) or would (shadow), by outcome",
  labelNames: ["outcome", "mode"] as const,
  registers: [register],
});

/**
 * #432: handshakes of a machine the stop would answer 401 that went on as
 * before because the request named a supported Computer version
 * (Raft-Computer-Version, Computer 1.54.0+), by the same labels.
 */
export const computerHandshakeStopUnblockedTotal = new Counter({
  name: "slock_computer_handshake_stop_unblocked_total",
  help: "Stopped machines let through at the handshake by a supported Raft-Computer-Version header",
  labelNames: ["outcome", "mode"] as const,
  registers: [register],
});

/**
 * Ready admission (services/readyAdmission.ts): readies whose daemonInstanceId
 * is missing or malformed, from Computers that pass the version floor. Refused
 * (4005), except a missing id below Computer 1.25, accepted until #151. Once
 * per such ready (a refused machine reconnects): distinct machines, and
 * refused vs exempt, are read off the `server.machine.ready.admission`
 * events (machine_id, outcome).
 */
export const machineReadyInstanceIdInvalidTotal = new Counter({
  name: "slock_machine_ready_instance_id_invalid_total",
  help: "Supported-version machine readies with a missing or malformed daemonInstanceId",
  labelNames: ["problem", "daemon_version"] as const,
  registers: [register],
});

/**
 * Ready admission: inbound frames on a connection whose ready is not accepted
 * yet, by frame type. `disposition`: `allowed` (on the pre-ready list,
 * handled) or `would_drop` (dropped; the value is kept from the observe-only
 * change so existing queries keep reading it).
 */
export const machinePreReadyFramesTotal = new Counter({
  name: "slock_machine_pre_ready_frames_total",
  help: "Inbound machine frames received before the connection's ready was accepted",
  labelNames: ["message_type", "disposition"] as const,
  registers: [register],
});

/**
 * Machine websocket connections that ended on this replica, once per
 * connection: the stale or duplicate disconnect that follows for the same
 * socket (e.g. heartbeat_timeout, then socket_close) is not counted. Answers
 * "why does this machine reconnect so often" from AMP; until now the close
 * code was only in a log line that is not kept in full (#440,
 * #proj-o11y:d32a682c). daemon_version is "unknown" when the connection
 * closed before the daemon's `ready` was processed.
 */
export const machineDisconnectsTotal = new Counter({
  name: "slock_machine_disconnects_total",
  help: "Machine websocket connections that ended on this replica, by cause, close code, shutdown reason, daemon version and connection age",
  labelNames: ["cause", "close_code", "shutdown_reason", "daemon_version", "conn_age"] as const,
  registers: [register],
});

/** Websocket close code as a closed label set: the standard 1000–1015, our own 4000–4099, "none" when the socket sent no close, anything else "other". */
export function machineCloseCodeLabel(code: number | undefined): string {
  if (code === undefined) return "none";
  if (Number.isInteger(code) && ((code >= 1000 && code <= 1015) || (code >= 4000 && code <= 4099))) return String(code);
  return "other";
}

/**
 * How long a machine connection lived when it ended. Fine under 10 minutes,
 * where reconnect loops are: a proxy's fixed idle or maximum-connection
 * timeout shows as one bucket standing out (NotZZ saw 30 s, 90 s, 140 s).
 */
export function machineConnectionLifetimeLabel(
  lifetimeMs: number | undefined,
): "unknown" | "<30s" | "30-60s" | "1-2m" | "2-5m" | "5-10m" | "10-60m" | "1-6h" | ">6h" {
  if (lifetimeMs === undefined || !Number.isFinite(lifetimeMs)) return "unknown";
  if (lifetimeMs < 30_000) return "<30s";
  if (lifetimeMs < 60_000) return "30-60s";
  if (lifetimeMs < 120_000) return "1-2m";
  if (lifetimeMs < 300_000) return "2-5m";
  if (lifetimeMs < 600_000) return "5-10m";
  if (lifetimeMs < 3_600_000) return "10-60m";
  if (lifetimeMs < 6 * 3_600_000) return "1-6h";
  return ">6h";
}

/**
 * Raw Slack Events API requests are registered before express.json() so their
 * signature-sensitive body stays byte-for-byte intact. That also puts them
 * before the general request-observability middleware. Keep a dedicated,
 * low-cardinality counter here so an operator can distinguish provider
 * non-delivery from a request rejected before durable ingress without logging
 * the body, signature, token, provider event ID, or internal row IDs.
 *
 * Each request records one `arrival` observation and one terminal observation.
 * `delivery` records only whether Slack retry headers were present; their
 * values are intentionally never labels.
 */
export const slackBridgeIngressObservationsTotal = new Counter({
  name: "slock_slack_bridge_ingress_observations_total",
  help: "Slack Events API ingress observations by closed stage, outcome, and retry-header presence",
  labelNames: ["stage", "outcome", "delivery"] as const,
  registers: [register],
});

/**
 * IM bridge callback ingress by provider and closed outcome (Feishu: design
 * "飞书 bridge MVP" v5, 2.2; services/feishuBridgeIngress.ts
 * FEISHU_INGRESS_OUTCOMES). Alert on a rise of signature_invalid /
 * unsigned_rejected; a signature failure writes no audit (1.2).
 */
export const feishuIngressTotal = new Counter({
  name: "slock_im_bridge_ingress_total",
  help: "IM bridge callback requests by provider and outcome",
  labelNames: ["provider", "outcome"] as const,
  registers: [register],
});

/**
 * Feishu bridge (F4b, Tenny #72): active pairs whose group has not been read
 * successfully for a day in the pair's current generation (the daily check
 * could not tell whether it became external). Set by every process's check
 * pass: read it with max().
 */
export const feishuUnverifiedPairs = new Gauge({
  name: "slock_im_bridge_unverified_pairs",
  help: "Active IM bridge pairs whose provider conversation has not been verified for a day",
  labelNames: ["provider"] as const,
  registers: [register],
});

// Slack Bridge queues (services/slackBridgeQueueMetrics.ts). Every process
// samples the database once a minute, so read them with max() across
// instances. A pair is one Raft channel and Slack channel, summed over its
// binding generations. Pair status: idle | flowing | waiting (pair-level
// block, e.g. app not in the channel) | stalled (head needs a retry or skip)
// | paused (binding or installation not active, or master switch off).
export const slackBridgeOutboundPairs = new Gauge({
  name: "slock_slack_bridge_outbound_pairs",
  help: "Slack Bridge channel pairs by outbound queue status",
  labelNames: ["status"] as const,
  registers: [register],
});

export const slackBridgeOutboundPendingMessages = new Gauge({
  name: "slock_slack_bridge_outbound_pending_messages",
  help: "Raft messages queued for Slack and not yet sent or skipped, by pair status",
  labelNames: ["status"] as const,
  registers: [register],
});

export const slackBridgeOutboundOldestPendingAgeSeconds = new Gauge({
  name: "slock_slack_bridge_outbound_oldest_pending_age_seconds",
  help: "Age of the oldest Raft message queued for Slack, by pair status",
  labelNames: ["status"] as const,
  registers: [register],
});

// Per pair only for pairs that are waiting, stalled or paused with work, or
// flowing with a head older than five minutes; at most 50 pairs (oldest first).
export const slackBridgeOutboundPairPendingMessages = new Gauge({
  name: "slock_slack_bridge_outbound_pair_pending_messages",
  help: "Raft messages queued for Slack on one unhealthy or slow pair",
  labelNames: ["binding_id", "status"] as const,
  registers: [register],
});

export const slackBridgeOutboundPairOldestPendingAgeSeconds = new Gauge({
  name: "slock_slack_bridge_outbound_pair_oldest_pending_age_seconds",
  help: "Age of the oldest Raft message queued for Slack on one unhealthy or slow pair",
  labelNames: ["binding_id", "status"] as const,
  registers: [register],
});

// Inbound events not yet committed (status: queued | processing), and events
// received in the last 24 hours that ended without a Raft message
// (status: dead | revoked | quarantined).
export const slackBridgeInboundPendingEvents = new Gauge({
  name: "slock_slack_bridge_inbound_pending_events",
  help: "Slack events stored for Raft and not yet committed, by status",
  labelNames: ["status"] as const,
  registers: [register],
});

export const slackBridgeInboundOldestPendingAgeSeconds = new Gauge({
  name: "slock_slack_bridge_inbound_oldest_pending_age_seconds",
  help: "Age of the oldest Slack event stored for Raft and not yet committed, by status",
  labelNames: ["status"] as const,
  registers: [register],
});

// Parser-held raw receipts retain encrypted bodies for replay, but do not
// block subsequent messages in the same conversation.
export const slackBridgeInboundHeldEvents = new Gauge({
  name: "slock_slack_bridge_inbound_held_events",
  help: "Slack ingress events held for a future parser replay",
  registers: [register],
});
export const slackBridgeInboundOldestHeldAgeSeconds = new Gauge({
  name: "slock_slack_bridge_inbound_oldest_held_age_seconds",
  help: "Age since the first parse failure of the oldest held Slack event",
  registers: [register],
});

export const slackBridgeInboundFailedEvents24h = new Gauge({
  name: "slock_slack_bridge_inbound_failed_events_24h",
  help: "Slack events received in the last 24 hours that ended without a Raft message, by status",
  labelNames: ["status"] as const,
  registers: [register],
});

// Worker outcomes per processed head/event. Outbound result: attempted |
// skipped | cursor_recovered | authority_blocked | blocked | lease_reclaimed;
// state is the delivery state after an attempt, the recovered state, the
// authority severity ("control_wait" for an intentional pause or master
// switch), or "none". A drop is result="skipped" or
// result="cursor_recovered",state="skipped". Inbound worker: event |
// attachment; result is the worker's closed result kind.
export const slackBridgeOutboundWorkerResultsTotal = new Counter({
  name: "slock_slack_bridge_outbound_worker_results_total",
  help: "Slack Bridge outbound worker results by closed result and state",
  labelNames: ["result", "state"] as const,
  registers: [register],
});

export const slackBridgeInboundWorkerResultsTotal = new Counter({
  name: "slock_slack_bridge_inbound_worker_results_total",
  help: "Slack Bridge inbound worker results by worker and closed result",
  labelNames: ["worker", "result"] as const,
  registers: [register],
});

// One observation per binding per lifecycle pass: the projected health state
// and closed reason (e.g. backlog_backpressure), "none" when connected.
export const slackBridgeLifecycleHealthObservationsTotal = new Counter({
  name: "slock_slack_bridge_lifecycle_health_observations_total",
  help: "Slack Bridge lifecycle health projections by state and closed reason",
  labelNames: ["state", "reason"] as const,
  registers: [register],
});

// IM bridge outbound retention (externalOutboundSnapshotRetention.ts): rows
// whose message text the hourly sweep cleared from render_snapshot, by
// provider (slack | feishu | unknown).
export const externalOutboundRenderSnapshotClearedTotal = new Counter({
  name: "slock_external_outbound_render_snapshot_cleared_total",
  help: "IM bridge outbound deliveries whose message text retention cleared, by provider",
  labelNames: ["provider"] as const,
  registers: [register],
});

// Outbound deliveries only a person can finish (dead, quarantined,
// outcome_unknown) keep their text until then (Tenny, #75 c15c279a); these
// show whether they pile up. Sampled by the same hourly pass on every replica;
// 0 when none. provider: slack | feishu | unknown.
export const externalOutboundUnfinishedOldestAgeSeconds = new Gauge({
  name: "slock_external_outbound_unfinished_oldest_age_seconds",
  help: "Age of the oldest IM bridge outbound delivery in a state only a person can finish, by provider and state",
  labelNames: ["provider", "state"] as const,
  registers: [register],
});

export const externalOutboundUnfinishedOver30d = new Gauge({
  name: "slock_external_outbound_unfinished_over_30d",
  help: "IM bridge outbound deliveries in a state only a person can finish for over 30 days, by provider and state",
  labelNames: ["provider", "state"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Database pool metrics
// ---------------------------------------------------------------------------

export const primaryUnavailableResponses = new Counter({
  name: "slock_db_primary_unavailable_responses_total",
  help: "HTTP 503 responses due to primary database unavailability",
  registers: [register],
});

export const dbPrimaryAvailable = new Gauge({
  name: "slock_db_primary_available",
  help: "Whether the primary availability detector considers the database available (including observe-only mode)",
  registers: [register],
  collect() { this.set(primaryAvailability.available ? 1 : 0); },
});

export const dbPoolConnections = new Gauge({
  name: "slock_db_pool_connections",
  help: "PostgreSQL pool connections by pool and state",
  labelNames: ["pool", "state"] as const, // total, idle
  registers: [register],
});

export const dbPoolWaitingRequests = new Gauge({
  name: "slock_db_pool_waiting_requests",
  help: "Requests waiting for a PostgreSQL pool connection",
  labelNames: ["pool"] as const,
  registers: [register],
});

// Checkouts that had to queue: the pool was full and had fewer idle clients
// than waiters (db/index.ts instrumentPool). The 30 s waiting gauge misses
// bursts shorter than its sample; this counts every one (#proj-deploy:#57).
export const dbPoolCheckoutQueuedTotal = new Counter({
  name: "slock_db_pool_checkout_queued_total",
  help: "PostgreSQL pool checkouts that had to wait for a connection",
  labelNames: ["pool"] as const,
  registers: [register],
});

// Same admission test as dbPoolCheckoutQueuedTotal. Observe at settlement,
// including failed acquisitions, independently of connection span sampling.
export const dbPoolCheckoutWait = new Histogram({
  name: "slock_db_pool_checkout_wait_seconds",
  help: "Elapsed time until a queued primary pool checkout succeeds or fails",
  labelNames: ["pool"] as const,
  buckets: [0.001, 0.005, 0.01, 0.015, 0.02, 0.025, 0.05, 0.075, 0.1, 0.125, 0.25, 0.5, 1, 2, 5, 10],
  registers: [register],
});

// Time a new connection waited for a connect permit before its handshake
// started (db/connectGate.ts). Most observations are 0; a non-zero tail means
// the per-pool cap on concurrent handshakes delayed requests.
export const dbPoolConnectPermitWait = new Histogram({
  name: "slock_db_pool_connect_permit_wait_seconds",
  help: "Time a new PostgreSQL connection waited for a connect permit",
  labelNames: ["pool"] as const,
  buckets: [0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
  registers: [register],
});

// Background `SELECT 1` once per second per endpoint (db/latencyProbe.ts).
// Buckets are fine below 2 s to match the ~1.4 s Neon pauses and the ~1.6 s
// ceiling on slow queries (task #442). Timeouts and errors are counted
// separately and never observed into the histogram.
export const dbProbeDuration = new Histogram({
  name: "slock_db_probe_duration_seconds",
  help: "Round trip of the background SELECT 1 probe on the primary, by endpoint",
  labelNames: ["endpoint"] as const, // pooled, direct
  buckets: [0.1, 0.25, 0.5, 1, 1.5, 2, 5],
  registers: [register],
});

export const dbProbeTimeoutsTotal = new Counter({
  name: "slock_db_probe_timeouts_total",
  help: "Background SELECT 1 probes that hit the 5 s timeout, by endpoint",
  labelNames: ["endpoint"] as const,
  registers: [register],
});

// Probes that had to open a new connection first (after a failure, or the
// first probe). Their round trip includes TCP + TLS, so they are counted here
// instead of being observed into slock_db_probe_duration_seconds.
export const dbProbeReconnectsTotal = new Counter({
  name: "slock_db_probe_reconnects_total",
  help: "Background SELECT 1 probes that opened a new connection (not observed into the duration histogram), by endpoint",
  labelNames: ["endpoint"] as const,
  registers: [register],
});

export const dbProbeErrorsTotal = new Counter({
  name: "slock_db_probe_errors_total",
  help: "Background SELECT 1 probes that failed other than by timeout, by endpoint",
  labelNames: ["endpoint"] as const,
  registers: [register],
});

// Replication slots on the primary (db/replicationSlotMonitor.ts), read once
// a minute. Every task reports the same slots, so rules use max by (slot_name).
// slot_name is set by operators (RisingWave CDC sources), so it stays bounded.
// plugin is the slot's output plugin (pgoutput for RisingWave/Debezium CDC);
// physical slots have none and report plugin="" (Prometheus treats that like
// the label being absent, so select them with plugin=""). temporary is
// "true"/"false". The gauges are reset before each snapshot, so a slot that is
// dropped or whose labels change leaves no stale series.
const REPLICATION_SLOT_LABELS = ["slot_name", "slot_type", "plugin", "temporary"] as const;

export const dbReplicationSlotRetainedWalBytes = new Gauge({
  name: "slock_db_replication_slot_retained_wal_bytes",
  help: "WAL the primary keeps for a replication slot (current WAL LSN minus the slot's restart_lsn), in bytes",
  labelNames: REPLICATION_SLOT_LABELS,
  registers: [register],
});

export const dbReplicationSlotActive = new Gauge({
  name: "slock_db_replication_slot_active",
  help: "1 if a consumer is attached to the replication slot, 0 if not",
  labelNames: REPLICATION_SLOT_LABELS,
  registers: [register],
});

// State set: one series per slot with value 1 for its current wal_status
// (reserved, extended, unreserved, lost, or unknown when NULL).
export const dbReplicationSlotWalStatus = new Gauge({
  name: "slock_db_replication_slot_wal_status",
  help: "Current wal_status of the replication slot (value 1 on the series whose wal_status label applies)",
  labelNames: [...REPLICATION_SLOT_LABELS, "wal_status"] as const,
  registers: [register],
});

// WAL sender processes on the primary (pg_stat_replication), read in the same
// once-a-minute check. One series per (usename, application_name) with the
// number of walsenders; NULL columns report "", application_name is cut to
// 64 characters. Any usename other than the RisingWave CDC role or Neon's own
// users is an unexpected replication consumer. Reset on every successful read.
export const dbReplicationWalsenders = new Gauge({
  name: "slock_db_replication_walsenders",
  help: "WAL sender processes on the primary (pg_stat_replication rows), by usename and application_name",
  labelNames: ["usename", "application_name"] as const,
  registers: [register],
});

// query="slots" (pg_replication_slots) or query="walsenders"
// (pg_stat_replication). Each query fails on its own; the gauges it feeds keep
// their last values meanwhile and the other query's gauges are untouched.
export const dbReplicationSlotCheckErrorsTotal = new Counter({
  name: "slock_db_replication_slot_check_errors_total",
  help: "Replication slot monitor queries that failed, by query (slots or walsenders); that query's gauges keep their last values meanwhile",
  labelNames: ["query"] as const,
  registers: [register],
});

// Active transactions and heavyweight lock waits on the primary
// (db/pgActivityMonitor.ts), read every 30 s. Every task reads the same
// database, so rules take max() across tasks.
export const dbOldestXactAgeSeconds = new Gauge({
  name: "slock_db_oldest_xact_age_seconds",
  help: "Age in seconds of the oldest non-idle client transaction on the primary (0 when none)",
  registers: [register],
});

export const dbLockWaitingBackends = new Gauge({
  name: "slock_db_lock_waiting_backends",
  help: "Active client backends on the primary waiting on a heavyweight lock (wait_event_type=Lock) for over 5 s",
  registers: [register],
});

export const pgActivityMonitorCoverage = new Gauge({
  name: "slock_pg_activity_monitor_coverage",
  help: "Verified session statistics coverage of this process",
  labelNames: ["scope"] as const,
  registers: [register],
});

export const dbActivityCheckErrorsTotal = new Counter({
  name: "slock_db_activity_check_errors_total",
  help: "pg_stat_activity checks that failed; the activity gauges keep their last values meanwhile",
  registers: [register],
});

export const pgPoolReadOnlyClientRecycledTotal = new Counter({
  name: "slock_pg_pool_read_only_client_recycled_total",
  help: "Postgres pool clients destroyed after SQLSTATE 25006/read-only transaction errors",
  labelNames: ["pool"] as const,
  registers: [register],
});

// Labels stay bounded on purpose: `statement` is the leading SQL keyword class
// (select/insert/update/delete/transaction/unknown), never SQL text or a hash.
// Per-query detail lives in the server.db.connection trace span.
export const dbQueryDuration = new Histogram({
  name: "slock_db_query_duration_seconds",
  help: "PostgreSQL statement round trip by pool and statement kind",
  labelNames: ["pool", "statement"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30],
  registers: [register],
});

export const dbQueryErrorsTotal = new Counter({
  name: "slock_db_query_errors_total",
  help: "PostgreSQL statement failures by pool and bounded SQLSTATE (57014 = statement timeout or cancel)",
  labelNames: ["pool", "sqlstate"] as const,
  registers: [register],
});

export const risingWaveShadowReadsTotal = new Counter({
  name: "slock_rw_shadow_reads_total",
  help: "Temporary RisingWave shadow-read comparison outcomes (#411)",
  labelNames: ["outcome"] as const,
  registers: [register],
});

export const risingWaveShadowActivityReadsTotal = new Counter({
  name: "slock_rw_shadow_activity_reads_total",
  help: "Temporary RisingWave activity-derivation shadow outcomes by constructed SQL arm shape and server_count bucket (#411)",
  labelNames: ["sql_shape", "server_count_bucket", "outcome"] as const,
  registers: [register],
});

export const risingWaveShadowActivityDurationSeconds = new Histogram({
  name: "slock_rw_shadow_activity_duration_seconds",
  help: "Temporary RisingWave activity-derivation shadow query duration in seconds by SQL arm shape, server_count bucket, and outcome (#411)",
  labelNames: ["sql_shape", "server_count_bucket", "outcome"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 1.5, 2, 2.5],
  registers: [register],
});

/** 1 for the RisingWave cluster this task serves main reads from (risingwaveReadTarget.ts), 0 for the other. */
export const risingWaveReadTarget = new Gauge({
  name: "slock_risingwave_read_target",
  help: "RisingWave main-read target in use on this task: env (RISINGWAVE_DATABASE_URL) or alternate (RISINGWAVE_ALTERNATE_DATABASE_URL); 1 = in use",
  labelNames: ["target"] as const,
  registers: [register],
});

/** A read-target refresh that kept the last target: the flag could not be read, or asked for an unconfigured alternate. */
export const risingWaveReadTargetRefreshFailuresTotal = new Counter({
  name: "slock_risingwave_read_target_refresh_failures_total",
  help: "RisingWave read-target refreshes that kept the last known target (flag_read_failed, alternate_unconfigured)",
  labelNames: ["reason"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Read-mutation worker metrics
// ---------------------------------------------------------------------------

/** Fair-worker drain cycles, including otherwise invisible empty polls. */
export const readMutationWorkerDrainsTotal = new Counter({
  name: "slock_read_mutation_worker_drains_total",
  help: "Read-mutation fair-worker drain cycles by closed outcome",
  labelNames: ["outcome"] as const, // empty, processed, failed, error
  registers: [register],
});

/** End-to-end duration of each fair-worker drain cycle. */
export const readMutationWorkerDrainDuration = new Histogram({
  name: "slock_read_mutation_worker_drain_duration_seconds",
  help: "End-to-end duration of read-mutation fair-worker drain cycles",
  labelNames: ["outcome"] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [register],
});

/**
 * Read-mutation requests refused 429 `read_mutation_busy` because the caller
 * already had the cap of them in flight on this task (#triage:#824,
 * routes/readMutationInFlightCap.ts). `route` is a closed list. Nonzero means
 * one session sends read or Done writes faster than its row lock lets them run.
 */
export const readMutationInFlightRefusedTotal = new Counter({
  name: "slock_read_mutation_in_flight_refused_total",
  help: "Read-mutation requests refused 429 read_mutation_busy at the per-person in-flight cap on this task",
  labelNames: ["route"] as const,
  registers: [register],
});

/**
 * Requests from pre-frontier clients for which Done snapshots the current
 * canonical content frontier at admission. This is the retirement signal for
 * the temporary backwards-compatibility branch.
 */
export const legacyDoneFrontierFallbacksTotal = new Counter({
  name: "slock_legacy_done_frontier_fallbacks_total",
  help: "Done admissions that defaulted an omitted frontier to the current canonical latest",
  labelNames: ["target_kind"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Attachment image decoding (native libvips process per image, #raft-architecture:#72)
// ---------------------------------------------------------------------------

/**
 * Attachment thumbnails (and SVG lightbox rasters) that failed for good in
 * their native decode process, by closed kind (heif, jpeg, png, webp, gif,
 * gif_animated, svg_thumbnail, svg_preview) and closed reason: `decode_error`
 * (exited non-zero), `memory` (exited non-zero or killed after hitting its
 * memory limit), `crash` (killed by a signal), `timeout` (killed at the
 * wall-clock limit), `output_invalid` (no WebP, or over the output cap).
 * Each is also logged with the attachment id. Over the pixel cap is a skip,
 * not a failure; the process being unavailable (spawn error, queue full) is
 * retried and shows in the duration histogram's outcome instead.
 */
export const attachmentImageDecodeFailuresTotal = new Counter({
  name: "slock_attachment_image_decode_failures_total",
  help: "Attachment image decodes that failed for good in the native decode process, by kind and reason",
  labelNames: ["kind", "reason"] as const,
  registers: [register],
});

/** Wall time of one attachment image decode job (all its processes), by closed kind and outcome. */
export const attachmentImageDecodeDurationSeconds = new Histogram({
  name: "slock_attachment_image_decode_duration_seconds",
  help: "Wall time of an attachment image decode job (its native processes), by kind and outcome",
  labelNames: ["kind", "outcome"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 40],
  registers: [register],
});

/** The largest peak RSS of any native process in one decode job (GNU time's ru_maxrss), by closed kind. */
export const attachmentImageDecodePeakRssBytes = new Histogram({
  name: "slock_attachment_image_decode_peak_rss_bytes",
  help: "Largest peak RSS of the native processes of an attachment image decode job, by kind",
  labelNames: ["kind"] as const,
  buckets: [16, 32, 64, 96, 128, 192, 256, 320, 384, 448, 512].map((mib) => mib * 1024 * 1024),
  registers: [register],
});

/**
 * How long an image decode job waited for a slot of the fair decode scheduler
 * (#raft-architecture:#75), by closed surface (attachment, app_icon, mcp_icon) and class
 * (interactive: a request waits; background: nobody does). Observed when the
 * job starts, and when it gives up waiting (queue_timeout); a job refused at
 * once because the queue is full is not observed.
 */
export const imageDecodeQueueWaitSeconds = new Histogram({
  name: "slock_image_decode_queue_wait_seconds",
  help: "Time an image decode job waited for a decode slot, by surface and class",
  labelNames: ["surface", "class"] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 20, 30],
  registers: [register],
});

/** Image decode jobs running in this process, by class. */
export const imageDecodeInflight = new Gauge({
  name: "slock_image_decode_inflight",
  help: "Image decode jobs running in this server process, by class",
  labelNames: ["class"] as const,
  registers: [register],
});

/** Image decode jobs waiting for a slot in this process, by class. */
export const imageDecodeQueued = new Gauge({
  name: "slock_image_decode_queued",
  help: "Image decode jobs waiting for a decode slot in this server process, by class",
  labelNames: ["class"] as const,
  registers: [register],
});

/**
 * Wall time of one App icon or MCP server icon job in the native decode
 * process (#raft-architecture:#75 step 2), by closed surface (app_icon,
 * mcp_icon) and closed outcome: ok, the failure's reason (decode_error,
 * memory, crash, timeout, output_invalid, over_limit) or the decoder's
 * (queue_full, queue_timeout, spawn_error, io_error), or error. The run,
 * not the wait for a slot (one the queue refused: its wait). Separate from slock_attachment_image_decode_*, whose
 * kind label dashboards read.
 */
export const imageDecodeIconDurationSeconds = new Histogram({
  name: "slock_image_decode_icon_duration_seconds",
  help: "Wall time of an App or MCP server icon decode job in the native decode process, by surface and outcome",
  labelNames: ["surface", "outcome"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10],
  registers: [register],
});

/** The largest peak RSS of any native process in one icon decode job (GNU time's ru_maxrss), by closed surface. */
export const imageDecodeIconPeakRssBytes = new Histogram({
  name: "slock_image_decode_icon_peak_rss_bytes",
  help: "Largest peak RSS of the native processes of an App or MCP server icon decode job, by surface",
  labelNames: ["surface"] as const,
  // Up to the 512 MiB icon limit: the range between 256 and 512 decides whether to lower it again (Tenny #75 24d4270e).
  buckets: [16, 32, 64, 96, 128, 160, 192, 224, 256, 320, 384, 448, 512].map((mib) => mib * 1024 * 1024),
  registers: [register],
});

/**
 * Runs of the thumbnail worker (#raft-architecture:#75 §3.5), by closed source
 * (direct: a direct upload's thumbnail; multipart: one a multipart upload lost
 * to a busy or unrunnable decoder) and closed outcome: done, failed (the
 * bytes' fault, or its last attempt failed), skipped (nothing to make, or the
 * attachment went away), busy (the decoder refused it, or the upload's transfer
 * sweep was deleting its key; no attempt counted) or
 * retry (the infrastructure failed; tried again later). A run that lost its
 * lease is not counted.
 */
export const attachmentThumbnailRetriesTotal = new Counter({
  name: "slock_attachment_thumbnail_retries_total",
  help: "Thumbnail worker runs for attachments made after their upload, by source and outcome",
  labelNames: ["source", "outcome"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Attachment lifecycle / GC metrics
// ---------------------------------------------------------------------------

export const attachmentLifecycleSweepsTotal = new Counter({
  name: "slock_attachment_lifecycle_sweeps_total",
  help: "Attachment lifecycle sweep attempts by closed outcome",
  labelNames: ["outcome"] as const,
  registers: [register],
});

export const attachmentLifecycleGcOutcomesTotal = new Counter({
  name: "slock_attachment_lifecycle_gc_outcomes_total",
  help: "Attachment object GC lease outcomes",
  labelNames: ["outcome"] as const,
  registers: [register],
});

export const attachmentQuarantineDeletedWithoutCopyTotal = new Counter({
  name: "slock_attachment_quarantine_deleted_without_copy_total",
  help: "Attachment artifacts deleted from active storage without a 14-day quarantine copy",
  labelNames: ["reason"] as const,
  registers: [register],
});

export const attachmentQuarantineGcEnqueueFailuresTotal = new Counter({
  name: "slock_attachment_quarantine_gc_enqueue_failures_total",
  help: "Unheld attachment objects whose quarantine GC enqueue rolled back to savepoint without failing deletion",
  labelNames: ["reason"] as const,
  registers: [register],
});

export const mediaCdnPurgeFailuresTotal = new Counter({
  name: "slock_media_cdn_purge_failures_total",
  help: "Cloudflare media CDN Cache-Tag purge failures by pass and reason",
  labelNames: ["pass", "reason"] as const,
  registers: [register],
});

export const mediaCdnPurgeRetriesTotal = new Counter({
  name: "slock_media_cdn_purge_retries_total",
  help: "Cloudflare media CDN Cache-Tag purge retries (e.g. HTTP 429 rate-limit backoff) by pass and reason",
  labelNames: ["pass", "reason"] as const,
  registers: [register],
});

export const attachmentLifecycleGcJobs = new Gauge({
  name: "slock_attachment_lifecycle_gc_jobs",
  help: "Current attachment object GC jobs by durable state",
  labelNames: ["state"] as const,
  registers: [register],
});

export const attachmentLifecycleGcOldestPendingSeconds = new Gauge({
  name: "slock_attachment_lifecycle_gc_oldest_pending_seconds",
  help: "Age in seconds of the oldest non-completed attachment object GC job",
  registers: [register],
});

// ---------------------------------------------------------------------------
// ScopeDB typed trace-event sink metrics
// ---------------------------------------------------------------------------

/** Whether the direct ScopeDB trace-event sink is enabled for this process. */
export const scopeDbTraceSinkEnabled = new Gauge({
  name: "slock_scopedb_trace_sink_enabled",
  help: "Whether the direct ScopeDB trace-event sink is enabled (1) or disabled (0)",
  registers: [register],
});

/** Number of typed trace rows currently waiting in the direct ScopeDB sink. */
export const scopeDbTraceSinkQueueRows = new Gauge({
  name: "slock_scopedb_trace_sink_queue_rows",
  help: "Typed trace rows currently queued for the direct ScopeDB sink",
  registers: [register],
});

/** Direct ScopeDB sink flush attempts by closed outcome. */
export const scopeDbTraceSinkFlushesTotal = new Counter({
  name: "slock_scopedb_trace_sink_flushes_total",
  help: "Direct ScopeDB trace-event sink flush attempts",
  labelNames: ["outcome"] as const, // success, error
  registers: [register],
});

/** Typed rows accepted by ScopeDB after a successful direct-sink flush. */
export const scopeDbTraceSinkRowsExportedTotal = new Counter({
  name: "slock_scopedb_trace_sink_rows_exported_total",
  help: "Typed trace rows exported successfully by the direct ScopeDB sink",
  registers: [register],
});

/** Typed rows dropped by the direct ScopeDB sink, grouped by a closed reason. */
export const scopeDbTraceSinkRowsDroppedTotal = new Counter({
  name: "slock_scopedb_trace_sink_rows_dropped_total",
  help: "Typed trace rows dropped by the direct ScopeDB sink",
  labelNames: ["reason"] as const, // queue_full, export_error, encode_error, shutdown
  registers: [register],
});

/**
 * Live schema checks the direct ScopeDB sink skipped because the catalog
 * could not be read (unauthorized: 401/403, e.g. a write-only key;
 * catalog_error: timeout/5xx/network). Rows are still written; Append rejects
 * a real mismatch. Counted once per skip window, not per batch.
 */
export const scopeDbTraceSinkSchemaCheckSkippedTotal = new Counter({
  name: "slock_scopedb_trace_sink_schema_check_skipped_total",
  help: "Live schema checks skipped by the direct ScopeDB sink because the catalog could not be read",
  labelNames: ["reason"] as const, // unauthorized, catalog_error
  registers: [register],
});

/** Unix timestamp of the most recent successful direct-sink flush. */
export const scopeDbTraceSinkLastSuccessTimestamp = new Gauge({
  name: "slock_scopedb_trace_sink_last_success_timestamp_seconds",
  help: "Unix timestamp of the most recent successful direct ScopeDB sink flush",
  registers: [register],
});

/** Unix timestamp of the most recent failed direct-sink flush. */
export const scopeDbTraceSinkLastErrorTimestamp = new Gauge({
  name: "slock_scopedb_trace_sink_last_error_timestamp_seconds",
  help: "Unix timestamp of the most recent failed direct ScopeDB sink flush",
  registers: [register],
});

// ---------------------------------------------------------------------------
// S3/R2 storage metrics
// ---------------------------------------------------------------------------

export const s3PutRequestsTotal = new Counter({
  name: "slock_s3_put_requests_total",
  help: "Total S3-compatible storage PutObject attempts",
  labelNames: ["bucket", "endpoint_host", "outcome"] as const,
  registers: [register],
});

export const s3PutDuration = new Histogram({
  name: "slock_s3_put_duration_seconds",
  help: "Latency of S3-compatible storage PutObject calls",
  labelNames: ["bucket", "endpoint_host", "outcome"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [register],
});

// Seconds since each machine of the configured server last heartbeated
// (services/machineLivenessMetrics.ts). Scoped to one server, so about 40
// series per task.
export const machineHeartbeatAgeSeconds = new Gauge({
  name: "slock_machine_heartbeat_age_seconds",
  help: "Seconds since the machine last heartbeated, for machines of MACHINE_LIVENESS_METRICS_SERVER_ID",
  labelNames: ["machine_id"] as const,
  registers: [register],
});

// marketplace_review_outbox (services/marketplaceReviewOutbox.ts): what a
// marketplace review decision still has to tell clients. Every task reads the
// same table every 5 s, so take max() across tasks. The age keeps growing
// from the last oldest row read while reads fail, so a stuck worker or a
// failing read both show as a growing age (alert: docs/raft-app/README.md).
export const marketplaceReviewOutboxOldestUndeliveredAgeSeconds = new Gauge({
  name: "slock_marketplace_review_outbox_oldest_undelivered_age_seconds",
  help: "Age in seconds of the oldest marketplace review side effect not delivered yet (0 when none)",
  registers: [register],
});

export const marketplaceReviewOutboxUndeliveredRows = new Gauge({
  name: "slock_marketplace_review_outbox_undelivered_rows",
  help: "Marketplace review side effects not delivered yet, at the last successful read",
  registers: [register],
});

// The hourly App Admin review digest (services/appAdminReviewDigest.ts): what
// each maintenance cycle's check decided, and what became of each
// recipient's email. Retries and give-ups are the durable task kind
// app_admin.review_digest_email in slock_durable_tasks_total.
export const appAdminReviewDigestChecksTotal = new Counter({
  name: "slock_app_admin_review_digest_checks_total",
  help: "App Admin review digest checks by closed outcome (queued, disabled, locked, recent, nothing_waiting, nothing_new, no_recipients)",
  labelNames: ["outcome"] as const,
  registers: [register],
});

export const appAdminReviewDigestEmailsTotal = new Counter({
  name: "slock_app_admin_review_digest_emails_total",
  help: "App Admin review digest emails by closed outcome (sent, rejected, skipped_flag_off, skipped_not_decider)",
  labelNames: ["outcome"] as const,
  registers: [register],
});
// Present at 0 from start-up, so increase() sees a task's first refusal (a
// series that appears at 1 has no earlier sample to increase from).
appAdminReviewDigestEmailsTotal.inc({ outcome: "rejected" }, 0);

export const s3SocketPoolSocketsInUse = new Gauge({
  name: "slock_s3_socket_pool_sockets_in_use",
  help: "Busy sockets in the S3-compatible storage HTTP agent",
  labelNames: ["bucket", "endpoint_host"] as const,
  registers: [register],
});

export const s3SocketPoolQueueLength = new Gauge({
  name: "slock_s3_socket_pool_queue_length",
  help: "Queued requests waiting for a socket in the S3-compatible storage HTTP agent",
  labelNames: ["bucket", "endpoint_host"] as const,
  registers: [register],
});

/**
 * Counts how many times the AWS SDK's @smithy/node-http-handler emitted its own
 * "socket usage at capacity" saturation warning for our S3 client. The SDK
 * fires this once-per-15s when sockets-in-use >= maxSockets AND queued
 * requests >= 2*maxSockets — i.e. the canonical "we are about to start
 * stalling" threshold the SDK author considered alert-worthy. This counter
 * is the dedicated alert signal: spikes mean we are racing the request rate
 * against the pool, regardless of whether each individual PutObject still
 * eventually completes.
 *
 * Per-put gauges (`s3_socket_pool_sockets_in_use` / `_queue_length`) describe
 * point-in-time state; this counter describes incident-threshold crossings.
 *
 * stdrc 2026-05-08 #engineering:dfe362e7 ("把tracing也加上") — observability
 * follow-up to PR #1457's hotfix.
 */
export const s3SocketPoolSaturationTotal = new Counter({
  name: "slock_s3_socket_pool_saturation_total",
  help: "Times the SDK socket pool saturation warning has fired for the S3-compatible storage client",
  labelNames: ["bucket", "endpoint_host"] as const,
  registers: [register],
});

// ---------------------------------------------------------------------------
// Metrics HTTP server
// ---------------------------------------------------------------------------

const METRICS_PORT = Number(process.env.METRICS_PORT) || 9091;

export function startMetricsServer() {
  const app = express();

  app.get("/metrics", async (_req, res) => {
    try {
      res.set("Content-Type", register.contentType);
      res.end(await register.metrics());
    } catch (err) {
      res.status(500).end(String(err));
    }
  });

  app.listen(METRICS_PORT, "0.0.0.0", () => {
    console.log(`[Metrics] Prometheus endpoint on :${METRICS_PORT}/metrics`);
  });
}

/**
 * RFC-067 client product events by outcome: written | gated (user or workspace
 * controls) | unconfigured (no product store) | lost (store accepted fewer) |
 * rejected_<reason> (registry, timestamp, malformed body). decision_support:
 * counts are lower bounds.
 */
export const productEventIngestTotal = new Counter({
  name: "slock_product_event_ingest_total",
  help: "RFC-067 client product events by ingest outcome",
  labelNames: ["outcome"] as const,
  registers: [register],
});

/** RFC 073 durable tasks: lifecycle events per kind (created, succeeded, retry, needs_attention, fenced). */
export const durableTasksTotal = new Counter({
  name: "slock_durable_tasks_total",
  help: "Durable task lifecycle events by kind and closed outcome",
  labelNames: ["kind", "outcome"] as const,
  registers: [register],
});

/** Open durable tasks per kind, and how many of them are overdue (lease expired, not yet recovered). */
export const durableTasksOpenGauge = new Gauge({
  name: "slock_durable_tasks_open",
  help: "Open durable tasks per kind by lease status",
  labelNames: ["kind", "lease"] as const, // lease: active | overdue
  registers: [register],
});

/**
 * Durable tasks in needs_attention per kind, at the last observe (every
 * recovery pass, about a minute). Such rows stay until someone handles them,
 * so this is a level an alert can hold on (an App Admin review digest marker
 * here: docs/observability/aws-prod-app-metrics-amp.md#alerts-not-provisioned);
 * kinds with none have no series.
 */
export const durableTasksNeedsAttentionGauge = new Gauge({
  name: "slock_durable_tasks_needs_attention",
  help: "Durable tasks in needs_attention per kind",
  labelNames: ["kind"] as const,
  registers: [register],
});

// Interactive link cards (RFC 076 §5.2): an installation's open operations
// (sent, accepted, unknown, needs_reconciliation), set at admission once it
// passes half its cap of 1,000 and removed again below that, so monitoring
// catches a broken App before it is locked out (AndyLok owns the alert rule).
// Only installations past 500 ever get a series.
export const linkCardOpenOperations = new Gauge({
  name: "slock_link_card_open_operations",
  help: "Open interactive link card operations of an installation past half its cap (link_card.open_operations)",
  labelNames: ["installation_key"] as const,
  registers: [register],
});

// Object Activity (S6; services/objectInboxStates.ts, services/objectActivity.ts).
// The per-(person, object) rows live in Postgres, written with each object
// event and read by one index range per person. Move them into RisingWave
// (an object arm of the inbox chain) when either outgrows Postgres: P99
// fan-out above 1,000 rows per event, or P99 rows per person above 2,000.
// Fan-out is the event's people among its recipients: those it mentions and
// those who follow the object (explicit follows, or by publishing or
// commenting), never everyone who can see it.

/** Activity rows written per object event: its people recipients (agents get none). */
export const objectActivityFanout = new Histogram({
  name: "slock_object_activity_fanout_rows",
  help: "Object Activity rows created or moved per recorded object event (people among its recipients)",
  labelNames: ["object_kind"] as const,
  buckets: [0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000],
  registers: [register],
});

/** One person's Activity rows that a read went over (the list: the server's; the badge: every server asked). */
export const objectActivityRowsPerUser = new Histogram({
  name: "slock_object_activity_rows_per_user",
  help: "Object Activity rows of one person read by the Activity list or the unread badge",
  labelNames: ["surface"] as const, // surface: list | badge
  buckets: [0, 1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_000, 5_000],
  registers: [register],
});

/** Synchronous main-thread latency of continuous CPU profiler `pprof.time.stop(true)` window cuts. */
export const cpuProfileCutDurationSeconds = new Histogram({
  name: "slock_cpu_profile_cut_duration_seconds",
  help: "Synchronous main-thread duration of continuous CPU profile window cuts",
  buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [register],
});

/** Continuous CPU profile R2 upload outcomes (`ok`, `skipped`, `error`). */
export const cpuProfileUploadsTotal = new Counter({
  name: "slock_cpu_profile_uploads_total",
  help: "Continuous CPU profile upload attempts by outcome",
  labelNames: ["outcome"] as const,
  registers: [register],
});

export const messageShadowHeldOff = new Gauge({
  name: "slock_message_shadow_write_held_off",
  help: "Configured staging message shadow writes disabled by the database role or schema check",
  labelNames: ["reason"] as const,
  registers: [register],
});

export const messageShadowFallback = new Counter({
  name: "slock_message_shadow_write_fallback_total",
  help: "Staging shadow writes committed without an envelope after a shadow failure",
  labelNames: ["reason"] as const,
  registers: [register],
});

/**
 * Storage backend errors in Raft-internal voice dictation (`services/voiceLive/store.ts`).
 * Closed label sets only (`backend`: redis|postgres; `operation`: claim_once|context|lease|quota_read|quota_write|supersede).
 */
export const voiceLiveStoreErrorsTotal = new Counter({
  name: "slock_voice_live_store_errors_total",
  help: "Storage backend errors in Raft-internal voice dictation by backend and operation",
  labelNames: ["backend", "operation"] as const,
  registers: [register],
});

export type VoiceLiveStatsSnapshot = {
  activeStreams: number;
  warmStreams: number;
  draining: boolean;
};

let voiceLiveStatsProvider: (() => VoiceLiveStatsSnapshot | null) | null = null;

/** Register the process-wide Raft-internal voice dictation stats reader for Prometheus scrapes. */
export function setVoiceLiveStatsProvider(provider: (() => VoiceLiveStatsSnapshot | null) | null): void {
  voiceLiveStatsProvider = provider;
}

/**
 * Current open Raft-internal voice dictation streams on this replica, split by
 * `state` (`active` speaking streams vs `warm` idle reusable v3 sockets).
 */
export const voiceLiveStreamsGauge = new Gauge({
  name: "slock_voice_live_streams",
  help: "Open Raft-internal voice dictation streams on this replica by state",
  labelNames: ["state"] as const,
  registers: [register],
  collect() {
    const stats = voiceLiveStatsProvider?.();
    if (!stats) {
      this.reset();
      return;
    }
    this.set({ state: "active" }, stats.activeStreams);
    this.set({ state: "warm" }, stats.warmStreams);
  },
});

/**
 * Operational events emitted by `@holtjs/live/server/core` (`services/voiceLive/core.ts`).
 * Closed label sets only: `event` is the LiveEvent discriminant, `reason` is the
 * closed enum (`end_reason`, `why`, `op`, `transport`, or `soniox`).
 */
export const voiceLiveEventsTotal = new Counter({
  name: "slock_voice_live_events_total",
  help: "Raft-internal voice dictation operational events by event kind and closed reason",
  labelNames: ["event", "reason"] as const,
  registers: [register],
});

/**
 * Ephemeral ICE/TURN server issuance outcomes for Codex Realtime voice calls
 * (`services/codexRealtimeIceServers.ts`, #proj-mobile:#611).
 * Closed label sets only:
 * - `outcome`: `issued` | `degraded_empty`
 * - `reason`: `cloudflare` | `unconfigured` | `config_invalid` | `upstream_http_error` | `upstream_empty` | `fetch_error`
 */
export const codexRealtimeIceServersTotal = new Counter({
  name: "slock_codex_realtime_ice_servers_total",
  help: "Codex Realtime voice ICE/TURN server issuance attempts by outcome and closed reason",
  labelNames: ["outcome", "reason"] as const,
  registers: [register],
});
