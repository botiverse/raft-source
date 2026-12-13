import {
  shouldRetryAuthRestore,
} from "./authRestoreMachine";
import type {
  AuthRestoreState,
} from "./authRestoreMachine";

export function shouldRecoverAuthOnBrowserSignal(params: {
  visible: boolean;
  online: boolean;
  initialized: boolean;
  restoreState: AuthRestoreState;
  hasStoredSession: boolean;
}): boolean {
  if (!params.visible || !params.online) return false;
  return shouldRetryAuthRestore({
    initialized: params.initialized,
    restoreState: params.restoreState,
    hasStoredSession: params.hasStoredSession,
  });
}

/**
 * Safety valve for the reconnect admission gate (#raft-botiverse-deployment:#304).
 * While the socket is down, the page's own rereads (unread counts, sync pull,
 * sidebar order, the visible conversations, agents, machines, the cross-server
 * unread summary) wait for the reconnect, whose `rooms:joined` reads them
 * anyway: during a deploy a server task busy recovering other sessions refuses
 * the handshake (503 server_busy) and the same reads fired at it then are the
 * load the gate holds back. The browser cannot see why a handshake failed, so
 * past this long down the page reads as it did before the gate. It is longer
 * than the slowest expected admission wait (~2 min: ~800 sessions per batch
 * through 30 slots at 4-5 s each).
 */
export const SOCKET_DOWN_REREAD_AFTER_MS = 3 * 60_000;

/**
 * Whether the page's own rereads run now. `socketDownForMs`: how long the
 * socket has not been connected (api/socket.ts socketDownForMs), null when
 * connected or never asked to connect: then they always run.
 */
export function shouldRereadWithSocketDown(socketDownForMs: number | null): boolean {
  return socketDownForMs === null || socketDownForMs >= SOCKET_DOWN_REREAD_AFTER_MS;
}

export function getLiveSessionRecoveryPlan(params: {
  visible: boolean;
  online: boolean;
  hasStoredSession: boolean;
  socketConnected: boolean;
  /** See shouldRereadWithSocketDown. */
  socketDownForMs: number | null;
}): {
  reconnectSocket: boolean;
  reloadLiveData: boolean;
} {
  if (!params.visible || !params.online || !params.hasStoredSession) {
    return {
      reconnectSocket: false,
      reloadLiveData: false,
    };
  }

  return {
    reconnectSocket: !params.socketConnected,
    // Socket down: the reconnect's rooms:joined reads them, unless it has been down too long.
    reloadLiveData: params.socketConnected || shouldRereadWithSocketDown(params.socketDownForMs),
  };
}

/**
 * Defense-in-depth periodic status reconcile (cache-coherence contract CC-006,
 * client side: realtime push is best-effort; a periodic pull converges a status
 * that latched because no edge event repaired it).
 *
 * This is the narrow gap that the other two repair paths do NOT cover:
 *   - `getLiveSessionRecoveryPlan` (visibilitychange / focus / online) repairs
 *     when the user leaves and returns to the tab — but never fires on a tab
 *     that stays focused;
 *   - the heartbeat circuit breaker forces a socket reconnect only on prolonged
 *     silence — but not when the socket is alive and still delivering OTHER
 *     events while a single status sits latched.
 * So this reconcile fires only when the tab is visible, online, has a session,
 * AND the socket is connected (the socket-down case is already owned by the
 * reconnect + recoverLiveSession path). It is intentionally low-frequency; the
 * caller drives the cadence (a long interval) — this function only gates it.
 */
export function planStatusReconcile(params: {
  visible: boolean;
  online: boolean;
  hasStoredSession: boolean;
  socketConnected: boolean;
}): { reconcile: boolean } {
  if (!params.visible || !params.online || !params.hasStoredSession) {
    return { reconcile: false };
  }
  if (!params.socketConnected) {
    // Socket-down recovery (reconnect + reload) is owned by the heartbeat
    // breaker and recoverLiveSession; don't double-pull here.
    return { reconcile: false };
  }
  return { reconcile: true };
}
