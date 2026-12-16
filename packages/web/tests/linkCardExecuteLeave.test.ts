import assert from "node:assert/strict";
import { afterEach, beforeEach, vi } from "vitest";

// The stores this module reads (authStore) touch localStorage as they load;
// the unit suite has no DOM, so a Map stands in before any import runs.
vi.hoisted(() => {
  if (typeof (globalThis as { localStorage?: Storage }).localStorage?.getItem === "function") return;
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
      clear: () => values.clear(),
      key: () => null,
      get length() { return values.size; },
    } as Storage,
  });
});
import { toast } from "@botiverse/raft-ui";
import api from "../src/api/client";
import {
  LINK_CARD_HANDLE_FRESH_MS,
  LINK_CARD_PRESS_READ_MS,
  linkCardViewKey,
  pressLinkCardButton,
  resetLinkCardActionsForTests,
  useLinkCardActionStore,
} from "../src/components/message/linkCardExecute";
import type { LinkCardButton, LinkCardMessageView, LinkCardReread } from "../src/components/message/linkCardExecute";
import { readLinkCardOperationRecords } from "../src/components/message/linkCardOperationRecords";
import type { AppLinkResult } from "../src/components/message/useAppLinkPreviews";

// #proj-stamp:#269: an undo-window press (Stamp's Approve, 5 s) runs its
// window on the page, so leaving the page or hiding the tab during it sends
// execute at once as a keepalive request that outlives the page, its request
// record kept first; Undo first sends nothing, and the window ending with the
// page shown sends it as before. A press whose handle is old reads the card
// again with its own signal (not the message's mount) and ends within
// LINK_CARD_PRESS_READ_MS, saying so, however long that read is held.
// (The unmount itself, with the real hook: linkCardChangedRereads.behavior.test.tsx.)

type CardResult = Extract<AppLinkResult, { kind: "card" }>;

const URL_ = "https://stamp.example.test/pr/1";
const VIEWER = "viewer-1:server-1";
const OPERATION = "6b0a3c1e-2f4d-4a8b-9c7e-1d2e3f4a5b6c";
const BUTTON: LinkCardButton = { label: "Approve", action: { kind: "execute", action_id: "approve", undoWindowMs: 200 } } as LinkCardButton;
const format = ((descriptor: { id: string }) => descriptor.id) as Parameters<typeof pressLinkCardButton>[0]["format"];

function messageView(reread: LinkCardMessageView["reread"] = async () => ({ kind: "failed" })) {
  return { key: `${VIEWER}|message-1`, messageId: "message-1", reread: vi.fn(reread), beginExecute: vi.fn() };
}
function card(view: LinkCardMessageView, readAt = Date.now(), handle = "h-approve-1"): CardResult {
  return {
    kind: "card", url: URL_, app: { name: "Stamp", icon: null }, title: "PR 1",
    actions: [{ action_id: "approve", handle }] as CardResult["actions"], readAt, view,
    // The button again on the card read again: a press's re-read looks for it there.
    cardV2: { root: "approve", elements: { approve: { type: "Button", props: BUTTON } } } as unknown as CardResult["cardV2"],
  };
}

// A page to leave: window and document as event targets, the tab shown or hidden.
type FakeDocument = EventTarget & { visibilityState: DocumentVisibilityState; documentElement: { lang: string } };
let page: EventTarget;
let doc: FakeDocument;
function hide() {
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
}

type Sent = { url: string; init: RequestInit; records: ReturnType<typeof readLinkCardOperationRecords> };
let sent: Sent[];
let posts: Array<[string, unknown]>;
let undoClicks: Array<() => void>;
let warnings: string[];

beforeEach(() => {
  page = new EventTarget();
  doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState, documentElement: { lang: "zh-CN" } });
  Object.defineProperty(globalThis, "window", { configurable: true, value: page });
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  localStorage.clear();
  sent = [];
  posts = [];
  undoClicks = [];
  warnings = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    // What the local records hold as the request goes.
    sent.push({ url: String(input), init: init ?? {}, records: readLinkCardOperationRecords(VIEWER) });
    return new Response(JSON.stringify({ operation_id: OPERATION, state: "done" }), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.spyOn(api, "post").mockImplementation(async (url: string, body?: unknown) => {
    posts.push([url, body]);
    return { data: { operation_id: OPERATION, state: "done" } };
  });
  vi.spyOn(toast, "info").mockImplementation(((_title: unknown, options?: { action?: { onClick: () => void } }) => {
    if (options?.action) undoClicks.push(options.action.onClick);
    return "toast-1";
  }) as never);
  vi.spyOn(toast, "warning").mockImplementation(((text: string) => {
    warnings.push(text);
    return "toast-2";
  }) as never);
});
afterEach(() => {
  resetLinkCardActionsForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { document?: unknown }).document;
});

const settleHash = () => new Promise((resolve) => setTimeout(resolve, 20));
const executes = () => posts.filter(([url]) => url === "/link-cards/execute");

for (const [how, leave] of [["the tab hidden", hide], ["the page going away", () => page.dispatchEvent(new Event("pagehide"))]] as const) {
  test(`${how} during the undo window sends execute at once, once, as a keepalive request; its record is kept before it goes`, async () => {
    const view = messageView();
    await pressLinkCardButton({ result: card(view), button: BUTTON, owner: "chip-1", format });
    const viewKey = linkCardViewKey(view, URL_);
    assert.equal(useLinkCardActionStore.getState().views[viewKey]?.busy, "holding");
    await settleHash();
    assert.equal(sent.length, 0, "nothing during the window");

    leave();
    assert.equal(sent.length, 1, "sent in the same turn as the event, before the page can go");
    const [request] = sent;
    assert.ok(request!.url.endsWith("/link-cards/execute"));
    assert.equal(request!.init.keepalive, true);
    assert.equal(request!.init.method, "POST");
    const headers = request!.init.headers as Record<string, string>;
    assert.equal(headers["Accept-Language"], "zh-CN", "the UI's language, as the api client request carries it");
    assert.equal(headers["X-Server-Id"], "server-1", "the view's Server");
    const body = JSON.parse(String(request!.init.body)) as Record<string, unknown>;
    assert.equal(body.handle, "h-approve-1");
    assert.equal(request!.records.length, 1, "the request record was kept before the send");
    assert.equal(request!.records[0]!.client_request_id, body.client_request_id, "under the request's id, for a reload to recover by");

    // Leaving again, and the window's own end, send nothing more.
    hide();
    page.dispatchEvent(new Event("pagehide"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(sent.length, 1);
    assert.equal(executes().length, 0, "nor through the api client");
    assert.equal(useLinkCardActionStore.getState().views[viewKey], undefined, "the answer (done) ended the view's pending state");
  });
}

test("Undo before leaving sends nothing, then or later", async () => {
  const view = messageView();
  await pressLinkCardButton({ result: card(view), button: BUTTON, owner: "chip-1", format });
  await settleHash();
  assert.equal(undoClicks.length, 1);
  undoClicks[0]!();
  assert.equal(useLinkCardActionStore.getState().views[linkCardViewKey(view, URL_)], undefined);
  hide();
  page.dispatchEvent(new Event("pagehide"));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(sent.length + posts.length, 0);
  assert.deepEqual(readLinkCardOperationRecords(VIEWER), [], "no record either");
});

test("the window ending with the page shown sends execute through the api client as before; leaving afterwards sends nothing more", async () => {
  const view = messageView();
  await pressLinkCardButton({ result: card(view), button: BUTTON, owner: "chip-1", format });
  await vi.waitFor(() => assert.equal(executes().length, 1), { timeout: 2000, interval: 20 });
  hide();
  page.dispatchEvent(new Event("pagehide"));
  await settleHash();
  assert.equal(executes().length, 1);
  assert.equal(sent.length, 0, "no keepalive request");
});

test("an undo window that would start on a hidden page (the press's re-read answered after the tab went away) sends at once, as a keepalive request", async () => {
  const fresh = (view: LinkCardMessageView): LinkCardReread => ({ kind: "read", result: card(view, Date.now(), "h-approve-2") });
  const view: ReturnType<typeof messageView> = messageView(async () => {
    hide();
    return fresh(view);
  });
  await pressLinkCardButton({ result: card(view, Date.now() - LINK_CARD_HANDLE_FRESH_MS - 1), button: BUTTON, owner: "chip-1", format });
  await vi.waitFor(() => assert.equal(sent.length, 1), { timeout: 1000, interval: 10 });
  assert.equal(sent[0]!.init.keepalive, true);
  assert.equal((JSON.parse(String(sent[0]!.init.body)) as { handle: string }).handle, "h-approve-2", "with the handle read again");
  assert.equal(undoClicks.length, 0, "no undo toast on a page nobody sees");
  // Its answer (done) is read as ever: the record goes, and the view's pending state ends.
  await vi.waitFor(() => {
    assert.equal(readLinkCardOperationRecords(VIEWER).length, 0);
    assert.equal(useLinkCardActionStore.getState().views[linkCardViewKey(view, URL_)], undefined);
  }, { timeout: 1000, interval: 10 });
});

test("a press's re-read of an old handle gets its own signal, not the message's mount", async () => {
  const signals: Array<AbortSignal | undefined> = [];
  const view: ReturnType<typeof messageView> = messageView(async (_url, signal) => {
    signals.push(signal);
    return { kind: "read", result: card(view) };
  });
  await pressLinkCardButton({ result: card(view, Date.now() - LINK_CARD_HANDLE_FRESH_MS - 1), button: BUTTON, owner: "chip-1", format });
  assert.equal(signals.length, 1);
  assert.ok(signals[0] instanceof AbortSignal, "the press's own");
  assert.equal(signals[0]!.aborted, false);
  assert.equal(useLinkCardActionStore.getState().views[linkCardViewKey(view, URL_)]?.busy, "holding", "and the press goes on to its window");
});

test("a press's re-read held past LINK_CARD_PRESS_READ_MS ends the busy state and says the card couldn't be read; its late answer sends nothing", async () => {
  vi.useFakeTimers();
  let answer: (read: LinkCardReread) => void = () => {};
  let signal: AbortSignal | undefined;
  const view: ReturnType<typeof messageView> = messageView((_url, given) => {
    signal = given;
    return new Promise((resolve) => { answer = resolve; });
  });
  const viewKey = linkCardViewKey(view, URL_);
  void pressLinkCardButton({ result: card(view, Date.now() - LINK_CARD_HANDLE_FRESH_MS - 1), button: BUTTON, owner: "chip-1", format });
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(useLinkCardActionStore.getState().views[viewKey]?.busy, "reading", "Working… while it reads");

  await vi.advanceTimersByTimeAsync(LINK_CARD_PRESS_READ_MS - 1);
  assert.equal(useLinkCardActionStore.getState().views[viewKey]?.busy, "reading");
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(useLinkCardActionStore.getState().views[viewKey], undefined, "the busy state ended");
  assert.deepEqual(warnings, ["message.appLink.action.readFailed"], "and the person is told");
  assert.equal(signal?.aborted, true, "the read still waiting is cancelled");

  answer({ kind: "read", result: card(view) });
  await vi.advanceTimersByTimeAsync(5000);
  assert.equal(useLinkCardActionStore.getState().views[viewKey], undefined);
  assert.equal(undoClicks.length + sent.length + posts.length, 0, "no window, nothing sent");
});
