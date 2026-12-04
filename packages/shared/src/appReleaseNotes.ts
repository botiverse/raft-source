// App release notes (#proj-apps:#111, docs/raft-app/release-notes.md): a short
// note an App's developer writes per update, behind app_release_notes_v0. The
// limits here are the write paths' rules; the app_release_notes CHECKs are the
// database backstop of the same numbers.

/**
 * `internal`: a server_local App's note, read on the App's own Server only.
 * `pending_review`: an App installable elsewhere, waiting for App Admin.
 * `approved` / `rejected`: App Admin's decision. `withdrawn`: taken back by its
 * developers (or, later, by App Admin); read by nobody but its developers.
 */
export const APP_RELEASE_NOTE_STATES = ["internal", "pending_review", "approved", "rejected", "withdrawn"] as const;
export type AppReleaseNoteState = (typeof APP_RELEASE_NOTE_STATES)[number];

/** Characters (code points) in a title: one line. */
export const APP_RELEASE_NOTE_TITLE_MAX_CHARS = 40;
/** Characters (code points) in a body: plain text or light Markdown. */
export const APP_RELEASE_NOTE_BODY_MAX_CHARS = 2000;
/** Characters in a withdraw or reject reason: one line. */
export const APP_RELEASE_NOTE_REASON_MAX_CHARS = 500;
/** Notes one App may have waiting for review at once. */
export const APP_RELEASE_NOTE_PENDING_REVIEW_MAX = 5;
/** Notes one App may write in APP_RELEASE_NOTE_WRITE_WINDOW_SECONDS, whatever their state now. */
export const APP_RELEASE_NOTE_WRITES_PER_WINDOW = 10;
export const APP_RELEASE_NOTE_WRITE_WINDOW_SECONDS = 60 * 60;
/** The newest notes a reader's list returns. */
export const APP_RELEASE_NOTE_READER_LIST_LIMIT = 20;
/** The newest notes the developers' list returns. */
export const APP_RELEASE_NOTE_DEVELOPER_LIST_LIMIT = 100;

/** Refusal codes of the release-note routes (Server and CLI show the sentence; none is acted on in code). */
export const APP_RELEASE_NOTE_REFUSAL_CODES = {
  unavailable: "APP_RELEASE_NOTES_UNAVAILABLE",
  invalid: "APP_RELEASE_NOTE_INVALID",
  pendingLimit: "APP_RELEASE_NOTES_PENDING_LIMIT",
  rateLimited: "APP_RELEASE_NOTES_RATE_LIMITED",
  notFound: "APP_RELEASE_NOTE_NOT_FOUND",
} as const;

// Title, reason: one line, so every control character is refused. Body: tab and
// line feed stay (after CRLF / CR become LF); every other control is refused.
const ONE_LINE_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;
const BODY_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

function codePoints(value: string): number {
  return [...value].length;
}

export type AppReleaseNoteInputResult =
  | { ok: true; title: string; body: string }
  | { ok: false; field: "title" | "body"; error: string };

/**
 * The title and body as stored: the title trimmed, the body's line breaks made
 * `\n`, trailing spaces cut from each line and the whole trimmed. Refused (with
 * a sentence naming what to change) when missing, too long, or holding control
 * characters.
 */
export function normalizeAppReleaseNoteInput(input: { title: unknown; body: unknown }): AppReleaseNoteInputResult {
  if (typeof input.title !== "string" || !input.title.trim()) {
    return { ok: false, field: "title", error: "A release note needs a title of one line." };
  }
  const title = input.title.trim();
  if (ONE_LINE_CONTROLS.test(title)) {
    return { ok: false, field: "title", error: "A release note's title is one line, with no line breaks or control characters." };
  }
  if (codePoints(title) > APP_RELEASE_NOTE_TITLE_MAX_CHARS) {
    return { ok: false, field: "title", error: `A release note's title is at most ${APP_RELEASE_NOTE_TITLE_MAX_CHARS} characters; this one has ${codePoints(title)}.` };
  }
  if (typeof input.body !== "string" || !input.body.trim()) {
    return { ok: false, field: "body", error: "A release note needs a body: what changed in this update." };
  }
  const body = input.body.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
  if (BODY_CONTROLS.test(body)) {
    return { ok: false, field: "body", error: "A release note's body is plain text or light Markdown, with no control characters but tabs and line breaks." };
  }
  if (codePoints(body) > APP_RELEASE_NOTE_BODY_MAX_CHARS) {
    return { ok: false, field: "body", error: `A release note's body is at most ${APP_RELEASE_NOTE_BODY_MAX_CHARS} characters; this one has ${codePoints(body)}.` };
  }
  return { ok: true, title, body };
}

/** An optional one-line reason (withdraw): null when empty, else trimmed; refused when too long or holding controls. */
export function normalizeAppReleaseNoteReason(reason: unknown): { ok: true; reason: string | null } | { ok: false; error: string } {
  if (reason === undefined || reason === null) return { ok: true, reason: null };
  if (typeof reason !== "string") return { ok: false, error: "A withdraw reason is text of one line." };
  const trimmed = reason.trim();
  if (!trimmed) return { ok: true, reason: null };
  if (ONE_LINE_CONTROLS.test(trimmed)) return { ok: false, error: "A withdraw reason is one line, with no line breaks or control characters." };
  if (codePoints(trimmed) > APP_RELEASE_NOTE_REASON_MAX_CHARS) {
    return { ok: false, error: `A withdraw reason is at most ${APP_RELEASE_NOTE_REASON_MAX_CHARS} characters.` };
  }
  return { ok: true, reason: trimmed };
}

/** One note as a reader sees it: written by the App's developer, about the App. */
export type AppReleaseNoteView = {
  id: string;
  title: string;
  body: string;
  /** ISO 8601. */
  createdAt: string;
};

/** One note as the App's developers see it, with its state. */
export type AppReleaseNoteDeveloperView = AppReleaseNoteView & {
  state: AppReleaseNoteState;
  /** Who wrote it: a person or an agent (never their id). */
  createdByType: "human" | "agent" | "system";
  /** App Admin's reason, on a rejected note. */
  rejectReason: string | null;
  reviewedAt: string | null;
  withdrawnAt: string | null;
  withdrawReason: string | null;
};
