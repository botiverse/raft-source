import assert from "node:assert/strict";
import "./helpers/domSetup";
import {
  __resetBootTimingForTest,
  bootLandingOf,
  markBootMilestone,
  emitBootCachedPaintLate,
  markBootTokenRefreshedFirst,
  noteBootWindowRead,
  setBootCachedPaintProvider,
  setBootLongTaskSnapshotProvider,
  startBootTiming,
} from "../src/boot/bootTiming";
import { BOOT_REFRESH_GLOBAL, clearBootRefreshHandle } from "../src/boot/bootRefresh";

let events: Array<Record<string, unknown>> = [];
let urgentFlags: boolean[] = [];

beforeEach(() => {
  events = [];
  urgentFlags = [];
  __resetBootTimingForTest((_name, attrs, urgent) => {
    events.push(attrs);
    urgentFlags.push(urgent);
  });
});

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new window.Event("visibilitychange"));
}

afterEach(() => {
  clearBootRefreshHandle();
  __resetBootTimingForTest();
});

test("bootLandingOf reads what the URL opens, without ids", () => {
  assert.equal(bootLandingOf("/", ""), "root");
  assert.equal(bootLandingOf("/s/acme/channel/c1", ""), "channel");
  assert.equal(bootLandingOf("/s/acme/dm/d1", ""), "dm");
  assert.equal(bootLandingOf("/s/acme/channel/c1", "?thread=c1:m1&msg=m1"), "thread");
  assert.equal(bootLandingOf("/s/acme/channel/c1", "?msg=m1"), "message");
  assert.equal(bootLandingOf("/s/acme/tasks", "?tab=all"), "tasks");
  assert.equal(bootLandingOf("/s/acme/activity", ""), "activity");
  assert.equal(bootLandingOf("/s/acme/inbox", ""), "activity");
  assert.equal(bootLandingOf("/s/acme/artifacts", ""), "artifacts");
  assert.equal(bootLandingOf("/artifacts/abc123", ""), "artifacts");
  assert.equal(bootLandingOf("/s/acme/computers", ""), "computers");
  assert.equal(bootLandingOf("/s/acme/computer/m1", ""), "computers");
  assert.equal(bootLandingOf("/s/acme/members", ""), "members");
  assert.equal(bootLandingOf("/s/acme/agent/a1", ""), "members");
  assert.equal(bootLandingOf("/s/acme/saved", ""), "saved");
  assert.equal(bootLandingOf("/s/acme/apps", ""), "apps");
  assert.equal(bootLandingOf("/s/acme/settings/general", ""), "settings");
  assert.equal(bootLandingOf("/login", ""), "other");
});

test("a conversation landing reports once, at its content, with every milestone reached", () => {
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootTokenRefreshedFirst();
  markBootMilestone("auth");
  markBootMilestone("servers");
  markBootMilestone("frame");
  assert.equal(events.length, 0, "the frame is not the content of a conversation landing");
  markBootMilestone("content");
  markBootMilestone("content");
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.landing, "channel");
  assert.equal(event.outcome, "rendered");
  assert.equal(event.token_refreshed_first, true);
  for (const key of ["auth_ms", "servers_ms", "frame_ms", "content_ms"]) assert.equal(typeof event[key], "number", key);
  assert.equal(JSON.stringify(event).includes("c1"), false, "no ids or URLs");
});

test("core non-conversation data pages wait for their own content milestone instead of reporting at frame", () => {
  for (const path of ["/s/acme/tasks", "/s/acme/activity", "/s/acme/artifacts", "/s/acme/computers", "/s/acme/members", "/s/acme/saved"]) {
    events = [];
    urgentFlags = [];
    __resetBootTimingForTest((_name, attrs, urgent) => {
      events.push(attrs);
      urgentFlags.push(urgent);
    });
    startBootTiming({ pathname: path, search: "" });
    markBootMilestone("frame");
    assert.equal(events.length, 0, `${path} must wait for content milestone, not close at frame`);
    markBootMilestone("content");
    assert.equal(events.length, 1, `${path} reports once content settles`);
    assert.equal(events[0].outcome, "rendered");
    assert.equal(typeof events[0].frame_ms, "number");
    assert.equal(typeof events[0].content_ms, "number");
  }
});

test("another landing's content is its frame", () => {
  startBootTiming({ pathname: "/s/acme/settings/general", search: "" });
  markBootMilestone("frame");
  assert.equal(events.length, 1);
  assert.equal(events[0].landing, "settings");
  assert.equal(events[0].content_ms, events[0].frame_ms);
});

test("leaving before content reports what was reached, the rest null", () => {
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootMilestone("auth");
  window.dispatchEvent(new window.Event("pagehide"));
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "unloaded");
  assert.equal(typeof events[0].auth_ms, "number");
  assert.equal(events[0].servers_ms, null);
  assert.equal(events[0].content_ms, null);
  assert.deepEqual(urgentFlags, [true], "sent on the urgent path: the page is going away");
  markBootMilestone("content");
  assert.equal(events.length, 1, "one event per load");
});

test("a tab opened in the background says so, and a later hide before content still reports hidden", () => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  setVisibility("visible");
  assert.equal(events.length, 0);
  setVisibility("hidden");
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "hidden");
  assert.equal(events[0].started_hidden, true);
  assert.deepEqual(urgentFlags, [true]);
  setVisibility("visible");
});

test("a rendered load goes out on the normal batch", () => {
  setVisibility("visible");
  startBootTiming({ pathname: "/s/acme/settings", search: "" });
  markBootMilestone("frame");
  assert.deepEqual(urgentFlags, [false]);
  assert.equal(events[0].started_hidden, false);
});

test("the load also says when the script ran, when /auth/me and the first messages went out and answered, and on what device", () => {
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootMilestone("auth_sent");
  markBootMilestone("auth");
  markBootMilestone("servers");
  markBootMilestone("frame");
  markBootMilestone("messages_sent");
  markBootMilestone("messages");
  markBootMilestone("content");
  const [event] = events;
  for (const key of ["bundle_ms", "auth_sent_ms", "messages_sent_ms", "messages_ms"]) assert.equal(typeof event[key], "number", key);
  assert.ok(["phone", "computer"].includes(String(event.form_factor)));
  assert.ok(["desktop_app", "pwa", "browser"].includes(String(event.platform)));
});

test("milestones not reached are null, not 0", () => {
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootMilestone("frame");
  setVisibility("hidden");
  const [event] = events;
  assert.equal(event.auth_sent_ms, null);
  assert.equal(event.messages_sent_ms, null);
  assert.equal(event.messages_ms, null);
  setVisibility("visible");
});

test("startBootTiming sets token_refreshed_first when a pre-bundle boot refresh handle is already present", () => {
  (globalThis as Record<string, unknown>)[BOOT_REFRESH_GLOBAL] = {
    rt: "refresh-old",
    p: Promise.resolve({ ok: true, tokens: { accessToken: "fresh-at", refreshToken: "refresh-new" } }),
    done: true,
    ok: true,
    tokens: { accessToken: "fresh-at", refreshToken: "refresh-new" },
  };
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootMilestone("content");
  assert.equal(events.length, 1);
  assert.equal(events[0].token_refreshed_first, true);
});

test("rendered boot notifies raftDesktop.startupContentReady with startup long-task snapshot", () => {
  const calls: unknown[] = [];
  const prevBridge = (window as unknown as Record<string, unknown>).raftDesktop;
  (window as unknown as Record<string, unknown>).raftDesktop = {
    startupContentReady: (details?: unknown) => calls.push(details),
  };
  try {
    setBootLongTaskSnapshotProvider(() => ({ maxLongTaskMs: 164, longTaskCount: 2, totalBlockingTimeMs: 148 }));
    startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
    markBootMilestone("content");
    assert.deepEqual(calls, [{ maxLongTaskMs: 164, longTaskCount: 2, totalBlockingTimeMs: 148 }]);
  } finally {
    if (prevBridge === undefined) delete (window as unknown as Record<string, unknown>).raftDesktop;
    else (window as unknown as Record<string, unknown>).raftDesktop = prevBridge;
  }
});

test("the cached first paint's fields: null without Raft Desktop's provider, its answer (given the window's kind) with it", () => {
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootMilestone("content");
  assert.deepEqual(
    [events[0].cached_paint, events[0].cached_paint_ms, events[0].cached_age_bucket, events[0].cached_diff],
    [null, null, null, null],
  );

  __resetBootTimingForTest((_name, attrs) => events.push(attrs));
  events = [];
  const kinds: unknown[] = [];
  setBootCachedPaintProvider((kind) => {
    kinds.push(kind);
    return { cached_paint: "shadow_ready", cached_paint_ms: 120, cached_age_bucket: "<1h", cached_diff: "same" };
  });
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  noteBootWindowRead("https://api.invalid/api/messages/channel/c1?limit=50", "latest");
  markBootMilestone("content");
  assert.deepEqual(kinds, ["latest"]);
  assert.equal(events[0].cached_paint, "shadow_ready");
  assert.equal(events[0].cached_paint_ms, 120);
  assert.equal(events[0].cached_age_bucket, "<1h");
  assert.equal(events[0].cached_diff, "same");
});

test("the cached first paint's late read goes out as its own event, slock.web.cached_paint_late, not urgent", () => {
  const sent: Array<[string, Record<string, unknown>, boolean]> = [];
  __resetBootTimingForTest((name, attrs, urgent) => sent.push([name, attrs, urgent]));
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootMilestone("content");
  emitBootCachedPaintLate({ cached_paint: "shadow_ready", cached_paint_ms: 1_600, boot_reported_ms: 700, cached_read_ms: 1_500 });
  assert.deepEqual(sent.map(([name]) => name), ["slock.web.boot_timing", "slock.web.cached_paint_late"]);
  assert.deepEqual(sent[1]![1], { cached_paint: "shadow_ready", cached_paint_ms: 1_600, boot_reported_ms: 700, cached_read_ms: 1_500 });
  assert.equal(sent[1]![2], false);
});
