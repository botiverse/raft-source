import {
  HEARTBEAT_SCOPES_SET_EVENT,
  parseHeartbeatScopeChannelIds,
  type HeartbeatPayload,
} from "@botiverse/raft-shared";

export interface AuthorizedHeartbeatScope {
  channelId: string;
  storageChannelId: string;
}

export interface HeartbeatScopesSocket {
  connected: boolean;
  on: (event: string, handler: (body: unknown) => void) => unknown;
  emit: (event: string, payload: HeartbeatPayload) => unknown;
}

export interface HeartbeatScopesDeps {
  serverId: string;
  getMaxSeq: (serverId: string) => number;
  getChannelMaxSeqs: (serverId: string, channelIds: readonly string[]) => Promise<Record<string, number> | null>;
  authorizeScope: (channelId: string) => Promise<AuthorizedHeartbeatScope | null>;
  readChannelMaxSeqFromDb: (storageChannelId: string) => Promise<number>;
  seedChannelMaxSeq: (serverId: string, channelId: string, seq: number) => void;
  now?: () => number;
  /** Max time to wait for `getChannelMaxSeqs` before emitting a plain heartbeat without `scopeSeqs`. */
  scopeReadTimeoutMs?: number;
}

export interface HeartbeatScopesController {
  emitHeartbeat: () => Promise<void>;
  getVisibleScopes: () => readonly string[];
  dispose: () => void;
}

/**
 * Per-socket handler for `heartbeat:scopes` and `heartbeat` payload assembly
 * (#proj-frontend:#138).
 *
 * - Client-reported visible scopes are capped (`HEARTBEAT_SCOPES_MAX_IDS`) and
 *   authorized with the same read check as `GET /api/messages/sync`.
 * - Heartbeat ticks read only Redis/memory (`getChannelMaxSeqs`) — never the DB.
 * - Cold cache misses are seeded once best-effort when scopes are registered,
 *   using authoritative DB `MAX(seq)` on `idx_messages_channel_seq`.
 * - Missing scope entries or Redis errors omit those keys so the client falls
 *   back to server-wide `seq` (never misses a message).
 */
export const HEARTBEAT_SCOPES_MAX_UPDATES_PER_MINUTE = 60;
const HEARTBEAT_SCOPES_RATE_WINDOW_MS = 60_000;
export const HEARTBEAT_SCOPE_READ_TIMEOUT_MS = 200;

export function attachHeartbeatScopesHandler(
  socket: HeartbeatScopesSocket,
  deps: HeartbeatScopesDeps,
): HeartbeatScopesController {
  const now = deps.now ?? Date.now;
  const scopeReadTimeoutMs = deps.scopeReadTimeoutMs ?? HEARTBEAT_SCOPE_READ_TIMEOUT_MS;
  let visibleScopes: string[] = [];
  let scopesGeneration = 0;
  let disposed = false;
  let scopeReadInFlight = false;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const updateTimestampsMs: number[] = [];

  const allowScopeUpdate = (): boolean => {
    const cutoff = now() - HEARTBEAT_SCOPES_RATE_WINDOW_MS;
    while (updateTimestampsMs.length > 0 && updateTimestampsMs[0]! <= cutoff) {
      updateTimestampsMs.shift();
    }
    if (updateTimestampsMs.length >= HEARTBEAT_SCOPES_MAX_UPDATES_PER_MINUTE) return false;
    updateTimestampsMs.push(now());
    return true;
  };

  const seedMissingScopes = async (
    authorized: readonly AuthorizedHeartbeatScope[],
    gen: number,
  ): Promise<void> => {
    try {
      const existing = await deps.getChannelMaxSeqs(
        deps.serverId,
        authorized.map((entry) => entry.channelId),
      );
      if (!existing || disposed || gen !== scopesGeneration) return;
      const missing = authorized.filter((entry) => !Object.hasOwn(existing, entry.channelId));
      if (missing.length === 0) return;
      for (const entry of missing) {
        if (disposed || gen !== scopesGeneration) return;
        try {
          const seq = await deps.readChannelMaxSeqFromDb(entry.storageChannelId);
          if (!disposed) deps.seedChannelMaxSeq(deps.serverId, entry.channelId, seq);
        } catch {
          // Best-effort seed: leaving the key absent simply keeps server-wide seq fallback.
        }
      }
    } catch {
      // Redis/cache read error: keep fail-safe server-wide seq fallback.
    }
  };

  socket.on(HEARTBEAT_SCOPES_SET_EVENT, (body: unknown) => {
    if (disposed || !allowScopeUpdate()) return;
    const requestedIds = parseHeartbeatScopeChannelIds(body);
    scopesGeneration += 1;
    const gen = scopesGeneration;
    if (requestedIds.length === 0) {
      visibleScopes = [];
      return;
    }

    void (async () => {
      const authorized: AuthorizedHeartbeatScope[] = [];
      for (const channelId of requestedIds) {
        if (disposed || gen !== scopesGeneration || !socket.connected) return;
        try {
          const resolved = await deps.authorizeScope(channelId);
          if (resolved) authorized.push(resolved);
        } catch {
          // Authorization failures fail closed: drop the scope.
        }
      }
      if (disposed || gen !== scopesGeneration || !socket.connected) return;
      visibleScopes = authorized.map((entry) => entry.channelId);
      if (authorized.length > 0) {
        void seedMissingScopes(authorized, gen);
      }
    })();
  });

  const readScopeSeqsBounded = (scopes: readonly string[]): Promise<Record<string, number> | null> => {
    scopeReadInFlight = true;
    const readPromise = deps.getChannelMaxSeqs(deps.serverId, scopes)
      .catch(() => null)
      .finally(() => {
        scopeReadInFlight = false;
      });
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (settled) return;
        settled = true;
        resolve(null);
      }, scopeReadTimeoutMs);
      pendingTimers.add(timer);
      void readPromise.then((result) => {
        clearTimeout(timer);
        pendingTimers.delete(timer);
        if (settled) return;
        settled = true;
        resolve(result);
      });
    });
  };

  const emitHeartbeat = async (): Promise<void> => {
    if (disposed || !socket.connected) return;
    const scopes = visibleScopes;
    if (scopes.length === 0 || scopeReadInFlight) {
      socket.emit("heartbeat", { seq: deps.getMaxSeq(deps.serverId), ts: now() });
      return;
    }
    const scopeSeqs = await readScopeSeqsBounded(scopes);
    if (disposed || !socket.connected) return;
    const payload: HeartbeatPayload = {
      seq: deps.getMaxSeq(deps.serverId),
      ts: now(),
      ...(scopeSeqs && Object.keys(scopeSeqs).length > 0 ? { scopeSeqs } : {}),
    };
    socket.emit("heartbeat", payload);
  };

  return {
    emitHeartbeat,
    getVisibleScopes: () => visibleScopes,
    dispose: () => {
      disposed = true;
      scopesGeneration += 1;
      visibleScopes = [];
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
    },
  };
}
