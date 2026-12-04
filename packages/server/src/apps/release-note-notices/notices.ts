// Release note review notices (#proj-apps:#111): an agent that wrote an
// App's release note is told what Raft's App Admin decided about it
// (approved; rejected, with the reason; an approved one taken down, with the
// reason), as a `system.release-note-notices` notification whose payload is
// `{ app_event: { ...notice, app: "release-note-notices", kind:
// "release_note_review" } }` (ReleaseNoteReviewAgentNotice, the schema
// register.ts registers) and whose summary is
// formatReleaseNoteReviewNoticeSummary's line.
//
// - Who: the note's writer, an ordinary agent of the App's home Server. Never
//   a personal assistant, an App's bot or a deleted agent (checked again by
//   the delivery guard below).
// - Where: one inbox item per agent and note, `release-note/<note id>`. A
//   later decision on the same note (approved, then taken down) takes the
//   unread notice back before its own is queued, so only the latest stands.
// - Never a wake: queued inbox-only (queueInboxOnly). Where the agent
//   couldn't list it (inbox items off for its server, or its CLI can't list
//   app items) nothing is queued: the notice is dropped, recorded as the
//   trace event `server.release-note-notices.notice_dropped` with the reason.
// - Switch: `app_release_notes_v0` on the agent's own server. Off: nothing
//   is queued, and the delivery guard stops what was queued before.
//
// No table of ours: what is unread is the agent event queue's own state.
// Every read and write goes through the executor core hands in.
import {
  APP_RELEASE_NOTES_FEATURE_FLAG_KEY,
  RELEASE_NOTE_NOTICES_APP_ID,
  RELEASE_NOTE_REVIEW_NOTICE_KIND,
  RELEASE_NOTE_REVIEW_NOTICE_TTL_MS,
  formatReleaseNoteReviewNoticeSummary,
  releaseNoteReviewAgentNoticeSchema,
  releaseNoteReviewNoticeAppName,
  releaseNoteReviewNoticeObjectRef,
  type ReleaseNoteReviewAgentNotice,
  type ServerId,
} from "@botiverse/raft-shared";
import { liveAgentKinds } from "../../platform/actors";
import type { AppNoticeEvent, AppReleaseNoteReviewContext, AppReleaseNoteReviewDecision } from "../../platform/apps";
import { appEnabledOn } from "../../platform/flags";
import { countAppOperation, recordAppEvent } from "../../platform/tracing";

/** The outbox `key` of every notice: one per agent and note (`objectRef`), whatever the decision. */
export const RELEASE_NOTE_NOTICE_KEY = "review";

/** The trace event of a notice nobody could see, so none was queued. */
export const RELEASE_NOTE_NOTICE_DROPPED_EVENT = `server.${RELEASE_NOTE_NOTICES_APP_ID}.notice_dropped`;

/** The notice of one decision: facts only, never who decided. */
export function releaseNoteReviewNoticeOf(decision: AppReleaseNoteReviewDecision): ReleaseNoteReviewAgentNotice {
  return {
    decision: decision.decision,
    integration: { id: decision.integration.id, key: decision.integration.key, name: releaseNoteReviewNoticeAppName(decision.integration.name) },
    note: { id: decision.note.id, title: decision.note.title },
    ...(decision.reason ? { reason: decision.reason } : {}),
    at: decision.at.toISOString(),
  };
}

/**
 * Core's releaseNoteReviews.decided: one decision, written through
 * `executor` (a savepoint of the outbox row's delivery). The note's unread
 * notice taken back, then the new one queued inbox-only; a drop recorded with why.
 */
export async function noticeReleaseNoteReview(
  decision: AppReleaseNoteReviewDecision,
  { executor, noticeOutbox }: AppReleaseNoteReviewContext,
): Promise<void> {
  const [on] = await appEnabledOn([decision.serverId], APP_RELEASE_NOTES_FEATURE_FLAG_KEY, { executor });
  if (!on) {
    countAppOperation(RELEASE_NOTE_NOTICES_APP_ID, "notice", "skipped_flag_off");
    return;
  }
  const agent = (await liveAgentKinds([decision.agentId], { executor })).get(decision.agentId);
  if (!agent || agent.kind !== "agent" || agent.serverId !== decision.serverId) {
    countAppOperation(RELEASE_NOTE_NOTICES_APP_ID, "notice", "skipped_agent");
    return;
  }
  const notice = releaseNoteReviewNoticeOf(decision);
  const objectRef = releaseNoteReviewNoticeObjectRef(decision.note.id);
  // Only the latest decision on the note stands: its unread notice goes first.
  await noticeOutbox.withdrawUnread(executor, { agentId: decision.agentId, objectRef, key: RELEASE_NOTE_NOTICE_KEY, now: decision.at });
  const [answer] = await noticeOutbox.queueInboxOnly(executor, [{
    serverId: decision.serverId,
    agentId: decision.agentId,
    summary: formatReleaseNoteReviewNoticeSummary(notice),
    kind: RELEASE_NOTE_REVIEW_NOTICE_KIND,
    event: notice,
    ttlMs: RELEASE_NOTE_REVIEW_NOTICE_TTL_MS,
    now: decision.at,
    objectRef,
    key: RELEASE_NOTE_NOTICE_KEY,
  }]);
  if (answer?.dropped) {
    recordAppEvent(RELEASE_NOTE_NOTICE_DROPPED_EVENT, { reason: answer.dropped, decision: decision.decision });
    countAppOperation(RELEASE_NOTE_NOTICES_APP_ID, "notice", `dropped_${answer.dropped}`);
  } else {
    countAppOperation(RELEASE_NOTE_NOTICES_APP_ID, "notice", "queued");
  }
}

/**
 * The delivery guard (agentNotice.deliverable), run by core before every
 * hand-over, listing or re-read of a notice: only while release notes are on
 * for the agent's own server, the agent is still an ordinary agent of it,
 * and the payload is a notice. One flag answer per server.
 */
export async function releaseNoteNoticeDeliveryVerdicts(events: readonly AppNoticeEvent[]): Promise<Map<string, boolean>> {
  const agents = await liveAgentKinds(events.map((event) => event.agentId));
  const servers = [...new Set([...agents.values()].map((agent) => agent.serverId))];
  const answers = await appEnabledOn(servers, APP_RELEASE_NOTES_FEATURE_FLAG_KEY);
  const on = new Set<ServerId>(servers.filter((_, index) => answers[index]));
  const verdicts = new Map<string, boolean>();
  for (const event of events) {
    const agent = agents.get(event.agentId);
    const parsed = releaseNoteReviewAgentNoticeSchema.safeParse(event.payload.app_event);
    verdicts.set(event.id, Boolean(agent && agent.kind === "agent" && agent.serverId === event.serverId && on.has(agent.serverId) && parsed.success));
  }
  return verdicts;
}
