import assert from "node:assert/strict";
import { artifactLinkId } from "@botiverse/raft-shared";
import type { ArtifactId } from "@botiverse/raft-shared";
import {
  __resetFullAppHandoffForTest,
  consumeFullAppHandoff,
  FORCE_FULL_APP_BOOT_KEY,
  FORCE_FULL_APP_QUERY_PARAM,
  getConsumedFullAppArtifactDismissId,
  handoffToFullApp,
  isAnonymousCanonicalArtifactBoot,
  parseCanonicalArtifactBootPath,
} from "../src/boot/bootRouteDecision";
import {
  BOOT_ENTRY_FILES_ID,
  BOOT_FORCE_FULL_APP_QUERY_PARAM,
  BOOT_HINTS_SCRIPT,
  BOOT_PREFETCH_CONFIG_ID,
  BOOT_PUBLIC_ARTIFACT_GLOBAL as INLINE_PUBLIC_ARTIFACT_GLOBAL,
} from "../src/boot/bootInlineScript";
import {
  __resetBootTimingForTest,
  markBootMilestone,
  startBootTiming,
} from "../src/boot/bootTiming";
import {
  __resetWebVitalsForTest,
  startWebVitals,
} from "../src/observability/webVitals";
import {
  BOOT_PUBLIC_ARTIFACT_GLOBAL,
  publicArtifactFileReader,
  publicArtifactView,
} from "../src/apps/artifacts/publicArtifactApi";
import { artifactReaderScopeIn } from "../src/apps/artifacts/artifactReaderScope";
import { HOST_ACCESS_TOKEN_UPDATED_EVENT, installWindowHostAccessTokenSync } from "../src/utils/hostAccessTokenSync";

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

function makeThrowingStorage() {
  const deny = (): never => {
    throw new DOMException("Storage disabled", "SecurityError");
  };
  return {
    getItem: deny,
    setItem: deny,
    removeItem: deny,
  };
}

function runBootInlineScript(opts: {
  pathname: string;
  search?: string;
  localStorage?: Record<string, string> | ReturnType<typeof makeThrowingStorage>;
  sessionStorage?: Record<string, string> | ReturnType<typeof makeThrowingStorage>;
  raftDesktop?: unknown;
  entries?: { full: string[]; publicArtifact: string[] };
  prefetchConfig?: { api: string; version: string };
}) {
  const preloads: string[] = [];
  const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const win: Record<string, unknown> = {};
  if (opts.raftDesktop !== undefined) win.raftDesktop = opts.raftDesktop;

  const elements: Record<string, { textContent: string }> = {};
  if (opts.entries) {
    elements[BOOT_ENTRY_FILES_ID] = { textContent: JSON.stringify(opts.entries) };
  }
  if (opts.prefetchConfig) {
    elements[BOOT_PREFETCH_CONFIG_ID] = { textContent: JSON.stringify(opts.prefetchConfig) };
  }

  const classes = new Set<string>();
  const document = {
    documentElement: {
      classList: {
        add: (...names: string[]) => names.forEach((n) => classes.add(n)),
      },
      setAttribute: () => {},
      style: { setProperty: () => {} },
      dataset: {} as Record<string, string>,
    },
    getElementById: (id: string) => elements[id] ?? null,
    createElement: (tag: string) => ({ tag, rel: "", href: "", crossOrigin: "" }),
    head: {
      appendChild: (el: { rel?: string; href?: string }) => {
        if (el.rel === "modulepreload" && el.href) preloads.push(el.href);
      },
    },
  };

  const fetchMock = (url: string, init?: RequestInit) => {
    fetchCalls.push({ url, init });
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  const localStore = opts.localStorage && "getItem" in opts.localStorage && typeof opts.localStorage.getItem === "function"
    ? opts.localStorage
    : makeMemoryStorage(opts.localStorage as Record<string, string> | undefined);
  const sessionStore = opts.sessionStorage && "getItem" in opts.sessionStorage && typeof opts.sessionStorage.getItem === "function"
    ? opts.sessionStorage
    : makeMemoryStorage(opts.sessionStorage as Record<string, string> | undefined);

  const fn = new Function(
    "window",
    "document",
    "location",
    "localStorage",
    "sessionStorage",
    "navigator",
    "fetch",
    BOOT_HINTS_SCRIPT,
  );
  fn(
    win,
    document,
    {
      pathname: opts.pathname,
      search: opts.search ?? "",
      origin: "https://app.raft.build",
    },
    localStore,
    sessionStore,
    { languages: ["en-US"] },
    fetchMock,
  );

  return { preloads, fetchCalls, classes, win };
}

test("parseCanonicalArtifactBootPath matches canonical Artifact URLs only", () => {
  assert.deepEqual(parseCanonicalArtifactBootPath("/artifacts/AwAzG6AR1nhtZjXU47MYjy"), {
    id: "AwAzG6AR1nhtZjXU47MYjy",
    version: undefined,
  });
  assert.deepEqual(parseCanonicalArtifactBootPath("/artifacts/pt_507290fe-217e-428e-b008-4b0df48bc538/v/3/"), {
    id: "pt_507290fe-217e-428e-b008-4b0df48bc538",
    version: "3",
  });
  for (const nonCanonical of ["/", "/artifacts", "/artifacts/", "/artifacts/a/b", "/s/demo/artifacts/a", "/login"]) {
    assert.equal(parseCanonicalArtifactBootPath(nonCanonical), null, nonCanonical);
  }
});

test("isAnonymousCanonicalArtifactBoot routes only signed-out web canonical Artifact visits to the light entry", () => {
  const empty = makeMemoryStorage();
  assert.equal(
    isAnonymousCanonicalArtifactBoot({ pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy", search: "" }, empty, empty),
    true,
  );
  assert.equal(
    isAnonymousCanonicalArtifactBoot(
      { pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy/v/2", search: "?embed=raft-settings-v1" },
      empty,
      empty,
    ),
    true,
  );
  assert.equal(
    isAnonymousCanonicalArtifactBoot(
      { pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy", search: "" },
      makeMemoryStorage({ slock_access_token: "jwt-token" }),
      empty,
    ),
    false,
    "signed-in visits stay on full app",
  );
  assert.equal(
    isAnonymousCanonicalArtifactBoot(
      { pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy", search: "" },
      empty,
      makeMemoryStorage({ [FORCE_FULL_APP_BOOT_KEY]: "pt_123" }),
    ),
    false,
    "sessionStorage handoff flag forces full app",
  );
  assert.equal(
    isAnonymousCanonicalArtifactBoot(
      { pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy", search: `?${FORCE_FULL_APP_QUERY_PARAM}=pt_123` },
      empty,
      empty,
    ),
    false,
    "URL query param handoff fallback forces full app",
  );
  assert.equal(
    isAnonymousCanonicalArtifactBoot(
      { pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy", search: "?auth_callback=1" },
      empty,
      empty,
    ),
    false,
    "auth callback forces full app",
  );
  assert.equal(
    isAnonymousCanonicalArtifactBoot(
      { pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy", search: "" },
      empty,
      empty,
      { isDesktopHost: true },
    ),
    false,
    "Desktop host always boots full app",
  );
  assert.equal(
    isAnonymousCanonicalArtifactBoot({ pathname: "/s/demo/channel/general", search: "" }, empty, empty),
    false,
  );
});

test("storage-unavailable handoff uses a one-shot URL fallback and never loops", () => {
  const throwingStorage = makeThrowingStorage();
  let reloads = 0;
  const replacedUrls: string[] = [];
  const artifactId = "pt_507290fe-217e-428e-b008-4b0df48bc538";

  handoffToFullApp(artifactId, {
    session: throwingStorage,
    loc: {
      pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy",
      search: "?lang=en",
      hash: "#top",
      reload: () => { reloads += 1; },
      replace: (url: string | URL) => { replacedUrls.push(String(url)); },
    },
  });

  assert.equal(reloads, 0, "must not call location.reload() when storage throws");
  assert.equal(replacedUrls.length, 1, "replaces location once with URL fallback");
  const next = new URL(replacedUrls[0]!, "https://app.raft.build");
  assert.equal(next.pathname, "/artifacts/AwAzG6AR1nhtZjXU47MYjy");
  assert.equal(next.searchParams.get("lang"), "en");
  assert.equal(next.searchParams.get(FORCE_FULL_APP_QUERY_PARAM), artifactId);
  assert.equal(next.hash, "#top");

  // After that single navigation, BOTH main.tsx and the inline boot script choose full app.
  assert.equal(
    isAnonymousCanonicalArtifactBoot(
      { pathname: next.pathname, search: next.search },
      throwingStorage,
      throwingStorage,
    ),
    false,
  );
  const entries = {
    full: ["/assets/fullAppEntry-AAA.js"],
    publicArtifact: ["/assets/publicArtifactEntry-AAA.js"],
  };
  const inlineAfterHandoff = runBootInlineScript({
    pathname: next.pathname,
    search: next.search,
    localStorage: throwingStorage,
    sessionStorage: throwingStorage,
    entries,
    prefetchConfig: { api: "/api", version: "1.21.54" },
  });
  assert.deepEqual(inlineAfterHandoff.preloads, entries.full);
  assert.equal(inlineAfterHandoff.fetchCalls.length, 0);

  // Full app consumes the URL param once and strips it cleanly via replaceState.
  const replacedHistory: string[] = [];
  const consumed = consumeFullAppHandoff({
    session: throwingStorage,
    loc: { pathname: next.pathname, search: next.search, hash: next.hash },
    hist: {
      state: { k: 1 },
      replaceState: (_state, _unused, url) => { replacedHistory.push(String(url)); },
    },
  });
  assert.deepEqual(consumed, { wasHandoff: true, dismissArtifactId: artifactId });
  assert.deepEqual(replacedHistory, ["/artifacts/AwAzG6AR1nhtZjXU47MYjy?lang=en#top"]);
});

test("consumeFullAppHandoff caches module-level state cleanly across StrictMode double reads", () => {
  __resetFullAppHandoffForTest();
  const originalWindow = (globalThis as { window?: unknown }).window;
  const session = makeMemoryStorage({ [FORCE_FULL_APP_BOOT_KEY]: "pt_507290fe-217e-428e-b008-4b0df48bc538" });
  (globalThis as { window?: unknown }).window = {
    sessionStorage: session,
    location: { pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy", search: "", hash: "" },
    history: { state: null, replaceState: () => {} },
  };
  try {
    const first = consumeFullAppHandoff();
    assert.deepEqual(first, { wasHandoff: true, dismissArtifactId: "pt_507290fe-217e-428e-b008-4b0df48bc538" });
    assert.equal(session.getItem(FORCE_FULL_APP_BOOT_KEY), null, "cleared from sessionStorage");
    // Repeated reads (e.g. React StrictMode double useState initializer) still see the consumed dismiss id.
    assert.equal(getConsumedFullAppArtifactDismissId(), "pt_507290fe-217e-428e-b008-4b0df48bc538");
    assert.equal(getConsumedFullAppArtifactDismissId(), "pt_507290fe-217e-428e-b008-4b0df48bc538");
  } finally {
    __resetFullAppHandoffForTest();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test("BOOT_HINTS_SCRIPT preloads publicArtifact chunks and prefetches public view with credentials omit only on anonymous Artifact URLs", () => {
  assert.equal(INLINE_PUBLIC_ARTIFACT_GLOBAL, BOOT_PUBLIC_ARTIFACT_GLOBAL);
  assert.equal(BOOT_FORCE_FULL_APP_QUERY_PARAM, FORCE_FULL_APP_QUERY_PARAM);
  const entries = {
    full: ["/assets/fullAppEntry-AAA.js", "/assets/app-shell-AAA.js"],
    publicArtifact: ["/assets/publicArtifactEntry-AAA.js", "/assets/public-artifact-AAA.js"],
  };
  const prefetchConfig = { api: "/api", version: "1.21.54" };

  const anon = runBootInlineScript({
    pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy",
    entries,
    prefetchConfig,
  });
  assert.deepEqual(anon.preloads, entries.publicArtifact);
  assert.equal(anon.classes.has("boot-artifact"), true);
  assert.equal(anon.fetchCalls.length, 1);
  assert.equal(anon.fetchCalls[0]!.url, "https://app.raft.build/api/public/artifacts/AwAzG6AR1nhtZjXU47MYjy");
  assert.equal(anon.fetchCalls[0]!.init?.credentials, "omit");
  const anonHeaders = anon.fetchCalls[0]!.init?.headers as Record<string, string>;
  assert.equal(anonHeaders.Authorization, undefined);
  assert.equal(anonHeaders["X-Server-Id"], undefined);
  assert.equal(anonHeaders["X-Raft-Client-Version"], "1.21.54");
  const bag = anon.win[BOOT_PUBLIC_ARTIFACT_GLOBAL] as { rawId: string; url: string; promise: Promise<Response> };
  assert.equal(bag.rawId, "AwAzG6AR1nhtZjXU47MYjy");

  const signedIn = runBootInlineScript({
    pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy",
    localStorage: { slock_access_token: "token" },
    entries,
    prefetchConfig,
  });
  assert.deepEqual(signedIn.preloads, entries.full);
  assert.equal(signedIn.fetchCalls.length, 0);
  assert.equal(signedIn.win[BOOT_PUBLIC_ARTIFACT_GLOBAL], undefined);

  const forcedFull = runBootInlineScript({
    pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy",
    sessionStorage: { [FORCE_FULL_APP_BOOT_KEY]: "pt_507290fe-217e-428e-b008-4b0df48bc538" },
    entries,
    prefetchConfig,
  });
  assert.deepEqual(forcedFull.preloads, entries.full);
  assert.equal(forcedFull.fetchCalls.length, 0);
  assert.equal(forcedFull.win[BOOT_PUBLIC_ARTIFACT_GLOBAL], undefined);

  const channel = runBootInlineScript({
    pathname: "/s/demo/channel/general",
    entries,
    prefetchConfig,
  });
  assert.deepEqual(channel.preloads, entries.full);
  assert.equal(channel.fetchCalls.length, 0);
});

test("publicArtifactApi uses credentials omit and consumes matching boot prefetch once", async () => {
  const canonicalId = "pt_507290fe-217e-428e-b008-4b0df48bc538" as ArtifactId;
  const shortId = artifactLinkId(canonicalId);
  const payload = { id: canonicalId, title: "Journal", kind: "html", version: 1, files: [] };

  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;
  const winObj: Record<string, unknown> = {};
  (globalThis as { window?: unknown }).window = winObj;

  let networkCalls = 0;
  let lastInit: RequestInit | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    networkCalls += 1;
    lastInit = init;
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  try {
    // 1. Short link id matches canonical id and avoids a second fetch.
    winObj[BOOT_PUBLIC_ARTIFACT_GLOBAL] = {
      rawId: shortId,
      url: `/api/public/artifacts/${shortId}`,
      promise: Promise.resolve(
        new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } }),
      ),
    };
    const first = await publicArtifactView(canonicalId);
    assert.deepEqual(first, payload);
    assert.equal(networkCalls, 0, "consumed boot prefetch without issuing a second network fetch");
    assert.equal(winObj[BOOT_PUBLIC_ARTIFACT_GLOBAL], undefined, "boot prefetch is consumed once");

    // 2. Subsequent call fetches normally with credentials: omit and no auth or server headers.
    const second = await publicArtifactView(canonicalId);
    assert.deepEqual(second, payload);
    assert.equal(networkCalls, 1);
    assert.equal(lastInit?.credentials, "omit");
    const headers = lastInit?.headers as Record<string, string> | undefined;
    assert.equal(headers?.Authorization, undefined);
    assert.equal(headers?.["X-Server-Id"], undefined);

    // 3. Rejected boot prefetch falls back to a fresh network fetch with credentials: omit.
    winObj[BOOT_PUBLIC_ARTIFACT_GLOBAL] = {
      rawId: canonicalId,
      url: `/api/public/artifacts/${canonicalId}`,
      promise: Promise.reject(new Error("transient network error")),
    };
    const third = await publicArtifactView(canonicalId);
    assert.deepEqual(third, payload);
    assert.equal(networkCalls, 2);
    assert.equal(lastInit?.credentials, "omit");

    // 4. File reads also omit credentials.
    await publicArtifactFileReader.readText({ id: canonicalId, path: "README.md" });
    assert.equal(lastInit?.credentials, "omit");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test("slock.web.boot_timing and slock.web.vitals tag boot_entry as public, full, or full_handoff", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();

  const mockDoc = {
    visibilityState: "visible" as DocumentVisibilityState,
    documentElement: { lang: "en" },
    addEventListener: (type: string, fn: () => void) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      docListeners.get(type)?.delete(fn);
    },
  };
  const mockWin = {
    innerWidth: 1280,
    location: { pathname: "/artifacts/AwAzG6AR1nhtZjXU47MYjy", search: "" },
    addEventListener: (type: string, fn: () => void) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      winListeners.get(type)?.delete(fn);
    },
  };

  (globalThis as { document?: unknown }).document = mockDoc;
  (globalThis as { window?: unknown }).window = mockWin;

  try {
    for (const expectedEntry of ["public", "full", "full_handoff"] as const) {
      const bootEvents: Array<Record<string, unknown>> = [];
      const vitalEvents: Array<Record<string, unknown>> = [];
      __resetBootTimingForTest((_name, attrs) => bootEvents.push(attrs));
      __resetWebVitalsForTest({ emitter: (_name, attrs) => vitalEvents.push(attrs), observerCtor: null });

      mockDoc.visibilityState = "visible";
      startBootTiming(mockWin.location, { bootEntry: expectedEntry });
      startWebVitals(mockWin.location, { bootEntry: expectedEntry });
      markBootMilestone("content");

      mockDoc.visibilityState = "hidden";
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();

      assert.equal(bootEvents.length, 1, `boot_timing emitted once for ${expectedEntry}`);
      assert.equal(bootEvents[0]!.boot_entry, expectedEntry);
      assert.equal(bootEvents[0]!.landing, "artifacts");
      assert.equal(vitalEvents.length, 1, `web_vitals emitted once for ${expectedEntry}`);
      assert.equal(vitalEvents[0]!.boot_entry, expectedEntry);
      assert.equal(vitalEvents[0]!.landing, "artifacts");
    }
  } finally {
    __resetBootTimingForTest();
    __resetWebVitalsForTest();
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test("artifactReaderScopeIn and installWindowHostAccessTokenSync tolerate a throwing localStorage getter", () => {
  const originalLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const originalWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("denied", "SecurityError");
    },
  });
  const listeners = new Map<string, Set<EventListener>>();
  const fakeWindow = {
    location: { pathname: "/artifacts/1Nn4seSL7vUFNs6nRWJyyy" },
    addEventListener(type: string, fn: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  try {
    assert.equal(artifactReaderScopeIn(null), null);
    let committed = 0;
    const sync = installWindowHostAccessTokenSync({
      readHostShell: () => true,
      readAccountId: () => "acct-1",
      readCurrentServerId: () => "srv-1",
      readAccessToken: () => "tok-1",
      commitAccessOnlyToken: () => { committed += 1; },
    });
    assert.ok(sync !== null);
    const event = new CustomEvent(HOST_ACCESS_TOKEN_UPDATED_EVENT, {
      detail: { accountId: "acct-1", serverId: "srv-1", sessionGeneration: 1, webViewGeneration: 1, sequence: 1 },
    });
    for (const fn of listeners.get(HOST_ACCESS_TOKEN_UPDATED_EVENT) ?? []) fn(event);
    assert.equal(committed, 0, "blocked storage leaves expectedBinding null so host token events fail closed");
    sync.close();
  } finally {
    if (originalLocal) Object.defineProperty(globalThis, "localStorage", originalLocal);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  }
});
