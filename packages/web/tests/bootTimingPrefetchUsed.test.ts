import assert from "node:assert/strict";
import "./helpers/domSetup";

import api from "../src/api/client";
import {
  BOOT_FETCHES_GLOBAL,
  BOOT_VIA_MAIN_GLOBAL,
  BOOT_WINDOW_SKIP_KEY,
  __resetBootFetchesForTest,
  readBootFetch,
  takeBootFetch,
} from "../src/boot/bootPrefetch";
import type { BootFetch } from "../src/boot/bootPrefetch";
import { __resetBootTimingForTest, markBootMilestone, noteBootWindowRead, noteRouteWindowRead, startBootTiming } from "../src/boot/bootTiming";
import { __resetMachineInfoForTest } from "../src/observability/machineInfo";
import { latestPagePath } from "../src/store/channelPageQuery";
import { __resetChannelWindowOpenForTest, openChannelWindow } from "../src/store/channelWindowOpen";
import { useMessageStore } from "../src/store/messageStore";

/** Boot timing's prefetch_used / prefetch_sent_ms / prefetch_answered_ms and boot_reads_via_main. */

const HEADERS = { Accept: "application/json, text/plain, */*", Authorization: "Bearer t1", "X-Server-Id": "s1" };
const latestUrl = (channelId: string) => api.getUri({ url: latestPagePath(channelId) });
let events: Array<Record<string, unknown>> = [];

function bootList(): BootFetch[] & Record<string, unknown> {
  const scope = globalThis as Record<string, unknown>;
  if (!Array.isArray(scope[BOOT_FETCHES_GLOBAL])) scope[BOOT_FETCHES_GLOBAL] = [];
  return scope[BOOT_FETCHES_GLOBAL] as BootFetch[] & Record<string, unknown>;
}

function addBootFetch(url: string, response: Response = new Response("{}", { status: 200 }), headers: Record<string, string> = HEADERS): BootFetch {
  const entry: BootFetch = { u: url, h: { ...headers, traceparent: "00-x-y-00" }, t: Date.now() - 50, p: Promise.resolve(response), d: Date.now() - 10 };
  bootList().push(entry);
  return entry;
}

function report(): Record<string, unknown> {
  markBootMilestone("content");
  assert.equal(events.length, 1);
  return events[0]!;
}

beforeEach(() => {
  events = [];
  __resetBootTimingForTest((_name, attrs) => events.push(attrs));
  __resetBootFetchesForTest();
  __resetChannelWindowOpenForTest();
  __resetMachineInfoForTest();
});

afterEach(() => {
  __resetBootTimingForTest();
  __resetBootFetchesForTest();
  __resetMachineInfoForTest();
  delete (window as unknown as Record<string, unknown>).raftDesktop;
  delete (globalThis as Record<string, unknown>)[BOOT_VIA_MAIN_GLOBAL];
});

test("hit: the window's read took the boot script's request; its send and answer times come along", () => {
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  addBootFetch(latestUrl("c1"));
  noteBootWindowRead(latestUrl("c1"), "latest");
  assert.ok(takeBootFetch(latestUrl("c1"), HEADERS));
  const event = report();
  assert.equal(event.prefetch_used, "hit");
  assert.equal(typeof event.prefetch_sent_ms, "number");
  assert.equal(typeof event.prefetch_answered_ms, "number");
  assert.ok((event.prefetch_answered_ms as number) >= (event.prefetch_sent_ms as number));
});

test("miss_key: the same URL went out with other headers; miss_failed: its answer failed", async () => {
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  addBootFetch(latestUrl("c1"));
  noteBootWindowRead(latestUrl("c1"), "latest");
  assert.equal(takeBootFetch(latestUrl("c1"), { ...HEADERS, "X-Server-Id": "s2" }), null);
  assert.equal(report().prefetch_used, "miss_key");

  events = [];
  __resetBootTimingForTest((_name, attrs) => events.push(attrs));
  __resetBootFetchesForTest();
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  addBootFetch(latestUrl("c1"), new Response("no", { status: 503 }));
  noteBootWindowRead(latestUrl("c1"), "latest");
  const taken = takeBootFetch(latestUrl("c1"), HEADERS);
  assert.ok(taken);
  assert.equal(await readBootFetch(taken), null);
  assert.equal(report().prefetch_used, "miss_failed");
});

test("the script's own reason when it sent no window read, and the web script's rules when it gives none", () => {
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  addBootFetch(api.getUri({ url: "/auth/me" }));
  bootList()[BOOT_WINDOW_SKIP_KEY] = "no_server_id";
  noteBootWindowRead(latestUrl("c1"), "latest");
  assert.equal(report().prefetch_used, "no_server_id");

  for (const [search, kind, expected] of [
    ["?thread=c1:m1", "latest", "skipped_thread"],
    ["?msg=m1", "message", "skipped_msg"],
    ["", "remembered", "skipped_scroll"],
  ] as const) {
    events = [];
    __resetBootTimingForTest((_name, attrs) => events.push(attrs));
    __resetBootFetchesForTest();
    startBootTiming({ pathname: "/s/acme/channel/c1", search });
    addBootFetch(api.getUri({ url: "/auth/me" }));
    noteBootWindowRead(api.getUri({ url: "/messages/context/m1", params: { channelId: "c1" } }), kind);
    assert.equal(report().prefetch_used, expected, search || kind);
  }
});

test("route: a thread link's window sent by preloadServerRoute when the boot script sent none; the script's own outcomes stay", () => {
  for (const [setup, expected] of [
    [() => addBootFetch(api.getUri({ url: "/auth/me" })), "route"],
    [() => undefined, "route"],
    [() => { addBootFetch(api.getUri({ url: "/auth/me" })); bootList()[BOOT_WINDOW_SKIP_KEY] = "no_server_id"; }, "no_server_id"],
    [() => { addBootFetch(latestUrl("c1")); assert.ok(takeBootFetch(latestUrl("c1"), HEADERS)); }, "hit"],
  ] as const) {
    events = [];
    __resetBootTimingForTest((_name, attrs) => events.push(attrs));
    __resetBootFetchesForTest();
    startBootTiming({ pathname: "/s/acme/channel/c1", search: "?thread=c1:p1" });
    setup();
    noteRouteWindowRead(latestUrl("c1"), "latest");
    // ChatPanel's later open of the same window changes neither the read noted nor messages_sent.
    noteBootWindowRead(latestUrl("c1"), "latest");
    const event = report();
    assert.equal(event.prefetch_used, expected);
    assert.equal(typeof event.messages_sent_ms, "number", "the route's send is when the app asked");
  }
});

test("miss_other_window, not_sent without a boot list, not_asked before any window, null off conversations", () => {
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  addBootFetch(latestUrl("c-other"));
  noteBootWindowRead(latestUrl("c1"), "latest");
  assert.equal(report().prefetch_used, "miss_other_window");

  for (const [pathname, setup, expected] of [
    ["/s/acme/channel/c1", () => noteBootWindowRead(latestUrl("c1"), "latest"), "not_sent"],
    ["/s/acme/dm/d1", () => undefined, "not_asked"],
    ["/s/acme/settings", () => undefined, null],
  ] as const) {
    events = [];
    __resetBootTimingForTest((_name, attrs) => events.push(attrs));
    __resetBootFetchesForTest();
    startBootTiming({ pathname, search: "" });
    setup();
    markBootMilestone("frame");
    markBootMilestone("content");
    assert.equal(events[0]!.prefetch_used, expected, pathname);
    assert.equal(events[0]!.prefetch_sent_ms, null);
  }
});

test("openChannelWindow notes the URL its loader reads: the latest page, or the window around the linked message", async () => {
  const saved = useMessageStore.getState();
  useMessageStore.setState({ loadMessages: async () => undefined, loadMessageContext: async () => undefined } as never);
  try {
    startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
    addBootFetch(latestUrl("c1"));
    await openChannelWindow("c1", null);
    assert.equal(report().prefetch_used, "miss_not_taken", "the loader (stubbed) did not take the boot read for that exact URL");

    events = [];
    __resetBootTimingForTest((_name, attrs) => events.push(attrs));
    __resetBootFetchesForTest();
    __resetChannelWindowOpenForTest();
    startBootTiming({ pathname: "/s/acme/channel/c1", search: "?msg=m1" });
    addBootFetch(api.getUri({ url: "/messages/context/m1", params: { channelId: "c1" } }));
    await openChannelWindow("c1", "m1");
    assert.equal(report().prefetch_used, "miss_not_taken");
  } finally {
    useMessageStore.setState({ loadMessages: saved.loadMessages, loadMessageContext: saved.loadMessageContext } as never);
  }
});

test("boot_reads_via_main: on with main's global; on Raft Desktop off on Canary and Stable (the coin's split), not_canary on a Preview", () => {
  const cases: Array<[desktop: boolean, via: string | undefined, channel: "release" | "preview" | "canary" | null, expected: string]> = [
    [false, undefined, null, "not_desktop"],
    [true, "https://api.raft.build", "canary", "on"],
    [true, undefined, "canary", "off"],
    [true, "https://api.raft.build", "release", "on"],
    [true, undefined, "release", "off"],
    [true, undefined, "preview", "not_canary"],
    [true, undefined, null, "unknown"],
  ];
  for (const [desktop, via, channel, expected] of cases) {
    events = [];
    __resetBootTimingForTest((_name, attrs) => events.push(attrs));
    const win = window as unknown as Record<string, unknown>;
    if (desktop) win.raftDesktop = { isDesktop: true };
    else delete win.raftDesktop;
    if (via) (globalThis as Record<string, unknown>)[BOOT_VIA_MAIN_GLOBAL] = via;
    else delete (globalThis as Record<string, unknown>)[BOOT_VIA_MAIN_GLOBAL];
    __resetMachineInfoForTest(channel ? { channel } as never : null);
    startBootTiming({ pathname: "/s/acme/settings", search: "" });
    markBootMilestone("frame");
    assert.equal(events[0]!.boot_reads_via_main, expected, `${desktop} ${via} ${channel}`);
  }
});

test("prefetch_lists: whether the app took the boot script's channel list, DM list and sidebar order", async () => {
  const lists = [
    api.getUri({ url: "/channels", params: { archived: "include" } }),
    api.getUri({ url: "/channels/dm", params: { include: "lounges" } }),
    api.getUri({ url: "/servers/11111111-1111-4111-8111-111111111111/sidebar-order" }),
  ];
  const cases: Array<[name: string, setup: () => Promise<void> | void, expected: string]> = [
    ["no boot list", () => undefined, "not_sent"],
    ["only the window read", () => { addBootFetch(latestUrl("c1")); }, "not_sent"],
    ["all taken", () => { for (const url of lists) { addBootFetch(url); assert.ok(takeBootFetch(url, HEADERS)); } }, "hit"],
    ["one not asked for yet", () => { for (const url of lists) addBootFetch(url); assert.ok(takeBootFetch(lists[0]!, HEADERS)); }, "partial"],
    ["another server's", () => { for (const url of lists) addBootFetch(url); for (const url of lists) assert.equal(takeBootFetch(url, { ...HEADERS, "X-Server-Id": "s2" }), null); }, "miss"],
    ["taken but failed", async () => {
      addBootFetch(lists[0]!, new Response("no", { status: 503 }));
      const taken = takeBootFetch(lists[0]!, HEADERS);
      assert.ok(taken);
      assert.equal(await readBootFetch(taken), null);
    }, "miss"],
  ];
  for (const [name, setup, expected] of cases) {
    events = [];
    __resetBootTimingForTest((_name, attrs) => events.push(attrs));
    __resetBootFetchesForTest();
    startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
    await setup();
    assert.equal(report().prefetch_lists, expected, name);
  }
});
