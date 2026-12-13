/**
 * Wire format for server-issued dictation stream route labels (`streamUrlSource`).
 * Kept in a zero-dependency leaf module so cold-boot trace code can import it
 * without pulling `voiceDictation.ts` (or its `lazySchema` registration and
 * lazy-chunk helpers) into `app-shell` (#raft-feature-flag:#34).
 */
export const VOICE_STREAM_URL_SOURCE_RE = /^[a-z0-9_]{1,32}$/;

/** Fallback recorded in client traces when `streamUrlSource` is missing or fails format validation. */
export const UNKNOWN_VOICE_STREAM_URL_SOURCE = "unknown";

/** True when `raw` is a valid server-issued `streamUrlSource` route label (`^[a-z0-9_]{1,32}$`). */
export function isValidVoiceStreamUrlSource(raw: unknown): raw is string {
  return typeof raw === "string" && VOICE_STREAM_URL_SOURCE_RE.test(raw);
}

/** Return `raw` verbatim when it matches `^[a-z0-9_]{1,32}$`, otherwise `"unknown"`. */
export function normalizeVoiceStreamUrlSource(raw: unknown): string {
  return isValidVoiceStreamUrlSource(raw) ? raw : UNKNOWN_VOICE_STREAM_URL_SOURCE;
}
