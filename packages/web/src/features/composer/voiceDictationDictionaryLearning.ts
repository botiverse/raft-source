/**
 * Privacy-preserving local candidate learning store, 90-day manual-delete
 * cooldowns, and first-use notice seen-state for personal voice dictation
 * dictionary silent auto-learning (#wg-live:#47, #wg-live:#53).
 *
 * Strict privacy invariants:
 * - Candidate counts are bucketed strictly by `(userId, serverId)` in `localStorage`.
 * - Persists ONLY `{ normalizedTerm, displayTerm, count, firstSeenAt, lastSeenAt }`:
 *   NEVER stores original dictated sentences, final messages, deleted/wrong words,
 *   or `channelId`.
 * - Bounded to 100 entries LRU per `(userId, serverId)` bucket with 14-day TTL.
 * - Manual deletions in Settings record a 90-day `userId`-scoped cooldown
 *   (`{ normalizedTerm, expiresAt }`) so silent learning will not quietly re-add
 *   a deleted term on any server on this device.
 * - Candidate buckets and delete cooldowns (persisted + in-memory fallbacks) are
 *   immediately purged on logout, user switch, disabling `autoLearnEnabled`
 *   (locally, synced from server, or via `409 auto_learn_disabled`), or clearing
 *   the personal dictionary.
 */
import type { ExtractedVoiceDictationCandidate } from "@botiverse/raft-shared/src/voiceDictationDictionary";
import { normalizeVoiceDictationDictionaryKey } from "@botiverse/raft-shared/src/voiceDictationDictionary";
import {
  buildVoiceDictationDeleteCooldownKey,
  buildVoiceDictationLearningBucketKey,
  buildVoiceDictationLearningUserPrefix,
  purgeVoiceDictationDictionaryLearningStorage,
  registerVoiceDictationLearningPurgeListener,
  VOICE_DICTATION_DICTIONARY_DELETE_COOLDOWN_KEY_PREFIX,
  VOICE_DICTATION_DICTIONARY_LEARNING_KEY_PREFIX,
} from "../../store/voiceDictationDictionaryPurge";
import type { DictionaryLearningPurgeStorageLike } from "../../store/voiceDictationDictionaryPurge";

export const VOICE_DICTATION_LEARNING_MAX_ENTRIES = 100;
export const VOICE_DICTATION_LEARNING_TTL_MS = 14 * 24 * 60 * 60 * 1_000;
export const VOICE_DICTATION_LEARNING_AUTO_ADD_THRESHOLD = 2;
export const VOICE_DICTATION_LEARNING_DELETE_COOLDOWN_MS = 90 * 24 * 60 * 60 * 1_000;
export const VOICE_DICTATION_DELETE_COOLDOWN_MAX_ENTRIES = 500;

export interface VoiceDictationDictionaryLearningEntry {
  readonly normalizedTerm: string;
  readonly displayTerm: string;
  readonly count: number;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
}

export interface VoiceDictationDictionaryDeleteCooldownEntry {
  readonly normalizedTerm: string;
  readonly expiresAt: number;
}

export interface DictionaryLearningStorageLike extends DictionaryLearningPurgeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const nullStorageFallback = new Map<string, VoiceDictationDictionaryLearningEntry[]>();
const failedStorageFallback = new WeakMap<
  DictionaryLearningStorageLike,
  Map<string, VoiceDictationDictionaryLearningEntry[]>
>();
const failedStorageRefs = new Set<WeakRef<DictionaryLearningStorageLike>>();

const nullDeleteCooldownFallback = new Map<string, VoiceDictationDictionaryDeleteCooldownEntry[]>();
const failedDeleteCooldownFallback = new WeakMap<
  DictionaryLearningStorageLike,
  Map<string, VoiceDictationDictionaryDeleteCooldownEntry[]>
>();
const failedDeleteCooldownRefs = new Set<WeakRef<DictionaryLearningStorageLike>>();

function trackWeakStorageRef(
  refs: Set<WeakRef<DictionaryLearningStorageLike>>,
  storage: DictionaryLearningStorageLike,
): void {
  if (typeof WeakRef !== "function") return;
  for (const ref of [...refs]) {
    const existing = ref.deref();
    if (!existing) {
      refs.delete(ref);
    } else if (existing === storage) {
      return;
    }
  }
  refs.add(new WeakRef(storage));
}

function purgeBucketMap(
  map: Map<string, VoiceDictationDictionaryLearningEntry[]> | undefined,
  prefix: string,
): void {
  if (!map) return;
  for (const key of [...map.keys()]) {
    if (key.startsWith(prefix)) map.delete(key);
  }
}

function purgeCooldownMap(
  map: Map<string, VoiceDictationDictionaryDeleteCooldownEntry[]> | undefined,
  exactKey: string | null,
): void {
  if (!map) return;
  if (exactKey !== null) {
    map.delete(exactKey);
    return;
  }
  for (const key of [...map.keys()]) {
    if (key.startsWith(VOICE_DICTATION_DICTIONARY_DELETE_COOLDOWN_KEY_PREFIX)) {
      map.delete(key);
    }
  }
}

registerVoiceDictationLearningPurgeListener((userId, storage) => {
  const learningPrefix = userId
    ? buildVoiceDictationLearningUserPrefix(userId)
    : VOICE_DICTATION_DICTIONARY_LEARNING_KEY_PREFIX;
  const deleteCooldownKey = userId ? buildVoiceDictationDeleteCooldownKey(userId) : null;

  purgeBucketMap(nullStorageFallback, learningPrefix);
  purgeCooldownMap(nullDeleteCooldownFallback, deleteCooldownKey);

  if (storage) {
    purgeBucketMap(failedStorageFallback.get(storage as DictionaryLearningStorageLike), learningPrefix);
    purgeCooldownMap(
      failedDeleteCooldownFallback.get(storage as DictionaryLearningStorageLike),
      deleteCooldownKey,
    );
  }

  for (const ref of [...failedStorageRefs]) {
    const target = ref.deref();
    if (!target) {
      failedStorageRefs.delete(ref);
      continue;
    }
    const map = failedStorageFallback.get(target);
    purgeBucketMap(map, learningPrefix);
    if (!map || map.size === 0) failedStorageRefs.delete(ref);
  }

  for (const ref of [...failedDeleteCooldownRefs]) {
    const target = ref.deref();
    if (!target) {
      failedDeleteCooldownRefs.delete(ref);
      continue;
    }
    const map = failedDeleteCooldownFallback.get(target);
    purgeCooldownMap(map, deleteCooldownKey);
    if (!map || map.size === 0) failedDeleteCooldownRefs.delete(ref);
  }
});

function resolveDefaultStorage(): DictionaryLearningStorageLike | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sanitizeEntry(raw: unknown, nowMs: number): VoiceDictationDictionaryLearningEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.normalizedTerm !== "string" || typeof candidate.displayTerm !== "string") {
    return null;
  }
  // Drop legacy #47 suggestion entries that the user explicitly dismissed ("Don't suggest
  // this word") and whose cooldown has not yet expired, so silent learning won't auto-add them.
  if (isFiniteNonNegative(candidate.dismissedUntil) && candidate.dismissedUntil > nowMs) {
    return null;
  }
  const normalizedTerm = normalizeVoiceDictationDictionaryKey(candidate.normalizedTerm);
  const displayTerm = candidate.displayTerm.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!normalizedTerm || !displayTerm) return null;
  if (!isFiniteNonNegative(candidate.count) || candidate.count < 1) return null;
  if (!isFiniteNonNegative(candidate.firstSeenAt) || !isFiniteNonNegative(candidate.lastSeenAt)) {
    return null;
  }

  return {
    normalizedTerm,
    displayTerm,
    count: Math.floor(candidate.count),
    firstSeenAt: candidate.firstSeenAt,
    lastSeenAt: candidate.lastSeenAt,
  };
}

function sanitizeDeleteCooldownEntry(
  raw: unknown,
  nowMs: number,
): VoiceDictationDictionaryDeleteCooldownEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.normalizedTerm !== "string") return null;
  const normalizedTerm = normalizeVoiceDictationDictionaryKey(candidate.normalizedTerm);
  if (!normalizedTerm) return null;
  if (!isFiniteNonNegative(candidate.expiresAt)) return null;
  // Guard against extreme backward system-clock skew permanently locking out a term.
  const maxExpiresAt = nowMs + VOICE_DICTATION_LEARNING_DELETE_COOLDOWN_MS;
  const expiresAt = candidate.expiresAt > maxExpiresAt ? maxExpiresAt : candidate.expiresAt;
  return { normalizedTerm, expiresAt };
}

function pruneAndCapEntries(
  entries: readonly VoiceDictationDictionaryLearningEntry[],
  nowMs: number,
): VoiceDictationDictionaryLearningEntry[] {
  const byKey = new Map<string, VoiceDictationDictionaryLearningEntry>();
  for (const entry of entries) {
    if (nowMs - entry.lastSeenAt > VOICE_DICTATION_LEARNING_TTL_MS) {
      continue;
    }
    const existing = byKey.get(entry.normalizedTerm);
    if (!existing || entry.lastSeenAt >= existing.lastSeenAt) {
      byKey.set(entry.normalizedTerm, entry);
    }
  }

  const surviving = [...byKey.values()];
  if (surviving.length <= VOICE_DICTATION_LEARNING_MAX_ENTRIES) {
    return surviving;
  }
  // Evict least-recently-used entries (oldest `lastSeenAt` first).
  surviving.sort((a, b) => b.lastSeenAt - a.lastSeenAt || b.firstSeenAt - a.firstSeenAt);
  return surviving.slice(0, VOICE_DICTATION_LEARNING_MAX_ENTRIES);
}

function pruneAndCapDeleteCooldowns(
  entries: readonly VoiceDictationDictionaryDeleteCooldownEntry[],
  nowMs: number,
): VoiceDictationDictionaryDeleteCooldownEntry[] {
  const byKey = new Map<string, VoiceDictationDictionaryDeleteCooldownEntry>();
  for (const entry of entries) {
    if (entry.expiresAt <= nowMs) continue;
    const existing = byKey.get(entry.normalizedTerm);
    if (!existing || entry.expiresAt >= existing.expiresAt) {
      byKey.set(entry.normalizedTerm, entry);
    }
  }

  const surviving = [...byKey.values()];
  if (surviving.length <= VOICE_DICTATION_DELETE_COOLDOWN_MAX_ENTRIES) {
    return surviving;
  }
  surviving.sort((a, b) => b.expiresAt - a.expiresAt);
  return surviving.slice(0, VOICE_DICTATION_DELETE_COOLDOWN_MAX_ENTRIES);
}

/** Strict 5-field serializer: guarantees no extra keys ever reach localStorage. */
function serializeBucketEntries(
  entries: readonly VoiceDictationDictionaryLearningEntry[],
): string {
  const clean = entries.map((entry) => ({
    normalizedTerm: entry.normalizedTerm,
    displayTerm: entry.displayTerm,
    count: entry.count,
    firstSeenAt: entry.firstSeenAt,
    lastSeenAt: entry.lastSeenAt,
  }));
  return JSON.stringify(clean);
}

/** Strict 2-field serializer for 90-day delete cooldowns. */
function serializeDeleteCooldownEntries(
  entries: readonly VoiceDictationDictionaryDeleteCooldownEntry[],
): string {
  const clean = entries.map((entry) => ({
    normalizedTerm: entry.normalizedTerm,
    expiresAt: entry.expiresAt,
  }));
  return JSON.stringify(clean);
}

function readBucketEntries(
  bucketKey: string,
  nowMs: number,
  storage: DictionaryLearningStorageLike | null,
): VoiceDictationDictionaryLearningEntry[] {
  if (!storage) {
    return pruneAndCapEntries(nullStorageFallback.get(bucketKey) ?? [], nowMs);
  }
  const fallbackMap = failedStorageFallback.get(storage);
  if (fallbackMap?.has(bucketKey)) {
    return pruneAndCapEntries(fallbackMap.get(bucketKey) ?? [], nowMs);
  }
  try {
    const raw = storage.getItem(bucketKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const entries: VoiceDictationDictionaryLearningEntry[] = [];
    for (const item of parsed) {
      const sanitized = sanitizeEntry(item, nowMs);
      if (sanitized) entries.push(sanitized);
    }
    return pruneAndCapEntries(entries, nowMs);
  } catch {
    return [];
  }
}

function writeBucketEntries(
  bucketKey: string,
  entries: readonly VoiceDictationDictionaryLearningEntry[],
  storage: DictionaryLearningStorageLike | null,
): void {
  if (!storage) {
    if (entries.length === 0) nullStorageFallback.delete(bucketKey);
    else nullStorageFallback.set(bucketKey, [...entries]);
    return;
  }
  try {
    if (entries.length === 0) {
      storage.removeItem(bucketKey);
    } else {
      storage.setItem(bucketKey, serializeBucketEntries(entries));
    }
    failedStorageFallback.get(storage)?.delete(bucketKey);
  } catch {
    let fallbackMap = failedStorageFallback.get(storage);
    if (!fallbackMap) {
      fallbackMap = new Map();
      failedStorageFallback.set(storage, fallbackMap);
    }
    if (entries.length === 0) {
      fallbackMap.delete(bucketKey);
    } else {
      fallbackMap.set(bucketKey, [...entries]);
      trackWeakStorageRef(failedStorageRefs, storage);
    }
  }
}

function readDeleteCooldownEntries(
  cooldownKey: string,
  nowMs: number,
  storage: DictionaryLearningStorageLike | null,
): VoiceDictationDictionaryDeleteCooldownEntry[] {
  if (!storage) {
    return pruneAndCapDeleteCooldowns(nullDeleteCooldownFallback.get(cooldownKey) ?? [], nowMs);
  }
  const fallbackMap = failedDeleteCooldownFallback.get(storage);
  if (fallbackMap?.has(cooldownKey)) {
    return pruneAndCapDeleteCooldowns(fallbackMap.get(cooldownKey) ?? [], nowMs);
  }
  try {
    const raw = storage.getItem(cooldownKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const entries: VoiceDictationDictionaryDeleteCooldownEntry[] = [];
    for (const item of parsed) {
      const sanitized = sanitizeDeleteCooldownEntry(item, nowMs);
      if (sanitized) entries.push(sanitized);
    }
    return pruneAndCapDeleteCooldowns(entries, nowMs);
  } catch {
    return [];
  }
}

function writeDeleteCooldownEntries(
  cooldownKey: string,
  entries: readonly VoiceDictationDictionaryDeleteCooldownEntry[],
  storage: DictionaryLearningStorageLike | null,
): void {
  if (!storage) {
    if (entries.length === 0) nullDeleteCooldownFallback.delete(cooldownKey);
    else nullDeleteCooldownFallback.set(cooldownKey, [...entries]);
    return;
  }
  try {
    if (entries.length === 0) {
      storage.removeItem(cooldownKey);
    } else {
      storage.setItem(cooldownKey, serializeDeleteCooldownEntries(entries));
    }
    failedDeleteCooldownFallback.get(storage)?.delete(cooldownKey);
  } catch {
    let fallbackMap = failedDeleteCooldownFallback.get(storage);
    if (!fallbackMap) {
      fallbackMap = new Map();
      failedDeleteCooldownFallback.set(storage, fallbackMap);
    }
    if (entries.length === 0) {
      fallbackMap.delete(cooldownKey);
    } else {
      fallbackMap.set(cooldownKey, [...entries]);
      trackWeakStorageRef(failedDeleteCooldownRefs, storage);
    }
  }
}

export function readVoiceDictationDictionaryLearningBucket(input: {
  userId: string;
  serverId: string;
  nowMs?: number;
  storage?: DictionaryLearningStorageLike | null;
}): readonly VoiceDictationDictionaryLearningEntry[] {
  if (!input.userId || !input.serverId) return [];
  const storage = input.storage !== undefined ? input.storage : resolveDefaultStorage();
  const bucketKey = buildVoiceDictationLearningBucketKey(input.userId, input.serverId);
  return readBucketEntries(bucketKey, input.nowMs ?? Date.now(), storage);
}

/** Read active 90-day manual-delete cooldowns for `userId` (account-level across all servers on this device). */
export function readVoiceDictationDictionaryDeleteCooldowns(input: {
  userId: string;
  nowMs?: number;
  storage?: DictionaryLearningStorageLike | null;
}): readonly VoiceDictationDictionaryDeleteCooldownEntry[] {
  if (!input.userId) return [];
  const storage = input.storage !== undefined ? input.storage : resolveDefaultStorage();
  const cooldownKey = buildVoiceDictationDeleteCooldownKey(input.userId);
  return readDeleteCooldownEntries(cooldownKey, input.nowMs ?? Date.now(), storage);
}

/**
 * Record a 90-day local cooldown for a term manually deleted in Settings so
 * silent auto-learning will not quietly re-add it on any server on this device.
 */
export function recordVoiceDictationDictionaryDeleteCooldown(input: {
  userId: string;
  term: string;
  nowMs?: number;
  storage?: DictionaryLearningStorageLike | null;
}): void {
  if (!input.userId) return;
  const normalizedTerm = normalizeVoiceDictationDictionaryKey(input.term);
  if (!normalizedTerm) return;

  const nowMs = input.nowMs ?? Date.now();
  const storage = input.storage !== undefined ? input.storage : resolveDefaultStorage();
  const cooldownKey = buildVoiceDictationDeleteCooldownKey(input.userId);
  const current = readDeleteCooldownEntries(cooldownKey, nowMs, storage);
  const byKey = new Map<string, VoiceDictationDictionaryDeleteCooldownEntry>(
    current.map((entry) => [entry.normalizedTerm, entry]),
  );
  byKey.set(normalizedTerm, {
    normalizedTerm,
    expiresAt: nowMs + VOICE_DICTATION_LEARNING_DELETE_COOLDOWN_MS,
  });
  const next = pruneAndCapDeleteCooldowns([...byKey.values()], nowMs);
  writeDeleteCooldownEntries(cooldownKey, next, storage);
}

/** Clear a 90-day delete cooldown when the user manually re-adds the term in Settings. */
export function clearVoiceDictationDictionaryDeleteCooldown(input: {
  userId: string;
  term: string;
  nowMs?: number;
  storage?: DictionaryLearningStorageLike | null;
}): void {
  if (!input.userId) return;
  const normalizedTerm = normalizeVoiceDictationDictionaryKey(input.term);
  if (!normalizedTerm) return;

  const nowMs = input.nowMs ?? Date.now();
  const storage = input.storage !== undefined ? input.storage : resolveDefaultStorage();
  const cooldownKey = buildVoiceDictationDeleteCooldownKey(input.userId);
  const current = readDeleteCooldownEntries(cooldownKey, nowMs, storage);
  const filtered = current.filter((entry) => entry.normalizedTerm !== normalizedTerm);
  if (filtered.length !== current.length) {
    writeDeleteCooldownEntries(cooldownKey, filtered, storage);
  }
}

/**
 * Record extracted post-send edit candidates for `(userId, serverId)`.
 * Each candidate increments at most +1 per submitted message; returns all
 * eligible candidates that reached `count >= 2`, are not already in the
 * user's dictionary, and are not currently suppressed by a user-level
 * 90-day manual-delete cooldown.
 */
export function recordVoiceDictationDictionaryCandidates(input: {
  userId: string;
  serverId: string;
  candidates: readonly ExtractedVoiceDictationCandidate[];
  existingNormalizedTerms?: ReadonlySet<string>;
  nowMs?: number;
  storage?: DictionaryLearningStorageLike | null;
}): readonly ExtractedVoiceDictationCandidate[] {
  if (!input.userId || !input.serverId || input.candidates.length === 0) return [];
  const nowMs = input.nowMs ?? Date.now();
  const storage = input.storage !== undefined ? input.storage : resolveDefaultStorage();
  const bucketKey = buildVoiceDictationLearningBucketKey(input.userId, input.serverId);

  const current = readBucketEntries(bucketKey, nowMs, storage);
  const byKey = new Map<string, VoiceDictationDictionaryLearningEntry>(
    current.map((entry) => [entry.normalizedTerm, entry]),
  );

  const deleteCooldownKey = buildVoiceDictationDeleteCooldownKey(input.userId);
  const activeDeleteCooldowns = new Set(
    readDeleteCooldownEntries(deleteCooldownKey, nowMs, storage).map((entry) => entry.normalizedTerm),
  );

  // Deduplicate within a single submitted message so each candidate gets at most +1.
  const seenInMessage = new Set<string>();
  const ready: ExtractedVoiceDictationCandidate[] = [];
  let mutated = false;

  for (const candidate of input.candidates) {
    const normalizedTerm = normalizeVoiceDictationDictionaryKey(candidate.normalizedTerm || candidate.term);
    const displayTerm = candidate.term.normalize("NFC").replace(/\s+/g, " ").trim();
    if (!normalizedTerm || !displayTerm) continue;
    if (seenInMessage.has(normalizedTerm)) continue;
    seenInMessage.add(normalizedTerm);

    if (input.existingNormalizedTerms?.has(normalizedTerm) || activeDeleteCooldowns.has(normalizedTerm)) {
      if (byKey.delete(normalizedTerm)) mutated = true;
      continue;
    }

    const existing = byKey.get(normalizedTerm);
    if (existing) {
      const updated: VoiceDictationDictionaryLearningEntry = {
        normalizedTerm,
        displayTerm,
        count: existing.count + 1,
        firstSeenAt: existing.firstSeenAt,
        lastSeenAt: nowMs,
      };
      byKey.set(normalizedTerm, updated);
      mutated = true;
      if (updated.count >= VOICE_DICTATION_LEARNING_AUTO_ADD_THRESHOLD) {
        ready.push({ term: updated.displayTerm, normalizedTerm: updated.normalizedTerm });
      }
    } else {
      const created: VoiceDictationDictionaryLearningEntry = {
        normalizedTerm,
        displayTerm,
        count: 1,
        firstSeenAt: nowMs,
        lastSeenAt: nowMs,
      };
      byKey.set(normalizedTerm, created);
      mutated = true;
    }
  }

  if (mutated) {
    const next = pruneAndCapEntries([...byKey.values()], nowMs);
    writeBucketEntries(bucketKey, next, storage);
  }
  return ready;
}

/** Remove one candidate from `(userId, serverId)` after silent auto-learn settles (success or silent drop). */
export function removeVoiceDictationDictionaryCandidate(input: {
  userId: string;
  serverId: string;
  normalizedTerm: string;
  nowMs?: number;
  storage?: DictionaryLearningStorageLike | null;
}): void {
  if (!input.userId || !input.serverId) return;
  const normalizedTerm = normalizeVoiceDictationDictionaryKey(input.normalizedTerm);
  if (!normalizedTerm) return;

  const nowMs = input.nowMs ?? Date.now();
  const storage = input.storage !== undefined ? input.storage : resolveDefaultStorage();
  const bucketKey = buildVoiceDictationLearningBucketKey(input.userId, input.serverId);
  const current = readBucketEntries(bucketKey, nowMs, storage);
  const filtered = current.filter((entry) => entry.normalizedTerm !== normalizedTerm);
  if (filtered.length !== current.length) {
    writeBucketEntries(bucketKey, filtered, storage);
  }
}

/** Remove a term from all server learning buckets belonging to `userId`. */
export function removeVoiceDictationDictionaryTermForUser(input: {
  userId: string;
  term: string;
  nowMs?: number;
  storage?: DictionaryLearningStorageLike | null;
}): void {
  if (!input.userId) return;
  const normalizedTerm = normalizeVoiceDictationDictionaryKey(input.term);
  if (!normalizedTerm) return;

  const nowMs = input.nowMs ?? Date.now();
  const storage = input.storage !== undefined ? input.storage : resolveDefaultStorage();
  const userPrefix = buildVoiceDictationLearningUserPrefix(input.userId);

  if (!storage) {
    for (const [key, list] of [...nullStorageFallback.entries()]) {
      if (!key.startsWith(userPrefix)) continue;
      const filtered = list.filter((entry) => entry.normalizedTerm !== normalizedTerm);
      if (filtered.length === 0) nullStorageFallback.delete(key);
      else nullStorageFallback.set(key, filtered);
    }
    return;
  }

  const fallbackMap = failedStorageFallback.get(storage);
  if (fallbackMap) {
    for (const [key, list] of [...fallbackMap.entries()]) {
      if (!key.startsWith(userPrefix)) continue;
      const filtered = list.filter((entry) => entry.normalizedTerm !== normalizedTerm);
      if (filtered.length === 0) fallbackMap.delete(key);
      else fallbackMap.set(key, filtered);
    }
  }

  try {
    const keys: string[] = [];
    const total = typeof storage.length === "number" ? storage.length : 0;
    for (let i = 0; i < total; i += 1) {
      const key = storage.key(i);
      if (typeof key === "string" && key.startsWith(userPrefix)) {
        keys.push(key);
      }
    }
    for (const key of keys) {
      const current = readBucketEntries(key, nowMs, storage);
      const filtered = current.filter((entry) => entry.normalizedTerm !== normalizedTerm);
      if (filtered.length !== current.length) {
        writeBucketEntries(key, filtered, storage);
      }
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/**
 * Prune `>14d` expired candidate learning buckets and `>90d` expired delete
 * cooldowns in `localStorage` (and in-memory fallbacks), removing empty keys.
 * Safe to run even when the feature flag or privacy mode is off (#17802 polish).
 */
export function pruneExpiredVoiceDictationDictionaryLearning(options?: {
  userId?: string | null;
  nowMs?: number;
  storage?: DictionaryLearningStorageLike | null;
}): void {
  const userId = options?.userId ?? null;
  const nowMs = options?.nowMs ?? Date.now();
  const storage = options?.storage !== undefined ? options.storage : resolveDefaultStorage();
  const learningPrefix = userId
    ? buildVoiceDictationLearningUserPrefix(userId)
    : VOICE_DICTATION_DICTIONARY_LEARNING_KEY_PREFIX;
  const deleteCooldownKey = userId ? buildVoiceDictationDeleteCooldownKey(userId) : null;

  const pruneFallbackBuckets = (map: Map<string, VoiceDictationDictionaryLearningEntry[]> | undefined) => {
    if (!map) return;
    for (const [key, list] of [...map.entries()]) {
      if (!key.startsWith(learningPrefix)) continue;
      const surviving = pruneAndCapEntries(list, nowMs);
      if (surviving.length === 0) map.delete(key);
      else if (surviving.length !== list.length) map.set(key, surviving);
    }
  };
  const pruneFallbackCooldowns = (map: Map<string, VoiceDictationDictionaryDeleteCooldownEntry[]> | undefined) => {
    if (!map) return;
    for (const [key, list] of [...map.entries()]) {
      const matches = deleteCooldownKey !== null
        ? key === deleteCooldownKey
        : key.startsWith(VOICE_DICTATION_DICTIONARY_DELETE_COOLDOWN_KEY_PREFIX);
      if (!matches) continue;
      const surviving = pruneAndCapDeleteCooldowns(list, nowMs);
      if (surviving.length === 0) map.delete(key);
      else if (surviving.length !== list.length) map.set(key, surviving);
    }
  };

  if (!storage) {
    pruneFallbackBuckets(nullStorageFallback);
    pruneFallbackCooldowns(nullDeleteCooldownFallback);
    return;
  }

  pruneFallbackBuckets(failedStorageFallback.get(storage));
  pruneFallbackCooldowns(failedDeleteCooldownFallback.get(storage));

  try {
    const learningKeys: string[] = [];
    const cooldownKeys: string[] = [];
    const total = typeof storage.length === "number" ? storage.length : 0;
    for (let i = 0; i < total; i += 1) {
      const key = storage.key(i);
      if (typeof key !== "string") continue;
      if (key.startsWith(learningPrefix)) {
        learningKeys.push(key);
      } else if (
        deleteCooldownKey !== null
          ? key === deleteCooldownKey
          : key.startsWith(VOICE_DICTATION_DICTIONARY_DELETE_COOLDOWN_KEY_PREFIX)
      ) {
        cooldownKeys.push(key);
      }
    }

    for (const key of learningKeys) {
      const raw = storage.getItem(key);
      if (!raw) {
        storage.removeItem(key);
        continue;
      }
      const surviving = readBucketEntries(key, nowMs, storage);
      if (surviving.length === 0) {
        storage.removeItem(key);
      } else {
        const serialized = serializeBucketEntries(surviving);
        if (serialized !== raw) {
          writeBucketEntries(key, surviving, storage);
        }
      }
    }

    for (const key of cooldownKeys) {
      const raw = storage.getItem(key);
      if (!raw) {
        storage.removeItem(key);
        continue;
      }
      const surviving = readDeleteCooldownEntries(key, nowMs, storage);
      if (surviving.length === 0) {
        storage.removeItem(key);
      } else {
        const serialized = serializeDeleteCooldownEntries(surviving);
        if (serialized !== raw) {
          writeDeleteCooldownEntries(key, surviving, storage);
        }
      }
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/** Immediately purge persisted + in-memory candidate buckets and delete cooldowns for one user or all users. */
export function purgeVoiceDictationDictionaryLearning(options?: {
  userId?: string | null;
  storage?: DictionaryLearningStorageLike | null;
}): void {
  const storage = options?.storage !== undefined ? options.storage : resolveDefaultStorage();
  purgeVoiceDictationDictionaryLearningStorage({
    userId: options?.userId ?? null,
    storage,
  });
}
