import assert from "node:assert/strict";
import axios from "axios";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import { RAFT_CLIENT_VERSION_HEADER } from "@botiverse/raft-shared";

// The page the boot script and the API client run on (RUNTIME_API_BASE reads the origin at import).
const PAGE = "https://app.raft.build";
Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(`${PAGE}/s/acme/channel/c1`) });

class MemoryStorage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}
const storage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });

const {
  BOOT_ACTIVITY_FILTER_PREFIX,
  BOOT_ARTIFACTS_FILTERS_PREFIX,
  BOOT_ARTIFACTS_PREFS_KEY,
  BOOT_HINTS_SCRIPT,
  BOOT_LOCALE_CATALOGS_ID,
  BOOT_PREFETCH_CONFIG_ID,
  BOOT_ROOT_CONVERSATION_PREFIX,
  BOOT_ROOT_REDIRECT_MEDIA_QUERY,
  BOOT_SCROLL_MEMORY_PREFIX,
  BOOT_SERVER_THEME_STORAGE_PREFIX,
  BOOT_TASKS_TAB_PREFIX,
  BOOT_TASKS_VIEW_MODE_KEY,
} = await import("../src/boot/bootInlineScript");
const { BOOT_FETCH_TAKE_WITHIN_MS, __resetBootFetchesForTest, bootSentHistoryRead } = await import("../src/boot/bootPrefetch");
const { default: api } = await import("../src/api/client");
const { CHANNEL_DETAIL_REASON_HEADER } = await import("../src/store/channelDetailReason");
const { THREAD_PREVIEW_PARAM, latestPagePath } = await import("../src/store/channelPageQuery");
const { latestPageRequest } = await import("../src/store/messagePagePrefetch");
const { WEB_APP_VERSION } = await import("../src/utils/webAppVersion");
const { clientRequestHeaders } = await import("../src/utils/clientPlatformHint");
const { __setWebHttpClientTraceSinkForTest } = await import("../src/utils/webHttpClientTrace");
const { serverTaskFilterParams, serverTaskPageParams } = await import("../src/components/task/tasksPage/tasksPageApi");
const { NO_PAGE_FILTERS, assignedSectionFilters, recentDoneSince, startedSectionFilters } = await import("../src/components/task/tasksPage/tasksPageModel");

const SERVER_ID = "0b6f3c2e-1d5a-4e8b-9c7f-2a4d6e8f0a1b";
const CHANNEL_ID = "5f1e9a3c-7b2d-4c6e-8a0f-1d3b5c7e9f2a";

function jwt(expSecondsFromNow: number): string {
  const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${b64({ alg: "HS256" })}.${b64({ sub: "u1", type: "access", exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}

interface SentRequest { url: string; headers: Record<string, string> }

/** A fetch whose answers the test gives: by path (after the API base), 200 JSON unless said otherwise. */
function fakeFetch(answers: Record<string, { status?: number; body?: unknown; headers?: Record<string, string> }> = {}) {
  const sent: SentRequest[] = [];
  const fetch = (url: string, init: { headers: Record<string, string> }) => {
    sent.push({ url, headers: init.headers });
    const answer = answers[url.slice(`${PAGE}/api`.length)] ?? {};
    return Promise.resolve(new Response(JSON.stringify(answer.body ?? {}), {
      status: answer.status ?? 200,
      headers: { "content-type": "application/json", ...answer.headers },
    }));
  };
  return { sent, fetch };
}

/** The inline boot script on a page with the build's prefetch config, as the browser runs it. */
function runBootScript(path: string, options: {
  fetch: (url: string, init: { headers: Record<string, string> }) => Promise<Response>;
  session?: Record<string, string>;
  config?: unknown;
  target?: Record<string, unknown>;
  /** The window is as wide as DefaultRoute's redirect needs. */
  wide?: boolean;
}) {
  const url = new URL(path, PAGE);
  const config = options.config === undefined ? { api: "/api", version: WEB_APP_VERSION } : options.config;
  const document = {
    documentElement: { classList: { add: () => {} }, dataset: {}, style: { setProperty: () => {} }, setAttribute: () => {} },
    getElementById: (id: string) => (id === BOOT_PREFETCH_CONFIG_ID && config !== null ? { textContent: JSON.stringify(config) } : null),
    createElement: () => ({}),
    head: { appendChild: () => {} },
  };
  const sessionStorage = { getItem: (key: string) => options.session?.[key] ?? null };
  const matchMedia = (query: string) => ({ matches: options.wide === true && query === BOOT_ROOT_REDIRECT_MEDIA_QUERY });
  new Function("document", "localStorage", "location", "navigator", "window", "fetch", "sessionStorage", "matchMedia", BOOT_HINTS_SCRIPT)(
    document, storage, url, { languages: [] }, options.target ?? globalThis, options.fetch, sessionStorage, matchMedia,
  );
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const paths = (sent: SentRequest[]) => sent.map((request) => request.url.slice(`${PAGE}/api`.length));

/** The network under the API client: every request that really goes out. */
let network: string[] = [];
let networkAnswer: (config: InternalAxiosRequestConfig) => { status: number; data: unknown } = () => ({ status: 200, data: "{\"from\":\"network\"}" });

beforeEach(() => {
  storage.clear();
  __resetBootFetchesForTest();
  network = [];
  networkAnswer = () => ({ status: 200, data: "{\"from\":\"network\"}" });
  const adapter: AxiosAdapter = async (config) => {
    network.push(api.getUri(config).slice(`${PAGE}/api`.length));
    const { status, data } = networkAnswer(config);
    const response = { data, status, statusText: "", headers: {}, config, request: {} };
    if (status >= 400) throw Object.assign(new axios.AxiosError(`status ${status}`, "ERR_BAD_REQUEST", config, {}, response), { response });
    return response;
  };
  vi.spyOn(axios, "getAdapter").mockReturnValue(adapter);
});

describe("the boot script's prefetch", () => {
  test("a conversation link with a stored token sends the first screen's reads at once, with the API client's headers", () => {
    storage.setItem("slock_access_token", jwt(600));
    storage.setItem(`${BOOT_SERVER_THEME_STORAGE_PREFIX}${SERVER_ID}`, JSON.stringify({ theme: "raft", slug: "acme" }));
    const { sent, fetch } = fakeFetch();
    runBootScript(`/s/acme/channel/${CHANNEL_ID}`, { fetch, target: {} });
    assert.deepEqual(paths(sent), [
      "/auth/me",
      "/servers",
      `/channels/${CHANNEL_ID}`,
      `/messages/channel/${CHANNEL_ID}?limit=50&threadPreviewChars=200`,
      "/channels?archived=include",
      "/channels/dm?include=lounges",
      `/servers/${SERVER_ID}/sidebar-order`,
      `/servers/${SERVER_ID}/members`,
    ]);
    const { traceparent, ...me } = sent[0].headers;
    assert.match(traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
    assert.deepEqual(me, {
      Accept: "application/json, text/plain, */*",
      Authorization: `Bearer ${storage.getItem("slock_access_token")}`,
      ...clientRequestHeaders(),
    }, "the same client headers as client.ts");
    assert.equal(sent[2].headers["X-Server-Id"], SERVER_ID);
    assert.equal(sent[2].headers[CHANNEL_DETAIL_REASON_HEADER], "preload", "as preloadServerRoute asks for it");
    assert.equal(sent[0].headers["X-Server-Id"], undefined);
    assert.equal(RAFT_CLIENT_VERSION_HEADER, "X-Raft-Client-Version");
  });

  test("without the server's id on the device, its reads go out as soon as the boot's server list answers", async () => {
    storage.setItem("slock_access_token", jwt(600));
    const { sent, fetch } = fakeFetch({ "/servers": { body: [{ id: SERVER_ID, slug: "acme" }] } });
    runBootScript(`/s/acme/dm/${CHANNEL_ID}`, { fetch, target: {} });
    assert.deepEqual(paths(sent), ["/auth/me", "/servers"]);
    await flush();
    assert.deepEqual(paths(sent).slice(2, 4), [`/channels/${CHANNEL_ID}`, `/messages/channel/${CHANNEL_ID}?limit=50&threadPreviewChars=200`]);
    assert.equal(sent.at(-1)?.headers["X-Server-Id"], SERVER_ID);
  });

  test("nothing without a usable token, off a conversation, without the build's config, or on a sign-in callback", () => {
    const { sent, fetch } = fakeFetch();
    runBootScript(`/s/acme/channel/${CHANNEL_ID}`, { fetch, target: {} });
    assert.deepEqual(sent, [], "no token");
    storage.setItem("slock_access_token", jwt(-60));
    runBootScript(`/s/acme/channel/${CHANNEL_ID}`, { fetch, target: {} });
    assert.deepEqual(sent, [], "expired: the app refreshes first");
    storage.setItem("slock_access_token", jwt(600));
    for (const path of ["/", "/s/acme", "/s/acme/channel", "/s/acme/settings/billing", "/s/acme/agent/a1", "/login", `/s/acme/channel/${CHANNEL_ID}/search`]) {
      runBootScript(path, { fetch, target: {} });
    }
    assert.deepEqual(sent, [], "not a conversation link");
    runBootScript(`/s/acme/channel/${CHANNEL_ID}`, { fetch, target: {}, config: null });
    runBootScript(`/s/acme/channel/${CHANNEL_ID}`, { fetch, target: {}, config: { api: "https://evil.example/x", version: "1" } });
    runBootScript(`/s/acme/channel/${CHANNEL_ID}?auth_callback=1`, { fetch, target: {} });
    runBootScript(`/s/acme/channel/${CHANNEL_ID}?embed=raft-settings-v1&shell=host`, { fetch, target: {} });
    runBootScript(`/s/acme/channel/${CHANNEL_ID}`, { fetch, target: { raftDesktop: {} } });
    assert.deepEqual(sent, [], "no config, an API that isn't one, a callback, a host-shell embed, Raft Desktop");
  });

  test("a thread or message link, or a remembered scroll position, gets no latest page", () => {
    storage.setItem("slock_access_token", jwt(600));
    storage.setItem(`${BOOT_SERVER_THEME_STORAGE_PREFIX}${SERVER_ID}`, JSON.stringify({ theme: "raft", slug: "acme" }));
    const { sent, fetch } = fakeFetch();
    runBootScript(`/s/acme/channel/${CHANNEL_ID}?thread=${CHANNEL_ID}:m1`, { fetch, target: {} });
    runBootScript(`/s/acme/channel/${CHANNEL_ID}?msg=m1`, { fetch, target: {} });
    runBootScript(`/s/acme/channel/${CHANNEL_ID}`, { fetch, target: {}, session: { [`${BOOT_SCROLL_MEMORY_PREFIX}${CHANNEL_ID}`]: "m9" } });
    assert.equal(paths(sent).filter((path) => path.startsWith("/messages/")).length, 0);
    assert.equal(paths(sent).filter((path) => path === `/channels/${CHANNEL_ID}`).length, 3, "the conversation itself still goes");
  });
});

describe("on the server's root", () => {
  const GUESS_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  const REAL_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

  function rememberedRoot(userId = "u1") {
    storage.setItem("slock_access_token", jwt(600));
    storage.setItem(`${BOOT_SERVER_THEME_STORAGE_PREFIX}${SERVER_ID}`, JSON.stringify({ theme: "raft", slug: "acme" }));
    storage.setItem(`${BOOT_ROOT_CONVERSATION_PREFIX}${userId}:${SERVER_ID}`, GUESS_ID);
  }

  test("sends the reads of the conversation it last landed on, as for a link to it", () => {
    rememberedRoot();
    for (const path of ["/s/acme", "/s/acme/"]) {
      const { sent, fetch } = fakeFetch();
      runBootScript(path, { fetch, target: {}, wide: true });
      assert.deepEqual(paths(sent), [
        "/auth/me",
        "/servers",
        `/channels/${GUESS_ID}`,
        `/messages/channel/${GUESS_ID}?limit=50&threadPreviewChars=200`,
        "/channels?archived=include",
        "/channels/dm?include=lounges",
        `/servers/${SERVER_ID}/sidebar-order`,
        `/servers/${SERVER_ID}/members`,
      ], path);
      assert.equal(sent[2].headers[CHANNEL_DETAIL_REASON_HEADER], "preload");
    }
  });

  test("nothing, as before, without a remembered conversation for this person, where the root doesn't redirect, or without the server's id on the device", () => {
    const { sent, fetch } = fakeFetch({ "/servers": { body: [{ id: SERVER_ID, slug: "acme" }] } });
    storage.setItem("slock_access_token", jwt(600));
    storage.setItem(`${BOOT_SERVER_THEME_STORAGE_PREFIX}${SERVER_ID}`, JSON.stringify({ theme: "raft", slug: "acme" }));
    runBootScript("/s/acme", { fetch, target: {}, wide: true });
    assert.deepEqual(sent, [], "no conversation remembered");
    rememberedRoot("someone-else");
    runBootScript("/s/acme", { fetch, target: {}, wide: true });
    assert.deepEqual(sent, [], "another person's");
    rememberedRoot();
    runBootScript("/s/acme", { fetch, target: {} });
    assert.deepEqual(sent, [], "a phone's root shows its Home: no redirect to guess for");
    storage.removeItem(`${BOOT_SERVER_THEME_STORAGE_PREFIX}${SERVER_ID}`);
    runBootScript("/s/acme", { fetch, target: {}, wide: true });
    assert.deepEqual(sent, [], "no server id on the device");
    rememberedRoot();
    storage.setItem(`${BOOT_ROOT_CONVERSATION_PREFIX}u1:${SERVER_ID}`, "../x");
    runBootScript("/s/acme", { fetch, target: {}, wide: true });
    assert.deepEqual(sent, [], "not a conversation id");
  });

  test("a guess the list lands on is taken; one it doesn't land on is never taken, and the real conversation is asked for", async () => {
    rememberedRoot();
    runBootScript("/s/acme", { fetch: fakeFetch({ [`/messages/channel/${GUESS_ID}?limit=50&threadPreviewChars=200`]: { body: { messages: ["guessed"] } } }).fetch, wide: true });
    const real = await api.get(`/messages/channel/${REAL_ID}?limit=50&threadPreviewChars=200`, { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(real.data, { from: "network" });
    assert.deepEqual(network, [`/messages/channel/${REAL_ID}?limit=50&threadPreviewChars=200`]);
    const guessed = await api.get(`/messages/channel/${GUESS_ID}?limit=50&threadPreviewChars=200`, { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(guessed.data, { messages: ["guessed"] }, "the guessed page is kept for its own request only");
    assert.equal(network.length, 1);
  });

  test("a guess that is gone (404) is never surfaced: the app's request goes out", async () => {
    rememberedRoot();
    runBootScript("/s/acme", { fetch: fakeFetch({ [`/channels/${GUESS_ID}`]: { status: 404, body: { error: "Channel not found" } } }).fetch, wide: true });
    const { data } = await api.get(`/channels/${GUESS_ID}`, { headers: { "X-Server-Id": SERVER_ID, [CHANNEL_DETAIL_REASON_HEADER]: "preload" } });
    assert.deepEqual(data, { from: "network" });
    assert.deepEqual(network, [`/channels/${GUESS_ID}`]);
  });
});

describe("the API client adopts it", () => {
  function bootOnChannel(answers: Parameters<typeof fakeFetch>[0] = {}) {
    storage.setItem("slock_access_token", jwt(600));
    storage.setItem(`${BOOT_SERVER_THEME_STORAGE_PREFIX}${SERVER_ID}`, JSON.stringify({ theme: "raft", slug: "acme" }));
    const boot = fakeFetch(answers);
    runBootScript(`/s/acme/channel/${CHANNEL_ID}`, { fetch: boot.fetch });
    return boot;
  }

  test("one network call per request: the app's request takes the boot answer, once", async () => {
    const boot = bootOnChannel({ "/auth/me": { body: { id: "u1" } } });
    const { data } = await api.get("/auth/me");
    assert.deepEqual(data, { id: "u1" }, "parsed as the network's answer would be");
    assert.deepEqual(network, [], "nothing sent again");
    await api.get("/auth/me");
    assert.deepEqual(network, ["/auth/me"], "taken once: a later read goes out");
    assert.equal(paths(boot.sent).filter((path) => path === "/auth/me").length, 1);
  });

  /** The page on a cold device: the conversation URL, a token, no theme cache; the boot's /servers answers when `release` is called. */
  function coldBoot(answers: Parameters<typeof fakeFetch>[0] = {}) {
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(`${PAGE}/s/acme/channel/${CHANNEL_ID}`) });
    storage.setItem("slock_access_token", jwt(600));
    const boot = fakeFetch({ "/servers": { body: [{ id: SERVER_ID, slug: "acme" }] }, ...answers });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetch = (url: string, init: { headers: Record<string, string> }) =>
      url.endsWith("/api/servers") ? gate.then(() => boot.fetch(url, init)) : boot.fetch(url, init);
    runBootScript(`/s/acme/channel/${CHANNEL_ID}`, { fetch });
    return { boot, release };
  }
  afterEach(() => {
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(`${PAGE}/s/acme/channel/c1`) });
  });

  test("without the server's id on the device, the boot's read the app asks for first waits for the boot's own instead of racing it", async () => {
    const { boot, release } = coldBoot({ [`/messages/channel/${CHANNEL_ID}?limit=50&threadPreviewChars=200`]: { body: { messages: [{ id: "m1" }] } } });
    const asked = api.get(`/messages/channel/${CHANNEL_ID}?limit=50&threadPreviewChars=200`, { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(network, [], "waiting, not sent");
    release();
    const { data } = await asked;
    assert.deepEqual(data, { messages: [{ id: "m1" }] }, "the boot's answer");
    assert.deepEqual(network, [], "the app sent nothing itself");
    assert.equal(paths(boot.sent).filter((path) => path.startsWith("/messages/")).length, 1, "one messages read in all");
  });

  test("every other request still leaves inside the call, even while the boot's wait is on", async () => {
    const { release } = coldBoot();
    const first = api.get(`/servers/${SERVER_ID}/machines`, { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(network, [`/servers/${SERVER_ID}/machines`], "a server read the boot doesn't send: sent before api.get returns");
    const second = api.get("/release-notes");
    assert.equal(network.at(-1), "/release-notes", "no server header: sent before api.get returns");
    const otherConversation = api.get("/messages/channel/someone-else?limit=50&threadPreviewChars=200", { headers: { "X-Server-Id": SERVER_ID } });
    assert.equal(network.at(-1), "/messages/channel/someone-else?limit=50&threadPreviewChars=200", "another conversation's messages: not the boot's, no wait");
    release();
    await Promise.all([first, second, otherConversation]);
  });

  test("a request aborted while it waits leaves the boot's answer for the next ask", async () => {
    const read = `/messages/channel/${CHANNEL_ID}?limit=50&threadPreviewChars=200`;
    const { release } = coldBoot({ [read]: { body: { messages: [{ id: "m1" }] } } });
    const controller = new AbortController();
    const aborted = api.get(read, { headers: { "X-Server-Id": SERVER_ID }, signal: controller.signal });
    controller.abort();
    await aborted.catch(() => undefined);
    release();
    await flush();
    const before = network.length; // the aborted ask reaches the network adapter, which cancels it (as before this wait)
    const { data } = await api.get(read, { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(data, { messages: [{ id: "m1" }] }, "the boot's answer, still there");
    assert.equal(network.length, before, "the next ask took it: nothing sent");
  });

  test("with no boot script, a GET leaves inside the call", () => {
    void api.get("/release-notes");
    assert.deepEqual(network, ["/release-notes"]);
  });

  test("a server-scoped read is taken only with the same server; the answer's headers come along", async () => {
    bootOnChannel({ [`/messages/channel/${CHANNEL_ID}?limit=50&threadPreviewChars=200`]: { body: { messages: [] }, headers: { "x-sync-horizon": "42" } } });
    const other = await api.get(`/messages/channel/${CHANNEL_ID}?limit=50&threadPreviewChars=200`, { headers: { "X-Server-Id": "1b6f3c2e-1d5a-4e8b-9c7f-2a4d6e8f0a1b" } });
    assert.deepEqual(other.data, { from: "network" }, "another server: asked itself");
    const same = await api.get(`/messages/channel/${CHANNEL_ID}?limit=50&threadPreviewChars=200`, { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(same.data, { messages: [] });
    assert.equal(same.headers.get?.("x-sync-horizon") ?? same.headers["x-sync-horizon"], "42");
    assert.equal(network.length, 1);
    assert.ok(bootSentHistoryRead(), "the socket's starting horizon is refused after a boot history read");
  });

  test("a different header (another token, another reason) is not the same request", async () => {
    bootOnChannel();
    await api.get(`/channels/${CHANNEL_ID}`, { headers: { "X-Server-Id": SERVER_ID, [CHANNEL_DETAIL_REASON_HEADER]: "ensure" } });
    assert.deepEqual(network, [`/channels/${CHANNEL_ID}`]);
    storage.setItem("slock_access_token", jwt(900));
    await api.get("/servers");
    assert.deepEqual(network, [`/channels/${CHANNEL_ID}`, "/servers"]);
  });

  test("the boot script's latest page is the app's own first page (the same URL), so the app takes it", async () => {
    const boot = bootOnChannel({ [latestPagePath(CHANNEL_ID)]: { body: { messages: [{ id: "m1" }] } } });
    assert.ok(paths(boot.sent).includes(latestPageRequest(CHANNEL_ID).url), "the boot sends loadMessages' latest page");
    assert.ok(paths(boot.sent).includes(`/messages/channel/${CHANNEL_ID}?limit=50&${THREAD_PREVIEW_PARAM}`), "50 messages, previews cut");
    const { data } = await api.get(latestPageRequest(CHANNEL_ID).url, { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(data, { messages: [{ id: "m1" }] }, "taken, not sent again");
    assert.deepEqual(network, []);
  });

  test("a failed or 401 boot answer is never surfaced: the app's own request goes out (and takes the usual 401 path)", async () => {
    bootOnChannel({ "/servers": { status: 500 }, "/auth/me": { status: 401, body: { error: "expired" } } });
    assert.deepEqual((await api.get("/servers")).data, { from: "network" });
    assert.deepEqual((await api.get("/auth/me")).data, { from: "network" });
    assert.deepEqual(network, ["/servers", "/auth/me"]);
  });

  test("an answer that landed more than a few seconds before the app asks is not taken", async () => {
    bootOnChannel();
    await flush();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + BOOT_FETCH_TAKE_WITHIN_MS + 1);
    await api.get("/auth/me");
    assert.deepEqual(network, ["/auth/me"]);
  });

  test("the adopted request's span is in the boot request's trace, from when it went out", async () => {
    const spans: { traceId: string; parentSpanId: string | null; startTimeMs: number }[] = [];
    __setWebHttpClientTraceSinkForTest({ record: (span) => { spans.push({ ...span.context, startTimeMs: span.startTimeMs }); } });
    try {
      const boot = bootOnChannel();
      await api.get("/auth/me");
      const [, traceId, spanId] = boot.sent[0].headers.traceparent.split("-");
      assert.equal(spans.length, 1, "one span: the replaced one is never recorded");
      assert.equal(spans[0].traceId, traceId);
      assert.equal(spans[0].parentSpanId, spanId);
      assert.ok(spans[0].startTimeMs <= Date.now());
    } finally {
      __setWebHttpClientTraceSinkForTest(null);
    }
  });

  test("a request that doesn't read (POST) never takes one", async () => {
    bootOnChannel();
    await api.post("/auth/me");
    assert.deepEqual(network, ["/auth/me"]);
  });

  test("readBootFetch reuses an eagerly drained body promise (entry.b) when present", async () => {
    const { readBootFetch } = await import("../src/boot/bootPrefetch");
    let textCalls = 0;
    const response = new Response(JSON.stringify({ eager: true }), { status: 200, headers: { "content-type": "application/json" } });
    const origText = response.text.bind(response);
    response.text = () => {
      textCalls += 1;
      return origText();
    };
    const eagerBody = response.text();
    const answer = await readBootFetch({ u: `${PAGE}/api/auth/me`, h: {}, t: Date.now(), p: Promise.resolve(response), b: eagerBody });
    assert.equal(answer?.status, 200);
    assert.equal(answer?.data, JSON.stringify({ eager: true }));
    assert.equal(textCalls, 1, "must reuse entry.b rather than reading response.text() twice");
  });
});

describe("non-home core pages boot prefetch and adoption", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__raftBootTasksDoneSince;
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(`${PAGE}/s/acme/channel/c1`) });
  });

  function setupWarmServer() {
    storage.setItem("slock_access_token", jwt(600));
    storage.setItem(`${BOOT_SERVER_THEME_STORAGE_PREFIX}${SERVER_ID}`, JSON.stringify({ theme: "raft", slug: "acme" }));
  }

  test("/tasks?tab=all prefetches summary page + bundled mine_done_since counts matching the app's exact URLs", async () => {
    setupWarmServer();
    const boot = fakeFetch({
      "/tasks/server?sort=activity&limit=40&detail=summary": { body: { tasks: [{ id: "t1" }], next_cursor: null } },
    });
    runBootScript("/s/acme/tasks?tab=all", { fetch: boot.fetch });
    const doneSince = recentDoneSince();
    const expectedCounts = `/tasks/server/counts?${serverTaskFilterParams({ mineDoneSince: doneSince }).toString()}`;
    const expectedList = `/tasks/server?${serverTaskPageParams({ filters: {}, sort: "activity", limit: 40, detail: "summary" }).toString()}`;
    assert.ok(paths(boot.sent).includes(expectedList), `expected ${expectedList} in ${paths(boot.sent).join(", ")}`);
    assert.ok(paths(boot.sent).includes(expectedCounts), `expected ${expectedCounts} in ${paths(boot.sent).join(", ")}`);

    // The API client adopts both with zero extra network calls.
    const { data: listData } = await api.get(expectedList, { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(listData, { tasks: [{ id: "t1" }], next_cursor: null });
    await api.get(expectedCounts, { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(network, []);
  });

  test("/tasks default (mine) prefetches all three mine lanes + bundled counts matching tasksPageModel", async () => {
    setupWarmServer();
    const boot = fakeFetch();
    runBootScript("/s/acme/tasks", { fetch: boot.fetch });
    const doneSince = recentDoneSince();
    const [created, fromMsg] = startedSectionFilters(NO_PAGE_FILTERS, doneSince);
    const expectedAssigned = `/tasks/server?${serverTaskPageParams({ filters: assignedSectionFilters(NO_PAGE_FILTERS), sort: "activity", limit: 40, detail: "summary" }).toString()}`;
    const expectedCreated = `/tasks/server?${serverTaskPageParams({ filters: created!, sort: "activity", limit: 40, detail: "summary" }).toString()}`;
    const expectedFromMsg = `/tasks/server?${serverTaskPageParams({ filters: fromMsg!, sort: "activity", limit: 40, detail: "summary" }).toString()}`;
    const sentPaths = paths(boot.sent);
    assert.ok(sentPaths.includes(expectedAssigned), `missing ${expectedAssigned} in ${sentPaths.join(", ")}`);
    assert.ok(sentPaths.includes(expectedCreated), `missing ${expectedCreated} in ${sentPaths.join(", ")}`);
    assert.ok(sentPaths.includes(expectedFromMsg), `missing ${expectedFromMsg} in ${sentPaths.join(", ")}`);

    // Stored board view skips list prefetch but still prefetches counts.
    storage.setItem(BOOT_TASKS_VIEW_MODE_KEY, "board");
    const boardBoot = fakeFetch();
    runBootScript("/s/acme/tasks", { fetch: boardBoot.fetch, target: {} });
    assert.equal(paths(boardBoot.sent).some((p) => p.startsWith("/tasks/server?")), false);
    assert.equal(paths(boardBoot.sent).some((p) => p.startsWith("/tasks/server/counts?")), true);

    // Stored tab preference is honored when ?tab= is absent.
    storage.setItem(BOOT_TASKS_VIEW_MODE_KEY, "list");
    storage.setItem(`${BOOT_TASKS_TAB_PREFIX}${SERVER_ID}.u1`, "all");
    const storedTabBoot = fakeFetch();
    runBootScript("/s/acme/tasks", { fetch: storedTabBoot.fetch, target: {} });
    assert.ok(paths(storedTabBoot.sent).includes("/tasks/server?sort=activity&limit=40&detail=summary"));
  });

  test("/activity prefetches inbox with stored filter & X-Raft-Fetch-Reason: initial, adopted by api.get", async () => {
    setupWarmServer();
    const defaultBoot = fakeFetch({ "/channels/inbox?filter=all&sort=desc&limit=50&offset=0": { body: { items: ["ok"] } } });
    runBootScript("/s/acme/activity", { fetch: defaultBoot.fetch });
    const inboxReq = defaultBoot.sent.find((req) => req.url.includes("/channels/inbox"));
    assert.equal(inboxReq?.headers[CHANNEL_DETAIL_REASON_HEADER], "initial");
    const { data } = await api.get("/channels/inbox", {
      params: { filter: "all", sort: "desc", limit: 50, offset: 0 },
      headers: { "X-Server-Id": SERVER_ID, [CHANNEL_DETAIL_REASON_HEADER]: "initial" },
    });
    assert.deepEqual(data, { items: ["ok"] });
    assert.deepEqual(network, []);

    storage.setItem(`${BOOT_ACTIVITY_FILTER_PREFIX}${SERVER_ID}`, "pinned");
    const pinnedBoot = fakeFetch();
    runBootScript("/s/acme/activity", { fetch: pinnedBoot.fetch, target: {} });
    assert.ok(paths(pinnedBoot.sent).includes("/channels/inbox?filter=all&sort=desc&scope=pinned&limit=50&offset=0"));
    assert.ok(paths(pinnedBoot.sent).includes("/channels/inbox?filter=all&limit=1&offset=0"));
  });

  test("/artifacts, /saved, /computers, and /members prefetch their primary reads", async () => {
    setupWarmServer();
    const artDefault = fakeFetch({ "/artifacts/dashboard/all?sort=opened": { body: { rows: [] } } });
    runBootScript("/s/acme/artifacts", { fetch: artDefault.fetch });
    assert.ok(paths(artDefault.sent).includes("/artifacts/dashboard/all?sort=opened"));
    const { data: artData } = await api.get("/artifacts/dashboard/all?sort=opened", { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(artData, { rows: [] });
    assert.deepEqual(network, []);

    storage.setItem(BOOT_ARTIFACTS_PREFS_KEY, JSON.stringify({ listSort: "updated" }));
    const artUpdated = fakeFetch();
    runBootScript("/s/acme/artifacts", { fetch: artUpdated.fetch, target: {} });
    assert.ok(paths(artUpdated.sent).includes("/artifacts/dashboard/all"));

    storage.setItem(`${BOOT_ARTIFACTS_FILTERS_PREFIX}u1:${SERVER_ID}`, JSON.stringify({ v: 1 }));
    const artFiltered = fakeFetch();
    runBootScript("/s/acme/artifacts", { fetch: artFiltered.fetch, target: {} });
    assert.equal(paths(artFiltered.sent).some((p) => p.startsWith("/artifacts/dashboard/all")), false, "stored filters skip default dashboardAll prefetch");

    const savedBoot = fakeFetch({ "/channels/saved?limit=50&offset=0&sort=desc": { body: { saved: [] } } });
    runBootScript("/s/acme/saved", { fetch: savedBoot.fetch });
    assert.ok(paths(savedBoot.sent).includes("/channels/saved?limit=50&offset=0&sort=desc"));
    await api.get("/channels/saved", { params: { limit: 50, offset: 0, sort: "desc" }, headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(network, []);

    const computersBoot = fakeFetch();
    runBootScript("/s/acme/computers", { fetch: computersBoot.fetch, target: {} });
    assert.ok(paths(computersBoot.sent).includes(`/servers/${SERVER_ID}/machines`));
    assert.ok(paths(computersBoot.sent).includes("/agents"));

    const membersBoot = fakeFetch();
    runBootScript("/s/acme/members", { fetch: membersBoot.fetch, target: {} });
    assert.equal(paths(membersBoot.sent).filter((p) => p === `/servers/${SERVER_ID}/members`).length, 1, "members not duplicated");
    assert.ok(paths(membersBoot.sent).includes("/agents"));

    // Non-home routes must not prefetch hidden-sidebar shell reads (channels, DMs, sidebar-order)
    // so they don't bloat repeat-visit boot adoption before the page paints.
    for (const [label, sent] of [
      ["artifacts", artDefault.sent],
      ["saved", savedBoot.sent],
      ["computers", computersBoot.sent],
      ["members", membersBoot.sent],
    ] as const) {
      assert.equal(paths(sent).includes("/channels?archived=include"), false, `${label} skips channels prefetch`);
      assert.equal(paths(sent).includes("/channels/dm?include=lounges"), false, `${label} skips DM prefetch`);
      assert.equal(paths(sent).includes(`/servers/${SERVER_ID}/sidebar-order`), false, `${label} skips sidebar-order prefetch`);
    }
  });

  test("boot script eagerly drains response.text() into entry.b and parses cold /servers without cloning", async () => {
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(`${PAGE}/s/acme/tasks?tab=all`) });
    storage.setItem("slock_access_token", jwt(600));
    let cloneCalls = 0;
    const boot = fakeFetch({
      "/servers": { body: [{ id: SERVER_ID, slug: "acme" }] },
      "/tasks/server?sort=activity&limit=40&detail=summary": { body: { tasks: [{ id: "eager-1" }], next_cursor: null } },
    });
    const fetch = (url: string, init: { headers: Record<string, string> }) =>
      boot.fetch(url, init).then((res) => {
        res.clone = () => {
          cloneCalls += 1;
          throw new Error("should not call clone()");
        };
        return res;
      });
    runBootScript("/s/acme/tasks?tab=all", { fetch });
    await flush();
    const list = (globalThis as Record<string, unknown>).__raftBootFetches as Array<{ u: string; b?: Promise<string | null> }>;
    const tasksEntry = list.find((e) => e.u.includes("/tasks/server?"));
    assert.ok(tasksEntry?.b, "boot fetch eagerly starts text() drain into entry.b");
    assert.equal(cloneCalls, 0, "cold /servers parse reuses entry.b without clone()");
    const { data } = await api.get("/tasks/server?sort=activity&limit=40&detail=summary", { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(data, { tasks: [{ id: "eager-1" }], next_cursor: null });
    assert.deepEqual(network, []);

    const { readBootFetch } = await import("../src/boot/bootPrefetch");
    const failed = await readBootFetch({
      u: `${PAGE}/api/auth/me`,
      h: {},
      t: Date.now(),
      p: Promise.resolve(new Response("{}", { status: 200 })),
      b: Promise.resolve(null),
    });
    assert.equal(failed, null, "null entry.b falls back cleanly instead of returning invalid data");
  });

  test("cold device /tasks coalesces onto bootServerWait instead of racing /servers", async () => {
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(`${PAGE}/s/acme/tasks?tab=all`) });
    storage.setItem("slock_access_token", jwt(600));
    const boot = fakeFetch({
      "/servers": { body: [{ id: SERVER_ID, slug: "acme" }] },
      "/tasks/server?sort=activity&limit=40&detail=summary": { body: { tasks: [{ id: "cold-1" }], next_cursor: null } },
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetch = (url: string, init: { headers: Record<string, string> }) =>
      url.endsWith("/api/servers") ? gate.then(() => boot.fetch(url, init)) : boot.fetch(url, init);
    runBootScript("/s/acme/tasks?tab=all", { fetch });
    const asked = api.get("/tasks/server?sort=activity&limit=40&detail=summary", { headers: { "X-Server-Id": SERVER_ID } });
    assert.deepEqual(network, [], "waits on boot script's server wait");
    release();
    const { data } = await asked;
    assert.deepEqual(data, { tasks: [{ id: "cold-1" }], next_cursor: null });
    assert.deepEqual(network, []);
  });

  test("BOOT_CATALOG_PRELOAD_STATEMENT preloads boot locale part on signed-in non-home boot-chunk routes only", () => {
    storage.setItem("slock_access_token", jwt(600));
    const runCatalogPreload = (path: string) => {
      const links: string[] = [];
      const doc = {
        documentElement: { classList: { add: () => {} }, dataset: {}, style: { setProperty: () => {} }, setAttribute: () => {} },
        getElementById: (id: string) => (id === BOOT_LOCALE_CATALOGS_ID
          ? { textContent: JSON.stringify({ en: "/assets/en-first.js", "en:boot": "/assets/en-boot.js", "en:rest": "/assets/en-rest.js" }) }
          : null),
        createElement: () => ({ rel: "", crossOrigin: "", href: "" }),
        head: { appendChild: (el: { href: string }) => { links.push(el.href); } },
      };
      new Function("document", "localStorage", "location", "navigator", "window", "fetch", "sessionStorage", "matchMedia", BOOT_HINTS_SCRIPT)(
        doc, storage, new URL(path, PAGE), { languages: ["en"] }, {}, () => Promise.resolve(new Response("{}")), { getItem: () => null }, () => ({ matches: false }),
      );
      return links;
    };
    assert.deepEqual(runCatalogPreload(`/s/acme/channel/${CHANNEL_ID}`), ["/assets/en-first.js"]);
    assert.deepEqual(runCatalogPreload("/s/acme/tasks"), ["/assets/en-first.js", "/assets/en-boot.js"]);
    assert.deepEqual(runCatalogPreload("/s/acme/activity"), ["/assets/en-first.js", "/assets/en-boot.js"]);
    assert.deepEqual(runCatalogPreload("/s/acme/artifacts"), ["/assets/en-first.js", "/assets/en-boot.js"]);
    assert.deepEqual(runCatalogPreload("/s/acme/saved"), ["/assets/en-first.js", "/assets/en-boot.js"]);
    assert.deepEqual(runCatalogPreload("/s/acme/members"), ["/assets/en-first.js", "/assets/en-boot.js"]);
  });
});
