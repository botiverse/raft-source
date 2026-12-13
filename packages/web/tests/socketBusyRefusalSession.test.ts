import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { vi } from "vitest";

// Node environment: only storage and a minimal window are needed by the
// session logic under test (api/socket.ts reads tokens from localStorage).
class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
  clear() { this.map.clear(); }
}
const storage = new MemoryStorage();
const locationShim = { pathname: "/", hash: "", search: "", origin: "http://localhost", href: "http://localhost/" };
Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
Object.defineProperty(globalThis, "location", { value: locationShim, configurable: true });
Object.defineProperty(globalThis, "window", {
  value: {
    localStorage: storage,
    location: locationShim,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  },
  configurable: true,
});

// What socket.io-client does with a handshake the server refuses (503
// server_busy from reconnect admission, or server_draining): the transport
// fails and the socket emits `connect_error` with a transport message, never
// a middleware message. The fake stands in for the client; the session logic
// under test is the real api/socket.ts.
class FakeManager extends EventEmitter {}
class FakeClientSocket extends EventEmitter {
  connected = false;
  auth: unknown = null;
  id: string | undefined = undefined;
  readonly io = new FakeManager();
  connectCalls = 0;
  connect() { this.connectCalls += 1; return this; }
  disconnect() { return this; }
}
const created: FakeClientSocket[] = [];
vi.mock("socket.io-client", () => ({
  io: () => {
    const socket = new FakeClientSocket();
    created.push(socket);
    return socket;
  },
}));

const { connectSocket, resetSocket } = await import("../src/api/socket");
const { __resetSocketDowntimeForTests, socketDownForMs } = await import("../src/api/socketDowntime");
const { useAuthStore } = await import("../src/store/authStore");

/**
 * Reconnect admission (#raft-botiverse-deployment:#304), web side: while a
 * busy task refuses the handshake, the page must stay the signed-in page that
 * is reconnecting (its last data on screen, live updates paused), exactly as
 * for a draining task, and never turn into the sign-in page. The web has no
 * separate socket-status UI: the only way a socket failure changes the page
 * is the auth recovery in api/socket.ts (refresh, then logout on a dead
 * session), so that is what this pins.
 */
test("a refused handshake (busy or draining) keeps the session: no token refresh, no logout, the socket keeps reconnecting and counts its downtime", async () => {
  __resetSocketDowntimeForTests();
  // A fresh access token: the reconnect_attempt hook keeps it as is.
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3_600 })).toString("base64url");
  localStorage.setItem("slock_access_token", `h.${payload}.s`);
  localStorage.setItem("slock_refresh_token", "r");
  const logout = vi.fn();
  const refreshAccessToken = vi.fn(async () => true);
  const saved = useAuthStore.getState();
  useAuthStore.setState({ logout, refreshAccessToken } as never);
  try {
    connectSocket();
    const socket = created.at(-1)!;
    assert.equal(socket.connectCalls, 1);
    assert.notEqual(socketDownForMs(), null, "the page knows the socket is down from its first attempt");

    // socket.io-client's messages for a failed transport handshake (WebSocket-only client).
    for (const message of ["websocket error", "websocket error", "xhr poll error"]) {
      socket.emit("connect_error", new Error(message));
      socket.io.emit("reconnect_attempt");
      await Promise.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(refreshAccessToken.mock.calls.length, 0, "not mistaken for an expired token");
    assert.equal(logout.mock.calls.length, 0, "never signed out: no sign-in page");
    assert.equal(socket.listenerCount("connect_error"), 1, "the client keeps its own reconnection running");

    socket.connected = true;
    socket.emit("connect");
    assert.equal(socketDownForMs(), null, "connected again: the page reads as usual");
  } finally {
    resetSocket();
    useAuthStore.setState(saved, true);
    localStorage.clear();
    __resetSocketDowntimeForTests();
  }
});
