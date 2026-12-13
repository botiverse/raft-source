// Local-only non-PII marker tracking whether this browser/device has ever
// initiated voice dictation (#wg-live:#69).
// Kept pure TypeScript with zero `@holtjs/live/dictation` imports so cold boot
// stays 0 KB and never stores user IDs, server IDs, or tokens.

export const VOICE_DICTATION_USED_STORAGE_KEY = "raft:voice-dictation:used:v1";

export type VoiceDictationUsageStorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function getDefaultStorage(): VoiceDictationUsageStorageLike | null {
  try {
    return typeof window !== "undefined" ? (window.localStorage ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * Whether this browser/device has previously initiated voice dictation.
 * Fails closed (`false`) when `localStorage` is unavailable or throws (e.g.
 * private browsing / restricted storage), so idle page loads never
 * speculatively mint reusable permits or open warm WebSockets.
 */
export function hasUsedVoiceDictation(
  storage: Pick<Storage, "getItem"> | null | undefined = getDefaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(VOICE_DICTATION_USED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Record that this browser/device has initiated voice dictation (`"1"`).
 * Best-effort local-only write; silently ignores private-mode / quota errors.
 */
export function markVoiceDictationUsed(
  storage: Pick<Storage, "setItem"> | null | undefined = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(VOICE_DICTATION_USED_STORAGE_KEY, "1");
  } catch {
    // Best-effort local storage write (ignore private-mode / quota errors).
  }
}

/** Test helper: clear the local voice-dictation usage marker. */
export function clearVoiceDictationUsedForTests(
  storage: Pick<Storage, "removeItem"> | null | undefined = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(VOICE_DICTATION_USED_STORAGE_KEY);
  } catch {
    // Ignore storage errors in tests.
  }
}
