/**
 * Per-user localStorage seen-state for the first-time voice dictation
 * personal-dictionary auto-learning notice (#wg-live:#53).
 *
 * Kept strictly per-`userId` on this device and marked seen ONLY when the
 * notice was genuinely rendered and the user explicitly clicked `×` or
 * `Open settings` (never when suppressed by a higher-priority notice).
 */
import type { DictionaryLearningStorageLike } from "./voiceDictationDictionaryLearning";

export const VOICE_DICTATION_AUTO_LEARN_NOTICE_SEEN_KEY_PREFIX =
  "raft.voiceDictation.autoLearnNoticeSeen.v1:";

const seenNoticeMemoryFallback = new Set<string>();

function resolveDefaultStorage(): DictionaryLearningStorageLike | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function buildVoiceDictationAutoLearnNoticeSeenKey(userId: string): string {
  return `${VOICE_DICTATION_AUTO_LEARN_NOTICE_SEEN_KEY_PREFIX}${encodeURIComponent(userId)}`;
}

/** Whether `userId` has explicitly dismissed or opened Settings from the first-time auto-learn notice on this device. */
export function hasSeenVoiceDictationAutoLearnNotice(input: {
  userId: string;
  storage?: DictionaryLearningStorageLike | null;
}): boolean {
  if (!input.userId) return true;
  const key = buildVoiceDictationAutoLearnNoticeSeenKey(input.userId);
  const storage = input.storage !== undefined ? input.storage : resolveDefaultStorage();
  if (!storage) return seenNoticeMemoryFallback.has(key);
  try {
    if (storage.getItem(key) === "1") return true;
  } catch {
    // Fall back to in-memory tracking when localStorage throws.
  }
  return seenNoticeMemoryFallback.has(key);
}

/** Persist that `userId` saw and explicitly interacted with (`×` or `Open settings`) the first-time auto-learn notice. */
export function markVoiceDictationAutoLearnNoticeSeen(input: {
  userId: string;
  storage?: DictionaryLearningStorageLike | null;
}): void {
  if (!input.userId) return;
  const key = buildVoiceDictationAutoLearnNoticeSeenKey(input.userId);
  const storage = input.storage !== undefined ? input.storage : resolveDefaultStorage();
  if (!storage) {
    seenNoticeMemoryFallback.add(key);
    return;
  }
  try {
    storage.setItem(key, "1");
    seenNoticeMemoryFallback.delete(key);
  } catch {
    seenNoticeMemoryFallback.add(key);
  }
}

/** Test helper: clear first-time auto-learn notice seen state for one user or all users. */
export function resetVoiceDictationAutoLearnNoticeSeenForTests(options?: {
  userId?: string | null;
  storage?: DictionaryLearningStorageLike | null;
}): void {
  const userId = options?.userId ?? null;
  const exactKey = userId ? buildVoiceDictationAutoLearnNoticeSeenKey(userId) : null;
  if (exactKey !== null) {
    seenNoticeMemoryFallback.delete(exactKey);
  } else {
    seenNoticeMemoryFallback.clear();
  }
  const storage = options?.storage !== undefined ? options.storage : resolveDefaultStorage();
  if (!storage) return;
  try {
    if (exactKey !== null) {
      storage.removeItem(exactKey);
      return;
    }
    const keysToRemove: string[] = [];
    const total = typeof storage.length === "number" ? storage.length : 0;
    for (let i = 0; i < total; i += 1) {
      const key = storage.key(i);
      if (typeof key === "string" && key.startsWith(VOICE_DICTATION_AUTO_LEARN_NOTICE_SEEN_KEY_PREFIX)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      storage.removeItem(key);
    }
  } catch {
    // Ignore storage errors in tests.
  }
}
