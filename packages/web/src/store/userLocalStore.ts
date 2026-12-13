import type { StateStorage } from "zustand/middleware";
import { forgetRememberedPlaces } from "../hooks/placeMemoryKeys";

/**
 * Shared localStorage primitives for user-scoped client workspace memory
 * (`#proj-workspace:#449`).
 *
 * - Canonical key format for new stores: `raft:u:<encodedUserId>:<namespace>[:<scope>...]`.
 * - Fail-open storage access (`localStorageOrNull`, `readUserLocalItem`,
 *   `writeUserLocalItem`, `createSafeLocalStorage`): private mode or quota
 *   pressure never throws into UI flows.
 * - One centralized sign-out / account-switch sweep (`forgetUserLocalStore`):
 *   removes every `raft:u:<userId>:*` entry plus known legacy per-user keys,
 *   prunes per-user scopes from shared multi-user persisted stores, clears
 *   unscoped place memory, and notifies mounted in-memory subscribers — even
 *   for lazy-loaded modules that were never imported in the current tab.
 */
export const USER_LOCAL_STORE_PREFIX = "raft:u:";

const LEGACY_USER_PREFIXES = [
  "raft:beside-memory:v1:",
  "raft:artifact-recent:v1:",
  "raft:agent-conversation-side:v1:",
  "raft:artifacts:filters:v1:",
  "raft:artifacts:settled-seen:v1:",
  "raft:root-conversation:v1:",
  // The workspace tabs shell's open tabs (workspace/shell/tabsStore.ts): `<prefix><userId>:<serverId>`.
  "raft:workspace-tabs:v0:",
] as const;

const LEGACY_SERVER_THEN_USER_PREFIXES = [
  "raft:search-history:",
  "raft:search-state:",
  "raft:search-entity-usage:",
] as const;

const MULTI_USER_SCOPED_STORE_KEYS = [
  "raft:recent-conversations-store:v1",
  "raft:search-entity-usage-store:v1",
] as const;

/** Safe `localStorage` handle (null in SSR or when browser privacy settings block access). */
export function localStorageOrNull(): Storage | null {
  try {
    return typeof globalThis.localStorage === "undefined" ? null : globalThis.localStorage;
  } catch {
    return null;
  }
}

/** Fail-open Zustand `StateStorage` backed by `localStorage`. */
export function createSafeLocalStorage(): StateStorage {
  return {
    getItem: (name) => {
      try {
        return localStorageOrNull()?.getItem(name) ?? null;
      } catch {
        return null;
      }
    },
    setItem: (name, value) => {
      try {
        localStorageOrNull()?.setItem(name, value);
      } catch {
        // Storage denial or quota pressure must not interfere with navigation.
      }
    },
    removeItem: (name) => {
      try {
        localStorageOrNull()?.removeItem(name);
      } catch {
        // Fail-open, see setItem.
      }
    },
  };
}

/** Canonical user-scoped key: `raft:u:<encodedUserId>:<namespace>[:<encodedScope>...]`. */
export function userLocalStorageKey(
  userId: string | null | undefined,
  namespace: string,
  ...scopeParts: readonly (string | null | undefined)[]
): string | null {
  if (!userId || !namespace || /[:\s]/.test(namespace)) return null;
  const encodedParts: string[] = [];
  for (const part of scopeParts) {
    if (!part) return null;
    encodedParts.push(encodeURIComponent(part));
  }
  const suffix = encodedParts.length > 0 ? `:${encodedParts.join(":")}` : "";
  return `${USER_LOCAL_STORE_PREFIX}${encodeURIComponent(userId)}:${namespace}${suffix}`;
}

export function readUserLocalItem(key: string | null): string | null {
  const store = localStorageOrNull();
  if (!key || !store) return null;
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

export function writeUserLocalItem(key: string | null, value: string): boolean {
  const store = localStorageOrNull();
  if (!key || !store) return false;
  try {
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeUserLocalItem(key: string | null): void {
  const store = localStorageOrNull();
  if (!key || !store) return;
  try {
    store.removeItem(key);
  } catch {
    // Storage unavailable: nothing to remove.
  }
}

/** Keeps at most `max` entries, retaining the most recently written (`at` descending). */
export function pruneTimedEntries<T extends { at: number }>(
  entries: Record<string, T>,
  max: number,
): Record<string, T> {
  const list = Object.entries(entries);
  if (list.length <= max) return entries;
  return Object.fromEntries(list.sort(([, a], [, b]) => b.at - a.at).slice(0, Math.max(0, max)));
}

/** Removes every `localStorage` key matching `predicate` in one pass. Never throws. */
export function removeLocalStorageKeysMatching(predicate: (key: string) => boolean): void {
  const store = localStorageOrNull();
  if (!store) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key && predicate(key)) keys.push(key);
    }
    for (const key of keys) store.removeItem(key);
  } catch {
    // Storage unavailable: nothing to remove.
  }
}

/** Matches `<serverId>:<userId>` scope keys owned by `userId`. */
export function isScopeKeyForUser(scopeKey: string, userId: string): boolean {
  if (!userId) return false;
  const sep = scopeKey.indexOf(":");
  return sep > 0 && scopeKey.slice(sep + 1) === userId;
}

/**
 * Removes every `:<userId>` scope from a persisted multi-user Zustand store key
 * in `localStorage` without clobbering other users' scopes written by other tabs.
 * Deletes the key completely once no scopes remain.
 */
export function pruneMultiUserScopedStore(storageKey: string, userId: string): void {
  const store = localStorageOrNull();
  if (!store || !userId) return;
  try {
    const raw = store.getItem(storageKey);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { state?: { scopes?: unknown }; version?: unknown } | null;
    const scopes = parsed?.state?.scopes;
    if (!scopes || typeof scopes !== "object" || Array.isArray(scopes)) return;
    const entries = Object.entries(scopes as Record<string, unknown>);
    const kept = entries.filter(([scopeKey]) => !isScopeKeyForUser(scopeKey, userId));
    if (kept.length === 0) {
      store.removeItem(storageKey);
      return;
    }
    if (kept.length === entries.length) return;
    store.setItem(
      storageKey,
      JSON.stringify({
        ...parsed,
        state: { ...parsed.state, scopes: Object.fromEntries(kept) },
      }),
    );
  } catch {
    // Corrupt or inaccessible storage: fail open.
  }
}

function matchesUserLegacyKey(key: string, userId: string, encodedUserId: string): boolean {
  for (const prefix of LEGACY_USER_PREFIXES) {
    if (key === `${prefix}${userId}` || key.startsWith(`${prefix}${userId}:`)) return true;
    if (encodedUserId !== userId && (key === `${prefix}${encodedUserId}` || key.startsWith(`${prefix}${encodedUserId}:`))) {
      return true;
    }
  }
  for (const prefix of LEGACY_SERVER_THEN_USER_PREFIXES) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    if (isScopeKeyForUser(rest, userId)) return true;
  }
  return false;
}

const forgetListeners = new Set<(userId: string) => void>();

/** Registers an in-memory cache/store listener to reset when `userId`'s local storage is swept. */
export function onUserLocalStoreForgotten(listener: (userId: string) => void): () => void {
  forgetListeners.add(listener);
  return () => forgetListeners.delete(listener);
}

/**
 * Sign-out / account-switch sweep: removes all `raft:u:<userId>:*` entries and
 * known legacy per-user localStorage memories for `userId`, prunes `userId`'s
 * scopes from shared multi-user stores, clears unscoped place memory, and
 * notifies mounted in-memory subscribers.
 */
export function forgetUserLocalStore(
  userId: string | null | undefined,
  options: { clearUnscopedPlaces?: boolean } = {},
): void {
  const clearPlaces = options.clearUnscopedPlaces ?? Boolean(userId);
  if (userId) {
    const encodedUserId = encodeURIComponent(userId);
    const canonicalPrefix = `${USER_LOCAL_STORE_PREFIX}${encodedUserId}:`;
    removeLocalStorageKeysMatching(
      (key) => key.startsWith(canonicalPrefix) || matchesUserLegacyKey(key, userId, encodedUserId),
    );
    for (const storageKey of MULTI_USER_SCOPED_STORE_KEYS) {
      pruneMultiUserScopedStore(storageKey, userId);
    }
    for (const listener of [...forgetListeners]) {
      try {
        listener(userId);
      } catch {
        // Isolate subscriber failures so sign-out cleanup always completes.
      }
    }
  }
  if (clearPlaces) forgetRememberedPlaces();
}
