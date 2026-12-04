import assert from "node:assert/strict";
import "./helpers/domSetup";
import { validateProductEvent } from "@botiverse/raft-shared";
import { trackWebPreviewAction, trackWebPreviewOpened } from "../src/analytics/webPreview";
import { flushProductEvents, resetProductEventsForTest, setProductEventServerIdGetter } from "../src/analytics/track";
import { useBrowserTabsStore } from "../src/features/webPreview/browserTabsStore";

// Raft Desktop's built-in browser (xxchan, #proj-analytics:8d80b653): web_preview_opened / web_preview_action leave
// from Raft Desktop only, with categories only, and only for a person's act (not for a tab the store opens itself).

type Sent = { event: string; properties: Record<string, unknown> };
type BridgeHost = { raftDesktop?: unknown };

async function recorded(desktop: boolean, run: () => void): Promise<{ events: Sent[]; source: string | undefined }> {
  const batches: { source?: string; events: Sent[] }[] = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => (key === "slock_access_token" ? "token-1" : null) },
  });
  if (desktop) (window as BridgeHost).raftDesktop = { isDesktop: true };
  resetProductEventsForTest(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/product-events/config")) return new Response(JSON.stringify({ clientEventsAllowed: true }), { status: 200 });
    batches.push(JSON.parse(String(init?.body)) as { source?: string; events: Sent[] });
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });
  setProductEventServerIdGetter(() => "server-1");
  try {
    run();
    await flushProductEvents();
  } finally {
    resetProductEventsForTest();
    setProductEventServerIdGetter(() => undefined);
    delete (window as BridgeHost).raftDesktop;
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
  return { events: batches.flatMap((batch) => batch.events).map(({ event, properties }) => ({ event, properties })), source: batches[0]?.source };
}

test("in Raft Desktop: the opens and tab actions leave as desktop events the registry takes", async () => {
  const { events, source } = await recorded(true, () => {
    trackWebPreviewOpened("content_link", "beside");
    trackWebPreviewOpened("rail_app", "main");
    trackWebPreviewAction("open_in_browser", "tab_menu");
  });
  assert.equal(source, "desktop");
  assert.deepEqual(events, [
    { event: "web_preview_opened", properties: { via: "content_link", placement: "beside" } },
    { event: "web_preview_opened", properties: { via: "rail_app", placement: "main" } },
    { event: "web_preview_action", properties: { action: "open_in_browser", surface: "tab_menu" } },
  ]);
  for (const { event, properties } of events) {
    assert.equal(validateProductEvent(event, properties, "desktop").ok, true, event);
  }
});

test("outside Raft Desktop (the web's frame beside a conversation): nothing is sent", async () => {
  const { events } = await recorded(false, () => {
    trackWebPreviewOpened("card_button", "beside");
    trackWebPreviewAction("close", "tab");
  });
  assert.deepEqual(events, []);
});

test("the store's own opens record nothing; a new tab (the strip's + or its key) is one open", async () => {
  const { events } = await recorded(true, () => {
    const store = useBrowserTabsStore.getState();
    // What an entry asks of the store (and what a restore or the shell's list does): the entry records it, not the store.
    store.openUrl("c1", "https://example.com/a");
    store.openUrlInTab("c1", "https://example.com/b", { background: true });
    store.newTab("c1");
    store.close("c1");
    // No browser for the conversation: no tab opens, nothing recorded.
    store.newTab("c2");
  });
  assert.deepEqual(events, [{ event: "web_preview_opened", properties: { via: "new_tab", placement: "beside" } }]);
});
