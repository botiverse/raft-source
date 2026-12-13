/**
 * Memory-only Raft dictation v3 reusable 1-hour token & warm WebSocket pool
 * manager (`#wg-live:#62`, `#wg-live:#64`).
 *
 * Loaded strictly inside the lazy `voiceDictationEngine` chunk (0 KB cold boot).
 *
 * Security & lifecycle invariants (Tenny `#wg-live:#62`):
 * - Strictly in-memory (`Map` inside `@holtjs/live/dictation` keyed by
 *   `(serverId, userId)`): NEVER persists tokens to `localStorage`,
 *   `sessionStorage`, IndexedDB, cookies, disk, or URL query strings, and
 *   NEVER logs token values.
 * - Immediately wipes ALL tokens & warm sockets on logout / account switch /
 *   401 session clear (`notifyVoiceDictationSessionCleared` + `useAuthStore`).
 * - Immediately evicts ALL scopes for a user on any personal-dictionary edit,
 *   delete, clear, or settings change (`notifyVoiceDictationDictionaryChanged`),
 *   since personal dictionary `hot` terms are signed into the 1-hour token at
 *   mint time.
 * - Immediately evicts a server's scope on server leave/delete/removal
 *   (`notifyVoiceDictationServerRemoved` + `useServerStore`), and closes idle
 *   warm sockets on active-server switch (`server_switched`) or tab hide
 *   (`document.visibilityState === "hidden"`) while keeping valid 1-hour tokens
 *   in memory.
 */
import { createDictationReusablePool } from "@holtjs/live/dictation";
import type {
  DictationPermitRequester,
  DictationReusablePool,
  DictationReusablePoolDeps,
} from "@holtjs/live/dictation";
import { useAuthStore } from "../../store/authStore";
import {
  getServerFeatureFlagSnapshot,
  readServerFeatureFlag,
  subscribeServerFeatureFlags,
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY,
} from "../../store/serverFeatureFlags";
import type { RegisteredServerFeatureFlagKey } from "../../store/serverFeatureFlags";
import { useServerStore } from "../../store/serverStore";
import { registerVoiceDictationReusablePoolLifecycleListener } from "../../store/voiceDictationReusablePoolSignals";
import {
  allowInsecureLocalhostDictationEndpoint,
  createRaftDictationPermitRequester,
} from "./voiceDictationDirectPermit";

export interface ManagedVoiceDictationReusablePool {
  readonly pool: DictationReusablePool;
  /** Prewarm 1-hour reusable token & warm WS for `(serverId, userId)` (never throws). */
  prewarm: (params: {
    serverId: string;
    userId: string;
    requestPermit?: DictationPermitRequester;
    openWarmStream?: boolean;
  }) => Promise<boolean>;
  /** Record `(serverId, userId)` as an active scope tracked for user/server-level invalidation. */
  trackScope: (serverId: string, userId: string) => string;
  /** Invalidate every cached scope belonging to `userId` (e.g. personal dictionary updated). */
  invalidateUser: (userId: string | null, reason?: string) => void;
  /** Invalidate every cached scope belonging to `serverId` (e.g. server left/deleted/removed). */
  invalidateServer: (serverId: string, reason?: string) => void;
  /** Close idle warm sockets across all scopes while retaining valid 1-hour tokens in memory. */
  closeWarmStreams: (reason?: string) => void;
  /** Wipe all cached tokens, cooldowns, in-flight mints, and warm streams across all scopes. */
  clearAll: (reason?: string) => void;
  /** Detach store/DOM/signal subscriptions and wipe all pool state. */
  dispose: () => void;
}

/** Deterministic, collision-free opaque scope key for `(serverId, userId)`. */
export function buildVoiceDictationReusableScopeKey(serverId: string, userId: string): string {
  return `${encodeURIComponent(serverId)}:${encodeURIComponent(userId)}`;
}

interface TrackedScopeMeta {
  readonly serverId: string;
  readonly userId: string;
}

interface AuthSnapshotLike {
  readonly user: { readonly id: string } | null;
}

interface ServerSnapshotLike {
  readonly current: { readonly id: string } | null;
  readonly servers: ReadonlyArray<{ readonly id: string }>;
}

interface VisibilityDocumentLike {
  readonly visibilityState?: string;
  addEventListener: (type: "visibilitychange", listener: () => void) => void;
  removeEventListener: (type: "visibilitychange", listener: () => void) => void;
}

export interface ManagedVoiceDictationReusablePoolDeps {
  pool?: DictationReusablePool;
  poolDeps?: DictationReusablePoolDeps;
  getAuthSnapshot?: () => AuthSnapshotLike;
  subscribeAuth?: (listener: (state: AuthSnapshotLike) => void) => () => void;
  getServerSnapshot?: () => ServerSnapshotLike;
  subscribeServers?: (listener: (state: ServerSnapshotLike) => void) => () => void;
  subscribeFeatureFlags?: (listener: () => void) => () => void;
  readFeatureFlag?: (serverId: string, key: RegisteredServerFeatureFlagKey) => boolean;
  isFeatureFlagResolved?: (serverId: string) => boolean;
  visibilityDocument?: VisibilityDocumentLike | null;
  registerSignals?: typeof registerVoiceDictationReusablePoolLifecycleListener;
}

function collectJoinedServerIds(snapshot: ServerSnapshotLike): Set<string> {
  const ids = new Set<string>();
  if (snapshot.current?.id) ids.add(snapshot.current.id);
  for (const server of snapshot.servers) {
    if (server.id) ids.add(server.id);
  }
  return ids;
}

/**
 * Create a lifecycle-bound memory-only dictation reusable pool manager.
 * Separated as a pure factory so unit tests can inject fake sockets, clocks,
 * stores, and visibility documents deterministically.
 */
export function createManagedVoiceDictationReusablePool(
  deps: ManagedVoiceDictationReusablePoolDeps = {},
): ManagedVoiceDictationReusablePool {
  const pool = deps.pool ?? createDictationReusablePool({
    allowInsecureLocalhost: allowInsecureLocalhostDictationEndpoint(),
    ...deps.poolDeps,
  });
  const trackedScopes = new Map<string, TrackedScopeMeta>();
  const observedReusableFlagOn = new Set<string>();
  const observedDictationFlagOn = new Set<string>();

  const readFeatureFlag = deps.readFeatureFlag ?? ((serverId, key) => readServerFeatureFlag(serverId, key));
  const isFeatureFlagResolved = deps.isFeatureFlagResolved ?? ((serverId) => getServerFeatureFlagSnapshot(serverId).resolved);

  const trackScope = (serverId: string, userId: string): string => {
    const scopeKey = buildVoiceDictationReusableScopeKey(serverId, userId);
    trackedScopes.set(scopeKey, { serverId, userId });
    if (readFeatureFlag(serverId, VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY)) {
      observedReusableFlagOn.add(serverId);
    }
    if (readFeatureFlag(serverId, VOICE_DICTATION_FEATURE_FLAG_KEY)) {
      observedDictationFlagOn.add(serverId);
    }
    return scopeKey;
  };

  const invalidateUser = (userId: string | null, reason = "dictionary_updated"): void => {
    if (!userId) {
      trackedScopes.clear();
      observedReusableFlagOn.clear();
      observedDictationFlagOn.clear();
      pool.clearAll(reason);
      return;
    }
    for (const [scopeKey, meta] of [...trackedScopes.entries()]) {
      if (meta.userId === userId) {
        trackedScopes.delete(scopeKey);
        pool.invalidateScope(scopeKey, reason);
      }
    }
  };

  const invalidateServer = (serverId: string, reason = "server_removed"): void => {
    if (!serverId) return;
    observedReusableFlagOn.delete(serverId);
    observedDictationFlagOn.delete(serverId);
    for (const [scopeKey, meta] of [...trackedScopes.entries()]) {
      if (meta.serverId === serverId) {
        trackedScopes.delete(scopeKey);
        pool.invalidateScope(scopeKey, reason);
      }
    }
  };

  const closeWarmStreams = (reason = "hidden"): void => {
    pool.closeWarmStreams(reason);
  };

  const clearAll = (reason = "logout"): void => {
    trackedScopes.clear();
    observedReusableFlagOn.clear();
    observedDictationFlagOn.clear();
    pool.clearAll(reason);
  };

  const registerSignals = deps.registerSignals ?? registerVoiceDictationReusablePoolLifecycleListener;
  const detachSignals = registerSignals({
    onInvalidateUser: (userId, reason) => invalidateUser(userId, reason),
    onInvalidateServer: (serverId, reason) => invalidateServer(serverId, reason),
    onClearAll: (reason) => clearAll(reason),
  });

  const getAuthSnapshot = deps.getAuthSnapshot ?? (() => useAuthStore.getState());
  const subscribeAuth = deps.subscribeAuth ?? ((listener) => useAuthStore.subscribe((s) => listener(s)));
  let observedUserId: string | null = getAuthSnapshot().user?.id ?? null;
  const detachAuth = subscribeAuth((state) => {
    const nextUserId = state.user?.id ?? null;
    if (nextUserId === observedUserId) return;
    observedUserId = nextUserId;
    clearAll(nextUserId ? "account_switched" : "logout");
  });

  const getServerSnapshot = deps.getServerSnapshot ?? (() => useServerStore.getState());
  const subscribeServers = deps.subscribeServers ?? ((listener) => useServerStore.subscribe((s) => listener(s)));
  const initialServers = getServerSnapshot();
  let observedCurrentServerId: string | null = initialServers.current?.id ?? null;
  let observedJoinedServerIds = collectJoinedServerIds(initialServers);
  const detachServers = subscribeServers((state) => {
    const nextCurrentServerId = state.current?.id ?? null;
    const nextJoinedServerIds = collectJoinedServerIds(state);

    for (const prevServerId of observedJoinedServerIds) {
      if (!nextJoinedServerIds.has(prevServerId)) {
        invalidateServer(prevServerId, "server_removed");
      }
    }

    if (
      observedCurrentServerId !== null
      && nextCurrentServerId !== observedCurrentServerId
    ) {
      // Free the previous server's idle warm WS (respecting holt-live's 3-stream cap)
      // while keeping valid 1-hour tokens for joined servers in memory.
      closeWarmStreams("server_switched");
    }

    observedCurrentServerId = nextCurrentServerId;
    observedJoinedServerIds = nextJoinedServerIds;
  });

  // Immediately evict cached reusable tokens & close warm WebSockets whenever
  // `dictation_reusable_permit_v0` (or `voice_dictation_v1`) flips OFF for a
  // server, including live `server:features-changed` / focus re-reads
  // (`#wg-live:#62`, Tenny msg=7a71977b).
  const subscribeFeatureFlags = deps.subscribeFeatureFlags ?? subscribeServerFeatureFlags;
  const detachFeatureFlags = subscribeFeatureFlags(() => {
    const trackedServerIds = new Set<string>();
    for (const meta of trackedScopes.values()) {
      trackedServerIds.add(meta.serverId);
    }
    for (const serverId of trackedServerIds) {
      const reusableOn = readFeatureFlag(serverId, VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY);
      const dictationOn = readFeatureFlag(serverId, VOICE_DICTATION_FEATURE_FLAG_KEY);
      const resolved = isFeatureFlagResolved(serverId);
      if (reusableOn) {
        observedReusableFlagOn.add(serverId);
      }
      if (dictationOn) {
        observedDictationFlagOn.add(serverId);
      }
      const reusableTurnedOff = !reusableOn && (observedReusableFlagOn.has(serverId) || resolved);
      const dictationTurnedOff = !dictationOn && observedDictationFlagOn.has(serverId);
      if (reusableTurnedOff || dictationTurnedOff) {
        invalidateServer(serverId, "reusable_flag_disabled");
      }
    }
  });

  const doc = deps.visibilityDocument !== undefined
    ? deps.visibilityDocument
    : (typeof document !== "undefined" ? document : null);
  const onVisibilityChange = () => {
    if (doc?.visibilityState === "hidden") {
      closeWarmStreams("hidden");
    }
  };
  doc?.addEventListener("visibilitychange", onVisibilityChange);

  return {
    pool,
    trackScope,
    prewarm: async ({ serverId, userId, requestPermit, openWarmStream }) => {
      if (!serverId || !userId) return false;
      if (doc?.visibilityState === "hidden" && openWarmStream !== false) {
        return false;
      }
      const scopeKey = trackScope(serverId, userId);
      const requester = requestPermit ?? createRaftDictationPermitRequester({ serverId });
      return pool.prewarm(scopeKey, requester, {
        ...(openWarmStream !== undefined ? { openWarmStream } : {}),
      });
    },
    invalidateUser,
    invalidateServer,
    closeWarmStreams,
    clearAll,
    dispose: () => {
      detachSignals();
      detachAuth();
      detachServers();
      detachFeatureFlags();
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
      clearAll("disposed");
    },
  };
}

let sharedManagedPool: ManagedVoiceDictationReusablePool | null = null;

/** Return the process-wide memory-only dictation v3 reusable pool singleton. */
export function getSharedVoiceDictationReusablePool(): ManagedVoiceDictationReusablePool {
  if (!sharedManagedPool) {
    sharedManagedPool = createManagedVoiceDictationReusablePool();
  }
  return sharedManagedPool;
}

/** Prewarm the shared 1-hour reusable token + warm WS for `(serverId, userId)` (never throws). */
export function prewarmSharedVoiceDictationReusableStream(params: {
  serverId: string;
  userId: string;
  requestPermit?: DictationPermitRequester;
}): Promise<boolean> {
  return getSharedVoiceDictationReusablePool().prewarm(params);
}

/** Test helper: dispose and reset the shared singleton pool between tests. */
export function resetSharedVoiceDictationReusablePoolForTests(): void {
  if (sharedManagedPool) {
    sharedManagedPool.dispose();
    sharedManagedPool = null;
  }
}
