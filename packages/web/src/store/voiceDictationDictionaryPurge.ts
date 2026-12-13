/**
 * Tiny zero-dependency leaf helper to purge local personal-dictionary edit-learning
 * candidate buckets and 90-day manual-delete cooldowns on logout or session clear
 * (#wg-live:#47, #wg-live:#53).
 *
 * Kept separate from the learning/diff modules so `authStore.ts` and `api/client.ts`
 * can always scrub persisted candidate buckets & delete cooldowns on logout even if
 * the user never opened Settings or mounted a composer in this tab, without pulling
 * any extra code into cold boot.
 */

export const VOICE_DICTATION_DICTIONARY_LEARNING_KEY_PREFIX =
  "raft.voiceDictation.dictionaryLearning.v1:";

export const VOICE_DICTATION_DICTIONARY_DELETE_COOLDOWN_KEY_PREFIX =
  "raft.voiceDictation.dictionaryDeleteCooldown.v1:";

export interface DictionaryLearningPurgeStorageLike {
  readonly length: number;
  key(index: number): string | null;
  removeItem(key: string): void;
}

export type VoiceDictationLearningPurgeListener = (
  userId?: string | null,
  storage?: DictionaryLearningPurgeStorageLike | null,
) => void;

const memoryPurgeListeners = new Set<VoiceDictationLearningPurgeListener>();

/** Register an in-memory fallback cache to be cleared alongside localStorage. */
export function registerVoiceDictationLearningPurgeListener(
  listener: VoiceDictationLearningPurgeListener,
): () => void {
  memoryPurgeListeners.add(listener);
  return () => {
    memoryPurgeListeners.delete(listener);
  };
}

export function buildVoiceDictationLearningUserPrefix(userId: string): string {
  return `${VOICE_DICTATION_DICTIONARY_LEARNING_KEY_PREFIX}${encodeURIComponent(userId)}:`;
}

export function buildVoiceDictationLearningBucketKey(userId: string, serverId: string): string {
  return `${buildVoiceDictationLearningUserPrefix(userId)}${encodeURIComponent(serverId)}`;
}

export function buildVoiceDictationDeleteCooldownKey(userId: string): string {
  return `${VOICE_DICTATION_DICTIONARY_DELETE_COOLDOWN_KEY_PREFIX}${encodeURIComponent(userId)}`;
}

function resolvePurgeStorage(): DictionaryLearningPurgeStorageLike | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Lightweight cold-boot check: true when localStorage has at least one persisted
 * learning bucket or delete-cooldown key for `userId` (so cold boot can skip
 * loading the heavier learning/diff chunk when storage is empty).
 */
export function hasStoredVoiceDictationDictionaryLearning(options: {
  userId: string;
  storage?: DictionaryLearningPurgeStorageLike | null;
}): boolean {
  const storage = options.storage !== undefined ? options.storage : resolvePurgeStorage();
  if (!storage) return false;
  const learningPrefix = buildVoiceDictationLearningUserPrefix(options.userId);
  const deleteCooldownKey = buildVoiceDictationDeleteCooldownKey(options.userId);
  try {
    const total = typeof storage.length === "number" ? storage.length : 0;
    for (let i = 0; i < total; i += 1) {
      const key = storage.key(i);
      if (typeof key !== "string") continue;
      if (key.startsWith(learningPrefix) || key === deleteCooldownKey) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Remove persisted local dictionary learning buckets and 90-day delete cooldowns.
 * - When `userId` is provided: removes every server bucket and delete cooldown belonging to that user.
 * - When `userId` is omitted/null: removes all buckets and delete cooldowns across all users on this device.
 */
export function purgeVoiceDictationDictionaryLearningStorage(options?: {
  userId?: string | null;
  storage?: DictionaryLearningPurgeStorageLike | null;
}): void {
  const userId = options?.userId ?? null;
  const learningPrefix = userId
    ? buildVoiceDictationLearningUserPrefix(userId)
    : VOICE_DICTATION_DICTIONARY_LEARNING_KEY_PREFIX;
  const deleteCooldownKey = userId ? buildVoiceDictationDeleteCooldownKey(userId) : null;
  const storage = options?.storage !== undefined ? options.storage : resolvePurgeStorage();

  for (const listener of memoryPurgeListeners) {
    try {
      listener(userId, storage);
    } catch {
      // Cleanup listeners must never interrupt logout or settings toggles.
    }
  }

  if (!storage) return;

  try {
    const keysToRemove: string[] = [];
    const total = typeof storage.length === "number" ? storage.length : 0;
    for (let i = 0; i < total; i += 1) {
      const key = storage.key(i);
      if (typeof key !== "string") continue;
      if (
        key.startsWith(learningPrefix)
        || (deleteCooldownKey !== null
          ? key === deleteCooldownKey
          : key.startsWith(VOICE_DICTATION_DICTIONARY_DELETE_COOLDOWN_KEY_PREFIX))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      storage.removeItem(key);
    }
  } catch {
    // Ignore storage access failures in restricted environments.
  }
}
