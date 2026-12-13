import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import type { AxiosAdapter } from "axios";
import "./helpers/domSetup";

import api from "../src/api/client";
import { __resetBootFetchesForTest, BOOT_FETCHES_GLOBAL } from "../src/boot/bootPrefetch";
import { rootDestination, sendRootFetches } from "../src/boot/rootFetches";
import { PLACE_STORAGE_PREFIX } from "../src/hooks/placeMemoryKeys";
import { useAuthStore } from "../src/store/authStore";
import { serversTable } from "../src/store/localTables";
import { useMessageStore } from "../src/store/messageStore";
import { preloadServerRoute } from "../src/store/preloadServerRoute";
import { serverPersistence } from "../src/store/serverPersistenceRegistry";
import { useServerStore } from "../src/store/serverStore";

const token = (type: string, exp = 4_000_000_000, sub = "user-1") => ["{}", JSON.stringify({ sub, type, exp }), "x"].map((part) => btoa(part)).join(".");
const root = { pathname: "/", search: "" };
const C1 = "11111111-1111-4111-8111-111111111111";
const CHANNEL = `/s/acme/channel/${C1}`;
const SERVER = { id: "server-1", slug: "acme", name: "Acme" };
let sent: Array<{ path: string; method: string }> = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  sent = [];
  __resetBootFetchesForTest();
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ path: new URL(url, "https://x.test").pathname.replace(/^.*\/api/, ""), method: init?.method ?? "GET" });
    return new Response(JSON.stringify({ early: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  localStorage.setItem("slock_access_token", token("access"));
  serverPersistence.writeLastServerSlug("acme");
  localStorage.setItem(`${PLACE_STORAGE_PREFIX}:acme`, JSON.stringify({ tab: "chat", places: { chat: CHANNEL } }));
  serversTable.hydrate({ userId: "user-1" }, [SERVER] as never);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  useServerStore.setState({ current: null } as never);
  vi.restoreAllMocks();
});

test("the root goes where ServerRedirect will: the last server's remembered page", () => {
  assert.deepEqual(rootDestination(root), { pathname: CHANNEL, search: "" });
  localStorage.removeItem(`${PLACE_STORAGE_PREFIX}:acme`);
  assert.deepEqual(rootDestination(root), { pathname: "/s/acme", search: "" });
});

test("a stored slug that makes no address is no guess, and never throws", () => {
  for (const slug of ["//", "a b/../..", "%", "\\u0000"]) {
    serverPersistence.writeLastServerSlug(slug);
    assert.doesNotThrow(() => rootDestination(root), slug);
  }
});

test("no guess without a session, a last server, or at any other address", async () => {
  const deep = { pathname: "/s/other/channel/x", search: "?thread=1" };
  assert.equal(rootDestination(deep), deep);
  const intent = { pathname: "/", search: "?invite=abc" };
  assert.equal(rootDestination(intent), intent);
  await sendRootFetches(intent, Promise.resolve());
  serverPersistence.clearLastServerSlug();
  assert.equal(rootDestination(root), root);
  serverPersistence.writeLastServerSlug("acme");
  localStorage.setItem("slock_access_token", token("refresh"));
  assert.equal(rootDestination(root), root);
  await sendRootFetches(root, Promise.resolve());
  assert.deepEqual(sent, []);
});

test("a guess that is never opened only read: nothing is opened, nothing is marked read", async () => {
  const post = vi.spyOn(api, "post");
  await sendRootFetches(root, Promise.resolve());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(sent.map((request) => request.method), ["GET", "GET"]);
  assert.deepEqual(sent.map((request) => request.path), [`/channels/${C1}`, `/messages/channel/${C1}`]);
  assert.equal(post.mock.calls.length, 0);
  assert.equal(useMessageStore.getState().currentChannelId, null);
  assert.equal(useServerStore.getState().current, null);
});

test("what the redirect asks for takes them: neither read reaches the network again", async () => {
  await sendRootFetches(root, Promise.resolve());
  const network: string[] = [];
  const take = api.defaults.adapter as AxiosAdapter;
  // Anything the list does not answer would leave through the browser.
  vi.stubGlobal("XMLHttpRequest", class { constructor() { network.push("request"); throw new Error("network"); } });
  // The redirect made the server current: the app's own code, not a hand-written request, asks next.
  useServerStore.setState({ current: SERVER } as never);
  preloadServerRoute(CHANNEL, "", "user-1");
  await vi.waitFor(() => assert.deepEqual((globalThis as Record<string, unknown>)[BOOT_FETCHES_GLOBAL], [], "both were taken"));
  assert.ok(take, "through the client's own adapter");
  assert.deepEqual(network, []);
  assert.deepEqual(sent.map((request) => request.path), [`/channels/${C1}`, `/messages/channel/${C1}`], "each read went out once");
  vi.unstubAllGlobals();
});

test("someone else's device list has no such server; an expired token that will not refresh sends nothing", async () => {
  localStorage.setItem("slock_access_token", token("access", 4_000_000_000, "user-2"));
  await sendRootFetches(root, Promise.resolve());
  assert.deepEqual(sent, []);
  localStorage.setItem("slock_access_token", token("access", 1));
  useAuthStore.setState({ accessToken: null, refreshToken: null } as never);
  await sendRootFetches(root, Promise.resolve());
  assert.deepEqual(sent, []);
});

test("skips URLs already queued by the pre-bundle boot prefetch script", async () => {
  const preQueued = [
    { u: api.getUri({ url: `/channels/${C1}` }), h: {}, t: Date.now(), p: Promise.resolve(new Response("{}")) },
    { u: api.getUri({ url: `/messages/channel/${C1}?limit=50&threadPreviewChars=200` }), h: {}, t: Date.now(), p: Promise.resolve(new Response("{}")) },
  ];
  (globalThis as Record<string, unknown>)[BOOT_FETCHES_GLOBAL] = preQueued;
  await sendRootFetches(root, Promise.resolve());
  assert.deepEqual(sent, [], "must not re-send URLs already queued in __raftBootFetches");
  assert.equal(preQueued.length, 2);
});

test("a remembered scroll position (a reload): the window around that message, as loadMessageWindowSilent asks for it", async () => {
  sessionStorage.setItem(`slock.scroll-memory.v1.channel:${C1}`, "m3");
  await sendRootFetches(root, Promise.resolve());
  assert.deepEqual(sent.map((request) => request.path), [`/channels/${C1}`, "/messages/context/m3"]);
  const urls = ((globalThis as Record<string, unknown>)[BOOT_FETCHES_GLOBAL] as Array<{ u: string }>).map((entry) => entry.u);
  assert.ok(urls.includes(api.getUri({ url: "/messages/context/m3", params: { channelId: C1 } })));
});
