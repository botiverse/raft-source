import assert from "node:assert/strict";
import type { DesktopServerViewsBridge, DesktopWindowActivity } from "@botiverse/raft-shared";

class MemoryStorage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}
const fakeWindow = Object.assign(new EventTarget(), {
  location: { pathname: "/", search: "", hash: "" },
});
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: new MemoryStorage() });
Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });

const { default: api } = await import("../src/api/client");
const { useAuthStore } = await import("../src/store/authStore");
const { serversTable } = await import("../src/store/localTables");
const { PLACE_STORAGE_PREFIX } = await import("../src/hooks/placeMemoryKeys");
const { serverPersistence } = await import("../src/store/serverPersistenceRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const {
  activateServerView,
  enterOrActivateServer,
  getPinnedServerViewId,
  isRootServerView,
  isSecondaryServerView,
  notifyRootServerSignedOut,
  shouldActivateServerView,
  switchOrNavigateServer,
} = await import("../src/host/serverViews");
const { executeHostCommand } = await import("../src/host/hostCommands");
const { resolveConfirmedRootRedirect } = await import("../src/boot/rootRedirectTarget");
const { openServerFromDevice } = await import("../src/boot/openServerFromDevice");
const { rootDestination, sendRootFetches } = await import("../src/boot/rootFetches");
const { BOOT_FETCHES_GLOBAL } = await import("../src/boot/bootPrefetch");
const { observeWindowAttention, SECONDARY_VIEW_ACTIVITY_POLL_MS } = await import("../src/notifications/desktopNative/windowAttention");
import type { Server } from "../src/store/serverStore";

function jwt(sub: string, expSeconds = 600): string {
  const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${b64({ alg: "HS256" })}.${b64({ sub, type: "access", exp: Math.floor(Date.now() / 1000) + expSeconds })}.sig`;
}

const acme = { id: "s1", slug: "acme", name: "Acme" } as Server;
const beta = { id: "s2", slug: "beta", name: "Beta" } as Server;
const originalGet = api.get;
const originalFetch = globalThis.fetch;
let gets: string[] = [];
let userSeq = 0;

function setDesktopServerViews(views: Partial<DesktopServerViewsBridge> | null) {
  if (!views) {
    delete (fakeWindow as { raftDesktop?: unknown }).raftDesktop;
    return;
  }
  (fakeWindow as { raftDesktop?: unknown }).raftDesktop = {
    isDesktop: true,
    serverViews: {
      serverId: null,
      reportRootServer: () => {},
      activate: async () => true,
      signedOut: () => {},
      onNavigate: () => () => {},
      ...views,
    },
  };
}

beforeEach(() => {
  gets = [];
  localStorage.clear();
  delete (globalThis as Record<string, unknown>)[BOOT_FETCHES_GLOBAL];
  setDesktopServerViews(null);
  useServerStore.setState({ servers: [], current: null, loading: true });
  api.get = (async (url: string) => {
    gets.push(url);
    if (url === "/servers") return { data: [acme, beta] };
    if (url.endsWith("/members")) return { data: [] };
    return { data: url.startsWith("/messages") ? { messages: [] } : {} };
  }) as typeof api.get;
});

afterEach(() => {
  api.get = originalGet;
  globalThis.fetch = originalFetch;
  setDesktopServerViews(null);
});

test("serverViews helpers distinguish browser, root page, and pinned secondary page", async () => {
  assert.equal(getPinnedServerViewId(), null);
  assert.equal(isRootServerView(), false);
  assert.equal(isSecondaryServerView(), false);
  assert.equal(shouldActivateServerView("s2", "s1"), false);

  let signedOutCalls = 0;
  const activations: Array<{ serverId: string; route?: string }> = [];
  setDesktopServerViews({
    serverId: null,
    activate: async (serverId, route) => {
      activations.push({ serverId, route });
      return true;
    },
    signedOut: () => { signedOutCalls += 1; },
  });

  assert.equal(isRootServerView(), true);
  assert.equal(isSecondaryServerView(), false);
  assert.equal(shouldActivateServerView("s1", null), false, "root adopts initial server in place");
  assert.equal(shouldActivateServerView("s1", "s1"), false);
  assert.equal(shouldActivateServerView("s2", "s1"), true);

  assert.equal(await activateServerView(beta), true);
  assert.deepEqual(activations, [{ serverId: "s2", route: undefined }]);
  assert.equal(serverPersistence.readLastServerSlug(), "beta");

  notifyRootServerSignedOut();
  assert.equal(signedOutCalls, 1);

  // Secondary page: pinned to s2, never sends signedOut, never falls back to mutating in place when activate returns false.
  let fellBackInPlace = false;
  setDesktopServerViews({
    serverId: "s2",
    activate: async () => false,
    signedOut: () => { signedOutCalls += 1; },
  });
  assert.equal(getPinnedServerViewId(), "s2");
  assert.equal(isRootServerView(), false);
  assert.equal(isSecondaryServerView(), true);
  assert.equal(shouldActivateServerView("s2", "s2"), false);
  assert.equal(shouldActivateServerView("s1", "s2"), true);
  notifyRootServerSignedOut();
  assert.equal(signedOutCalls, 1, "secondary view never sends signedOut directly");

  switchOrNavigateServer({
    server: acme,
    currentServerId: "s2",
    navigateInPlace: () => { fellBackInPlace = true; },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fellBackInPlace, false, "secondary view stays pinned to s2 even if activate returns false");
});

test("executeHostCommand omits route on pure switch-server and forwards route on cross-server open-route", async () => {
  const activations: Array<{ serverId: string; route?: string }> = [];
  const navigated: string[] = [];
  setDesktopServerViews({
    serverId: null,
    activate: async (serverId, route) => {
      activations.push({ serverId, route });
      return true;
    },
  });
  useServerStore.setState({ servers: [acme, beta], current: acme, loading: false });

  executeHostCommand(
    { type: "switch-server", serverId: "s2" },
    { navigate: (to) => navigated.push(to), stepHistory: () => {}, layerOpen: () => false },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(activations, [{ serverId: "s2", route: undefined }]);
  assert.deepEqual(navigated, []);

  executeHostCommand(
    { type: "open-route", path: "/s/beta/channel/c9?thread=t1" },
    { navigate: (to) => navigated.push(to), stepHistory: () => {}, layerOpen: () => false },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(activations[1], { serverId: "s2", route: "/s/beta/channel/c9?thread=t1" });
  assert.deepEqual(navigated, []);

  // Same-server open-route navigates in place without calling activate.
  executeHostCommand(
    { type: "open-route", path: "/s/acme/channel/c3" },
    { navigate: (to) => navigated.push(to), stepHistory: () => {}, layerOpen: () => false },
  );
  assert.deepEqual(navigated, ["/s/acme/channel/c3"]);
  assert.equal(activations.length, 2);
});

test("pinned secondary view boots into its own server at / without overwriting slock_last_server_slug", async () => {
  const userId = `u${++userSeq}`;
  const token = jwt(userId);
  localStorage.setItem("slock_access_token", token);
  serverPersistence.writeLastServerSlug("acme");
  useAuthStore.setState({ accessToken: token, user: null });
  serversTable.hydrate({ userId }, [acme, beta]);
  localStorage.setItem(
    `${PLACE_STORAGE_PREFIX}:beta`,
    JSON.stringify({ tab: "chat", places: { chat: "/s/beta/channel/c-beta" } }),
  );

  setDesktopServerViews({ serverId: "s2" });

  // 1. resolveConfirmedRootRedirect ignores lastSlug ("acme") and showServerSelector on pinned view.
  const redirect = resolveConfirmedRootRedirect({
    loading: false,
    showServerSelector: true,
    servers: [acme, beta],
    search: "",
    changePasswordIntent: false,
  });
  assert.equal(redirect?.server?.id, "s2");
  assert.equal(redirect?.path, "/s/beta/channel/c-beta");

  // 2. rootDestination leaves / untouched on pinned view while sendRootFetches prefetches s2's channel.
  assert.deepEqual(rootDestination({ pathname: "/", search: "" }), { pathname: "/", search: "" });
  const fetchedHeaders: Array<Record<string, string>> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    fetchedHeaders.push((init?.headers ?? {}) as Record<string, string>);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  await sendRootFetches({ pathname: "/", search: "" }, Promise.resolve());
  assert.ok(fetchedHeaders.some((h) => h["X-Server-Id"] === "s2"), "prefetches pinned server s2");

  // 3. openServerFromDevice opens s2 at / before GET /servers and preserves slock_last_server_slug = "acme".
  const opened = await openServerFromDevice({ pathname: "/", search: "" }, Promise.resolve());
  assert.equal(opened, true);
  assert.equal(useServerStore.getState().current?.id, "s2");
  assert.ok(gets.includes("/channels/c-beta"), gets.join(", "));
  assert.equal(serverPersistence.readLastServerSlug(), "acme", "secondary boot does not overwrite lastServerSlug");

  // 4. loadServers confirms s2 and still leaves slock_last_server_slug = "acme".
  await useServerStore.getState().loadServers();
  assert.equal(useServerStore.getState().current?.id, "s2");
  assert.equal(serverPersistence.readLastServerSlug(), "acme");
});

test("observeWindowAttention pulls getWindowActivity on secondary server views and deduplicates revisions", async () => {
  let focusHandler: ((focused: boolean) => void) | null = null;
  let resumeHandler: (() => void) | null = null;
  let intervalHandler: (() => void) | null = null;
  let settleHandler: (() => void) | null = null;
  let intervalMs = 0;
  let cleared = false;
  let settleCleared = false;
  const docListeners = new Map<string, () => void>();
  const winListeners = new Map<string, () => void>();

  let currentActivity: DesktopWindowActivity = {
    revision: 1,
    focused: true,
    visible: true,
    minimized: false,
    away: false,
    locked: false,
  };
  let pulls = 0;
  const observed: Array<{ attended: boolean; away: boolean; revision: number }> = [];

  const attention = observeWindowAttention(
    {
      serverViews: { serverId: "s2" },
      getWindowActivity: async () => {
        pulls += 1;
        return currentActivity;
      },
      onFocusChange: (fn) => {
        focusHandler = fn;
        return () => { focusHandler = null; };
      },
      onSystemResume: (fn) => {
        resumeHandler = () => fn({ idleSeconds: 0 });
        return () => { resumeHandler = null; };
      },
    },
    (attended, away, state) => {
      observed.push({ attended, away, revision: state.revision });
    },
    {
      timers: {
        setInterval: (fn, ms) => {
          intervalHandler = fn;
          intervalMs = ms;
          return 42;
        },
        clearInterval: (id) => {
          if (id === 42) cleared = true;
        },
        setTimeout: (fn) => {
          settleHandler = fn;
          return 99;
        },
        clearTimeout: (id) => {
          if (id === 99) settleCleared = true;
        },
      },
      doc: {
        addEventListener: (type, fn) => { docListeners.set(type, fn as () => void); },
        removeEventListener: (type) => { docListeners.delete(type); },
      },
      win: {
        addEventListener: (type, fn) => { winListeners.set(type, fn as () => void); },
        removeEventListener: (type) => { winListeners.delete(type); },
      },
    },
  );

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(intervalMs, SECONDARY_VIEW_ACTIVITY_POLL_MS);
  assert.equal(pulls, 1);
  assert.deepEqual(observed, [{ attended: true, away: false, revision: 1 }]);

  // Same revision AND identical attended/away/locked on window blur does not re-emit onChange,
  // while scheduling a 75ms settle pull that catches companion-window focus changes even at the same main revision.
  winListeners.get("blur")?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pulls, 2);
  assert.equal(observed.length, 1);

  currentActivity = { ...currentActivity, revision: 1, focused: false };
  settleHandler?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pulls, 3);
  assert.equal(attention.isAttended(), false);
  assert.deepEqual(observed[1], { attended: false, away: false, revision: 1 });

  // New revision on 30 s idle poll updates away/attended.
  currentActivity = { ...currentActivity, revision: 2, focused: false, away: true };
  intervalHandler?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attention.isAttended(), false);
  assert.deepEqual(observed[2], { attended: false, away: true, revision: 2 });

  // Focus & resume triggers also pull fresh state.
  currentActivity = { ...currentActivity, revision: 3, focused: true, away: false };
  focusHandler?.(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attention.isAttended(), true);
  assert.deepEqual(observed[3], { attended: true, away: false, revision: 3 });

  docListeners.get("visibilitychange")?.();
  resumeHandler?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pulls, 7);

  attention.dispose();
  assert.equal(cleared, true);
  assert.equal(settleCleared, true);
  assert.equal(focusHandler, null);
  assert.equal(resumeHandler, null);
  assert.equal(docListeners.size, 0);
  assert.equal(winListeners.size, 0);
});

test("pinned secondary view refuses cross-server setCurrent, clears matching lastServerSlug on leaveServer, and enterOrActivateServer bounces back to own server", async () => {
  const activations: Array<{ serverId: string; route?: string }> = [];
  setDesktopServerViews({
    serverId: "s2",
    activate: async (serverId, route) => {
      activations.push({ serverId, route });
      return true;
    },
  });
  serverPersistence.writeLastServerSlug("beta");
  localStorage.setItem(
    `${PLACE_STORAGE_PREFIX}:beta`,
    JSON.stringify({ tab: "chat", places: { chat: "/s/beta/channel/c-beta" } }),
  );
  useServerStore.setState({ servers: [acme, beta], current: beta, loading: false });

  // Direct setCurrent(acme) on s2's secondary view is ignored.
  useServerStore.getState().setCurrent(acme);
  assert.equal(useServerStore.getState().current?.id, "s2");

  // Cross-server entry helper delegates to activateServerView and returns this view to its own place.
  const navigated: Array<{ path: string; replace?: boolean }> = [];
  let enteredInPlace = false;
  enterOrActivateServer({
    server: acme,
    servers: [acme, beta],
    current: beta,
    route: "/s/acme/channel/c-joined",
    replace: true,
    onEnterInPlace: () => { enteredInPlace = true; },
    navigate: (path, options) => navigated.push({ path, replace: options?.replace }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(enteredInPlace, false);
  assert.deepEqual(activations, [{ serverId: "s1", route: "/s/acme/channel/c-joined" }]);
  assert.deepEqual(navigated, [{ path: "/s/beta/channel/c-beta", replace: true }]);
  assert.equal(serverPersistence.readLastServerSlug(), "acme");

  // Leaving s2 clears slock_last_server_slug when it pointed to "beta".
  serverPersistence.writeLastServerSlug("beta");
  const origPost = api.post;
  api.post = (async () => ({ data: {} })) as typeof api.post;
  try {
    await useServerStore.getState().leaveServer();
    assert.equal(serverPersistence.readLastServerSlug(), null);
  } finally {
    api.post = origPost;
  }
});
