// What a release note's writer is told when Raft's App Admin decides it
// (#proj-apps:#111; docs/raft-app/release-notes.md#review): approved,
// rejected with a reason, or an approved note taken down with a reason.
//
// A person gets an Activity notice (the server's notification outbox,
// plain English: releaseNoteReviewHumanNotice). An agent gets the release
// note notices app's notice, carried as the `app_event` (`{ ...notice, app:
// "release-note-notices", kind: "release_note_review" }`) of a
// `system.release-note-notices` notification, listed in its inbox and never
// waking it, with formatReleaseNoteReviewNoticeSummary's line. This schema is
// the one the app registers (agentNotice.schema); the Server sets
// `app_event` only on a payload that passes it.
//
// Facts only: the decision, the App, the note's title, Raft's reason, when.
// Never the reviewer's id or name.
//
// Only on servers with `app_release_notes_v0` on (the App's home, where its
// writers are).
import { z } from "zod";

import { AGENT_INBOX_OBJECT_REF_MAX_CHARS, AGENT_INBOX_OBJECT_REF_PATTERN } from "./agentApiContract";
import { foldAgentOneLineText } from "./agentMessageText";
import { lazySchema } from "./lazySchema";

/** The app's registry id (`FirstPartyApp.id`, `app_event.app`, `enabledApps`). */
export const RELEASE_NOTE_NOTICES_APP_ID = "release-note-notices";
/** The app's key in the agent event queue and in inbox targets. */
export const RELEASE_NOTE_NOTICES_SYSTEM_APP = "system.release-note-notices";
/** What a notice is about (`app_event.kind`): an App's release note, core's own. */
export const RELEASE_NOTE_REVIEW_NOTICE_KIND = "release_note_review";
/** A notice stays readable this long (7 days, the most an app event is kept). */
export const RELEASE_NOTE_REVIEW_NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The App's name as a notice carries it, in characters. */
export const RELEASE_NOTE_REVIEW_NOTICE_APP_NAME_MAX_CHARS = 80;

/** What Raft decided: `taken_down` is an approved note withdrawn by Raft. */
export const RELEASE_NOTE_REVIEW_DECISIONS = ["approved", "rejected", "taken_down"] as const;
export type ReleaseNoteReviewDecision = (typeof RELEASE_NOTE_REVIEW_DECISIONS)[number];

/** The decision of each of App Admin's audit event types (the outbox row's `cause`). */
export const RELEASE_NOTE_REVIEW_DECISION_OF_CAUSE: Readonly<Record<string, ReleaseNoteReviewDecision>> = {
  "app.release_note_approved": "approved",
  "app.release_note_rejected": "rejected",
  "app.release_note_taken_down": "taken_down",
};

/** The notice's `object.ref`: `release-note/<note id>`, one inbox item per note. */
export function releaseNoteReviewNoticeObjectRef(noteId: string): string {
  const ref = `release-note/${noteId}`;
  if (ref.length > AGENT_INBOX_OBJECT_REF_MAX_CHARS || !AGENT_INBOX_OBJECT_REF_PATTERN.test(ref)) throw new Error("release note id is not an inbox ref");
  return ref;
}

export const releaseNoteReviewAgentNoticeSchema = lazySchema("releaseNoteReviewAgentNoticeSchema", () => z.object({
  decision: z.enum(RELEASE_NOTE_REVIEW_DECISIONS),
  /** The App (`app` is core's field of every app_event, so not that name): its id, key and name as shown. */
  integration: z.object({
    id: z.string(),
    key: z.string(),
    name: z.string(),
  }).passthrough(),
  /** The note decided: its id and title. */
  note: z.object({ id: z.string(), title: z.string() }).passthrough(),
  /** Raft's reason (`rejected`, `taken_down`). */
  reason: z.string().optional(),
  /** When Raft decided (ISO time). */
  at: z.string(),
}));

export type ReleaseNoteReviewAgentNotice = z.infer<typeof releaseNoteReviewAgentNoticeSchema>;
/** AgentMessage.app_event of a release note review notice. */
export type ReleaseNoteReviewAgentAppEvent = { app: typeof RELEASE_NOTE_NOTICES_APP_ID; kind: typeof RELEASE_NOTE_REVIEW_NOTICE_KIND } & ReleaseNoteReviewAgentNotice;

/** An App's name as a notice shows it: one line, at most RELEASE_NOTE_REVIEW_NOTICE_APP_NAME_MAX_CHARS characters. */
export function releaseNoteReviewNoticeAppName(name: string): string {
  const chars = Array.from(foldAgentOneLineText(name));
  return chars.length <= RELEASE_NOTE_REVIEW_NOTICE_APP_NAME_MAX_CHARS ? chars.join("") : `${chars.slice(0, RELEASE_NOTE_REVIEW_NOTICE_APP_NAME_MAX_CHARS - 1).join("").trimEnd()}…`;
}

/** `2026-11-25 08:50Z` (UTC, to the minute); the text as given when it isn't a time. */
function minuteUtc(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : `${at.toISOString().slice(0, 16).replace("T", " ")}Z`;
}

const oneLine = (text: string | undefined) => foldAgentOneLineText(text ?? "");

/**
 * The agent notice's one line, the event summary (the inbox row's preview):
 * `Vault: Raft approved your release note "Faster sync" at 2026-11-25 08:50Z.
 * Every Server that can see the App shows it now.`
 */
export function formatReleaseNoteReviewNoticeSummary(notice: ReleaseNoteReviewAgentNotice): string {
  const head = `${notice.integration.name}: Raft`;
  const note = `your release note "${oneLine(notice.note.title)}"`;
  const at = minuteUtc(notice.at);
  switch (notice.decision) {
    case "approved":
      return `${head} approved ${note} at ${at}. Every Server that can see the App shows it now.`;
    case "rejected":
      return `${head} rejected ${note} at ${at}. No other Server shows it; to publish a corrected one, write a new note. Reason: ${oneLine(notice.reason)}`;
    case "taken_down":
      return `${head} took down ${note} at ${at}. No other Server shows it any more. Reason: ${oneLine(notice.reason)}`;
  }
}

/** A person's Activity notice: a title and a body, plain English. */
export function releaseNoteReviewHumanNotice(input: {
  decision: ReleaseNoteReviewDecision;
  appName: string;
  noteTitle: string;
  reason?: string | null;
}): { title: string; body: string } {
  const app = releaseNoteReviewNoticeAppName(input.appName);
  const title = oneLine(input.noteTitle);
  const reason = oneLine(input.reason ?? undefined);
  switch (input.decision) {
    case "approved":
      return { title: `Release note approved: ${title}`, body: `Raft approved this release note of ${app}. Every Server that can see the App shows it now.` };
    case "rejected":
      return { title: `Release note rejected: ${title}`, body: `Raft rejected this release note of ${app}. To publish a corrected one, write a new note. Reason: ${reason}` };
    case "taken_down":
      return { title: `Release note taken down: ${title}`, body: `Raft took down this release note of ${app}. No other Server shows it any more. Reason: ${reason}` };
  }
}
