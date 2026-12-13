// The App Admin review digest (#proj-apps:#111, behind app_admin_review_digest_v0).
// App Admin (botiverse/slock-internal-app-admin) sends no email: reviewers
// learned of waiting items only by opening it. While its review queues have
// items, each person who may decide them (a human owner or admin of
// Botiverse, as marketplace_review_require_decider: platformOwnersAndAdmins)
// gets one email saying how many wait in each queue and how long the oldest
// has waited, with one link to App Admin. Counts and times only: what an App
// wrote is unreviewed and never goes into it.
//
// The queues, as the decision functions App Admin calls define "waiting",
// each item with its key (what "new" compares):
//
//   publish          oauth_clients publish_status publish_requested, in_review
//                    or unpublish_requested, user-managed (not built-in, not
//                    platform-managed: RVW03 otherwise); key the App and its
//                    publish_requested_at (a new request of the same App is a
//                    new item); age from publish_requested_at, or the row's
//                    updated_at when unset (the age only)
//   permission       a user-managed App whose outbound_pending_revision_id
//                    names a pending_review revision; key the revision
//   action_endpoint  oauth_app_link_previews with a non-empty
//                    pending_action_endpoint; key the App and its requested_at
//   release_note     app_release_notes in pending_review, counted only once
//                    App Admin can decide them (its entry
//                    app_admin_decide_release_note_review exists); key the note
//   prompt_text      the text revision (name, description, When to use) an
//                    App's text_pending_revision_id names, pending_review; key
//                    the revision; age from its created_at
//   prompt_text_confirmation
//                    a Server whose agents still read an older text than the
//                    App's current one: an active install of an enabled
//                    third-party App, or an enabled server_local App on its
//                    own Server, whose confirmed revision is not the current
//                    one; key the Server, the App and the current revision;
//                    age from the current revision's created_at. Each Server's
//                    own admins confirm these, not the digest's readers: the
//                    queue is told alongside the others but never makes a
//                    digest due by itself, and isn't in the subject's total
//                    (APP_ADMIN_INFORMATIONAL_REVIEW_QUEUES).
//
// The last two are the predicates of Raft's pending review summary for App
// Admin (public.app_admin_review_summary, migration app_admin_review_summary,
// #proj-apps:#147); change them together.
//
// When: the hourly maintenance cycle (one replica per cycle) runs one check.
// A digest goes when something its readers decide waits (not only
// APP_ADMIN_INFORMATIONAL_REVIEW_QUEUES), and either something arrived since the
// last digest (an item key it didn't have, a queue that was empty then), or
// that digest is 24 hours old: a stuck queue mails once a day, not every
// hour. Never within DIGEST_MIN_INTERVAL_MS of the previous one.
//
// Across replicas: each digest is a marker durable task row (RFC 073, kind
// app_admin.review_digest, a no-op that finishes at once) whose payload holds
// the counts and the item keys (short hashes, at most ITEM_KEYS_PER_QUEUE per
// queue). The check takes a transaction-scoped advisory lock (try, never
// wait: a check that loses skips), reads the newest marker and writes the new
// one in the same transaction. The marker counts whatever became of the
// emails, so a failed send never makes the next check queue another digest.
// No migration.
//
// Delivery: one durable task per recipient (kind
// app_admin.review_digest_email), written in the same transaction, with the
// address, language and content fixed in its payload, and the provider
// idempotency key app-admin-review-digest:<marker id>:<user id>. Each runs
// inline after the commit and on its own: a refusal of the message itself
// (a bad address: EMAIL_SEND_PERMANENT_CODES) is logged, counted and
// skipped; anything else retries that recipient alone (backoff, recovered on
// any replica: appAdminReviewDigestRegistry), and the provider drops a
// duplicate of what already went. Before sending, the flag and the person's
// role are read again: off, or no longer a decider, finishes without sending.
import { createHash } from "node:crypto";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, min, ne, sql } from "drizzle-orm";
import { APP_ADMIN_REVIEW_DIGEST_FEATURE_FLAG_KEY, currentDate, type Tracer } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { appReleaseNotes, durableTasks, oauthAppLinkPreviews, oauthAppPermissionRevisions, oauthAppTextRevisions, oauthClients } from "../db/schema";
import { appAdminReviewDigestChecksTotal, appAdminReviewDigestEmailsTotal } from "../metrics";
import { isPlatformOwnerOrAdmin, PLATFORM_SERVER_ID, platformOwnersAndAdmins } from "../platform/actors";
import { addTraceEvent, errorClassOf } from "../tracing/semanticTrace";
import {
  createDurableTask,
  DurableTaskPermanentError,
  DurableTaskRegistry,
  durableTaskKind,
  exportDurableTaskNeedsAttentionAtZero,
  runDurableTask,
  type DurableTaskClaim,
  type DurableTaskDefinition,
  type DurableTaskOutcome,
} from "./durableTasks";
import {
  APP_ADMIN_INFORMATIONAL_REVIEW_QUEUES,
  APP_ADMIN_REVIEW_QUEUES,
  EMAIL_SEND_PERMANENT_CODES,
  EmailSendError,
  sendAppAdminReviewDigestEmail,
  type AppAdminReviewQueue,
} from "./emailService";
import { evaluateFeatureFlag } from "./featureFlagService";
import { oauthClientIsUserManagedPredicate } from "./oauthClientManagementPolicy";

export const APP_ADMIN_REVIEW_DIGEST_TASK_KIND = durableTaskKind("app_admin.review_digest");
// A marker stuck in needs_attention makes every hourly check send again, so it
// has an alert; export 0 so that alert can tell "none" from "not exported".
exportDurableTaskNeedsAttentionAtZero(APP_ADMIN_REVIEW_DIGEST_TASK_KIND);
export const APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND = durableTaskKind("app_admin.review_digest_email");
/**
 * No digest within this long of the previous one. The maintenance cycle runs
 * the check about hourly (Redis claim, 55 minutes plus up to one 5-minute
 * check interval) and the advisory lock plus the marker already make it at
 * most one per cycle; this floor only guards a cycle that runs early.
 */
export const DIGEST_MIN_INTERVAL_MS = 45 * 60_000;
/** With nothing new, the same waiting items are mailed again after this long. */
export const DIGEST_REPEAT_AFTER_MS = 24 * 60 * 60 * 1000;
/** Markers older than this are not looked for (the repeat rule sends anyway); keeps the read on the finished_at index. */
const MARKER_LOOKBACK_MS = 25 * 60 * 60 * 1000;
/** Item keys kept per queue in a marker; past it the queue compares by count. */
export const ITEM_KEYS_PER_QUEUE = 500;
/** Advisory lock class ("AARD"), object 0: one check at a time across replicas. */
export const APP_ADMIN_REVIEW_DIGEST_LOCK_CLASS = 0x41415244;
/** App Admin's release note entry (PR #16935): until it exists, notes can't be decided there and aren't counted. */
const RELEASE_NOTE_DECIDE_ENTRY = "public.app_admin_decide_release_note_review(uuid,text,text,text,uuid)";

/** One queue with something waiting: its count, the oldest item's time (null: unknown) and its item keys. */
export type AppAdminReviewQueueSnapshot = {
  queue: AppAdminReviewQueue;
  count: number;
  oldestAt: Date | null;
  /** Short hashes of the item keys, sorted, at most ITEM_KEYS_PER_QUEUE. */
  keys: string[];
  /** More items than keys kept. */
  truncated: boolean;
};

type MarkerPayload = {
  countedAt: string;
  queues: Array<{ queue: AppAdminReviewQueue; count: number; oldestAt: string | null; keys: string[]; truncated: boolean }>;
};

type EmailPayload = {
  /** The marker's task id: one digest. */
  digestId: number;
  recipient: { userId: string; email: string; locale: string | null };
  countedAt: string;
  queues: Array<{ queue: AppAdminReviewQueue; count: number; oldestAt: string | null }>;
};

const PAYLOAD_VERSION = 1;

function invalidPayload(): DurableTaskPermanentError {
  return new DurableTaskPermanentError("APP_ADMIN_REVIEW_DIGEST_PAYLOAD_INVALID");
}

const isIsoDate = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
const isQueue = (value: unknown): value is AppAdminReviewQueue => APP_ADMIN_REVIEW_QUEUES.includes(value as AppAdminReviewQueue);
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;

function decodeMarker(payload: unknown, payloadVersion: number): MarkerPayload {
  if (payloadVersion !== PAYLOAD_VERSION || typeof payload !== "object" || payload === null) throw invalidPayload();
  const { countedAt, queues } = payload as Record<string, unknown>;
  if (!isIsoDate(countedAt) || !Array.isArray(queues)) throw invalidPayload();
  for (const entry of queues as unknown[]) {
    const item = (entry ?? {}) as Record<string, unknown>;
    if (
      !isQueue(item.queue) || !isCount(item.count) || !(item.oldestAt === null || isIsoDate(item.oldestAt))
      || !Array.isArray(item.keys) || !item.keys.every((key) => typeof key === "string") || typeof item.truncated !== "boolean"
    ) throw invalidPayload();
  }
  return { countedAt, queues: queues as MarkerPayload["queues"] };
}

function decodeEmail(payload: unknown, payloadVersion: number): EmailPayload {
  if (payloadVersion !== PAYLOAD_VERSION || typeof payload !== "object" || payload === null) throw invalidPayload();
  const { digestId, recipient, countedAt, queues } = payload as Record<string, unknown>;
  const person = (recipient ?? {}) as Record<string, unknown>;
  if (
    !Number.isInteger(digestId) || typeof person.userId !== "string" || typeof person.email !== "string"
    || !(person.locale === null || typeof person.locale === "string") || !isIsoDate(countedAt) || !Array.isArray(queues)
  ) throw invalidPayload();
  for (const entry of queues as unknown[]) {
    const item = (entry ?? {}) as Record<string, unknown>;
    if (!isQueue(item.queue) || !isCount(item.count) || !(item.oldestAt === null || isIsoDate(item.oldestAt))) throw invalidPayload();
  }
  return payload as EmailPayload;
}

/** An item key's short hash: enough to tell items apart, and no App's ids or times kept in the marker. */
function itemHash(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/**
 * `itemKeys`: up to ITEM_KEYS_PER_QUEUE + 1 keys, so cut off is read from the
 * keys themselves (not from `total`, a separate query a concurrent write can
 * move apart from them).
 */
function snapshotOf(queue: AppAdminReviewQueue, total: number, oldestAt: Date | string | null, itemKeys: string[]): AppAdminReviewQueueSnapshot {
  const keys = [...new Set(itemKeys.slice(0, ITEM_KEYS_PER_QUEUE).map(itemHash))].sort();
  return { queue, count: total, oldestAt: oldestAt === null ? null : new Date(oldestAt), keys, truncated: itemKeys.length > ITEM_KEYS_PER_QUEUE };
}

const isoOrEmpty = (value: Date | null) => value ? value.toISOString() : "";

/** Whether App Admin can decide release notes yet (its entry exists). */
async function releaseNotesDecidable(executor: DatabaseExecutor): Promise<boolean> {
  const { rows } = await executor.execute<{ decidable: boolean }>(
    sql`SELECT to_regprocedure(${RELEASE_NOTE_DECIDE_ENTRY}) IS NOT NULL AS decidable`,
  );
  return rows[0]?.decidable === true;
}

// Each queue's "waiting", in one place: countAppAdminReviewQueues (the
// digest) reads its counts and its item keys with the same predicate.
/** publish: over oauth_clients. */
function publishQueueWhere() {
  return and(
    inArray(oauthClients.publishStatus, ["publish_requested", "in_review", "unpublish_requested"]),
    oauthClientIsUserManagedPredicate(),
  );
}
/** permission: over oauth_clients inner-joined to the revision outbound_pending_revision_id names. */
function permissionQueueWhere() {
  return and(eq(oauthAppPermissionRevisions.state, "pending_review"), oauthClientIsUserManagedPredicate());
}
/** action_endpoint: over oauth_app_link_previews. */
function actionEndpointQueueWhere() {
  return and(isNotNull(oauthAppLinkPreviews.pendingActionEndpoint), ne(oauthAppLinkPreviews.pendingActionEndpoint, ""));
}
/** release_note: over app_release_notes, once App Admin can decide them (releaseNotesDecidable). */
function releaseNoteQueueWhere() {
  return eq(appReleaseNotes.state, "pending_review");
}
/** prompt_text: over oauth_clients inner-joined to the revision text_pending_revision_id names. */
function promptTextQueueWhere() {
  return eq(oauthAppTextRevisions.state, "pending_review");
}
/**
 * prompt_text_confirmation: each (Server, App) whose confirmed text is not the
 * App's current one, with the current revision's id and time. Both sources
 * join the current revision, so an App with no current text has nothing to
 * confirm.
 */
const promptTextConfirmationRows = sql`
  SELECT i.server_id, c.id AS client_id, t.id AS revision_id, t.created_at
    FROM oauth_client_installs i
    JOIN oauth_clients c ON c.id = i.client_id
    JOIN oauth_app_text_revisions t ON t.id = c.text_current_revision_id
    WHERE c.app_type = 'third_party_global' AND c.enabled AND i.status = 'active'
      AND i.confirmed_text_revision_id IS DISTINCT FROM c.text_current_revision_id
  UNION ALL
  SELECT c.server_id, c.id, t.id, t.created_at
    FROM oauth_clients c
    JOIN oauth_app_text_revisions t ON t.id = c.text_current_revision_id
    WHERE c.app_type = 'server_local' AND c.enabled
      AND c.local_confirmed_text_revision_id IS DISTINCT FROM c.text_current_revision_id`;

/** What waits in each of App Admin's review queues now, in APP_ADMIN_REVIEW_QUEUES order; empty queues left out. */
export async function countAppAdminReviewQueues(executor: DatabaseExecutor = getDb()): Promise<AppAdminReviewQueueSnapshot[]> {
  const limit = ITEM_KEYS_PER_QUEUE + 1;
  const snapshots: AppAdminReviewQueueSnapshot[] = [];

  const publishWhere = publishQueueWhere();
  const [publish] = await executor.select({
    count: count(),
    // The age only: a request with no time (older rows) shows the row's last change.
    oldestAt: sql`min(coalesce(${oauthClients.publishRequestedAt}, ${oauthClients.updatedAt}))`.mapWith(oauthClients.updatedAt),
  }).from(oauthClients).where(publishWhere);
  if (publish && publish.count > 0) {
    const items = await executor.select({ id: oauthClients.id, requestedAt: oauthClients.publishRequestedAt })
      .from(oauthClients).where(publishWhere).orderBy(asc(oauthClients.id)).limit(limit);
    snapshots.push(snapshotOf("publish", publish.count, publish.oldestAt, items.map((item) => `publish:${item.id}:${isoOrEmpty(item.requestedAt)}`)));
  }

  const permissionWhere = permissionQueueWhere();
  const [permission] = await executor.select({ count: count(), oldestAt: min(oauthAppPermissionRevisions.createdAt) })
    .from(oauthClients)
    .innerJoin(oauthAppPermissionRevisions, eq(oauthAppPermissionRevisions.id, oauthClients.outboundPendingRevisionId))
    .where(permissionWhere);
  if (permission && permission.count > 0) {
    const items = await executor.select({ id: oauthAppPermissionRevisions.id })
      .from(oauthClients)
      .innerJoin(oauthAppPermissionRevisions, eq(oauthAppPermissionRevisions.id, oauthClients.outboundPendingRevisionId))
      .where(permissionWhere).orderBy(asc(oauthAppPermissionRevisions.id)).limit(limit);
    snapshots.push(snapshotOf("permission", permission.count, permission.oldestAt, items.map((item) => `permission:${item.id}`)));
  }

  const endpointWhere = actionEndpointQueueWhere();
  const [actionEndpoint] = await executor.select({ count: count(), oldestAt: min(oauthAppLinkPreviews.pendingActionEndpointRequestedAt) })
    .from(oauthAppLinkPreviews).where(endpointWhere);
  if (actionEndpoint && actionEndpoint.count > 0) {
    const items = await executor.select({ clientId: oauthAppLinkPreviews.clientId, requestedAt: oauthAppLinkPreviews.pendingActionEndpointRequestedAt })
      .from(oauthAppLinkPreviews).where(endpointWhere).orderBy(asc(oauthAppLinkPreviews.clientId)).limit(limit);
    snapshots.push(snapshotOf("action_endpoint", actionEndpoint.count, actionEndpoint.oldestAt, items.map((item) => `action_endpoint:${item.clientId}:${isoOrEmpty(item.requestedAt)}`)));
  }

  if (await releaseNotesDecidable(executor)) {
    const noteWhere = releaseNoteQueueWhere();
    const [releaseNote] = await executor.select({ count: count(), oldestAt: min(appReleaseNotes.createdAt) })
      .from(appReleaseNotes).where(noteWhere);
    if (releaseNote && releaseNote.count > 0) {
      const items = await executor.select({ id: appReleaseNotes.id })
        .from(appReleaseNotes).where(noteWhere).orderBy(asc(appReleaseNotes.id)).limit(limit);
      snapshots.push(snapshotOf("release_note", releaseNote.count, releaseNote.oldestAt, items.map((item) => `release_note:${item.id}`)));
    }
  }

  const promptTextWhere = promptTextQueueWhere();
  const [promptText] = await executor.select({ count: count(), oldestAt: min(oauthAppTextRevisions.createdAt) })
    .from(oauthClients)
    .innerJoin(oauthAppTextRevisions, eq(oauthAppTextRevisions.id, oauthClients.textPendingRevisionId))
    .where(promptTextWhere);
  if (promptText && promptText.count > 0) {
    const items = await executor.select({ id: oauthAppTextRevisions.id })
      .from(oauthClients)
      .innerJoin(oauthAppTextRevisions, eq(oauthAppTextRevisions.id, oauthClients.textPendingRevisionId))
      .where(promptTextWhere).orderBy(asc(oauthAppTextRevisions.id)).limit(limit);
    snapshots.push(snapshotOf("prompt_text", promptText.count, promptText.oldestAt, items.map((item) => `prompt_text:${item.id}`)));
  }

  const { rows: [confirmation] } = await executor.execute<{ total: number | string; oldest_at: Date | string | null }>(
    sql`SELECT count(*) AS total, min(created_at) AS oldest_at FROM (${promptTextConfirmationRows}) waiting`,
  );
  const confirmationTotal = Number(confirmation?.total ?? 0);
  if (confirmationTotal > 0) {
    const { rows: items } = await executor.execute<{ server_id: string; client_id: string; revision_id: string }>(
      sql`SELECT server_id, client_id, revision_id FROM (${promptTextConfirmationRows}) waiting
            ORDER BY server_id, client_id LIMIT ${limit}`,
    );
    snapshots.push(snapshotOf(
      "prompt_text_confirmation",
      confirmationTotal,
      confirmation?.oldest_at ?? null,
      items.map((item) => `prompt_text_confirmation:${item.server_id}:${item.client_id}:${item.revision_id}`),
    ));
  }
  return snapshots;
}

/**
 * Whether these waiting items warrant a digest, given the last digest (null:
 * none in the last 25 hours). Something waits, and something arrived since
 * (an item key the last digest didn't have, or a queue that was empty then;
 * a queue whose keys were cut off, then or now, compares by count), or that
 * digest is DIGEST_REPEAT_AFTER_MS old.
 */
export function appAdminReviewDigestDue(
  waiting: readonly AppAdminReviewQueueSnapshot[],
  last: { at: Date; queues: ReadonlyArray<Pick<AppAdminReviewQueueSnapshot, "queue" | "count" | "keys" | "truncated">> } | null,
  now: Date,
): "due" | "nothing_waiting" | "nothing_new" {
  // An informational queue is told when a digest goes, but never sends one.
  const decidable = waiting.filter((queue) => !APP_ADMIN_INFORMATIONAL_REVIEW_QUEUES.includes(queue.queue));
  if (decidable.length === 0) return "nothing_waiting";
  if (!last || now.getTime() - last.at.getTime() >= DIGEST_REPEAT_AFTER_MS) return "due";
  const somethingNew = decidable.some((queue) => {
    const before = last.queues.find((entry) => entry.queue === queue.queue);
    if (!before) return true;
    if (before.truncated || queue.truncated) return queue.count > before.count;
    const seen = new Set(before.keys);
    return queue.keys.some((key) => !seen.has(key));
  });
  return somethingNew ? "due" : "nothing_new";
}

/** A person's address an email can go to (a deleted account's is `deleted+<id>@invalid`). */
function deliverable(email: string): boolean {
  return email.includes("@") && !email.endsWith("@invalid");
}

async function digestEnabled(): Promise<boolean> {
  return (await evaluateFeatureFlag({ key: APP_ADMIN_REVIEW_DIGEST_FEATURE_FLAG_KEY, serverId: PLATFORM_SERVER_ID })).enabled;
}

/** The marker: its row is the record of the digest; there is nothing to do. */
const markerDefinition: DurableTaskDefinition<MarkerPayload> = {
  kind: APP_ADMIN_REVIEW_DIGEST_TASK_KIND,
  payloadVersion: PAYLOAD_VERSION,
  leaseMs: 60_000,
  maxAttempts: 5,
  decode: decodeMarker,
  async handle() {},
};

const emailDefinition: DurableTaskDefinition<EmailPayload> = {
  kind: APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND,
  payloadVersion: PAYLOAD_VERSION,
  leaseMs: 2 * 60_000,
  maxAttempts: 5,
  decode: decodeEmail,
  async handle(payload, context) {
    const outcome = await deliverDigestEmail(payload);
    appAdminReviewDigestEmailsTotal.inc({ outcome });
    addTraceEvent("app_admin.review_digest.email", { outcome, attempt: context.attempt });
  },
};

/** One recipient's email. Throws only for a failure worth retrying (that recipient alone). */
async function deliverDigestEmail(payload: EmailPayload): Promise<"sent" | "rejected" | "skipped_flag_off" | "skipped_not_decider"> {
  if (!(await digestEnabled())) return "skipped_flag_off";
  if (!(await isPlatformOwnerOrAdmin(payload.recipient.userId))) return "skipped_not_decider";
  try {
    await sendAppAdminReviewDigestEmail(payload.recipient.email, {
      queues: payload.queues.map((queue) => ({ queue: queue.queue, count: queue.count, oldestAt: queue.oldestAt === null ? null : new Date(queue.oldestAt) })),
      countedAt: new Date(payload.countedAt),
      locale: payload.recipient.locale,
    }, `app-admin-review-digest:${payload.digestId}:${payload.recipient.userId}`);
    return "sent";
  } catch (error) {
    if (error instanceof EmailSendError && error.providerCode !== null && EMAIL_SEND_PERMANENT_CODES.has(error.providerCode)) {
      // The message itself was refused (a bad address): resending fails again.
      console.error(`[AppAdminReviewDigest] digest ${payload.digestId}: the provider refused the email to user ${payload.recipient.userId} (${error.providerCode}); skipped`);
      return "rejected";
    }
    console.error(`[AppAdminReviewDigest] digest ${payload.digestId}: email to user ${payload.recipient.userId} failed (${errorClassOf(error)}); retried`);
    throw error;
  }
}

/** Recovered on every replica (server.ts), whatever the legacy durable-task switch says. */
export const appAdminReviewDigestRegistry = new DurableTaskRegistry().register(markerDefinition).register(emailDefinition);

export type AppAdminReviewDigestCheckOutcome =
  | "queued"
  | "disabled"
  | "locked"
  | "recent"
  | "nothing_waiting"
  | "nothing_new"
  | "no_recipients";

/**
 * One check, from the hourly maintenance cycle: queue a digest if one is due
 * (see the top of this file) and send its emails at once. `emails`: each
 * recipient's task outcome when a digest was queued (`retry`: recovery sends
 * it later).
 */
export async function checkAppAdminReviewDigest(options: { clock?: () => Date; tracer?: Tracer } = {}): Promise<{
  outcome: AppAdminReviewDigestCheckOutcome;
  emails?: DurableTaskOutcome[];
}> {
  const clock = options.clock ?? currentDate;
  const decided = await decide(clock());
  appAdminReviewDigestChecksTotal.inc({ outcome: decided.outcome });
  addTraceEvent("app_admin.review_digest.checked", { outcome: decided.outcome, recipients: decided.emails?.length ?? 0 });
  if (!decided.marker || !decided.emails) return { outcome: decided.outcome };
  await runDurableTask(decided.marker, appAdminReviewDigestRegistry, { tracer: options.tracer, clock });
  const emails: DurableTaskOutcome[] = [];
  for (const claim of decided.emails) emails.push(await runDurableTask(claim, appAdminReviewDigestRegistry, { tracer: options.tracer, clock }));
  console.info(`[AppAdminReviewDigest] digest ${decided.marker.task.id}: ${emails.length} recipients, ${emails.filter((run) => run === "succeeded").length} done now`);
  return { outcome: decided.outcome, emails };
}

/** The newest marker in the last MARKER_LOOKBACK_MS, any state: open (partial open index) or succeeded (partial finished_at index). */
async function newestMarker(executor: DatabaseExecutor, now: Date) {
  const columns = { createdAt: durableTasks.createdAt, payload: durableTasks.payload, payloadVersion: durableTasks.payloadVersion };
  const kind = eq(durableTasks.kind, APP_ADMIN_REVIEW_DIGEST_TASK_KIND);
  const [open] = await executor.select(columns).from(durableTasks)
    .where(and(eq(durableTasks.state, "open"), kind))
    .orderBy(desc(durableTasks.createdAt)).limit(1);
  const [finished] = await executor.select(columns).from(durableTasks)
    .where(and(eq(durableTasks.state, "succeeded"), gt(durableTasks.finishedAt, new Date(now.getTime() - MARKER_LOOKBACK_MS)), kind))
    .orderBy(desc(durableTasks.createdAt)).limit(1);
  // A marker only ends in needs_attention when the database fails its no-op finish five times; not looked for.
  const candidates = [open, finished].filter((row): row is NonNullable<typeof row> => row !== undefined);
  return candidates.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
}

async function decide(now: Date): Promise<{ outcome: AppAdminReviewDigestCheckOutcome; marker?: DurableTaskClaim; emails?: DurableTaskClaim[] }> {
  if (!(await digestEnabled())) return { outcome: "disabled" };
  return getDb().transaction(async (tx) => {
    const { rows } = await tx.execute<{ acquired: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(${APP_ADMIN_REVIEW_DIGEST_LOCK_CLASS}, 0) AS acquired`,
    );
    if (!rows[0]?.acquired) return { outcome: "locked" as const };
    const marker = await newestMarker(tx, now);
    if (marker && now.getTime() - marker.createdAt.getTime() < DIGEST_MIN_INTERVAL_MS) return { outcome: "recent" as const };
    const waiting = await countAppAdminReviewQueues(tx);
    let last: Parameters<typeof appAdminReviewDigestDue>[1] = null;
    if (marker) {
      try {
        last = { at: marker.createdAt, queues: decodeMarker(marker.payload, marker.payloadVersion).queues };
      } catch {
        // A payload this version can't read: everything counts as new, once.
        last = { at: marker.createdAt, queues: [] };
      }
    }
    const due = appAdminReviewDigestDue(waiting, last, now);
    if (due !== "due") return { outcome: due };
    // Who gets it, fixed now: a retry sends the same email to the same address under the same key.
    const recipients = (await platformOwnersAndAdmins({ executor: tx })).filter((person) => deliverable(person.email));
    if (recipients.length === 0) return { outcome: "no_recipients" as const };
    const markerClaim = await createDurableTask(tx, {
      definition: markerDefinition,
      payload: {
        countedAt: now.toISOString(),
        queues: waiting.map((queue) => ({
          queue: queue.queue,
          count: queue.count,
          oldestAt: queue.oldestAt?.toISOString() ?? null,
          keys: queue.keys,
          truncated: queue.truncated,
        })),
      },
      now,
    });
    const content = waiting.map((queue) => ({ queue: queue.queue, count: queue.count, oldestAt: queue.oldestAt?.toISOString() ?? null }));
    const emails: DurableTaskClaim[] = [];
    for (const person of recipients) {
      emails.push(await createDurableTask(tx, {
        definition: emailDefinition,
        payload: {
          digestId: markerClaim.task.id,
          recipient: { userId: person.id, email: person.email, locale: person.displayLanguage },
          countedAt: now.toISOString(),
          queues: content,
        },
        now,
      }));
    }
    return { outcome: "queued" as const, marker: markerClaim, emails };
  });
}
