// What a release note's writer is told after Raft's App Admin decides it
// (#proj-apps:#111, docs/raft-app/release-notes.md#review). App Admin decides
// through its definer entries (app_admin_decide_release_note_review,
// app_admin_take_down_release_note), which write a marketplace_review_outbox
// row of kind `release_note_decided` in the decision's transaction; the
// outbox's worker (marketplaceReviewOutbox.ts) calls this inside the row's
// savepoint.
//
// Retried, then dropped: everything here runs in a savepoint of its own (and
// each app's step in one more), so a notice that fails never commits in part.
// A failure fails the row the first two times (it goes again on a later poll,
// the App's later rows waiting behind it); on the third it is logged
// (release_note_review.notice_failed) and the row is marked delivered without
// the notice, so a broken notice can't hold the App's queue (app_bot_removed,
// ...) for long. What did get written commits with the row's delivery.
//
// - The decision is the row's `cause` (the audit event type); the App, the
//   note's title, the reason (reject_reason or withdraw_reason) and the
//   writer are read from the note now. Nothing is sent when the note is gone
//   (with its App), when it is no longer in the decision's state (an approval
//   delivered after the note was taken down or withdrawn), or while
//   `app_release_notes_v0` is off for the App's home Server.
// - A person (created_by_type human, not retired, still a member of the App's
//   home Server) gets one Activity notice (system_notice), opening the App on
//   that Server. Its event key names the note and the decision, so the row
//   going again adds nothing.
// - An agent: the first-party apps that hear of these decisions
//   (FirstPartyApp.releaseNoteReviews; the release note notices app queues an
//   inbox-only notice, never a wake), each in a savepoint of its own, with the
//   root database off limits (runExecutorOnly).
// - A system writer: nothing.
import { and, eq, isNull } from "drizzle-orm";
import {
  APP_RELEASE_NOTES_FEATURE_FLAG_KEY,
  asServerId,
  releaseNoteReviewHumanNotice,
  RELEASE_NOTE_REVIEW_DECISION_OF_CAUSE,
  type AppReleaseNoteState,
  type ReleaseNoteReviewDecision,
} from "@botiverse/raft-shared";
import { releaseNoteReviewApps } from "../apps/firstPartyApps";
import { runExecutorOnly } from "../db/ambientTransaction";
import type { DatabaseExecutor } from "../db/index";
import { appReleaseNotes, oauthClients, serverMembers, users } from "../db/schema";
import type { AppReleaseNoteReviewDecision, FirstPartyApp } from "../platform/apps";
import { appEnabledOn } from "../platform/flags";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { appNoticeOutbox } from "./firstPartyAppHost";
import { enqueueNotificationRows } from "./notifications/enqueue";
import type { NotificationNoticePayload } from "./notifications/envelope";

export type ReleaseNoteDecidedRow = {
  clientId: string;
  serverId: string;
  releaseNoteId: string | null;
  cause: string;
  createdAt: Date;
  /** The row's passes so far: each failed one (a delivered row is not read again). */
  attempts: number;
};

/** Passes a row's notice may fail before it is dropped: the third failure is logged and the row delivered. */
export const RELEASE_NOTE_NOTICE_MAX_ATTEMPTS = 3;

/** A first-party app's step failed: `step` names it in the log. */
class NoticeStepError extends Error {
  constructor(readonly step: string, readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "NoticeStepError";
  }
}

let releaseNoteReviewAppsOverride: readonly FirstPartyApp[] | null = null;
/** Test hook: the apps told of decisions, instead of the registry's, until the returned restore is called. */
export function __setReleaseNoteReviewAppsForTests(apps: readonly FirstPartyApp[]): () => void {
  const previous = releaseNoteReviewAppsOverride;
  releaseNoteReviewAppsOverride = apps;
  return () => { releaseNoteReviewAppsOverride = previous; };
}

/** The Activity notice's event key: one per note and decision. */
export function releaseNoteReviewEventKey(noteId: string, decision: AppReleaseNoteReviewDecision["decision"]): string {
  return `app_release_note_review:${noteId}:${decision}`;
}

/** The state a note is in while its decision still stands. */
const STATE_OF_DECISION: Record<ReleaseNoteReviewDecision, AppReleaseNoteState> = {
  approved: "approved",
  rejected: "rejected",
  taken_down: "withdrawn",
};

function logFailure(step: string, row: ReleaseNoteDecidedRow, err: unknown): void {
  console.error(`[ReleaseNoteReview] notice failed ${RELEASE_NOTE_NOTICE_MAX_ATTEMPTS} times; the outbox row is delivered without it`, {
    event: "release_note_review.notice_failed",
    step,
    clientId: row.clientId,
    releaseNoteId: row.releaseNoteId,
    cause: row.cause,
    attempts: row.attempts + 1,
    error: serializeErrorForLog(err),
  });
}

/**
 * Delivers one `release_note_decided` outbox row through `tx` (the row's
 * savepoint). A failure throws (the row goes again) on the row's first two
 * passes; on its third it is logged and the row delivered without the notice.
 */
export async function deliverReleaseNoteDecision(row: ReleaseNoteDecidedRow, tx: DatabaseExecutor): Promise<void> {
  try {
    await tx.transaction((savepoint) => tellWriter(row, savepoint));
  } catch (err) {
    if (row.attempts + 1 < RELEASE_NOTE_NOTICE_MAX_ATTEMPTS) throw err instanceof NoticeStepError ? err.original : err;
    logFailure(err instanceof NoticeStepError ? err.step : "core", row, err instanceof NoticeStepError ? err.original : err);
  }
}

async function tellWriter(row: ReleaseNoteDecidedRow, tx: DatabaseExecutor): Promise<void> {
  if (!row.releaseNoteId) throw new Error("MARKETPLACE_REVIEW_OUTBOX_RELEASE_NOTE_WITHOUT_NOTE");
  const decision = RELEASE_NOTE_REVIEW_DECISION_OF_CAUSE[row.cause];
  if (!decision) throw new Error(`MARKETPLACE_REVIEW_OUTBOX_RELEASE_NOTE_UNKNOWN_CAUSE:${row.cause}`);
  const [note] = await tx.select({
    id: appReleaseNotes.id,
    state: appReleaseNotes.state,
    title: appReleaseNotes.title,
    rejectReason: appReleaseNotes.rejectReason,
    withdrawReason: appReleaseNotes.withdrawReason,
    createdByType: appReleaseNotes.createdByType,
    createdById: appReleaseNotes.createdById,
    clientId: oauthClients.id,
    clientKey: oauthClients.clientId,
    appName: oauthClients.name,
  }).from(appReleaseNotes)
    .innerJoin(oauthClients, eq(oauthClients.id, appReleaseNotes.clientId))
    .where(eq(appReleaseNotes.id, row.releaseNoteId))
    .limit(1);
  // Deleted with its App: no one to tell.
  if (!note || !note.createdById) return;
  // A decision that no longer stands (approved, then taken down or withdrawn before this row went) tells nothing.
  if (note.state !== STATE_OF_DECISION[decision]) return;
  const serverId = asServerId(row.serverId);
  const [on] = await appEnabledOn([serverId], APP_RELEASE_NOTES_FEATURE_FLAG_KEY, { executor: tx });
  if (!on) return;
  const reason = decision === "rejected" ? note.rejectReason : decision === "taken_down" ? note.withdrawReason : null;

  if (note.createdByType === "human") {
    const [writer] = await tx.select({ id: users.id }).from(users)
      .innerJoin(serverMembers, and(eq(serverMembers.userId, users.id), eq(serverMembers.serverId, row.serverId)))
      .where(and(eq(users.id, note.createdById), isNull(users.retiredAt)))
      .limit(1);
    if (!writer) return;
    const copy = releaseNoteReviewHumanNotice({ decision, appName: note.appName, noteTitle: note.title, reason });
    const payload: NotificationNoticePayload = {
      title: copy.title,
      body: copy.body,
      kind: "mention",
      event: "system_notice",
      route: { type: "app", serverId: row.serverId, appId: note.clientId },
    };
    await enqueueNotificationRows([{
      receiverId: writer.id,
      serverId: row.serverId,
      kind: null,
      sourceChannelId: null,
      messageId: null,
      messageSeq: null,
      activityAt: row.createdAt,
      personalMention: true,
      // (receiver_id, event_key) is unique: the row going again inserts nothing.
      eventKey: releaseNoteReviewEventKey(note.id, decision),
      category: "system_notice",
      payload: payload as unknown as Record<string, unknown>,
    }], tx);
    return;
  }

  if (note.createdByType === "agent") {
    const told: AppReleaseNoteReviewDecision = {
      decision,
      agentId: note.createdById,
      serverId,
      integration: { id: note.clientId, key: note.clientKey, name: note.appName },
      note: { id: note.id, title: note.title },
      reason,
      at: row.createdAt,
    };
    for (const app of releaseNoteReviewAppsOverride ?? releaseNoteReviewApps()) {
      try {
        await tx.transaction((own) => runExecutorOnly(
          `first-party app ${app.id}'s release note notice`,
          () => app.releaseNoteReviews!.decided(told, { executor: own, noticeOutbox: appNoticeOutbox(app, undefined) }),
        ));
      } catch (err) {
        throw new NoticeStepError(app.id, err);
      }
    }
  }
}
