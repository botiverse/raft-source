// Settled & home groups (#362): useArtifactHomeGroups keeps own settles and
// builds settled-filtered "For you" + adaptive date groups, plus Activity row
// rendering stays aligned.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { createIntl } from "react-intl";
import { TooltipProvider } from "@botiverse/raft-ui";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactDashboardAllNews, ArtifactSettled, ArtifactWebDashboardAll, ArtifactWebSettlement, ObjectInboxItem } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { artifactActivityRowParts } from "../src/apps/artifacts/artifactActivityRow";
import { allItems } from "../src/apps/artifacts/artifactDashboardItems";
import type { AllArtifacts } from "../src/apps/artifacts/artifactDashboardParts";
import { DashboardList } from "../src/apps/artifacts/ArtifactDashboardList";
import { ArtifactListRow } from "../src/apps/artifacts/ArtifactDashboardRows";
import type { ArtifactDashboardView } from "../src/apps/artifacts/artifactDashboardPrefs";
import type { ArtifactHomeStatusFilter } from "../src/apps/artifacts/artifactHomeDateGroups";
import { reportOwnSettle } from "../src/apps/artifacts/artifactOwnSettles";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { ArtifactTile } from "../src/apps/artifacts/ArtifactTile";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { clearSettledSeenForTests, clearSettledSeenMemoryOnlyForTests, useArtifactHomeGroups } from "../src/apps/artifacts/useArtifactHomeGroups";
import { mergedMessages } from "../src/i18n/messages";
import { useAuthStore } from "../src/store/authStore";
import { forgetDrafts } from "../src/store/draftStorage";

const NOW = Date.parse("2026-11-18T15:00:00.000Z");
const RECENT = "2026-11-18T14:00:00.000Z";
const IDLE = "2026-10-01T10:00:00.000Z";
const REMY = { type: "agent" as const, id: "a1", name: "remy", displayName: "Remy", avatarUrl: null };
const SETTLED: ArtifactSettled = { by: REMY, at: "2026-11-18T14:59:00.000Z", version: 2 };
const NO_NEWS: ArtifactDashboardAllNews = { mentions: 0, versions: 0, comments: 0 };

function card(id: string, updatedAt: string = IDLE, settled: ArtifactSettled | null = null): ArtifactCard {
  return {
    id: asArtifactId(id), url: `https://app.raft.build/artifacts/${id}`, title: id, description: null, kind: "markdown",
    facts: { sizeBytes: 1, fileCount: 1 }, preview: { kind: "none" }, version: 2, pinned: false, latestVersion: 2,
    author: REMY, createdAt: IDLE, updatedAt, commentCount: 0, home: { kind: "server" }, settled, reopened: null,
  };
}

type Row = [id: string, updatedAt: string, settled: ArtifactSettled | null, news?: Partial<ArtifactDashboardAllNews>];
const pageOf = (rows: Row[]): ArtifactWebDashboardAll => ({
  rows: rows.map(([id, updatedAt, settled, news]) => ({ card: card(id, updatedAt, settled), openedAt: null, news: { ...NO_NEWS, ...news } })),
  nextCursor: null,
});

/** The page's row `id`'s card. */
function cardIn(page: ArtifactWebDashboardAll, id: string): ArtifactCard {
  const row = page.rows.find((candidate) => candidate.card.id === id);
  if (!row) throw new Error(`no row ${id}`);
  return row.card;
}

interface Props {
  page: ArtifactWebDashboardAll;
  serverId?: string | null;
  pageServerId?: string | null;
  view?: ArtifactDashboardView;
  status?: ArtifactHomeStatusFilter;
  searching?: boolean;
  byOpened?: boolean;
  extended?: boolean;
}

function mount(initial: Props, reads: boolean[] = []) {
  const wrapper = ({ children }: { children: ReactNode }) => <TestIntlProvider>{children}</TestIntlProvider>;
  return renderHook(({ page, serverId = "s1", pageServerId = serverId, view = "grid", status = "unsettled", searching = false, byOpened = false, extended = false }: Props) => useArtifactHomeGroups({
    items: allItems(page.rows, byOpened),
    page,
    serverId,
    pageServerId,
    view,
    status,
    searching,
    byOpened,
    extended,
    now: NOW,
    timeZone: "UTC",
    read: async (keepRows) => {
      reads.push(keepRows);
    },
  }), { initialProps: initial, wrapper });
}

const visibleIds = (result: { current: ReturnType<typeof useArtifactHomeGroups> }) => result.current.grouped.visible.map((item) => item.card.id);
const forYouIds = (result: { current: ReturnType<typeof useArtifactHomeGroups> }) => result.current.grouped.forYou.map((item) => item.card.id);
const groupKeys = (result: { current: ReturnType<typeof useArtifactHomeGroups> }) => result.current.grouped.dateGroups.map((g) => [g.key, g.items.map((item) => item.card.id)]);

describe("useArtifactHomeGroups (#362)", () => {
  afterEach(() => {
    cleanup();
    clearSettledSeenForTests();
    setArtifactSourceForTests(null);
    useAuthStore.setState(useAuthStore.getInitialState(), true);
  });

  it("hides plain settled rows under default unsettled status while keeping mentioned/new-comment settled rows and building For you + date groups", () => {
    const page = pageOf([
      ["active", RECENT, null],
      ["settled-plain", RECENT, SETTLED],
      ["settled-mentioned", IDLE, SETTLED, { mentions: 1 }],
      ["settled-comment", IDLE, SETTLED, { comments: 2 }],
      ["other-old", IDLE, null],
    ]);
    const { result, rerender } = mount({ page });

    assert.equal(result.current.settledEnabled, true);
    assert.deepEqual(visibleIds(result), ["active", "settled-mentioned", "settled-comment", "other-old"]);
    assert.equal(result.current.grouped.hiddenSettledCount, 1);
    assert.deepEqual(forYouIds(result), ["settled-mentioned", "settled-comment"]);
    assert.deepEqual(groupKeys(result), [
      ["week:this", ["active"]],
      ["earlier", ["other-old"]],
    ]);

    rerender({ page, status: "all" });
    assert.equal(result.current.grouped.dimmedSettledCount, 3);
    assert.deepEqual(groupKeys(result), [
      ["week:this", ["active", "settled-plain"]],
      ["earlier", ["other-old"]],
    ]);

    rerender({ page, status: "settled" });
    assert.deepEqual(visibleIds(result), ["settled-plain", "settled-mentioned", "settled-comment"]);
    assert.equal(result.current.grouped.hiddenSettledCount, 0);
    assert.equal(result.current.grouped.dimmedSettledCount, 0);

    // Search switches to flat mode while still respecting active status filter.
    rerender({ page, status: "unsettled", searching: true });
    assert.equal(result.current.grouped.searching, true);
    assert.deepEqual(result.current.grouped.forYou, []);
    assert.deepEqual(result.current.grouped.dateGroups, []);
    assert.deepEqual(visibleIds(result), ["active", "settled-mentioned", "settled-comment", "other-old"]);
  });

  it("remembers settledEnabled per server across empty filtered pages and resets when switching servers", () => {
    const pageWithSettled = pageOf([["a", RECENT, null]]);
    const emptyPage = pageOf([]);
    const { result, rerender } = mount({ page: pageWithSettled, serverId: "s1" });
    assert.equal(result.current.settledEnabled, true);

    rerender({ page: emptyPage, serverId: "s1", status: "settled" });
    assert.equal(result.current.settledEnabled, true);

    const { settled: _settled, reopened: _reopened, ...off } = card("f", RECENT, null);
    // Stale rows from s1 still mounted while serverId switches to s2 must not mark s2 settled-enabled.
    rerender({ page: pageWithSettled, serverId: "s2", pageServerId: "s1" });
    assert.equal(result.current.settledEnabled, false);
    rerender({ page: { rows: [{ card: off, openedAt: null, news: NO_NEWS }], nextCursor: null }, serverId: "s2", pageServerId: "s2" });
    assert.equal(result.current.settledEnabled, false);
  });

  it("persists settledEnabled across simulated F5 reload when filtered to 0 rows, clears when flag turns off on loaded rows, and forgets on sign-out", () => {
    useAuthStore.setState({ user: { id: "u1" } as never });
    const pageWithSettled = pageOf([["a", RECENT, null]]);
    const emptyPage = pageOf([]);
    const { result, unmount } = mount({ page: pageWithSettled, serverId: "s1" });
    assert.equal(result.current.settledEnabled, true);
    unmount();

    // Simulated F5 reload with 0 matching rows keeps settledEnabled=true for s1 while leaving s2 off.
    clearSettledSeenMemoryOnlyForTests();
    const reloadedEmpty = mount({ page: emptyPage, serverId: "s1", status: "all" });
    assert.equal(reloadedEmpty.result.current.settledEnabled, true);
    reloadedEmpty.unmount();

    const otherServer = mount({ page: emptyPage, serverId: "s2", status: "all" });
    assert.equal(otherServer.result.current.settledEnabled, false);
    otherServer.unmount();

    // When non-empty rows load without `settled` (server flag turned off), settledEnabled turns off and removes stored state.
    const { settled: _settled, reopened: _reopened, ...off } = card("f", RECENT, null);
    const flagOff = mount({ page: { rows: [{ card: off, openedAt: null, news: NO_NEWS }], nextCursor: null }, serverId: "s1" });
    assert.equal(flagOff.result.current.settledEnabled, false);
    flagOff.unmount();

    clearSettledSeenMemoryOnlyForTests();
    const afterFlagOff = mount({ page: emptyPage, serverId: "s1" });
    assert.equal(afterFlagOff.result.current.settledEnabled, false);
    afterFlagOff.unmount();

    // Sign-out clears settled-seen storage for that reader.
    const seenAgain = mount({ page: pageWithSettled, serverId: "s1" });
    assert.equal(seenAgain.result.current.settledEnabled, true);
    seenAgain.unmount();
    forgetDrafts("u1");
    clearSettledSeenMemoryOnlyForTests();
    const afterSignOut = mount({ page: emptyPage, serverId: "s1" });
    assert.equal(afterSignOut.result.current.settledEnabled, false);
  });

  it("enforces 16-server LRU cap with persisted recency bump, syncs cross-tab StorageEvents, and degrades cleanly on corrupt or throwing storage", () => {
    useAuthStore.setState({ user: { id: "u1" } as never });
    const pageWithSettled = pageOf([["a", RECENT, null]]);
    const emptyPage = pageOf([]);

    // Fill 16 servers [s1..s16], simulate reload, revisit s1 to bump recency, then add s17 -> s2 evicted, s1 kept.
    for (let i = 1; i <= 16; i += 1) {
      const m = mount({ page: pageWithSettled, serverId: `s${i}` });
      m.unmount();
    }
    clearSettledSeenMemoryOnlyForTests();
    const revisitS1 = mount({ page: pageWithSettled, serverId: "s1" });
    revisitS1.unmount();
    const addS17 = mount({ page: pageWithSettled, serverId: "s17" });
    addS17.unmount();

    clearSettledSeenMemoryOnlyForTests();
    assert.equal(mount({ page: emptyPage, serverId: "s1" }).result.current.settledEnabled, true);
    assert.equal(mount({ page: emptyPage, serverId: "s2" }).result.current.settledEnabled, false);
    assert.equal(mount({ page: emptyPage, serverId: "s17" }).result.current.settledEnabled, true);

    // Cross-tab StorageEvent syncs another tab's settled-seen list and global storage.clear().
    const storageKey = "raft:artifacts:settled-seen:v1:u1";
    const sub = mount({ page: emptyPage, serverId: "s-other" });
    assert.equal(sub.result.current.settledEnabled, false);
    act(() => {
      window.localStorage.setItem(storageKey, JSON.stringify(["s-other"]));
      window.dispatchEvent(new StorageEvent("storage", { key: storageKey, storageArea: window.localStorage }));
    });
    assert.equal(sub.result.current.settledEnabled, true);
    act(() => {
      window.localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    assert.equal(sub.result.current.settledEnabled, false);
    sub.unmount();

    // Corrupt JSON in localStorage falls back safely without throwing.
    window.localStorage.setItem(storageKey, "{not-json");
    clearSettledSeenMemoryOnlyForTests();
    assert.equal(mount({ page: emptyPage, serverId: "s1" }).result.current.settledEnabled, false);

    // Throwing localStorage falls back to per-tab memory cleanly.
    const original = window.localStorage;
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        get length() { return 0; },
        clear() {},
        key() { return null; },
        getItem() { throw new Error("blocked"); },
        setItem() { throw new Error("quota"); },
        removeItem() { throw new Error("blocked"); },
      } satisfies Storage,
    });
    try {
      const memSeen = mount({ page: pageWithSettled, serverId: "s-mem" });
      assert.equal(memSeen.result.current.settledEnabled, true);
      memSeen.unmount();
      assert.equal(mount({ page: emptyPage, serverId: "s-mem" }).result.current.settledEnabled, true);
    } finally {
      Object.defineProperty(window, "localStorage", { configurable: true, value: original });
    }
  });

  it("updates visibility at once on the reader's own settle from its menu, its answer on the row, and reads the list again", async () => {
    const asked: Array<[string, boolean]> = [];
    let answer: (value: ArtifactWebSettlement) => void = () => {};
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      setSettled: (id, settled) => {
        asked.push([id, settled]);
        return new Promise<ArtifactWebSettlement>((resolve) => {
          answer = resolve;
        });
      },
    });
    const reads: boolean[] = [];
    const page = pageOf([["w", RECENT, null], ["x", RECENT, null]]);
    const { result } = mount({ page }, reads);
    assert.deepEqual(visibleIds(result), ["w", "x"]);
    const w = cardIn(page, "w");
    let first: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.settle.setSettled(w, true);
    });
    assert.ok(result.current.settle.pending.has("w"));
    // A second press while the first is asked: no second request.
    await act(async () => {
      await result.current.settle.setSettled(w, true);
    });
    assert.deepEqual(asked, [["w", true]]);
    await act(async () => {
      answer({ settled: SETTLED, changed: true });
      await first;
    });
    assert.deepEqual(visibleIds(result), ["x"]);
    assert.equal(result.current.grouped.hiddenSettledCount, 1);
    assert.deepEqual(result.current.items.find((item) => item.card.id === "w")?.card.settled, SETTLED);
    assert.equal(result.current.settle.pending.size, 0);
    assert.deepEqual(reads, [true]);
  });

  it("moves a row on the reader's own unsettle in the viewer over the page", () => {
    const page = pageOf([["s", RECENT, SETTLED], ["t", RECENT, SETTLED]]);
    const { result, rerender } = mount({ page });
    assert.deepEqual(visibleIds(result), []);
    assert.equal(result.current.grouped.hiddenSettledCount, 2);
    act(() => reportOwnSettle(asArtifactId("s"), null));
    assert.deepEqual(visibleIds(result), ["s"]);
    assert.equal(result.current.grouped.hiddenSettledCount, 1);
    assert.equal(result.current.items.find((item) => item.card.id === "s")?.card.settled, null);
    // The list read again when the viewer closes: the server's rows agree, and `s` stays unsettled.
    rerender({ page: pageOf([["s", RECENT, null], ["t", RECENT, SETTLED]]) });
    assert.deepEqual(visibleIds(result), ["s"]);
    assert.equal(result.current.grouped.hiddenSettledCount, 1);
  });

  it("refuses with a toast and moves nothing when the server says no", async () => {
    setArtifactSourceForTests({ ...fakeArtifactSource, setSettled: () => Promise.reject({ status: 403, code: "FORBIDDEN" }) });
    const reads: boolean[] = [];
    const page = pageOf([["w", RECENT, null]]);
    const { result } = mount({ page }, reads);
    await act(async () => {
      await result.current.settle.setSettled(cardIn(page, "w"), true);
    });
    assert.deepEqual(visibleIds(result), ["w"]);
    assert.deepEqual(reads, []);
  });

  it("forces status to all and disables settled filtering where rows omit Settled (the flag off)", () => {
    const { settled: _settled, reopened: _reopened, ...off } = card("f", RECENT, null);
    const page: ArtifactWebDashboardAll = { rows: [{ card: off, openedAt: null, news: NO_NEWS }], nextCursor: null };
    const { result } = mount({ page });
    assert.equal(result.current.settledEnabled, false);
    assert.equal(result.current.grouped.settledEnabled, false);
    assert.equal(result.current.grouped.status, "all");
    assert.deepEqual(visibleIds(result), ["f"]);
  });
});

function renderWithIntl(node: ReactNode) {
  return render(
    <TestIntlProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </TestIntlProvider>,
  );
}

describe("Artifacts home compact tile, thumbnail list, For you, and settled strip UI (#362)", () => {
  afterEach(() => {
    cleanup();
    clearSettledSeenForTests();
  });

  it("renders compact tile badges properly (type chip, author · place meta line, public said once, combined comments, no version/time, dimmed settled)", () => {
    const publicCard: ArtifactCard = {
      ...card("pub-tile", IDLE, SETTLED),
      title: "Public Launch Spec",
      commentCount: 4,
      home: { kind: "public" },
    };
    const serverCard: ArtifactCard = {
      ...card("srv-tile", IDLE, null),
      title: "Private Server Note",
      commentCount: 2,
      home: { kind: "server" },
    };

    const pubItem = allItems([{ card: publicCard, openedAt: null, news: { mentions: 1, versions: 0, comments: 2 } }], false)[0]!;
    const srvItem = allItems([{ card: serverCard, openedAt: null, news: NO_NEWS }], false)[0]!;
    const noop = () => {};

    const { rerender } = renderWithIntl(<ArtifactTile item={pubItem} readerId={null} onOpen={noop} dimmed />);
    const pubTile = screen.getByTestId("artifacts-dashboard-row");
    assert.equal(pubTile.dataset.view, "tile");
    assert.equal(pubTile.dataset.dimmed, "");
    assert.ok(pubTile.className.includes("grayscale"));
    assert.ok(pubTile.className.includes("opacity-dimmed"));
    // Public is where it lives: said once, by the meta line's place (#proj-mobile:#440), no corner pill.
    assert.ok(within(pubTile).queryByTestId("artifacts-public-badge") === null);
    assert.equal(within(within(pubTile).getByTestId("artifacts-tile-meta")).getByTestId("artifact-meta-location").textContent, "Anyone with the link");
    assert.ok(within(within(pubTile).getByTestId("artifacts-tile-meta")).queryByTestId("artifact-meta-time") === null, "a tile's date group says when");
    assert.ok(within(pubTile).getByTestId("artifact-card-type"), "the type chip before the title");
    assert.ok(within(pubTile).getByTestId("artifact-settled-tag"));
    assert.ok(within(pubTile).getByTestId("artifact-card-mentioned"));
    assert.equal(within(pubTile).getByTestId("artifacts-comment-count").textContent, "4 · 2 new");
    assert.ok(pubTile.querySelector("[data-artifact-open]")?.getAttribute("href")?.endsWith("/artifacts/pub-tile"));
    assert.ok(within(pubTile).queryByText("v2") === null);

    rerender(
      <TestIntlProvider>
        <TooltipProvider>
          <ArtifactTile item={srvItem} readerId={null} onOpen={noop} />
        </TooltipProvider>
      </TestIntlProvider>,
    );
    const srvTile = screen.getByTestId("artifacts-dashboard-row");
    assert.ok(within(srvTile).queryByTestId("artifacts-public-badge") === null);
    assert.match(within(srvTile).getByTestId("artifact-meta-location").textContent ?? "", /^Everyone in/);
    assert.equal(within(srvTile).getByTestId("artifacts-comment-count").textContent, "2");
    // The type is said once, by the chip before the title: the placeholder's glyph carries no label (#proj-mobile:#440).
    assert.equal(within(srvTile).getByTestId("artifacts-tile-placeholder").textContent, "");
    assert.equal(within(srvTile).getAllByText("MD").length, 1);
  });

  it("renders thumbnail list row with author · place · time, right-aligned badges, and no Public pill", () => {
    const channelCard: ArtifactCard = {
      ...card("ch-row", RECENT, SETTLED),
      title: "Channel Row",
      commentCount: 5,
      home: { kind: "conversation", conversation: { id: "c1", name: "proj-workspace", type: "channel" } },
    };
    const publicCard: ArtifactCard = {
      ...card("pub-row", RECENT, null),
      title: "Public Row",
      commentCount: 3,
      home: { kind: "public" },
    };

    const chItem = allItems([{ card: channelCard, openedAt: null, news: { mentions: 0, versions: 1, comments: 0 } }], false)[0]!;
    const pubItem = allItems([{ card: publicCard, openedAt: null, news: { mentions: 0, versions: 0, comments: 1 } }], false)[0]!;
    const noop = () => {};

    const { rerender } = renderWithIntl(<ArtifactListRow item={chItem} index={0} onOpen={noop} readerId={null} dimmed />);
    const chRow = screen.getByTestId("artifacts-dashboard-row");
    assert.equal(chRow.dataset.view, "list");
    assert.equal(chRow.dataset.variant, "entry");
    assert.ok(chRow.className.includes("group/list-row"));
    assert.ok(chRow.className.includes("list-cell"));
    assert.ok(!chRow.className.includes("border-b"));
    assert.ok(chRow.className.includes("grayscale"));
    const chMeta = within(chRow).getByTestId("artifacts-list-meta");
    assert.equal(within(chMeta).getByTestId("artifact-meta-location").textContent, "proj-workspace");
    assert.ok(within(chMeta).getByTestId("artifact-meta-time"));
    assert.ok(within(chMeta).queryByTestId("artifact-card-version") === null, "the home page lists the latest: no version");
    assert.ok(within(chRow).getByTestId("artifact-card-new-version"));
    assert.ok(within(chRow).getByTestId("artifact-settled-tag"));
    assert.equal(within(chRow).getByTestId("artifacts-comment-count").textContent, "5");
    assert.ok(within(chRow).queryByTestId("artifacts-public-badge") === null);
    assert.ok(chRow.querySelector("[data-artifact-open]"));

    rerender(
      <TestIntlProvider>
        <TooltipProvider>
          <ArtifactListRow item={pubItem} index={1} onOpen={noop} readerId={null} />
        </TooltipProvider>
      </TestIntlProvider>,
    );
    const pubRow = screen.getByTestId("artifacts-dashboard-row");
    assert.ok(within(pubRow).queryByTestId("artifacts-public-badge") === null);
    assert.equal(within(pubRow).getByTestId("artifact-meta-location").textContent, "Anyone with the link");
    assert.equal(within(pubRow).getByTestId("artifacts-comment-count").textContent, "3 · 1 new");
    assert.equal(within(pubRow).getByTestId("artifacts-row-placeholder").textContent, "", "the type chip says the type; the glyph carries no label");
    assert.equal(within(pubRow).getAllByText("MD").length, 1);
    // A list row says its title on one line (a card or a tile may take two): one clamp, not two racing.
    const rowTitle = within(pubRow).getByTestId("artifacts-list-title");
    assert.ok(rowTitle.className.split(/\s+/).includes("line-clamp-1"));
    assert.ok(!rowTitle.className.split(/\s+/).includes("line-clamp-2"));
  });

  it("renders desktop toolbar controls without an inline heading, collapsible For you without helper copy or bordered box, and interactive settled strip", () => {
    const nowIso = new Date().toISOString();
    const settledCard: ArtifactCard = { ...card("s-item", nowIso, SETTLED), title: "Settled Item" };
    const mentionedCard: ArtifactCard = { ...card("m-item", nowIso, null), title: "Mentioned Item" };
    const plainCard: ArtifactCard = { ...card("p-item", nowIso, null), title: "Plain Item" };
    const page: ArtifactWebDashboardAll = {
      rows: [
        { card: mentionedCard, openedAt: null, news: { mentions: 1, versions: 0, comments: 0 } },
        { card: plainCard, openedAt: null, news: NO_NEWS },
        { card: settledCard, openedAt: null, news: NO_NEWS },
      ],
      nextCursor: null,
    };
    const all: AllArtifacts = {
      state: { generation: 1, status: "ok", page, pageServerId: "s1", pageGeneration: 1, pageByOpened: false, counts: { total: 3, relevant: 1 }, paging: false, extended: false },
      read: async () => {},
      loadMore: () => {},
    };
    const statuses: ArtifactHomeStatusFilter[] = [];
    const renderList = (status: ArtifactHomeStatusFilter, layout: ArtifactDashboardView = "grid", query = "", relevant = false) => (
      <DashboardList
        all={all}
        serverId="s1"
        place={null}
        onPlace={() => {}}
        author={null}
        onAuthor={() => {}}
        status={status}
        onStatus={(next) => statuses.push(next)}
        search={query}
        onSearch={() => {}}
        query={query}
        relevant={relevant}
        onRelevant={() => {}}
        sort="updated"
        onSort={() => {}}
        listRef={{ current: null }}
        onOpen={() => {}}
        layout={layout}
        phone={false}
        view={<div>view-switch</div>}
        readerId={null}
      />
    );

    const { rerender } = renderWithIntl(renderList("unsettled"));
    const toolbar = screen.getByTestId("artifacts-all-toolbar");
    assert.ok(toolbar.querySelector("h1") === null, "toolbar should not embed h1");
    assert.ok(within(toolbar).getByTestId("artifacts-all-status"));

    // Settled strip shows hidden count and clicking Show switches status to "all".
    const strip = screen.getByTestId("artifacts-settled-strip");
    assert.equal(strip.dataset.mode, "hidden");
    assert.ok(strip.textContent?.includes("1 settled hidden"));
    fireEvent.click(screen.getByTestId("artifacts-settled-strip-action"));
    assert.deepEqual(statuses, ["all"]);

    // Collapsible For you group defaults open with a count Badge and no bordered/tinted box, and toggles closed.
    const forYouToggle = screen.getByTestId("artifacts-group-foryou");
    assert.equal(forYouToggle.getAttribute("aria-expanded"), "true");
    const forYouCount = screen.getByTestId("artifacts-group-foryou-count");
    assert.equal(forYouCount.dataset.slot, "badge");
    assert.equal(forYouCount.textContent, "1");
    const forYouContainer = screen.getByTestId("artifacts-foryou-container");
    assert.ok(!forYouContainer.className.includes("border"));
    assert.ok(!forYouContainer.className.includes("bg-attention-soft"));
    assert.ok(!forYouContainer.className.includes("rounded-container"));
    assert.equal(screen.getAllByTestId("artifacts-dashboard-row").length, 2);
    fireEvent.click(forYouToggle);
    assert.equal(forYouToggle.getAttribute("aria-expanded"), "false");
    assert.ok(screen.queryByTestId("artifacts-foryou-container") === null);

    // Switching to "all" dims the settled card and offers Hide action on the strip.
    rerender(
      <TestIntlProvider>
        <TooltipProvider>{renderList("all", "list")}</TooltipProvider>
      </TestIntlProvider>,
    );
    const dimmedStrip = screen.getByTestId("artifacts-settled-strip");
    assert.equal(dimmedStrip.dataset.mode, "dimmed");
    assert.ok(dimmedStrip.textContent?.includes("1 settled shown dimmed"));
    fireEvent.click(screen.getByTestId("artifacts-settled-strip-action"));
    assert.deepEqual(statuses, ["all", "unsettled"]);
    assert.equal(screen.getAllByTestId("artifacts-dashboard-row").filter((el) => el.dataset.dimmed === "").length, 1);

    // Single active filter (relevant) reveals the toolbar Clear all button.
    rerender(
      <TestIntlProvider>
        <TooltipProvider>{renderList("unsettled", "grid", "", true)}</TooltipProvider>
      </TestIntlProvider>,
    );
    assert.ok(screen.getByTestId("artifacts-all-toolbar-clear") !== null);

    // Non-default Status filter (All) also reveals toolbar Clear all.
    rerender(
      <TestIntlProvider>
        <TooltipProvider>{renderList("all", "grid", "", false)}</TooltipProvider>
      </TestIntlProvider>,
    );
    assert.ok(screen.getByTestId("artifacts-all-toolbar-clear") !== null);

    // Searching switches to flat mode (no grouped sections) and reveals Clear all; clicking resets search + filters + status.
    rerender(
      <TestIntlProvider>
        <TooltipProvider>{renderList("unsettled", "grid", "Plain")}</TooltipProvider>
      </TestIntlProvider>,
    );
    assert.ok(screen.queryByTestId("artifacts-groups") === null);
    assert.ok(screen.getByTestId("artifacts-all-toolbar-clear") !== null);
  });

  it("toolbar Clear all resets search, place, author, status, and relevant together", () => {
    const emptyAll: AllArtifacts = {
      state: { generation: 1, status: "ok", page: pageOf([["a", RECENT, null]]), pageServerId: "s1", pageGeneration: 1, pageByOpened: false, counts: { total: 1, filtered: 0, relevant: 0 }, paging: false, extended: false },
      read: async () => {},
      loadMore: () => {},
    };
    const calls: string[] = [];
    renderWithIntl(
      <DashboardList
        all={emptyAll}
        serverId="s1"
        place={{ kind: "home", home: "server" }}
        onPlace={(next) => calls.push(`place:${String(next)}`)}
        author="me"
        onAuthor={(next) => calls.push(`author:${String(next)}`)}
        status="all"
        onStatus={(next) => calls.push(`status:${next}`)}
        search="qa"
        onSearch={(next) => calls.push(`search:${next}`)}
        query="qa"
        relevant
        onRelevant={(next) => calls.push(`relevant:${String(next)}`)}
        sort="updated"
        onSort={() => {}}
        listRef={{ current: null }}
        onOpen={() => {}}
        layout="grid"
        phone={false}
        view={<div>view</div>}
        readerId={null}
      />,
    );
    fireEvent.click(screen.getByTestId("artifacts-all-toolbar-clear"));
    assert.deepEqual(calls, ["search:", "place:null", "author:null", "status:unsettled", "relevant:false"]);
  });

  it("phone FilterStrip Clear button resets all filters on phone width", () => {
    const emptyAll: AllArtifacts = {
      state: { generation: 1, status: "ok", page: pageOf([["a", RECENT, null]]), pageServerId: "s1", pageGeneration: 1, pageByOpened: false, counts: { total: 1, filtered: 0, relevant: 0 }, paging: false, extended: false },
      read: async () => {},
      loadMore: () => {},
    };
    const calls: string[] = [];
    renderWithIntl(
      <DashboardList
        all={emptyAll}
        serverId="s1"
        place={null}
        onPlace={(next) => calls.push(`place:${String(next)}`)}
        author={null}
        onAuthor={(next) => calls.push(`author:${String(next)}`)}
        status="settled"
        onStatus={(next) => calls.push(`status:${next}`)}
        search="qa"
        onSearch={(next) => calls.push(`search:${next}`)}
        query="qa"
        relevant={false}
        onRelevant={(next) => calls.push(`relevant:${String(next)}`)}
        sort="updated"
        onSort={() => {}}
        listRef={{ current: null }}
        onOpen={() => {}}
        layout="rows"
        phone
        view={<div>view</div>}
        readerId={null}
      />,
    );
    fireEvent.click(screen.getByTestId("artifacts-all-toolbar-clear"));
    assert.deepEqual(calls, ["search:", "place:null", "author:null", "status:unsettled", "relevant:false"]);
  });

  it("unfollowing in Relevant to me keeps the row in place dimmed with Unfollowed badge and Undo toast; outside Relevant to me shows only Undo toast without dimming", async () => {
    const { setToastManager } = await import("../src/components/toastBridge");
    const toasts: Array<{ title: string; action?: string; undo?: () => void }> = [];
    setToastManager({
      add: (t) => {
        toasts.push({ title: t.title, action: t.actionProps?.children, undo: t.actionProps?.onClick });
        return `t-${toasts.length}`;
      },
      close: () => {},
    });
    const followedCalls: Array<[string, boolean]> = [];
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      setFollowing: async (id, following) => {
        followedCalls.push([id, following]);
        return { following };
      },
    });
    try {
      const itemCard = { ...card("pt_rel", RECENT, null), following: true };
      const allState: AllArtifacts = {
        state: {
          generation: 1,
          status: "ok",
          page: { rows: [{ card: itemCard, openedAt: null, news: NO_NEWS }], nextCursor: null },
          pageServerId: "s1",
          pageGeneration: 1,
          pageByOpened: false,
          counts: { total: 1, filtered: 1, relevant: 0 },
          paging: false,
          extended: false,
        },
        read: async () => {},
        loadMore: () => {},
      };
      const renderRelevant = (relevant: boolean) => (
        <TestIntlProvider>
          <TooltipProvider>
            <DashboardList
              all={allState}
              serverId="s1"
              place={null}
              onPlace={() => {}}
              author={null}
              onAuthor={() => {}}
              status="unsettled"
              onStatus={() => {}}
              search=""
              onSearch={() => {}}
              query=""
              relevant={relevant}
              onRelevant={() => {}}
              sort="updated"
              onSort={() => {}}
              listRef={{ current: null }}
              onOpen={() => {}}
              layout="rows"
              phone={false}
              view={<div>view</div>}
              readerId={null}
            />
          </TooltipProvider>
        </TestIntlProvider>
      );

      const { rerender } = render(renderRelevant(true));
      const row = screen.getByTestId("artifacts-dashboard-row");
      assert.equal(row.getAttribute("data-dimmed"), null);
      assert.ok(screen.queryByTestId("artifact-unfollowed-tag") === null);

      fireEvent.contextMenu(row);
      const unfollowItem = await screen.findByTestId("artifacts-home-menu-follow");
      assert.equal(unfollowItem.textContent, "Unfollow");
      await act(async () => {
        fireEvent.click(unfollowItem);
      });

      assert.deepEqual(followedCalls, [["pt_rel", false]]);
      assert.equal(screen.getByTestId("artifacts-dashboard-row").getAttribute("data-dimmed"), "");
      assert.equal(screen.getByTestId("artifacts-dashboard-row").getAttribute("data-unfollowed"), "");
      assert.equal(screen.getByTestId("artifact-unfollowed-tag").textContent, "Unfollowed");
      assert.equal(toasts.at(-1)?.title, "Unfollowed");
      assert.equal(toasts.at(-1)?.action, "Undo");

      // Outside "Relevant to me", the same unfollowed row is NOT dimmed and shows NO Unfollowed tag.
      rerender(renderRelevant(false));
      assert.equal(screen.getByTestId("artifacts-dashboard-row").getAttribute("data-dimmed"), null);
      assert.ok(screen.queryByTestId("artifact-unfollowed-tag") === null);

      // Back in "Relevant to me", clicking Undo on the toast restores following and clears dimming + badge.
      rerender(renderRelevant(true));
      assert.equal(screen.getByTestId("artifacts-dashboard-row").getAttribute("data-dimmed"), "");
      await act(async () => {
        toasts.at(-1)?.undo?.();
      });
      assert.deepEqual(followedCalls, [["pt_rel", false], ["pt_rel", true]]);
      assert.equal(screen.getByTestId("artifacts-dashboard-row").getAttribute("data-dimmed"), null);
      assert.ok(screen.queryByTestId("artifact-unfollowed-tag") === null);

      // Simulate the real staging sequence (#proj-workspace:#386 QA catch):
      // 1) User unfollows `pt_rel` (only relevant via follow) and `pt_mention` (also mentioned in For you).
      // 2) ~80ms later, `useArtifactActivityChanged -> read(true)` replaces `all.state.page` with a new
      //    server page where `pt_rel` is omitted and `pt_mention` has `following: false`.
      //    Both MUST stay in place, dimmed, with the `Unfollowed` badge!
      // 3) Toggling Relevant to me off (`page: null`) and back on with a fresh page finally drops `pt_rel`.
      const mentionCard = { ...card("pt_mention", RECENT, null), following: true };
      const mentionNews = { mentions: 1, versions: 0, comments: 1 };
      let reloadGeneration = 1;
      let currentPage: ArtifactWebDashboardAll | null = {
        rows: [
          { card: mentionCard, openedAt: null, news: mentionNews },
          { card: itemCard, openedAt: null, news: NO_NEWS },
        ],
        nextCursor: null,
      };
      const renderLive = (relevant: boolean) => (
        <TestIntlProvider>
          <TooltipProvider>
            <DashboardList
              all={{
                ...allState,
                state: { ...allState.state, reloadGeneration, page: currentPage },
              }}
              serverId="s1"
              place={null}
              onPlace={() => {}}
              author={null}
              onAuthor={() => {}}
              status="unsettled"
              onStatus={() => {}}
              search=""
              onSearch={() => {}}
              query=""
              relevant={relevant}
              onRelevant={() => {}}
              sort="updated"
              onSort={() => {}}
              listRef={{ current: null }}
              onOpen={() => {}}
              layout="rows"
              phone={false}
              view={<div>view</div>}
              readerId={null}
            />
          </TooltipProvider>
        </TestIntlProvider>
      );

      rerender(renderLive(true));
      for (const id of ["pt_rel", "pt_mention"]) {
        const targetRow = screen.getAllByTestId("artifacts-dashboard-row").find((el) => el.getAttribute("data-artifact-id") === id)!;
        fireEvent.contextMenu(targetRow);
        const menuFollow = await screen.findByTestId("artifacts-home-menu-follow");
        await act(async () => {
          fireEvent.click(menuFollow);
        });
      }

      // Background `keepRows: true` refresh arrives (`pt_rel` omitted from server response; `pt_mention` stays via mention).
      currentPage = {
        rows: [{ card: { ...mentionCard, following: false }, openedAt: null, news: mentionNews }],
        nextCursor: null,
      };
      rerender(renderLive(true));

      const afterRefresh = screen.getAllByTestId("artifacts-dashboard-row");
      assert.deepEqual(afterRefresh.map((el) => el.getAttribute("data-artifact-id")), ["pt_mention", "pt_rel"]);
      for (const el of afterRefresh) {
        assert.equal(el.getAttribute("data-dimmed"), "");
        assert.equal(el.getAttribute("data-unfollowed"), "");
      }
      assert.equal(screen.getAllByTestId("artifact-unfollowed-tag").length, 2);

      // Filter reload (`keepRows: false` advances `reloadGeneration` and clears `page` to `null`, then loads fresh `relevant=true` page): `pt_rel` is gone, `pt_mention` is no longer marked unfollowed.
      reloadGeneration += 1;
      currentPage = null;
      rerender(renderLive(false));
      reloadGeneration += 1;
      currentPage = {
        rows: [{ card: { ...mentionCard, following: false }, openedAt: null, news: mentionNews }],
        nextCursor: null,
      };
      rerender(renderLive(true));
      const afterReload = screen.getAllByTestId("artifacts-dashboard-row");
      assert.deepEqual(afterReload.map((el) => el.getAttribute("data-artifact-id")), ["pt_mention"]);
      assert.equal(afterReload[0]!.getAttribute("data-dimmed"), null);
      assert.ok(screen.queryByTestId("artifact-unfollowed-tag") === null);
    } finally {
      setToastManager(null);
    }
  });
});

// The Activity row reads the card parts, which reach the signed-in store (localStorage): a DOM test.
function activityItem(eventKind: string, target: ObjectInboxItem<"artifact">["target"]): ObjectInboxItem<"artifact"> {
  return {
    kind: "object",
    objectKind: "artifact",
    objectId: asArtifactId("pt_settled"),
    summary: card("pt_settled"),
    home: { kind: "server" },
    latestEvent: { eventKind, reason: "following", actor: { type: "agent", id: "a1", name: "remy" }, at: "2026-11-19T10:00:00.000Z" },
    preview: null,
    target,
    unreadCount: 0,
    hasMention: false,
    isFollowing: true,
    lastActivityAt: "2026-11-19T10:00:00.000Z",
    doneFrontierSeq: "1",
  } as ObjectInboxItem<"artifact">;
}

test("Activity: a settle, an unsettle, and a new version since it was settled", () => {
  const intl = createIntl({ locale: "en", defaultLocale: "en", messages: mergedMessages("en") });
  const line = (eventKind: string, target: ObjectInboxItem<"artifact">["target"]) => String(artifactActivityRowParts(activityItem(eventKind, target), "Remy", (name) => name, intl).event);
  assert.equal(line("settled", { version: 3 }), "Remy settled it");
  assert.equal(line("unsettled", { version: 3 }), "Remy unsettled it");
  assert.equal(line("version", { version: 4, wasSettled: 3 }), "Remy published v4, a new version since it was settled");
  assert.equal(line("version", { version: 4 }), "Remy published v4");
  const zh = createIntl({ locale: "zh-CN", defaultLocale: "en", messages: mergedMessages("zh-cn") });
  assert.equal(String(artifactActivityRowParts(activityItem("settled", { version: 3 }), "Remy", (name) => name, zh).event), "Remy 标为定稿");
});
