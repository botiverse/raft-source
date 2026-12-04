import { currentTimeMs } from "@botiverse/raft-shared";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  normalizeSearchEntityUsage,
  recordSearchEntityOpen,
} from "../features/search/searchHome";
import type { SearchEntityUsage } from "../features/search/searchHome";
import {
  createSafeLocalStorage,
  isScopeKeyForUser,
  onUserLocalStoreForgotten,
  pruneMultiUserScopedStore,
} from "./userLocalStore";

const SEARCH_ENTITY_USAGE_STORE_KEY = "raft:search-entity-usage-store:v1";
const SEARCH_ENTITY_USAGE_SCOPE_LIMIT = 32;
let suppressPersist = false;
const baseStorage = createSafeLocalStorage();
const dynamicLocalStorage = {
  getItem: (name: string) => baseStorage.getItem(name),
  setItem: (name: string, value: string) => {
    if (!suppressPersist) baseStorage.setItem(name, value);
  },
  removeItem: (name: string) => baseStorage.removeItem(name),
};

interface SearchEntityUsageScope {
  usage: SearchEntityUsage;
  lastTouchedAt: number;
}

interface SearchEntityUsageState {
  scopes: Record<string, SearchEntityUsageScope>;
  recordOpen: (scopeKey: string, entityKey: string, openedAt?: number) => void;
  replaceScope: (scopeKey: string, usage: SearchEntityUsage, touchedAt?: number) => void;
  forgetUser: (userId: string) => void;
}

export function getSearchEntityUsageScopeKey(
  serverId: string | null | undefined,
  userId: string | null | undefined,
): string | null {
  if (!serverId || !userId) return null;
  return `${serverId}:${userId}`;
}

function normalizeScopes(rawScopes: unknown, now: number): Record<string, SearchEntityUsageScope> {
  if (!rawScopes || typeof rawScopes !== "object" || Array.isArray(rawScopes)) return {};
  return Object.fromEntries(Object.entries(rawScopes as Record<string, unknown>)
    .filter(([scopeKey, rawScope]) => (
      scopeKey.length > 0
      && scopeKey.length <= 401
      && rawScope !== null
      && typeof rawScope === "object"
      && !Array.isArray(rawScope)
    ))
    .map(([scopeKey, rawScope]) => {
      const scope = rawScope as Record<string, unknown>;
      const lastTouchedAt = typeof scope.lastTouchedAt === "number" && Number.isFinite(scope.lastTouchedAt)
        ? scope.lastTouchedAt
        : 0;
      return [scopeKey, {
        usage: normalizeSearchEntityUsage(scope.usage, now),
        lastTouchedAt,
      }] as const;
    })
    .filter(([, scope]) => Object.keys(scope.usage).length > 0)
    .sort((left, right) => right[1].lastTouchedAt - left[1].lastTouchedAt)
    .slice(0, SEARCH_ENTITY_USAGE_SCOPE_LIMIT));
}

function updateScope(
  scopes: Record<string, SearchEntityUsageScope>,
  scopeKey: string,
  usage: SearchEntityUsage,
  touchedAt: number,
): Record<string, SearchEntityUsageScope> {
  return normalizeScopes({
    ...scopes,
    [scopeKey]: { usage, lastTouchedAt: touchedAt },
  }, touchedAt);
}

export const useSearchEntityUsageStore = create<SearchEntityUsageState>()(persist(
  (set, get) => ({
    scopes: {},
    recordOpen: (scopeKey, entityKey, openedAt = currentTimeMs()) => set((state) => ({
      scopes: updateScope(
        state.scopes,
        scopeKey,
        recordSearchEntityOpen(state.scopes[scopeKey]?.usage ?? {}, entityKey, openedAt),
        openedAt,
      ),
    })),
    replaceScope: (scopeKey, usage, touchedAt = currentTimeMs()) => set((state) => ({
      scopes: updateScope(state.scopes, scopeKey, usage, touchedAt),
    })),
    forgetUser: (userId) => {
      const entries = Object.entries(get().scopes);
      const kept = entries.filter(([scopeKey]) => !isScopeKeyForUser(scopeKey, userId));
      if (kept.length !== entries.length) {
        suppressPersist = true;
        try {
          set({ scopes: Object.fromEntries(kept) });
        } finally {
          suppressPersist = false;
        }
      }
      pruneMultiUserScopedStore(SEARCH_ENTITY_USAGE_STORE_KEY, userId);
    },
  }),
  {
    name: SEARCH_ENTITY_USAGE_STORE_KEY,
    storage: createJSONStorage(() => dynamicLocalStorage),
    partialize: (state) => ({ scopes: state.scopes }),
    merge: (persistedState, currentState) => ({
      ...currentState,
      scopes: normalizeScopes(
        (persistedState as Partial<SearchEntityUsageState> | undefined)?.scopes,
        currentTimeMs(),
      ),
    }),
  },
));

onUserLocalStoreForgotten((userId) => {
  useSearchEntityUsageStore.getState().forgetUser(userId);
});
