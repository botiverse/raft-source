import assert from "node:assert/strict";
import "./helpers/domSetup";
import { StrictMode, useCallback } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach } from "vitest";
import { WEB_SEARCH_QUERY_MAX_CHARS, WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactCard } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import {
  DEFAULT_DASHBOARD_FILTERS,
  artifactDashboardFiltersStorageKey,
  clearDashboardFilters,
  clearDashboardFiltersMemoryOnly,
  forgetDashboardFilters,
  hasNarrowedDashboardFilters,
  parseStoredDashboardFilters,
  readDashboardFilters,
  useDashboardFilters,
  writeDashboardFilters,
} from "../src/apps/artifacts/artifactDashboardFilters";
import { cacheDashboardPage, clearDashboardPages } from "../src/apps/artifacts/artifactDashboardCache";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { clearSettledSeenForTests, clearSettledSeenMemoryOnlyForTests } from "../src/apps/artifacts/useArtifactHomeGroups";
import ArtifactsDashboard from "../src/apps/artifacts/ArtifactsDashboard";
import { useAuthStore } from "../src/store/authStore";
import { forgetDrafts } from "../src/store/draftStorage";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";

const USER_AUTHOR = "user:11111111-1111-4111-8111-111111111111" as const;
const AGENT_AUTHOR = "agent:22222222-2222-4222-8222-222222222222" as const;
const PUBLIC_PLACE = { kind: "home", home: "public" } as const;
const SERVER_PLACE = { kind: "home", home: "server" } as const;

const CONVERSATION_PLACE = {
  kind: "conversation" as const,
  conversation: {
    id: "ch-1",
    name: "proj-workspace",
    type: "channel" as const,
    count: 4,
    updatedAt: "2026-11-22T09:00:00.000Z",
  },
};

const DM_PLACE = {
  kind: "conversation" as const,
  conversation: {
    id: "dm-1",
    name: "",
    type: "dm" as const,
    count: 2,
    updatedAt: "2026-11-22T09:30:00.000Z",
    archived: true,
    peerDisplayName: "Remy",
    peer: {
      type: "agent" as const,
      id: "agent-1",
      name: "remy",
      displayName: "Remy",
      avatarUrl: "https://cdn.example/remy.png",
      onBehalfOf: { id: "human-1", name: "xxchan", displayName: "xxchan" },
    },
  },
};

function FilterHarness({ readerId, serverId, testId = "state" }: { readerId: string | null; serverId: string | null; testId?: string }) {
  const { filters, setPlace, setAuthor, setStatus, setSearch, setRelevant } = useDashboardFilters(readerId, serverId);
  const onSearch = useCallback(() => setSearch("roadmap"), [setSearch]);
  const onAll = useCallback(() => setStatus("all"), [setStatus]);
  const onRelevant = useCallback(() => setRelevant(true), [setRelevant]);
  const onPublic = useCallback(() => setPlace(PUBLIC_PLACE), [setPlace]);
  const onUserAuthor = useCallback(() => setAuthor(USER_AUTHOR), [setAuthor]);
  return (
    <div>
      <span data-testid={testId}>{JSON.stringify(filters)}</span>
      <button type="button" onClick={onSearch}>search</button>
      <button type="button" onClick={onAll}>all</button>
      <button type="button" onClick={onRelevant}>relevant</button>
      <button type="button" onClick={onPublic}>public</button>
      <button type="button" onClick={onUserAuthor}>userAuthor</button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  clearDashboardFilters();
  clearDashboardPages();
  clearSettledSeenForTests();
  setArtifactSourceForTests(null);
  resetServerFeatureFlagsForTests();
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("filters persist per (readerId, serverId), restore across simulated reload with stable refs, isolate accounts, and tidy default keys", () => {
  assert.equal(readDashboardFilters("u1", "s1"), DEFAULT_DASHBOARD_FILTERS);
  assert.equal(readDashboardFilters("u1", null), DEFAULT_DASHBOARD_FILTERS);
  assert.equal(readDashboardFilters("u1", ""), DEFAULT_DASHBOARD_FILTERS);
  assert.equal(artifactDashboardFiltersStorageKey("u1", ""), null);
  assert.equal(artifactDashboardFiltersStorageKey("bad:id", "s1"), null);

  writeDashboardFilters("u1", "", { search: "ignored" });
  writeDashboardFilters("u1", "s1", { place: CONVERSATION_PLACE, author: USER_AUTHOR, search: "plan", status: "all", relevant: true });
  writeDashboardFilters("u1", "s2", { place: SERVER_PLACE, author: AGENT_AUTHOR });

  const key1 = artifactDashboardFiltersStorageKey("u1", "s1");
  assert.equal(key1, "raft:artifacts:filters:v1:u1:s1");
  assert.ok(window.localStorage.getItem(key1!) !== null);

  // Account switch isolates other accounts without clobbering u1's persisted storage.
  assert.equal(readDashboardFilters("u2", "s1"), DEFAULT_DASHBOARD_FILTERS);

  // Simulate full page reload by dropping only in-memory caches.
  clearDashboardFiltersMemoryOnly();
  const snapA = readDashboardFilters("u1", "s1");
  const snapB = readDashboardFilters("u1", "s1");
  // Same storage raw string yields an Object.is-identical snapshot reference for useSyncExternalStore.
  assert.equal(Object.is(snapA, snapB), true);
  assert.deepEqual(snapA, {
    place: CONVERSATION_PLACE,
    author: USER_AUTHOR,
    authorActor: null,
    status: "all",
    search: "plan",
    relevant: true,
  });
  assert.deepEqual(readDashboardFilters("u1", "s2"), {
    place: SERVER_PLACE,
    author: AGENT_AUTHOR,
    authorActor: null,
    status: "unsettled",
    search: "",
    relevant: false,
  });

  // forgetDashboardFilters clears u1 across all servers without touching u2.
  writeDashboardFilters("u2", "s1", { search: "keep-u2" });
  forgetDashboardFilters("u1");
  assert.equal(window.localStorage.getItem(key1!), null);
  assert.equal(readDashboardFilters("u1", "s1"), DEFAULT_DASHBOARD_FILTERS);
  assert.equal(readDashboardFilters("u2", "s1").search, "keep-u2");

  // Returning u2 to defaults removes its localStorage entry cleanly too.
  writeDashboardFilters("u2", "s1", { ...DEFAULT_DASHBOARD_FILTERS });
  assert.equal(window.localStorage.getItem(artifactDashboardFiltersStorageKey("u2", "s1")!), null);
});

test("parseStoredDashboardFilters validates every field, clamps search length, and rejects bad payloads cleanly", () => {
  assert.equal(parseStoredDashboardFilters(null), DEFAULT_DASHBOARD_FILTERS);
  assert.equal(parseStoredDashboardFilters("{not-json"), DEFAULT_DASHBOARD_FILTERS);
  assert.equal(parseStoredDashboardFilters("[]"), DEFAULT_DASHBOARD_FILTERS);
  assert.equal(parseStoredDashboardFilters(JSON.stringify({ v: 2, search: "future" })), DEFAULT_DASHBOARD_FILTERS);

  // Rejects whitespace ids, float counts, non-DM peer/peerDisplayName, bad avatar schemes, bad gone/onBehalfOf, and clamps >200 char queries.
  assert.equal(
    parseStoredDashboardFilters(JSON.stringify({
      place: { kind: "conversation", conversation: { id: "   ", name: "bad", type: "channel", count: 1, updatedAt: "x" } },
      author: "not-a-valid-author",
      status: "bogus",
      search: 42,
      relevant: "yes",
    })),
    DEFAULT_DASHBOARD_FILTERS,
  );
  assert.equal(
    parseStoredDashboardFilters(JSON.stringify({
      place: { kind: "conversation", conversation: { id: "c1", name: "general", type: "channel", count: 1.5, updatedAt: "x" } },
    })),
    DEFAULT_DASHBOARD_FILTERS,
  );
  assert.equal(
    parseStoredDashboardFilters(JSON.stringify({
      place: { kind: "conversation", conversation: { id: "c1", name: "   ", type: "channel", count: 1, updatedAt: "x" } },
    })),
    DEFAULT_DASHBOARD_FILTERS,
  );
  assert.equal(
    parseStoredDashboardFilters(JSON.stringify({
      place: { kind: "conversation", conversation: { id: "c1", name: "general", type: "channel", count: 1, updatedAt: "x", peerDisplayName: "leak" } },
    })),
    DEFAULT_DASHBOARD_FILTERS,
  );
  assert.equal(
    parseStoredDashboardFilters(JSON.stringify({
      place: {
        kind: "conversation",
        conversation: {
          id: "dm-bad-avatar",
          name: "",
          type: "dm",
          count: 1,
          updatedAt: "2026-11-22T09:00:00.000Z",
          peer: { type: "user", id: "u1", name: "a", displayName: "A", avatarUrl: "javascript:alert(1)" },
        },
      },
    })),
    DEFAULT_DASHBOARD_FILTERS,
  );
  assert.equal(
    parseStoredDashboardFilters(JSON.stringify({
      place: {
        kind: "conversation",
        conversation: {
          id: "dm-bad-gone",
          name: "",
          type: "dm",
          count: 1,
          updatedAt: "2026-11-22T09:00:00.000Z",
          peer: { type: "user", id: "u1", name: "a", displayName: "A", avatarUrl: null, gone: "unknown" },
        },
      },
    })),
    DEFAULT_DASHBOARD_FILTERS,
  );
  assert.equal(
    parseStoredDashboardFilters(JSON.stringify({
      place: {
        kind: "conversation",
        conversation: {
          id: "dm-bad-behalf",
          name: "",
          type: "dm",
          count: 1,
          updatedAt: "2026-11-22T09:00:00.000Z",
          peer: { type: "user", id: "u1", name: "a", displayName: "A", avatarUrl: null, onBehalfOf: { id: "h1", name: "h", displayName: "H" } },
        },
      },
    })),
    DEFAULT_DASHBOARD_FILTERS,
  );

  // Rejects protocol-relative avatarUrl schemes while accepting Raft pixel-human: human peer avatars.
  assert.equal(
    parseStoredDashboardFilters(JSON.stringify({
      place: {
        kind: "conversation",
        conversation: {
          id: "dm-proto-rel",
          name: "",
          type: "dm",
          count: 1,
          updatedAt: "2026-11-22T09:00:00.000Z",
          peer: { type: "user", id: "u1", name: "a", displayName: "A", avatarUrl: "//evil.example/a.png" },
        },
      },
    })),
    DEFAULT_DASHBOARD_FILTERS,
  );

  const humanPixelDm = {
    kind: "conversation" as const,
    conversation: {
      id: "dm-human-pixel",
      name: "",
      type: "dm" as const,
      count: 1,
      updatedAt: "2026-11-22T09:15:00.000Z",
      peerDisplayName: "xxchan",
      peer: {
        type: "user" as const,
        id: "u1",
        name: "xxchan",
        displayName: "xxchan",
        avatarUrl: "pixel-human:v1:mint.3.side.brown.happy.headphones.none/auto",
      },
    },
  };
  writeDashboardFilters("u1", "s1", { place: humanPixelDm });
  clearDashboardFiltersMemoryOnly();
  assert.deepEqual(readDashboardFilters("u1", "s1").place, humanPixelDm);

  // Clamps overlong queries to WEB_SEARCH_QUERY_MAX_CHARS so reload never hits a 400 loop.
  const tooLong = `  ${"x".repeat(WEB_SEARCH_QUERY_MAX_CHARS + 50)}  `;
  assert.equal(parseStoredDashboardFilters(JSON.stringify({ search: tooLong })).search, "x".repeat(WEB_SEARCH_QUERY_MAX_CHARS));

  // Accepts valid DM conversation + agent peer with onBehalfOf, safely ignores __proto__ keys.
  const validDm = parseStoredDashboardFilters(`{"v":1,"place":${JSON.stringify(DM_PLACE)},"author":"me","status":"settled","search":"ops","relevant":true,"__proto__":{"polluted":true}}`);
  assert.deepEqual(validDm, { place: DM_PLACE, author: "me", authorActor: null, status: "settled", search: "ops", relevant: true });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // Direct corrupt JSON in localStorage falls back safely through readDashboardFilters without throwing.
  const corruptKey = artifactDashboardFiltersStorageKey("u1", "s1");
  assert.ok(corruptKey !== null);
  window.localStorage.setItem(corruptKey, "{bad");
  clearDashboardFiltersMemoryOnly();
  assert.equal(readDashboardFilters("u1", "s1"), DEFAULT_DASHBOARD_FILTERS);
});

test("LRU cap of 16 servers only evicts on writes, never on reads, and survives reload", () => {
  for (let i = 1; i <= 16; i += 1) {
    writeDashboardFilters("u1", `srv-${i}`, { search: `q-${i}` }, 1_000 + i);
  }
  // Reload in-memory cache; reading existing servers must NEVER delete any stored server.
  clearDashboardFiltersMemoryOnly();
  for (let i = 1; i <= 16; i += 1) {
    assert.equal(readDashboardFilters("u1", `srv-${i}`).search, `q-${i}`);
  }
  // Writing a 17th server after reload evicts the oldest persisted server (srv-1) from localStorage.
  writeDashboardFilters("u1", "srv-17", { search: "q-17" }, 2_000);
  assert.equal(window.localStorage.getItem(artifactDashboardFiltersStorageKey("u1", "srv-1")!), null);
  assert.equal(readDashboardFilters("u1", "srv-1").search, "");
  assert.equal(readDashboardFilters("u1", "srv-2").search, "q-2");
  assert.equal(readDashboardFilters("u1", "srv-17").search, "q-17");
});

test("hasNarrowedDashboardFilters ignores status/whitespace and detects narrowed filters", () => {
  assert.equal(hasNarrowedDashboardFilters({ place: null, author: null, search: "   ", relevant: false }), false);
  assert.equal(hasNarrowedDashboardFilters({ place: null, author: null, search: "plan", relevant: false }), true);
  assert.equal(hasNarrowedDashboardFilters({ place: PUBLIC_PLACE, author: null, search: "", relevant: false }), true);
  assert.equal(hasNarrowedDashboardFilters({ place: null, author: USER_AUTHOR, search: "", relevant: false }), true);
  assert.equal(hasNarrowedDashboardFilters({ place: null, author: null, search: "", relevant: true }), true);
});

test("useDashboardFilters stays pure under StrictMode, concurrent readers, reload, and cross-tab storage events", () => {
  const firstMount = render(
    <StrictMode>
      <FilterHarness readerId="u1" serverId="s1" testId="state-u1" />
      <FilterHarness readerId="u2" serverId="s1" testId="state-u2" />
      <FilterHarness readerId={null} serverId="s1" testId="state-anon" />
    </StrictMode>,
  );
  act(() => {
    screen.getAllByText("search")[0]!.click();
    screen.getAllByText("all")[0]!.click();
    screen.getAllByText("relevant")[0]!.click();
    screen.getAllByText("public")[0]!.click();
    screen.getAllByText("userAuthor")[0]!.click();
  });
  assert.deepEqual(JSON.parse(screen.getByTestId("state-u2").textContent ?? "{}"), DEFAULT_DASHBOARD_FILTERS);
  assert.deepEqual(JSON.parse(screen.getByTestId("state-anon").textContent ?? "{}"), DEFAULT_DASHBOARD_FILTERS);
  firstMount.unmount();

  // Simulated browser reload before remounting under StrictMode.
  clearDashboardFiltersMemoryOnly();
  const reloaded = render(
    <StrictMode>
      <FilterHarness readerId="u1" serverId="s1" testId="state-u1" />
    </StrictMode>,
  );
  assert.deepEqual(JSON.parse(screen.getByTestId("state-u1").textContent ?? "{}"), {
    place: PUBLIC_PLACE,
    author: USER_AUTHOR,
    authorActor: null,
    status: "all",
    search: "roadmap",
    relevant: true,
  });

  // Simulate another tab updating u1:s1 in localStorage.
  const key = artifactDashboardFiltersStorageKey("u1", "s1")!;
  act(() => {
    window.localStorage.setItem(key, JSON.stringify({ v: 1, at: 5_000, search: "from-other-tab", status: "settled" }));
    window.dispatchEvent(new StorageEvent("storage", { key, storageArea: window.localStorage }));
  });
  assert.deepEqual(JSON.parse(screen.getByTestId("state-u1").textContent ?? "{}"), {
    place: null,
    author: null,
    authorActor: null,
    status: "settled",
    search: "from-other-tab",
    relevant: false,
  });

  // Simulate another tab clearing localStorage (key === null).
  act(() => {
    window.localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });
  assert.deepEqual(JSON.parse(screen.getByTestId("state-u1").textContent ?? "{}"), DEFAULT_DASHBOARD_FILTERS);

  reloaded.rerender(<FilterHarness readerId="u1" serverId="s2" testId="state-u1" />);
  assert.deepEqual(JSON.parse(screen.getByTestId("state-u1").textContent ?? "{}"), DEFAULT_DASHBOARD_FILTERS);
});

test("quota-full partial failure (getItem works, setItem/removeItem throw) does not shadow memory updates or default reset", () => {
  writeDashboardFilters("u1", "s1", { search: "old" });
  const original = window.localStorage;
  const quotaFull = {
    get length() {
      return original.length;
    },
    clear() {
      original.clear();
    },
    key(index: number) {
      return original.key(index);
    },
    getItem(key: string) {
      return original.getItem(key);
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
    removeItem() {
      throw new Error("QuotaExceededError");
    },
  } satisfies Storage;
  Object.defineProperty(window, "localStorage", { configurable: true, value: quotaFull });
  try {
    writeDashboardFilters("u1", "s1", { search: "updated" });
    assert.equal(readDashboardFilters("u1", "s1").search, "updated");
    writeDashboardFilters("u1", "s1", { ...DEFAULT_DASHBOARD_FILTERS });
    assert.equal(readDashboardFilters("u1", "s1"), DEFAULT_DASHBOARD_FILTERS);
  } finally {
    Object.defineProperty(window, "localStorage", { configurable: true, value: original });
  }
});

test("throwing localStorage falls back cleanly to per-tab memory filters", () => {
  const original = window.localStorage;
  const broken = {
    get length() {
      return 0;
    },
    clear() {},
    key() {
      return null;
    },
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("quota");
    },
    removeItem() {
      throw new Error("blocked");
    },
  } satisfies Storage;
  Object.defineProperty(window, "localStorage", { configurable: true, value: broken });
  try {
    writeDashboardFilters("u1", "s1", { search: "mem-only", relevant: true });
    assert.deepEqual(readDashboardFilters("u1", "s1"), {
      place: null,
      author: null,
      authorActor: null,
      status: "unsettled",
      search: "mem-only",
      relevant: true,
    });
    writeDashboardFilters("u1", "s1", { ...DEFAULT_DASHBOARD_FILTERS });
    assert.equal(readDashboardFilters("u1", "s1"), DEFAULT_DASHBOARD_FILTERS);
  } finally {
    Object.defineProperty(window, "localStorage", { configurable: true, value: original });
  }
});

test("ArtifactsDashboard preserves persisted filters across reload/remount and does not flash unfiltered cache when narrowed", async () => {
  useAuthStore.setState({ user: { id: "u1" } as never });
  setServerFeatureFlagForTests("srv-1", WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  useServerStore.setState({ current: { id: "srv-1", name: "Test Server" } as never });
  const cachedCard: ArtifactCard = {
    id: asArtifactId("pt_cached"),
    url: "https://app.raft.build/artifacts/pt_cached",
    title: "Cached Unfiltered",
    description: null,
    kind: "markdown",
    facts: { sizeBytes: 100, fileCount: 1 },
    preview: { kind: "none" },
    version: 1,
    pinned: false,
    latestVersion: 1,
    author: { type: "user", id: "u1", name: "xxchan", displayName: "xxchan", avatarUrl: null },
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: "2026-11-20T00:00:00.000Z",
    commentCount: 0,
    home: { kind: "server" },
    settled: null,
    reopened: null,
  };
  cacheDashboardPage("u1", "srv-1", "opened", {
    page: {
      rows: [{ card: cachedCard, news: { mentioned: false, newerVersion: false, newComments: 0 }, openedAt: null }],
      nextCursor: null,
      counts: { total: 1, filtered: 1, relevant: 0 },
    },
    byOpened: true,
  });
  writeDashboardFilters("u1", "srv-1", { search: "only-filtered" });

  let resolveCall: ((value: { rows: []; nextCursor: null; counts: { total: number; filtered: number; relevant: number } }) => void) | null = null;
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    dashboardAll: () => new Promise((resolve) => {
      resolveCall = resolve;
    }),
  });

  const view = render(
    <TestIntlProvider>
      <ArtifactsDashboard serverId="srv-1" />
    </TestIntlProvider>,
  );

  // Must not flash the unfiltered cached card while the narrowed search request is in flight.
  assert.ok(screen.queryByText("Cached Unfiltered") === null);
  assert.equal((screen.getByTestId("artifacts-all-search") as HTMLInputElement).value, "only-filtered");

  await act(async () => {
    assert.ok(resolveCall !== null, "dashboardAll called");
    resolveCall({ rows: [], nextCursor: null, counts: { total: 1, filtered: 0, relevant: 0 } });
  });
  assert.ok(screen.getByTestId("artifacts-all-empty") !== null);
  view.unmount();

  // Simulate full browser reload before remounting ArtifactsDashboard.
  clearDashboardFiltersMemoryOnly();
  render(
    <StrictMode>
      <TestIntlProvider>
        <ArtifactsDashboard serverId="srv-1" />
      </TestIntlProvider>
    </StrictMode>,
  );
  assert.equal((screen.getByTestId("artifacts-all-search") as HTMLInputElement).value, "only-filtered");
});

test("authorActor validates shape/matching id, clears when author changes, and tolerates legacy payloads", () => {
  const waMember = {
    type: "user" as const,
    id: "11111111-1111-4111-8111-111111111111",
    name: "wamember",
    displayName: "WA member",
    avatarUrl: null,
  };
  const mismatched = {
    type: "agent" as const,
    id: "22222222-2222-4222-8222-222222222222",
    name: "other",
    displayName: "Other",
    avatarUrl: null,
  };

  // Mismatched or bad-avatar authorActor is stripped cleanly.
  const strippedMismatch = parseStoredDashboardFilters(JSON.stringify({ v: 1, author: USER_AUTHOR, authorActor: mismatched }));
  assert.equal(strippedMismatch.author, USER_AUTHOR);
  assert.equal(strippedMismatch.authorActor, null);

  const strippedBadAvatar = parseStoredDashboardFilters(JSON.stringify({
    v: 1,
    author: USER_AUTHOR,
    authorActor: { ...waMember, avatarUrl: "javascript:alert(1)" },
  }));
  assert.equal(strippedBadAvatar.authorActor, null);

  // Valid authorActor persists through reload and clears cleanly when author changes or resets.
  writeDashboardFilters("u1", "s1", { author: USER_AUTHOR, authorActor: waMember });
  clearDashboardFiltersMemoryOnly();
  assert.deepEqual(readDashboardFilters("u1", "s1").authorActor, waMember);

  writeDashboardFilters("u1", "s1", { author: "me" });
  assert.equal(readDashboardFilters("u1", "s1").author, "me");
  assert.equal(readDashboardFilters("u1", "s1").authorActor, null);

  // Uppercase prefix is rejected (matches server AUTHOR_VALUE); uppercase hex UUID normalizes to lowercase.
  const upperPrefix = parseStoredDashboardFilters(JSON.stringify({ v: 1, author: "USER:11111111-1111-4111-8111-111111111111" }));
  assert.equal(upperPrefix.author, null);

  const upperUuid = `user:${"11111111-1111-4111-8111-AAAAAAAAAAAA"}`;
  const normalized = parseStoredDashboardFilters(JSON.stringify({
    v: 1,
    author: upperUuid,
    authorActor: { ...waMember, id: "11111111-1111-4111-8111-aaaaaaaaaaaa" },
  }));
  assert.equal(normalized.author, "user:11111111-1111-4111-8111-aaaaaaaaaaaa");
  assert.equal(normalized.authorActor?.id, "11111111-1111-4111-8111-aaaaaaaaaaaa");
});

test("0-result F5 reload preserves author name/avatar and Status chip, Clear all resets every filter synchronously without spurious q fetch, and legacy entries resolve", async () => {
  useAuthStore.setState({ user: { id: "u1" } as never });
  setServerFeatureFlagForTests("srv-1", WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  useServerStore.setState({ current: { id: "srv-1", name: "Test Server" } as never });

  const waMember = {
    type: "user" as const,
    id: "11111111-1111-4111-8111-111111111111",
    name: "wamember",
    displayName: "WA member",
    avatarUrl: "https://cdn.example/wa-member.png",
  };
  const qaBot = {
    type: "agent" as const,
    id: "22222222-2222-4222-8222-222222222222",
    name: "qabot",
    displayName: "QA Bot",
    avatarUrl: "https://cdn.example/qa-bot.png",
    onBehalfOf: { id: "h1", name: "xxchan", displayName: "xxchan" },
  };
  const initialCard: ArtifactCard = {
    id: asArtifactId("pt_1"),
    url: "https://app.raft.build/artifacts/pt_1",
    title: "Initial Row",
    description: null,
    kind: "markdown",
    facts: { sizeBytes: 100, fileCount: 1 },
    preview: { kind: "none" },
    version: 1,
    pinned: false,
    latestVersion: 1,
    author: waMember,
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: "2026-11-20T00:00:00.000Z",
    commentCount: 0,
    home: { kind: "server" },
    settled: null,
    reopened: null,
  };

  let returnEmpty = false;
  let authorQueries = 0;
  let calls: Array<Record<string, unknown>> = [];
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    dashboardAuthors: async () => {
      authorQueries += 1;
      return { authors: [waMember] };
    },
    dashboardAll: async (options) => {
      calls.push({ ...options });
      return returnEmpty
        ? { rows: [], nextCursor: null, counts: { total: 1, filtered: 0, relevant: 0 } }
        : {
            rows: [{ card: initialCard, news: { mentioned: false, newerVersion: false, newComments: 0 }, openedAt: null }],
            nextCursor: null,
            counts: { total: 1, filtered: 1, relevant: 0 },
          };
    },
  });

  // First visit learns settled support on srv-1 from loaded rows.
  const firstMount = render(
    <TestIntlProvider>
      <ArtifactsDashboard serverId="srv-1" />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    assert.ok(screen.queryByTestId("artifacts-all-status") !== null);
  });
  firstMount.unmount();

  // Persist all 5 filters including search + settled status + agent authorActor, then simulate F5 reload with 0 matching rows.
  returnEmpty = true;
  writeDashboardFilters("u1", "srv-1", {
    place: SERVER_PLACE,
    author: AGENT_AUTHOR,
    authorActor: qaBot,
    status: "settled",
    search: "qa",
    relevant: true,
  });
  clearDashboardFiltersMemoryOnly();
  clearSettledSeenMemoryOnlyForTests();
  calls = [];

  const reloaded = render(
    <TestIntlProvider>
      <ArtifactsDashboard serverId="srv-1" />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    assert.ok(screen.queryByTestId("artifacts-all-empty") !== null);
  });

  assert.equal(screen.getByTestId("artifacts-all-author-filter-value").textContent, "QA Bot");
  assert.ok(screen.getByTestId("artifacts-all-author-filter").querySelector("img, svg") !== null);
  assert.ok(screen.getByTestId("artifacts-all-status").textContent?.includes("Status: Settled"));
  assert.equal((screen.getByTestId("artifacts-all-search") as HTMLInputElement).value, "qa");
  assert.equal(screen.getByTestId("artifacts-all-relevant").getAttribute("aria-pressed"), "true");
  assert.equal(authorQueries, 0, "persisted authorActor avoids extra dashboardAuthors fetch");

  // Clear all resets ALL 5 filters (place, author, status, search, relevant) in one pass with NO spurious q="qa" query.
  calls = [];
  const clearBtn = screen.getByTestId("artifacts-all-toolbar-clear");
  act(() => {
    fireEvent.click(clearBtn);
  });
  assert.equal((screen.getByTestId("artifacts-all-search") as HTMLInputElement).value, "");
  assert.ok(screen.getByTestId("artifacts-all-status").textContent?.includes("Status: Unsettled"));
  assert.equal(screen.getByTestId("artifacts-all-author-filter-value").textContent, "Author");
  assert.equal(screen.getByTestId("artifacts-all-conversation-filter-value").textContent, "By conversation");
  assert.equal(screen.getByTestId("artifacts-all-relevant").getAttribute("aria-pressed"), "false");
  assert.ok(screen.queryByTestId("artifacts-all-toolbar-clear") === null);
  assert.equal(window.localStorage.getItem(artifactDashboardFiltersStorageKey("u1", "srv-1")!), null);
  await waitFor(() => {
    assert.ok(calls.length > 0);
  });
  assert.equal(calls.some((call) => "q" in call), false, "Clear all must never fire a spurious q fetch");
  reloaded.unmount();

  // Subsequent F5 reload stays completely cleared while keeping Status chip visible.
  clearDashboardFiltersMemoryOnly();
  clearSettledSeenMemoryOnlyForTests();
  const afterClearReload = render(
    <TestIntlProvider>
      <ArtifactsDashboard serverId="srv-1" />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    assert.ok(screen.queryByTestId("artifacts-all-status") !== null);
  });
  assert.equal((screen.getByTestId("artifacts-all-search") as HTMLInputElement).value, "");
  assert.ok(screen.getByTestId("artifacts-all-status").textContent?.includes("Status: Unsettled"));
  afterClearReload.unmount();

  // Live fresher actor metadata from `seen` is never downgraded back to older persisted `authorActor` when `seen` later goes empty.
  returnEmpty = false;
  const freshMember = { ...waMember, displayName: "WA member Renamed" };
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    dashboardAuthors: async () => ({ authors: [freshMember] }),
    dashboardAll: async () => (returnEmpty
      ? { rows: [], nextCursor: null, counts: { total: 1, filtered: 0, relevant: 0 } }
      : {
          rows: [{ card: { ...initialCard, author: freshMember }, news: { mentioned: false, newerVersion: false, newComments: 0 }, openedAt: null }],
          nextCursor: null,
          counts: { total: 1, filtered: 1, relevant: 0 },
        }),
  });
  writeDashboardFilters("u1", "srv-1", { author: USER_AUTHOR, authorActor: waMember });
  clearDashboardFiltersMemoryOnly();
  clearSettledSeenMemoryOnlyForTests();
  const liveThenEmpty = render(
    <TestIntlProvider>
      <ArtifactsDashboard serverId="srv-1" />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    assert.equal(screen.getByTestId("artifacts-all-author-filter-value").textContent, "WA member Renamed");
  });
  returnEmpty = true;
  act(() => {
    fireEvent.change(screen.getByTestId("artifacts-all-search"), { target: { value: "no-hit" } });
  });
  await waitFor(() => {
    assert.ok(screen.queryByTestId("artifacts-all-empty") !== null);
  });
  assert.equal(screen.getByTestId("artifacts-all-author-filter-value").textContent, "WA member Renamed");
  liveThenEmpty.unmount();

  // EmptyState clear tidies hidden persisted status when settledEnabled is false and user clicks "Clear search".
  clearSettledSeenForTests();
  writeDashboardFilters("u1", "srv-1", { search: "missing", status: "all" });
  clearDashboardFiltersMemoryOnly();
  const emptyHiddenStatus = render(
    <TestIntlProvider>
      <ArtifactsDashboard serverId="srv-1" />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    assert.ok(screen.queryByTestId("artifacts-all-empty") !== null);
  });
  const key = artifactDashboardFiltersStorageKey("u1", "srv-1")!;
  assert.ok(window.localStorage.getItem(key) !== null);
  const emptyAction = screen.getByTestId("artifacts-all-empty").querySelector("button");
  assert.ok(emptyAction !== null);
  act(() => {
    fireEvent.click(emptyAction);
  });
  assert.equal(window.localStorage.getItem(key), null, "EmptyState clear resets hidden status too");
  emptyHiddenStatus.unmount();

  // Legacy persisted filter payload (no authorActor field) with 0 rows falls back to dashboardAuthors({ q: "" }).
  let legacyQueries = 0;
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    dashboardAuthors: async () => {
      legacyQueries += 1;
      return { authors: [freshMember] };
    },
    dashboardAll: async () => ({ rows: [], nextCursor: null, counts: { total: 1, filtered: 0, relevant: 0 } }),
  });
  window.localStorage.setItem(key, JSON.stringify({ v: 1, at: Date.now(), author: USER_AUTHOR, status: "all", search: "none" }));
  clearDashboardFiltersMemoryOnly();
  clearSettledSeenMemoryOnlyForTests();
  const legacyMount = render(
    <TestIntlProvider>
      <ArtifactsDashboard serverId="srv-1" />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    assert.equal(screen.getByTestId("artifacts-all-author-filter-value").textContent, "WA member Renamed");
  });
  assert.equal(legacyQueries, 1);
  legacyMount.unmount();

  // Sign-out clears both persisted filters and settled-seen storage for the signed-out user.
  writeDashboardFilters("u1", "srv-1", { search: "keep" });
  returnEmpty = false;
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    dashboardAll: async () => ({
      rows: [{ card: initialCard, news: { mentioned: false, newerVersion: false, newComments: 0 }, openedAt: null }],
      nextCursor: null,
      counts: { total: 1, filtered: 1, relevant: 0 },
    }),
  });
  const seedSettled = render(
    <TestIntlProvider>
      <ArtifactsDashboard serverId="srv-1" />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    assert.ok(window.localStorage.getItem("raft:artifacts:settled-seen:v1:u1") !== null);
  });
  seedSettled.unmount();
  forgetDrafts("u1");
  assert.equal(window.localStorage.getItem(key), null);
  assert.equal(window.localStorage.getItem("raft:artifacts:settled-seen:v1:u1"), null);
});

test("ArtifactsDashboard renders PanelHeader (h1 + count) outside and before DashboardToolbar on desktop", async () => {
  useAuthStore.setState({ user: { id: "u1" } as never });
  setServerFeatureFlagForTests("srv-1", WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  useServerStore.setState({ current: { id: "srv-1", name: "Test Server" } as never });

  const rowCard: ArtifactCard = {
    id: asArtifactId("pt_header_check"),
    url: "https://app.raft.build/artifacts/pt_header_check",
    title: "Header Layout Check",
    description: null,
    kind: "markdown",
    facts: { sizeBytes: 120, fileCount: 1 },
    preview: { kind: "none" },
    version: 1,
    pinned: false,
    latestVersion: 1,
    author: { type: "user", id: "u1", name: "xxchan", displayName: "xxchan", avatarUrl: null },
    createdAt: "2026-11-22T00:00:00.000Z",
    updatedAt: "2026-11-22T00:00:00.000Z",
    commentCount: 0,
    home: { kind: "server" },
    settled: null,
    reopened: null,
  };

  setArtifactSourceForTests({
    ...fakeArtifactSource,
    dashboardAll: async (options) => ({
      rows: [{ card: rowCard, news: { mentioned: false, newerVersion: false, newComments: 0 }, openedAt: null }],
      nextCursor: null,
      counts: { total: 24, filtered: options?.relevant ? 5 : 24, relevant: 2 },
    }),
  });

  render(
    <TestIntlProvider>
      <ArtifactsDashboard serverId="srv-1" />
    </TestIntlProvider>,
  );

  await waitFor(() => {
    assert.ok(screen.queryByTestId("artifacts-dashboard-count") !== null);
  });

  // Confirm desktop branch (no phone FilterStrip).
  assert.ok(screen.queryByTestId("artifacts-all-filter-strip") === null);

  const header = screen.getByTestId("artifacts-dashboard-header");
  const toolbar = screen.getByTestId("artifacts-all-toolbar");

  assert.equal(header.dataset.slot, "panel-header");
  assert.equal(within(header).getByRole("heading", { level: 1 }).textContent, "Artifacts");
  assert.equal(within(header).getByTestId("artifacts-dashboard-count").textContent, "24 Artifacts");
  assert.equal(toolbar.contains(header), false);
  assert.equal(header.contains(toolbar), false);
  assert.ok(toolbar.querySelector("h1") === null);
  assert.ok(Boolean(header.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING));

  // Narrowing updates PanelMeta inside PanelHeader while keeping it outside DashboardToolbar.
  act(() => {
    fireEvent.click(screen.getByTestId("artifacts-all-relevant"));
  });
  await waitFor(() => {
    assert.equal(within(header).getByTestId("artifacts-dashboard-count").textContent, "5 of 24 Artifacts");
  });
  assert.equal(toolbar.contains(header), false);
});
