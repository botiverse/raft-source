/**
 * #triage:#618 step 4: one pending Activity reload. A background reset of one
 * view never goes out within INBOX_RESET_MIN_GAP_MS of the last: one asked
 * while a read is in flight, or just after one, folds into a single trailing
 * read at the gap's end; a duplicate `initial` load joins the read in flight.
 * A different view, and a foreground reset someone waits on, read at once,
 * and take the place of a trailing read still waiting. A filtered view sends
 * no one-row `filter=all` total read. A filtered view's one-row `filter=all` total read is
 * not repeated on a background reload while the total is fresh.
 */
import assert from "node:assert/strict";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { useInboxStore, cancelInboxBackgroundRefresh } = await import("../src/store/inboxStore");
const { INBOX_RESET_MIN_GAP_MS, gateInboxReset } = await import("../src/store/inboxResetGate");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { default: api } = await import("../src/api/client");

const originalGet = api.get.bind(api);
const RESPONSE_MS = 300;

type Read = { at: number; filter: unknown; limit: unknown; reason: unknown };
let reads: Read[] = [];
let failNext = false;
let start = 0;

function serve() {
  api.get = (async (url: string, config?: { params?: Record<string, unknown>; headers?: Record<string, string> }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    reads.push({ at: Date.now() - start, filter: config?.params?.filter, limit: config?.params?.limit, reason: config?.headers?.["X-Raft-Fetch-Reason"] });
    await new Promise((resolve) => setTimeout(resolve, RESPONSE_MS));
    if (failNext) { failNext = false; throw new Error("unavailable"); }
    return { headers: {}, data: { items: [], totalCount: 0, totalUnreadCount: 0, activeUnreadCount: 0, hasMore: false } };
  }) as typeof api.get;
}

function reset(inbox: Record<string, unknown> = {}) {
  vi.useFakeTimers();
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  useServerStore.setState({ current: { id: "server-618", slug: "s" } as never, serverEpoch: 1 } as never);
  useInboxStore.setState({
    items: [], groups: [], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: 0, allCount: 0,
    totalUnreadCount: 0, activeUnreadCount: 0, hasAcceptedWindow: true, savedWindow: false, ...inbox,
  });
  reads = [];
  failNext = false;
  start = Date.now();
  serve();
}

function restore() {
  api.get = originalGet;
  cancelInboxBackgroundRefresh();
  vi.useRealTimers();
}

const load = (opts: Parameters<ReturnType<typeof useInboxStore.getState>["loadInbox"]>[0]) => void useInboxStore.getState().loadInbox(opts);
const listReads = () => reads.filter((read) => read.limit !== 1);
const gaps = () => listReads().slice(1).map((read, index) => read.at - listReads()[index]!.at);

test("background resets asked while one is in flight and just after it: one trailing read, at the gap's end", async () => {
  reset();
  try {
    load({ reset: true, reason: "initial" });
    await vi.advanceTimersByTimeAsync(50);
    load({ reset: true, background: true, reason: "reconnect" });
    load({ reset: true, background: true, reason: "sync_unpatchable" });
    await vi.advanceTimersByTimeAsync(RESPONSE_MS + 100);
    load({ reset: true, background: true, reason: "visibility" });
    load({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS * 3);
    assert.equal(listReads().length, 2, "the first read and one trailing read");
    assert.ok(gaps().every((gap) => gap >= INBOX_RESET_MIN_GAP_MS), `no two reads within the gap: ${gaps().join(",")}`);
  } finally { restore(); }
});

test("several initial loads at mount: one read", async () => {
  reset({ loaded: false, hasAcceptedWindow: false });
  try {
    load({ reset: true, reason: "initial" });
    load({ reset: true, reason: "initial" });
    load({ reset: true, background: true, reason: "initial" });
    await vi.advanceTimersByTimeAsync(RESPONSE_MS + 50);
    load({ reset: true, background: true, reason: "initial" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS * 3);
    assert.equal(listReads().length, 1);
  } finally { restore(); }
});

test("a foreground refresh someone waits on is never delayed", async () => {
  reset();
  try {
    load({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(RESPONSE_MS + 100);
    load({ reset: true, reason: "manual" });
    await vi.advanceTimersByTimeAsync(10);
    assert.equal(listReads().length, 2);
  } finally { restore(); }
});

test("#645: repeated manual reconciles of one view (a run of Dones) fold into one trailing read their callers wait for", async () => {
  reset();
  try {
    const settled: number[] = [];
    const refresh = () => void useInboxStore.getState().refreshInbox().then(() => settled.push(Date.now() - start));
    refresh(); // the first Done: reads at once
    await vi.advanceTimersByTimeAsync(50);
    refresh(); // while it is in flight
    await vi.advanceTimersByTimeAsync(RESPONSE_MS + 100);
    refresh(); // just after it answered, within the gap
    refresh();
    await vi.advanceTimersByTimeAsync(10);
    assert.equal(listReads().length, 1, "the repeats did not read at once");
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS * 3);
    assert.equal(listReads().length, 2, "the first read and one trailing read");
    assert.deepEqual(listReads().map((read) => read.reason), ["manual", "manual"], "the reason tag is kept");
    assert.ok(gaps()[0]! >= INBOX_RESET_MIN_GAP_MS, `the trailing read waited for the gap: ${gaps().join(",")}`);
    assert.equal(settled.length, 4, "every caller settled");
    const trailingAnswered = listReads()[1]!.at + RESPONSE_MS;
    assert.ok(settled.slice(1).every((at) => at >= trailingAnswered), `the folded callers waited for the trailing answer: ${settled.join(",")}`);
  } finally { restore(); }
});

test("#645: a manual reconcile past the gap, or of another view, reads at once", async () => {
  reset();
  try {
    load({ reset: true, reason: "manual" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    load({ reset: true, reason: "manual" });
    await vi.advanceTimersByTimeAsync(10);
    assert.equal(listReads().length, 2, "past the gap");
    useInboxStore.setState({ filter: "unread" });
    load({ reset: true, reason: "manual" });
    await vi.advanceTimersByTimeAsync(10);
    assert.equal(listReads().length, 3, "another view");
  } finally { restore(); }
});

test("a filter change reads at once (another view), with no one-row total read", async () => {
  reset({ allCount: null });
  try {
    load({ reset: true, reason: "manual" });
    await vi.advanceTimersByTimeAsync(10);
    useInboxStore.getState().setFilter("unread");
    await vi.advanceTimersByTimeAsync(10);
    load({ reset: true, background: true, reason: "reconnect" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS * 2);
    assert.equal(listReads().length, 3, "the new view did not wait; its background reload came after the gap");
    assert.equal(reads.filter((read) => read.limit === 1).length, 0, "no total read");
  } finally { restore(); }
});

test("a discarded answer does not count: an initial asked again just after reads", async () => {
  reset({ loaded: false, hasAcceptedWindow: false });
  try {
    failNext = true;
    load({ reset: true, reason: "initial" });
    await vi.advanceTimersByTimeAsync(RESPONSE_MS + 50);
    assert.equal(useInboxStore.getState().loadFailed, true, "the first answer was not taken");
    load({ reset: true, reason: "initial" });
    await vi.advanceTimersByTimeAsync(RESPONSE_MS + 50);
    assert.equal(listReads().length, 2, "the retry read");
  } finally { restore(); }
});

test("an absorbed trailing reset whose standing-in answer fails is asked for again", async () => {
  reset();
  try {
    load({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(RESPONSE_MS + 100);
    const trailing = useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "reconnect" });
    failNext = true;
    load({ reset: true, reason: "manual" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS * 3);
    await trailing;
    assert.equal(listReads().length, 3, "the failed manual read did not stand for it: it read after");
  } finally { restore(); }
});

test("a reset that runs takes the place of a trailing one still waiting", async () => {
  reset();
  try {
    load({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(RESPONSE_MS + 100);
    const trailing = useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "reconnect" });
    load({ reset: true, reason: "manual" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS * 3);
    await trailing;
    assert.equal(listReads().length, 2, "the manual read stood for the waiting trailing one");
  } finally { restore(); }
});

test("cancelling settles a trailing reset still waiting (a hidden one: inboxHiddenRefresh.test.tsx)", async () => {
  reset();
  try {
    load({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(RESPONSE_MS + 100);
    let settled = false;
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "reconnect" }).then(() => { settled = true; });
    cancelInboxBackgroundRefresh();
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS * 2);
    assert.equal(settled, true, "its caller is not left waiting");
    assert.equal(listReads().length, 1, "and nothing more is read");

  } finally { restore(); }
});

test("gateInboxReset (pure)", () => {
  const base = { viewKey: "v", background: false, reason: "manual" as const, inFlight: false, inFlightResetView: null, lastResetView: "v", lastResetStartedAt: 0, now: 10_000 };
  const bg = { ...base, background: true, reason: "realtime_fallback" as const };
  assert.equal(gateInboxReset(bg), "run", "background, quiet: run");
  assert.equal(gateInboxReset({ ...bg, now: 100 }), "fold", "background within the gap: fold");
  assert.equal(gateInboxReset({ ...bg, now: 100, viewKey: "w" }), "run", "another view: run");
  assert.equal(gateInboxReset({ ...bg, inFlight: true, inFlightResetView: "w" }), "fold", "background in flight: fold (as before)");
  assert.equal(gateInboxReset({ ...base, now: 100 }), "run", "foreground within the gap: run");
  assert.equal(gateInboxReset({ ...base, inFlight: true, inFlightResetView: "v" }), "run", "foreground in flight: supersede (as before)");
  assert.equal(gateInboxReset({ ...base, reason: "initial", inFlight: true, inFlightResetView: "v" }), "join");
  assert.equal(gateInboxReset({ ...base, reason: "initial", now: 100 }), "join");
});

test("#645 gateInboxReset (pure): a manual reset folds only behind a manual one of its view within the gap", () => {
  const base = { viewKey: "v", background: false, reason: "manual" as const, inFlight: false, inFlightResetView: null, lastResetView: null, lastResetStartedAt: 0, now: 10_000 };
  cancelInboxBackgroundRefresh();
  assert.equal(gateInboxReset(base), "run", "the first manual reads");
  const after = { ...base, lastResetView: "v", lastResetStartedAt: 10_000 };
  assert.equal(gateInboxReset({ ...after, inFlight: true, inFlightResetView: "v", now: 10_050 }), "fold", "its repeat while it is in flight");
  assert.equal(gateInboxReset({ ...after, now: 11_000 }), "fold", "its repeat within the gap");
  assert.equal(gateInboxReset({ ...after, viewKey: "w", now: 11_000 }), "run", "another view");
  assert.equal(gateInboxReset({ ...after, viewKey: "v", lastResetView: "w", lastResetStartedAt: 11_000, now: 11_500 }), "run", "the last manual was of another view");
  cancelInboxBackgroundRefresh();
  assert.equal(gateInboxReset({ ...after, background: true, reason: "realtime_fallback", now: 10_100 }), "fold", "a background reset folds as before");
  assert.equal(gateInboxReset({ ...after, now: 10_200 }), "run", "a manual reset after only background ones reads");
});
