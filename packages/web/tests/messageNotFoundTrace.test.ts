import assert from "node:assert/strict";
import "./helpers/domSetup";
import { afterEach, test } from "vitest";
import {
  INTENT_MS,
  SERVER_SWITCH_MS,
  __resetMessageNotFoundTraceForTest,
  __setMessageNotFoundEmitterForTest,
  captureMessageNotFoundBoot,
  captureMessageNotFoundLocation,
  classifyMessageNotFoundTrigger,
  isReplayedMessageNotFound,
  messageNotFoundOrigin,
  noteMessageOpenIntent,
  noteServerSwitch,
  reportMessageNotFound,
} from "../src/utils/messageNotFoundTrace";
import type { MessageNotFoundTriggerInput } from "../src/utils/messageNotFoundTrace";

// slock.message_not_found (bug #555): a person's action for the message is told apart from an address or
// scroll anchor the app replayed by itself, and the event carries no id but the request's trace id.

const MID = "0a1b2c3d-0000-4000-8000-000000000001";
const KEY = "/s/acme/channel/c1\u0000" + MID + "\u0000";
const base: MessageNotFoundTriggerInput = {
  messageId: MID, nowMs: 1_000_000, intents: [], landing: false, locationKey: KEY,
  boot: null, lastPop: null, lastServerSwitchAtMs: null,
};

afterEach(() => {
  __resetMessageNotFoundTraceForTest();
  __setMessageNotFoundEmitterForTest(null);
});

test("a person's click on this message is theirs, its short id too, for INTENT_MS", () => {
  const intents = [{ messageId: MID, trigger: "search" as const, atMs: base.nowMs - 10 }];
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, intents }), { trigger: "search" });
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, messageId: MID.slice(0, 8), intents }), { trigger: "search" });
  // A click for another message, or too long ago, says nothing about this one.
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, intents: [{ ...intents[0]!, messageId: "other" }] }), { trigger: "url_restore", restoreKind: "other" });
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, intents: [{ ...intents[0]!, atMs: base.nowMs - INTENT_MS - 1 }] }), { trigger: "url_restore", restoreKind: "other" });
});

test("with no click, the address is a replay: reload, restored tab, Back/Forward, server switch", () => {
  const bootOn = (navigationType: string) => ({ key: KEY, navigationType, desktopResumed: false });
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, boot: bootOn("reload") }), { trigger: "url_restore", restoreKind: "reload" });
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, boot: bootOn("back_forward") }), { trigger: "url_restore", restoreKind: "tab_restore" });
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, boot: { ...bootOn("navigate"), desktopResumed: true } }), { trigger: "url_restore", restoreKind: "desktop_resume" });
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, lastPop: { key: KEY, atMs: base.nowMs - 5 } }), { trigger: "url_restore", restoreKind: "history_traversal" });
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, lastServerSwitchAtMs: base.nowMs - SERVER_SWITCH_MS }), { trigger: "url_restore", restoreKind: "server_switch" });
  // A link the page was opened on is the person's (from outside), not a replay.
  assert.deepEqual(classifyMessageNotFoundTrigger({ ...base, landing: true, boot: bootOn("navigate") }), { trigger: "external_link" });
  // The click wins over how the page loaded.
  assert.deepEqual(
    classifyMessageNotFoundTrigger({ ...base, boot: bootOn("reload"), intents: [{ messageId: MID, trigger: "user_link", atMs: base.nowMs }] }),
    { trigger: "user_link" },
  );
});

test("the event: closed fields, no id, the request's trace id as its own", () => {
  const seen: Array<{ attrs: Record<string, unknown>; traceId?: string }> = [];
  __setMessageNotFoundEmitterForTest((_name, attrs, options) => seen.push({ attrs, traceId: options.traceId }));
  const traceId = "a".repeat(32);
  const error = { response: { status: 404, data: { code: "message_not_found" }, headers: { "x-trace-id": traceId } } };

  noteMessageOpenIntent(MID, "activity");
  reportMessageNotFound({ surface: "chat_window", messageId: MID, error, shown: true, prefetched: true });
  reportMessageNotFound({ surface: "remembered_window", messageId: "f".repeat(36), error, shown: false, trigger: "remembered_scroll" });
  reportMessageNotFound({ surface: "thread_focus", messageId: "e".repeat(36), shown: true });
  reportMessageNotFound({ surface: "permalink_preview", messageId: MID, error, shown: false, trigger: "render", superseded: true });

  assert.deepEqual(seen[0], {
    attrs: { surface: "chat_window", shown: true, trigger: "activity", trigger_kind: "user_action", cause: "http_404", status_code: 404, server_code: "message_not_found", prefetched: true },
    traceId,
  });
  assert.equal(seen[1]?.attrs.trigger, "remembered_scroll");
  assert.equal(seen[1]?.attrs.trigger_kind, "replay");
  assert.deepEqual(seen[2], {
    attrs: { surface: "thread_focus", shown: true, trigger: "url_restore", trigger_kind: "replay", restore_kind: "other", cause: "local_miss" },
    traceId: undefined,
  });
  assert.deepEqual([seen[3]?.attrs.trigger_kind, seen[3]?.attrs.superseded], ["render", true], "a preview's read is neither a click nor a replay");
  assert.ok(!JSON.stringify(seen).includes(MID), "no message id in the event");
});

test("a late answer is classified by the address its read started on, not the one shown when it lands", () => {
  const seen: Array<Record<string, unknown>> = [];
  __setMessageNotFoundEmitterForTest((_name, attrs) => seen.push(attrs));
  const error = { response: { status: 404, data: { code: "message_not_found" } } };
  captureMessageNotFoundBoot();
  // Back/Forward to a message address; its read starts there.
  window.history.replaceState(null, "", `/s/acme/channel/c1?msg=${MID}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
  const requestLocation = captureMessageNotFoundLocation();
  // The page moved on before the answer came.
  window.history.replaceState(null, "", "/s/acme/channel/c2");

  reportMessageNotFound({ surface: "chat_window", messageId: MID, error, shown: false, superseded: true, location: requestLocation });
  reportMessageNotFound({ surface: "chat_window", messageId: MID, error, shown: false, superseded: true });

  assert.deepEqual([seen[0]?.trigger, seen[0]?.restore_kind], ["url_restore", "history_traversal"]);
  assert.deepEqual([seen[1]?.trigger, seen[1]?.restore_kind], ["url_restore", "other"], "the address now: relabelled");
  assert.ok(!JSON.stringify(seen).includes("/s/acme"), "no URL in the event");
});

// Bug #555: a surface asks before reporting whether the app knows it replayed the address by itself (fall back
// quietly) or not (say so), by the same classification the event carries.
test("isReplayedMessageNotFound: only a known replay; a person's action and `other` (can't tell) are not", () => {
  const seen: Array<Record<string, unknown>> = [];
  __setMessageNotFoundEmitterForTest((_name, attrs) => seen.push(attrs));
  captureMessageNotFoundBoot();
  window.history.replaceState(null, "", `/s/acme/channel/c1?thread=c1:p1&msg=${MID}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
  const location = captureMessageNotFoundLocation();
  const elsewhere = { pathname: "/s/acme/channel/c2", search: `?msg=${"f".repeat(36)}` };

  // Back/Forward to the address: nobody asked for this reply just now.
  assert.equal(isReplayedMessageNotFound(MID, location), true);
  assert.deepEqual(messageNotFoundOrigin({ messageId: MID, location }), { trigger: "url_restore", restoreKind: "history_traversal" });
  reportMessageNotFound({ surface: "thread_focus", messageId: MID, shown: false, location });
  // An address the app can't place (no noted action, not the one it booted on or went Back/Forward to): `other`,
  // which real opens by a person also land in. Not a known replay: the toast stays.
  assert.deepEqual(messageNotFoundOrigin({ messageId: "f".repeat(36), location: elsewhere }), { trigger: "url_restore", restoreKind: "other" });
  assert.equal(isReplayedMessageNotFound("f".repeat(36), elsewhere), false);
  reportMessageNotFound({ surface: "thread_focus", messageId: "f".repeat(36), shown: true, location: elsewhere });
  // A server switch replays the address the app remembered for it.
  noteServerSwitch();
  assert.equal(isReplayedMessageNotFound("f".repeat(36), elsewhere), true);

  // The person opened it (a thread reply's link, Search, Activity, Saved, a quote).
  for (const trigger of ["thread_focus", "search", "activity", "saved", "quote_jump", "user_link"] as const) {
    __resetMessageNotFoundTraceForTest();
    noteMessageOpenIntent(MID, trigger);
    assert.equal(isReplayedMessageNotFound(MID, location), false, trigger);
  }

  assert.deepEqual(seen.map((attrs) => [attrs.trigger_kind, attrs.trigger, attrs.restore_kind, attrs.shown]), [
    ["replay", "url_restore", "history_traversal", false],
    ["replay", "url_restore", "other", true],
  ]);
  window.history.replaceState(null, "", "/");
});

test("a click's intent counts to the read's start: a 404 arriving after INTENT_MS is still the person's", () => {
  const seen: Array<Record<string, unknown>> = [];
  __setMessageNotFoundEmitterForTest((_name, attrs) => seen.push(attrs));
  captureMessageNotFoundBoot();
  window.history.replaceState(null, "", `/s/acme/channel/c1?msg=${MID}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
  const clickAt = Date.now() - INTENT_MS - 5_000;
  noteMessageOpenIntent(MID, "search", clickAt);
  // The read started right after the click; its answer only now, past INTENT_MS.
  const location = captureMessageNotFoundLocation(clickAt + 10);

  assert.deepEqual(messageNotFoundOrigin({ messageId: MID, location }), { trigger: "search" });
  assert.equal(isReplayedMessageNotFound(MID, location), false, "the toast stays");
  reportMessageNotFound({ surface: "chat_window", messageId: MID, shown: true, location });
  // Counted to the answer's arrival instead, the click is too old: Back/Forward.
  const { atMs: _atMs, ...arrival } = location;
  assert.equal(isReplayedMessageNotFound(MID, arrival), true);
  assert.deepEqual([seen[0]?.trigger, seen[0]?.trigger_kind], ["search", "user_action"]);
  window.history.replaceState(null, "", "/");
});
