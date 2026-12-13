import assert from "node:assert/strict";
import "./helpers/domSetup";
import api from "../src/api/client";
import { useAuthStore } from "../src/store/authStore";
import { useAnnouncementStore } from "../src/store/announcementStore";
import { useServerStore } from "../src/store/serverStore";
import { actionCardFormDraftKey } from "../src/store/actionCardFormDrafts";
import { authTokenSync } from "../src/utils/authTokenSync";
import { hasSlockdevManualLogout } from "../src/utils/devMode";
import { applyLocalMessageDeletes, useLocalMessageDeletes } from "../src/components/message/localMessageDeletes";
import { isMessageDeletePending, startMessageDelete } from "../src/components/message/messageDeleteUndo";
import type { ToastCommands } from "@botiverse/raft-ui";
import type { Message } from "../src/store/messageStore";

function tokenFor(subject: string): string {
  return `e30.${Buffer.from(JSON.stringify({ sub: subject, type: "access" })).toString("base64url")}.signature`;
}

/**
 * Logging out has to leave nothing of the previous person behind.
 *
 * It used to leave their server list in the store, so the next account inherited it: the
 * app tried to restore a server they could not see ("server not found"), and someone with
 * no servers at all got an empty "Choose server" screen instead of the create-your-first-
 * server step they had stopped on. And in dev, the auto-login promptly signed them back
 * in as the seeded user — which is the one thing logging out must prevent.
 */
test("logout clears the previous account's servers, announcement frontier, and dev auto-login", () => {
  useServerStore.setState({
    servers: [{ id: "s1", slug: "old", name: "Old" }] as never,
    current: { id: "s1", slug: "old", name: "Old" } as never,
    loading: false,
  } as never);
  useAuthStore.setState({
    user: { id: "u1", email: "a@b.com" } as never,
    accessToken: "at",
    refreshToken: null,
  } as never);
  useAnnouncementStore.setState({
    pending: [{ id: "announcement-a" }] as never,
    loaded: true,
    markedReadIds: ["announcement-read-a"],
    writeFailedIds: ["announcement-failed-a"],
  });

  useAuthStore.getState().logout();

  const servers = useServerStore.getState();
  assert.deepEqual(servers.servers, [], "the next person must not inherit these servers");
  assert.equal(servers.current, null);
  assert.equal(servers.loading, true, "loading, not 'known to be empty': the list is unknown again");
  assert.equal(useAuthStore.getState().user, null);
  assert.equal(useAuthStore.getState().accessToken, null);
  assert.deepEqual(
    {
      pending: useAnnouncementStore.getState().pending,
      loaded: useAnnouncementStore.getState().loaded,
      markedReadIds: useAnnouncementStore.getState().markedReadIds,
      writeFailedIds: useAnnouncementStore.getState().writeFailedIds,
    },
    { pending: [], loaded: false, markedReadIds: [], writeFailedIds: [] },
    "user B must never inherit user A's request-only failed-write frontier",
  );
  assert.equal(hasSlockdevManualLogout(), true, "an explicit logout outranks the dev auto-login");
});

test("an external token principal switch clears the prior account's announcement frontier", () => {
  useAuthStore.setState({
    user: { id: "user-a", email: "a@example.com" } as never,
    accessToken: tokenFor("user-a"),
    refreshToken: "refresh-a",
  } as never);
  useAnnouncementStore.setState({
    pending: [],
    loaded: true,
    markedReadIds: [],
    writeFailedIds: ["announcement-failed-a"],
  });

  useAuthStore.getState().setTokens(tokenFor("user-b"), "refresh-b");

  assert.deepEqual(useAnnouncementStore.getState().writeFailedIds, []);
  assert.equal(useAnnouncementStore.getState().loaded, false);
});

// Switch account in the same tab, on the same server (#proj-chat:#65): A's delete for me still goes, as A, and
// B sees the message as the server has it for them: not left out, no "You deleted this message (only for you)".
test("logout sends the deletes still waiting for their Undo, then forgets what this device showed as deleted", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method?: string; headers: Record<string, string> }> = [];
  let answer: (response: Response) => void = () => {};
  try {
    globalThis.fetch = ((url: string, init: RequestInit) => {
      requests.push({ url, method: init.method, headers: init.headers as Record<string, string> });
      return new Promise<Response>((resolve) => { answer = resolve; });
    }) as typeof fetch;
    useServerStore.setState({ current: { id: "srv-1", slug: "one", name: "One" } as never, loading: false } as never);
    useAuthStore.setState({ user: { id: "user-a", email: "a@example.com" } as never, accessToken: "at-a", refreshToken: null } as never);
    localStorage.setItem("slock_access_token", "at-a");
    const toast = { info: () => "undo", warning: () => "", error: () => "", success: () => "", add: () => "", dismiss: () => {} } as unknown as ToastCommands;
    const message = { id: "m-hidden", channelId: "ch", senderId: "someone", messageType: "chat", content: "hi", createdAt: "2026-12-02T09:00:00.000Z", deletedAt: null } as unknown as Message;
    startMessageDelete(message, "me", { toast, formatMessage: ((descriptor: { id: string }) => descriptor.id) as never });
    assert.equal(useLocalMessageDeletes.getState().hiddenForMe["m-hidden"], true, "A: hidden at once");

    useAuthStore.getState().logout();

    assert.deepEqual(requests.map((request) => [request.method, request.url.replace(/^.*\/messages/, "/messages")]), [["PUT", "/messages/m-hidden/hidden"]]);
    assert.equal(requests[0]?.headers.Authorization, "Bearer at-a", "sent as A");
    assert.equal(requests[0]?.headers["X-Server-Id"], "srv-1");
    assert.equal(isMessageDeletePending("m-hidden"), false);
    assert.deepEqual(useLocalMessageDeletes.getState(), { forEveryone: {}, hiddenForMe: {}, rowToast: {} }, "nothing of A's deletes is left");

    // B signs in on the same server; A's request answers only now.
    useServerStore.setState({ current: { id: "srv-1", slug: "one", name: "One" } as never, loading: false } as never);
    useAuthStore.setState({ user: { id: "user-b", email: "b@example.com" } as never, accessToken: "at-b", refreshToken: null } as never);
    answer(new Response(JSON.stringify({ messageId: "m-hidden", channelId: "ch", hidden: true }), { status: 200 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const forB = { ...message, hiddenForMe: undefined };
    assert.deepEqual(applyLocalMessageDeletes([forB], useLocalMessageDeletes.getState()), [forB], "B: the message is in the list");
    assert.equal(useLocalMessageDeletes.getState().hiddenForMe["m-hidden"], undefined, "B: no placeholder");
  } finally {
    globalThis.fetch = originalFetch;
    localStorage.removeItem("slock_access_token");
    useServerStore.setState({ current: null } as never);
  }
});

// A half-answered question card's sheet (store/actionCardFormDrafts.ts) is kept per person in this
// tab's sessionStorage; the next person in the tab must not open it.
function seedFormDrafts() {
  sessionStorage.setItem(actionCardFormDraftKey("user-a", "message-1", "answers")!, JSON.stringify({ page: 1, values: {} }));
  sessionStorage.setItem(actionCardFormDraftKey("user-c", "message-2", "answers")!, JSON.stringify({ page: 0, values: {} }));
  sessionStorage.setItem("unrelated", "kept");
}
const formDraftKeys = () => Object.keys(sessionStorage).filter((key) => key.startsWith("raft.actionCardFormDraft."));

test("logout drops every action-card form draft in the tab", () => {
  seedFormDrafts();
  useAuthStore.setState({ user: { id: "user-a", email: "a@example.com" } as never, accessToken: "at", refreshToken: null } as never);
  useAuthStore.getState().logout();
  assert.deepEqual(formDraftKeys(), []);
  assert.equal(sessionStorage.getItem("unrelated"), "kept");
  sessionStorage.clear();
});

test("another account signing in on another tab drops the form drafts too", () => {
  seedFormDrafts();
  useAuthStore.setState({ user: { id: "user-a", email: "a@example.com" } as never, accessToken: tokenFor("user-a"), refreshToken: "refresh-a" } as never);
  // The other tab wrote its tokens: this tab hears it through the storage event (authTokenSync).
  localStorage.setItem("slock_access_token", tokenFor("user-b"));
  localStorage.setItem("slock_refresh_token", "refresh-b");
  window.dispatchEvent(new StorageEvent("storage", { key: "slock_refresh_token" }));
  assert.deepEqual(formDraftKeys(), []);
  sessionStorage.clear();
});

test("another account's tokens in this tab (setTokens) drop the form drafts; a refresh for the same person keeps them", () => {
  seedFormDrafts();
  useAuthStore.setState({ user: { id: "user-a", email: "a@example.com" } as never, accessToken: tokenFor("user-a"), refreshToken: "refresh-a" } as never);
  useAuthStore.getState().setTokens(tokenFor("user-a"), "refresh-a2");
  assert.equal(formDraftKeys().length, 2, "same person: kept");
  useAuthStore.getState().setTokens(tokenFor("user-b"), "refresh-b");
  assert.deepEqual(formDraftKeys(), []);
  assert.equal(sessionStorage.getItem("unrelated"), "kept");
  sessionStorage.clear();
});

test("refreshing non-JWT tokens locally N times via authTokenSync.publish causes zero resets or loadUser loops", () => {
  seedFormDrafts();
  let meCalls = 0;
  const getSpy = vi.spyOn(api, "get").mockImplementation(async (url: string) => {
    if (url === "/auth/me") meCalls += 1;
    return { data: { id: "smoke-user", email: "smoke@example.test" } } as never;
  });
  let signedOutCalls = 0;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = {
    isDesktop: true,
    serverViews: {
      serverId: null,
      reportRootServer: () => {},
      activate: async () => true,
      signedOut: () => { signedOutCalls += 1; },
      onNavigate: () => () => {},
    },
  };
  useServerStore.setState({
    servers: [{ id: "smoke-server", slug: "smoke", name: "Smoke HQ" }] as never,
    current: { id: "smoke-server", slug: "smoke", name: "Smoke HQ" } as never,
    loading: false,
  } as never);
  useAuthStore.setState({
    user: { id: "smoke-user", email: "smoke@example.test" } as never,
    accessToken: "smoke-fixture",
    refreshToken: "smoke-fixture",
  } as never);

  try {
    for (let i = 0; i < 6; i += 1) {
      const nextToken = i % 2 === 0 ? "smoke-fixture" : `smoke-fixture-${i}`;
      authTokenSync.publish({ accessToken: nextToken, refreshToken: nextToken });
    }

    assert.equal(meCalls, 0, "local publish must not trigger loadUser");
    assert.equal(signedOutCalls, 0, "local publish must not notify root signedOut");
    assert.equal(useServerStore.getState().current?.id, "smoke-server", "current server stays mounted");
    assert.equal(useServerStore.getState().servers.length, 1, "server list stays mounted");
    assert.equal(useServerStore.getState().loading, false);
    assert.equal(useAuthStore.getState().user?.id, "smoke-user");
    assert.equal(formDraftKeys().length, 2);
  } finally {
    getSpy.mockRestore();
    delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
    sessionStorage.clear();
  }
});

test("local authTokenSync.publish with same JWT sub 6 times causes 0 resets, while a different JWT sub purges prior account once and loads the new user once", async () => {
  let meCalls = 0;
  const getSpy = vi.spyOn(api, "get").mockImplementation(async (url: string) => {
    if (url === "/auth/me") meCalls += 1;
    return { data: { id: "user-b", email: "b@example.com" } } as never;
  });
  let signedOutCalls = 0;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = {
    isDesktop: true,
    serverViews: {
      serverId: null,
      reportRootServer: () => {},
      activate: async () => true,
      signedOut: () => { signedOutCalls += 1; },
      onNavigate: () => () => {},
    },
  };

  try {
    seedFormDrafts();
    useServerStore.setState({
      servers: [{ id: "sa", slug: "alpha", name: "Alpha" }] as never,
      current: { id: "sa", slug: "alpha", name: "Alpha" } as never,
      loading: false,
    } as never);
    useAuthStore.setState({
      user: { id: "user-a", email: "a@example.com" } as never,
      accessToken: tokenFor("user-a"),
      refreshToken: "rt-a0",
      initialized: true,
      restoreState: "authenticated",
    } as never);

    // 1. Same JWT sub refreshed 6 times locally -> 0 resets, 0 /auth/me calls.
    for (let i = 1; i <= 6; i += 1) {
      const sameUserJwt = `e30.${Buffer.from(JSON.stringify({ sub: "user-a", type: "access", seq: i })).toString("base64url")}.sig`;
      authTokenSync.publish({ accessToken: sameUserJwt, refreshToken: `rt-a${i}` });
    }
    assert.equal(signedOutCalls, 0, "same JWT sub locally: 0 resets");
    assert.equal(meCalls, 0, "same JWT sub locally: 0 loadUser calls");
    assert.equal(useServerStore.getState().current?.id, "sa");
    assert.equal(formDraftKeys().length, 2);

    // 2. Local refresh picked up user-b's refresh token from shared localStorage before user-b's broadcast arrived:
    //    readable JWT sub changed ("user-a" -> "user-b") -> purges user-a once and calls loadUser once.
    authTokenSync.publish({ accessToken: tokenFor("user-b"), refreshToken: "rt-b1" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(signedOutCalls, 1, "different JWT sub locally: purges user-a once");
    assert.equal(meCalls, 1, "different JWT sub locally: calls loadUser once");
    assert.equal(useServerStore.getState().current, null);
    assert.deepEqual(useServerStore.getState().servers, []);
    assert.deepEqual(formDraftKeys(), []);
    assert.equal(useAuthStore.getState().user?.id, "user-b");

    // If the other tab's delayed storage event for user-b arrives right afterwards, no duplicate purge or loadUser occurs.
    window.dispatchEvent(new StorageEvent("storage", { key: "slock_refresh_token" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(signedOutCalls, 1);
    assert.equal(meCalls, 1);
  } finally {
    getSpy.mockRestore();
    delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
    sessionStorage.clear();
  }
});

test("opaque external tokens reconcile via loadUser: same user keeps state, different user purges prior account once without looping", async () => {
  let meUser = { id: "user-a", email: "a@example.com" };
  let meCalls = 0;
  const getSpy = vi.spyOn(api, "get").mockImplementation(async (url: string) => {
    if (url === "/auth/me") {
      meCalls += 1;
      return { data: meUser } as never;
    }
    return { data: {} } as never;
  });
  let signedOutCalls = 0;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = {
    isDesktop: true,
    serverViews: {
      serverId: null,
      reportRootServer: () => {},
      activate: async () => true,
      signedOut: () => { signedOutCalls += 1; },
      onNavigate: () => () => {},
    },
  };

  try {
    // 1. External tab writes an opaque token belonging to the SAME user-a: 1 /auth/me check, 0 resets.
    seedFormDrafts();
    useServerStore.setState({
      servers: [{ id: "s1", slug: "acme", name: "Acme" }] as never,
      current: { id: "s1", slug: "acme", name: "Acme" } as never,
      loading: false,
    } as never);
    useAuthStore.setState({
      user: { id: "user-a", email: "a@example.com" } as never,
      accessToken: "opaque-a1",
      refreshToken: "rt-a1",
    } as never);

    localStorage.setItem("slock_access_token", "opaque-a2");
    localStorage.setItem("slock_refresh_token", "rt-a2");
    window.dispatchEvent(new StorageEvent("storage", { key: "slock_access_token" }));
    window.dispatchEvent(new StorageEvent("storage", { key: "slock_refresh_token" }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(meCalls, 1, "coalesced across storage events to one /auth/me verification");
    assert.equal(signedOutCalls, 0, "same user verified by /auth/me: zero resets");
    assert.equal(useServerStore.getState().current?.id, "s1");
    assert.equal(formDraftKeys().length, 2);

    // 2. External tab writes an opaque token belonging to a DIFFERENT user-b: 1 /auth/me check, purges user-a once, stops cleanly.
    meUser = { id: "user-b", email: "b@example.com" };
    localStorage.setItem("slock_access_token", "opaque-b1");
    localStorage.setItem("slock_refresh_token", "rt-b1");
    window.dispatchEvent(new StorageEvent("storage", { key: "slock_access_token" }));
    window.dispatchEvent(new StorageEvent("storage", { key: "slock_refresh_token" }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(meCalls, 2, "verified once and did not re-enter loadUser");
    assert.equal(signedOutCalls, 1, "purged user-a once after /auth/me confirmed user-b");
    assert.equal(useServerStore.getState().current, null);
    assert.deepEqual(useServerStore.getState().servers, []);
    assert.deepEqual(formDraftKeys(), []);
    assert.equal(useAuthStore.getState().user?.id, "user-b");

    // 3. Direct setTokens with opaque token + loadUser() also purges once when /auth/me returns another user.
    seedFormDrafts();
    useServerStore.setState({
      servers: [{ id: "s2", slug: "beta", name: "Beta" }] as never,
      current: { id: "s2", slug: "beta", name: "Beta" } as never,
      loading: false,
    } as never);
    meUser = { id: "user-c", email: "c@example.com" };
    useAuthStore.getState().setTokens("opaque-c1", "rt-c1");
    assert.equal(useServerStore.getState().current?.id, "s2", "deferred until loadUser resolves opaque token owner");
    await useAuthStore.getState().loadUser();

    assert.equal(signedOutCalls, 2);
    assert.equal(useServerStore.getState().current, null);
    assert.deepEqual(formDraftKeys(), []);
    assert.equal(useAuthStore.getState().user?.id, "user-c");

    // 4. Cold-boot / pre-me state (`user === null`, `accessToken = tokenFor("user-d")`) overwritten by
    //    an opaque token for `user-e` still remembers `user-d` and purges once `/auth/me` resolves.
    seedFormDrafts();
    useServerStore.setState({
      servers: [{ id: "s4", slug: "delta", name: "Delta" }] as never,
      current: { id: "s4", slug: "delta", name: "Delta" } as never,
      loading: false,
    } as never);
    useAuthStore.setState({
      user: null,
      accessToken: tokenFor("user-d"),
      refreshToken: "rt-d1",
      initialized: true,
      restoreState: "restoring_auth",
    } as never);
    meUser = { id: "user-e", email: "e@example.com" };
    localStorage.setItem("slock_access_token", "opaque-e1");
    localStorage.setItem("slock_refresh_token", "rt-e1");
    window.dispatchEvent(new StorageEvent("storage", { key: "slock_access_token" }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(signedOutCalls, 3, "purged user-d even when user was null before /auth/me");
    assert.equal(useServerStore.getState().current, null);
    assert.deepEqual(formDraftKeys(), []);
    assert.equal(useAuthStore.getState().user?.id, "user-e");
    assert.equal(useAuthStore.getState().restoreState, "authenticated");

    // 5. Same-user external opaque rotation on an authenticated tab never regresses `restoreState`
    //    into `restoring_auth` (so `<ServerLayout />` never unmounts during background verification).
    const seenRestoreStates: string[] = [];
    const unsubRestore = useAuthStore.subscribe((state) => {
      seenRestoreStates.push(state.restoreState);
    });
    meUser = { id: "user-e", email: "e@example.com" };
    localStorage.setItem("slock_access_token", "opaque-e2");
    localStorage.setItem("slock_refresh_token", "rt-e2");
    window.dispatchEvent(new StorageEvent("storage", { key: "slock_access_token" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    unsubRestore();
    assert.equal(seenRestoreStates.includes("restoring_auth"), false, "authenticated tab stays authenticated during same-user opaque verification");
  } finally {
    getSpy.mockRestore();
    delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
    sessionStorage.clear();
  }
});

test("in-flight loadUser is fenced against superseding account switch and logout", async () => {
  let resolveFirstMe: ((value: unknown) => void) | null = null;
  const getSpy = vi.spyOn(api, "get").mockImplementation((url: string) => {
    if (url === "/auth/me" && !resolveFirstMe) {
      return new Promise((resolve) => {
        resolveFirstMe = resolve;
      }) as never;
    }
    return Promise.resolve({ data: { id: "user-b", email: "b@example.com" } }) as never;
  });

  try {
    useAuthStore.setState({
      user: null,
      accessToken: tokenFor("user-a"),
      refreshToken: "rt-a",
      initialized: false,
      restoreState: "restoring_auth",
    } as never);

    const staleLoad = useAuthStore.getState().loadUser();
    // Before user-a's /auth/me resolves, user-b signs in directly.
    useAuthStore.getState().applySignIn({
      user: { id: "user-b", email: "b@example.com" } as never,
      accessToken: tokenFor("user-b"),
      refreshToken: "rt-b",
    });
    useServerStore.setState({
      servers: [{ id: "sb", slug: "beta", name: "Beta" }] as never,
      current: { id: "sb", slug: "beta", name: "Beta" } as never,
      loading: false,
    } as never);

    resolveFirstMe!({ data: { id: "user-a", email: "a@example.com" } });
    await staleLoad;

    assert.equal(useAuthStore.getState().user?.id, "user-b", "stale loadUser must not overwrite user-b");
    assert.equal(useServerStore.getState().current?.id, "sb", "stale loadUser must not purge user-b's servers");
  } finally {
    getSpy.mockRestore();
  }
});
