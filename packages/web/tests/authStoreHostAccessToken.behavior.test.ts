import assert from "node:assert/strict";

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: new MemoryStorage(),
});

const { useServerStore } = await import("../src/store/serverStore");
const { getSocket } = await import("../src/api/socket");
const { applyHostAccessOnlyToken, useAuthStore } = await import("../src/store/authStore");

afterEach(() => {
  getSocket().close();
  localStorage.clear();
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null });
  useServerStore.setState({ current: null });
});

test("host access-only commit updates Zustand and cached socket auth without consuming RT", () => {
  localStorage.setItem("slock_access_token", "access-new");
  localStorage.setItem("slock_refresh_token", "must-remain-untouched");
  useAuthStore.setState({
    user: { id: "account-1" } as never,
    accessToken: "access-old",
    refreshToken: "must-be-cleared",
  });
  useServerStore.setState({ current: { id: "server-1" } as never });
  const socket = getSocket();
  const oldAuth = socket.auth;

  applyHostAccessOnlyToken("access-new");

  assert.equal(useAuthStore.getState().accessToken, "access-new");
  assert.equal(useAuthStore.getState().refreshToken, null);
  assert.equal(
    localStorage.getItem("slock_refresh_token"),
    "must-remain-untouched",
    "host rotation must not read, rewrite, or clear persisted refresh-token state",
  );
  assert.notEqual(socket.auth, oldAuth);
  assert.deepEqual(socket.auth, {
    token: "access-new",
    serverId: "server-1",
    clientKind: "web",
    capabilities: ["agent_activity_subscriptions_v1"],
  });

  const updatedAuth = socket.auth;
  applyHostAccessOnlyToken("access-new");
  assert.equal(socket.auth, updatedAuth, "duplicate token must not churn socket auth or reconnect");
});

test("authStore initializes tokens and restoreState across stored, partial, and blocked localStorage", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    // 1. Both tokens present -> restoring_auth
    const both = new MemoryStorage();
    both.setItem("slock_access_token", "at-1");
    both.setItem("slock_refresh_token", "rt-1");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: both });
    vi.resetModules();
    const withBoth = await import("../src/store/authStore");
    assert.equal(withBoth.useAuthStore.getState().accessToken, "at-1");
    assert.equal(withBoth.useAuthStore.getState().refreshToken, "rt-1");
    assert.equal(withBoth.useAuthStore.getState().restoreState, "restoring_auth");

    // 2. Access-only or refresh-only -> booting (both are required for restoring_auth)
    const accessOnly = new MemoryStorage();
    accessOnly.setItem("slock_access_token", "at-only");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: accessOnly });
    vi.resetModules();
    const withAccessOnly = await import("../src/store/authStore");
    assert.equal(withAccessOnly.useAuthStore.getState().accessToken, "at-only");
    assert.equal(withAccessOnly.useAuthStore.getState().refreshToken, null);
    assert.equal(withAccessOnly.useAuthStore.getState().restoreState, "booting");

    const refreshOnly = new MemoryStorage();
    refreshOnly.setItem("slock_refresh_token", "rt-only");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: refreshOnly });
    vi.resetModules();
    const withRefreshOnly = await import("../src/store/authStore");
    assert.equal(withRefreshOnly.useAuthStore.getState().accessToken, null);
    assert.equal(withRefreshOnly.useAuthStore.getState().refreshToken, "rt-only");
    assert.equal(withRefreshOnly.useAuthStore.getState().restoreState, "booting");

    // 3. Throwing localStorage getter -> fail-closed null tokens + booting
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
    vi.resetModules();
    const blocked = await import("../src/store/authStore");
    assert.equal(blocked.useAuthStore.getState().accessToken, null);
    assert.equal(blocked.useAuthStore.getState().refreshToken, null);
    assert.equal(blocked.useAuthStore.getState().restoreState, "booting");
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
  }
});

test("authStore logout clears stored tokens when available and still clears memory when localStorage throws", () => {
  localStorage.setItem("slock_access_token", "at-logout");
  localStorage.setItem("slock_refresh_token", "rt-logout");
  useAuthStore.setState({ user: { id: "u1" } as never, accessToken: "at-logout", refreshToken: "rt-logout" });
  useAuthStore.getState().logout("explicit_user_logout");
  assert.equal(localStorage.getItem("slock_access_token"), null);
  assert.equal(localStorage.getItem("slock_refresh_token"), null);
  assert.equal(useAuthStore.getState().user, null);
  assert.equal(useAuthStore.getState().accessToken, null);

  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  useAuthStore.setState({ user: { id: "u2" } as never, accessToken: "at-2", refreshToken: "rt-2" });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("denied", "SecurityError");
    },
  });
  try {
    useAuthStore.getState().logout("explicit_user_logout");
    assert.equal(useAuthStore.getState().user, null);
    assert.equal(useAuthStore.getState().accessToken, null);
    assert.equal(useAuthStore.getState().refreshToken, null);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
  }
});

test("authStore trace principal getter and window host sync read slock_access_token and tolerate blocked storage", async () => {
  const originalLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const originalWindow = (globalThis as { window?: unknown }).window;
  const listeners = new Map<string, Set<EventListener>>();
  const jwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "acct-sync", type: "access" })).toString("base64url")}.sig`;
  const binding = JSON.stringify({
    accountId: "acct-sync",
    serverId: "srv-sync",
    sessionGeneration: 1,
    webViewGeneration: 1,
  });
  const mem = new MemoryStorage();
  mem.setItem("slock_access_token", jwt);
  mem.setItem("slock_host_auth_binding", binding);

  const fakeWin = {
    location: {
      href: "https://app.raft.build/artifacts/1Nn4seSL7vUFNs6nRWJyyy?embed=raft-settings-v1&shell=host",
      pathname: "/artifacts/1Nn4seSL7vUFNs6nRWJyyy",
      search: "?embed=raft-settings-v1&shell=host",
    },
    addEventListener(type: string, fn: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: Event) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: mem });
  (globalThis as { window?: unknown }).window = fakeWin;
  try {
    vi.resetModules();
    const { __resetAuthTraceForTest, emitWebEvent, flushAuthTraces, setAuthTraceFetchForTest } = await import("../src/utils/webAuthTrace");
    const { setPrivacyMode } = await import("../src/store/privacyMode");
    const { useServerStore: freshServer } = await import("../src/store/serverStore");
    const { useAuthStore: freshAuth } = await import("../src/store/authStore");
    const { HOST_ACCESS_TOKEN_UPDATED_EVENT } = await import("../src/utils/hostAccessTokenSync");

    // 1. Trace principal getter reads slock_access_token when available
    let sent = 0;
    setPrivacyMode("off");
    __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
    setAuthTraceFetchForTest((async (url: RequestInfo | URL) => {
      sent += 1;
      if (String(url).includes("scope-attestation")) {
        return new Response(JSON.stringify({ attestation: "att-1", expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch);
    freshServer.setState({ current: { id: "srv-sync" } as never });
    emitWebEvent("slock.web.boot_timing", { landing: "artifacts" });
    await flushAuthTraces();
    assert.ok(sent >= 2, "trace flush succeeded using principalId derived from slock_access_token");

    // 2. Host access-token sync reads rotated slock_access_token
    const rotated = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "acct-sync", type: "access", jti: "r2" })).toString("base64url")}.sig`;
    mem.setItem("slock_access_token", rotated);
    freshAuth.setState({ user: { id: "acct-sync" } as never, accessToken: jwt, refreshToken: "rt" });
    fakeWin.dispatchEvent(new CustomEvent(HOST_ACCESS_TOKEN_UPDATED_EVENT, {
      detail: { accountId: "acct-sync", serverId: "srv-sync", sessionGeneration: 1, webViewGeneration: 1, sequence: 1 },
    }));
    await Promise.resolve();
    assert.equal(freshAuth.getState().accessToken, rotated);
    assert.equal(freshAuth.getState().refreshToken, null);

    // 3. refreshAccessToken catch uses guarded readStoredAuthToken when storage is blocked
    const { default: freshApi } = await import("../src/api/client");
    const origPost = freshApi.post;
    freshApi.post = (async () => {
      const err = new Error("unauthorized") as Error & { response?: { status: number } };
      err.response = { status: 401 };
      throw err;
    }) as typeof freshApi.post;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
    try {
      const ok = await freshAuth.getState().refreshAccessToken("manual");
      assert.equal(ok, false);
    } finally {
      freshApi.post = origPost;
    }
    __resetAuthTraceForTest();
  } finally {
    if (originalLocal) Object.defineProperty(globalThis, "localStorage", originalLocal);
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  }
});
