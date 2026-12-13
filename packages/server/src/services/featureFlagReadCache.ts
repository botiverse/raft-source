import { afterAmbientCommit, isHistoryReplicaRequest } from "../db/ambientTransaction";
import { CHANNEL_MUTE_HINT_FEATURE_FLAG_KEY, OPEN_CARD_HINT_FEATURE_FLAG_KEY, TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { primaryAvailabilityEnforced, primaryAvailability, isPrimaryUnavailableError } from "../db/primaryAvailability";

// Presentation-only, server-scoped answers. Security, routing and transactional
// evaluations retain their own failure semantics.
const staleSafeServerFlags = new Set<string>([
  CHANNEL_MUTE_HINT_FEATURE_FLAG_KEY, OPEN_CARD_HINT_FEATURE_FLAG_KEY, TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY,
]);

/**
 * A short per-process cache of server-scoped flag answers, for hot read paths
 * that ask the same flag for the same server on every request (Activity's
 * object rows: the inbox, mark all read, the badge; objectActivity.ts; the
 * agent inbox calls' inbox-items flag, inboxItemsLaunch.ts), so
 * they don't add flag queries to each request, flag off or on.
 *
 * An answer lives FLAG_READ_CACHE_TTL_MS. This replica's change notifier
 * (featureFlagChangeNotifier.ts) forgets a flag's answers as soon as it sees
 * the flag change, from FFA's cursor, a Server Labs write here or a peer
 * replica's, so the TTL only bounds a change it misses. A failed read is not
 * cached. Only for reads that may be that stale: a write deciding by a flag
 * reads it in its own transaction (platform/flags appEnabledOn).
 *
 * Off under NODE_ENV=test (tests switch flags by writing rules directly, with
 * no notifier running); its own test turns it on.
 */
export const FLAG_READ_CACHE_TTL_MS = 30_000;
/** Past this many answers the cache starts over (bounds memory; a miss is only a query). */
const MAX_ANSWERS = 50_000;

export interface CachedGlobalFlagAnswer {
  enabled: boolean;
  variant: string | null;
}

let ttlMs = process.env.NODE_ENV === "test" ? 0 : FLAG_READ_CACHE_TTL_MS;
const answers = new Map<string, Map<string, { enabled: boolean; expiresAt: number }>>();
const globalAnswers = new Map<string, { answer: CachedGlobalFlagAnswer; expiresAt: number }>();
const invalidationListeners = new Map<string, Set<() => void>>();
let size = 0;
/** Moves on every forget: a read that started before one doesn't store its (maybe older) answers. */
let generation = 0;

/** Subscribe to invalidations for a flag key (`forgetCachedFlags` / `clearFlagReadCache`). */
export function onCachedFlagForgotten(flag: string, listener: () => void): () => void {
  let set = invalidationListeners.get(flag);
  if (!set) {
    set = new Set();
    invalidationListeners.set(flag, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) invalidationListeners.delete(flag);
  };
}

/**
 * Synchronous read of a cached global flag answer when fresh (within TTL), or null on cache miss / disabled cache.
 */
export function peekCachedGlobalFlagEvaluation(flag: string): CachedGlobalFlagAnswer | null {
  if (isHistoryReplicaRequest() || ttlMs <= 0) return null;
  const cached = globalAnswers.get(flag);
  if (cached && cached.expiresAt > Date.now()) return cached.answer;
  return null;
}

/**
 * Cached global (non-server-specific) flag evaluation, sharing the same TTL and
 * `forgetCachedFlags` invalidation as `cachedServerFlagAnswers`.
 */
export async function cachedGlobalFlagEvaluation(
  flag: string,
  read: () => Promise<CachedGlobalFlagAnswer>,
): Promise<CachedGlobalFlagAnswer> {
  if (isHistoryReplicaRequest() || ttlMs <= 0) return read();
  const now = Date.now();
  const cached = globalAnswers.get(flag);
  if (cached && cached.expiresAt > now) return cached.answer;
  const startedAt = generation;
  const fresh = await read();
  if (generation === startedAt) {
    globalAnswers.set(flag, { answer: fresh, expiresAt: Date.now() + ttlMs });
  }
  return fresh;
}

/**
 * `flag` for each of `serverIds`, in input order: cached answers, and one
 * `readMissing` of the rest (servers in input order, deduplicated).
 */
export async function cachedServerFlagAnswers(
  serverIds: readonly string[],
  flag: string,
  readMissing: (serverIds: string[]) => Promise<boolean[]>,
): Promise<boolean[]> {
  if (isHistoryReplicaRequest() || ttlMs <= 0) return readMissing([...serverIds]);
  const staleSafe = staleSafeServerFlags.has(flag);
  const lastKnown = () => serverIds.map((id) => answers.get(flag)?.get(id)?.enabled ?? false);
  if (staleSafe && primaryAvailabilityEnforced() && !primaryAvailability.available) return lastKnown();
  const now = Date.now();
  const known = answers.get(flag);
  const missing = [...new Set(serverIds.filter((serverId) => {
    const answer = known?.get(serverId);
    return !answer || answer.expiresAt <= now;
  }))];
  const fresh = new Map<string, boolean>();
  if (missing.length > 0) {
    const startedAt = generation;
    let read: boolean[];
    try {
      read = await readMissing(missing);
    } catch (error) {
      if (staleSafe && primaryAvailabilityEnforced() && isPrimaryUnavailableError(error)) return lastKnown();
      throw error;
    }
    missing.forEach((serverId, index) => fresh.set(serverId, read[index] === true));
    if (generation === startedAt) store(flag, fresh);
  }
  return serverIds.map((serverId) => fresh.get(serverId) ?? known?.get(serverId)?.enabled === true);
}

function store(flag: string, fresh: ReadonlyMap<string, boolean>): void {
  if (size + fresh.size > MAX_ANSWERS) clearFlagReadCache();
  const byServer = answers.get(flag) ?? new Map<string, { enabled: boolean; expiresAt: number }>();
  answers.set(flag, byServer);
  const expiresAt = Date.now() + ttlMs;
  for (const [serverId, enabled] of fresh) {
    if (!byServer.has(serverId)) size++;
    byServer.set(serverId, { enabled, expiresAt });
  }
}

/** These flags may have changed: their next reads go to the database. */
export function forgetCachedFlags(flags: Iterable<string>): void {
  generation++;
  for (const flag of flags) {
    size -= answers.get(flag)?.size ?? 0;
    answers.delete(flag);
    globalAnswers.delete(flag);
    const listeners = invalidationListeners.get(flag);
    if (listeners) {
      for (const listener of listeners) listener();
    }
  }
}

export function clearFlagReadCache(): void {
  generation++;
  answers.clear();
  globalAnswers.clear();
  size = 0;
  for (const listeners of invalidationListeners.values()) {
    for (const listener of listeners) listener();
  }
}

/**
 * The flag definitions copy's own generation (featureFlagService.ts): it moves
 * only when a real flag or rule may have changed, i.e. the change notifier saw
 * flag keys change (forgetChangedFlags) or this replica wrote one
 * (forgetFlagsAfterLocalWrite). Forgets of other cached answers (Computer
 * owners, Worker runtimes) and the answer cache starting over at MAX_ANSWERS
 * leave it alone, so they neither drop the copy nor disable its
 * keep-the-old-copy-on-failure fallback.
 */
let definitionsGeneration = 0;

export function flagDefinitionsGeneration(): number {
  return definitionsGeneration;
}

/** The change notifier: these flag keys changed. Drops their answers and the definitions copy. */
export function forgetChangedFlags(flags: Iterable<string>): void {
  definitionsGeneration++;
  forgetCachedFlags(flags);
}

/**
 * A flag or rule write on this replica (bumpFeatureFlagConfigVersion, the
 * rollout writer's version step): drop every cached answer and definition once
 * its transaction has committed (at once with none open), before the writer's
 * await returns, so this replica reads its own write back. Not before the
 * commit: listeners would re-read inside the writer's transaction and could
 * adopt a change that then rolls back. A load that ran meanwhile is not kept
 * (the generation moved). Other replicas learn it from the change notifier, or
 * at the latest when their copy ages out.
 */
export function forgetFlagsAfterLocalWrite(): void {
  afterAmbientCommit("feature-flag-read-cache:local-write", () => {
    definitionsGeneration++;
    clearFlagReadCache();
  });
}

/** Tests: the TTL (0 = off, as under NODE_ENV=test); also empties the cache. */
export function __setFlagReadCacheTtlForTests(ms: number): void {
  ttlMs = ms;
  clearFlagReadCache();
}
