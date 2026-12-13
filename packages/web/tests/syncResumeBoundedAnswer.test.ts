/**
 * #proj-o11y:#61: the web says it handles a bounded catch-up (`catchUp:
 * "refresh"` on every `sync:resume`), and handles the answer: a resume far
 * behind may come back with no messages, `hasMore: true` and
 * `horizonReset: true`, which must re-read the unread counts, the visible
 * scopes and the Activity list, since no message arrived to ask for them.
 */
import "./helpers/domSetup";
import assert from "node:assert/strict";
import type { InboxRefreshTrigger } from "@botiverse/raft-shared";

const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { useMessageStore } = await import("../src/store/messageStore");
const { syncResumePayload, resetLiveHeldIds } = await import("../src/store/syncResumeHeldIds");

function bridge() {
  const asked: InboxRefreshTrigger[] = [];
  const scopes: Array<string | undefined> = [];
  const bindings = buildMainLayoutSocketBindings(
    { connected: true, emit() {}, on() {}, off() {}, onAny() {}, offAny() {}, disconnect() {}, connect() {} } as never,
    (trigger) => { asked.push(trigger); },
    async (trigger) => { scopes.push(trigger); },
    () => {},
    () => {},
  );
  const handler = (event: string) => bindings.find((binding) => binding.event === event)!.handler as (payload: unknown) => void;
  return { asked, scopes, handler };
}

function withUnreadCounts(run: (unreadLoads: () => number) => void) {
  const original = useMessageStore.getState().loadUnreadCounts;
  let loads = 0;
  useMessageStore.setState({ loadUnreadCounts: async () => { loads += 1; } } as never);
  try {
    run(() => loads);
  } finally {
    useMessageStore.setState({ loadUnreadCounts: original } as never);
  }
}

test("every sync:resume payload says the web handles a bounded catch-up (catchUp: refresh)", () => {
  resetLiveHeldIds();
  assert.deepEqual(syncResumePayload({ lastSeq: 7, syncHorizon: null }, "load"), { lastSeq: 7, cause: "load", catchUp: "refresh" });
  assert.deepEqual(syncResumePayload({ lastSeq: 7, syncHorizon: "1200" }, "reconnect"), { lastSeq: 7, sinceHorizon: "1200", cause: "reconnect", catchUp: "refresh" });
  assert.equal(syncResumePayload({ lastSeq: 0, syncHorizon: "1200" }, "load"), null, "nothing to resume from: no payload");
});

test("a bounded answer (no messages, hasMore and horizonReset) re-reads unread counts, the visible scopes and Activity, and moves the cursor", () => {
  useMessageStore.setState({ lastSeq: 40, syncHorizon: "1200" });
  withUnreadCounts((unreadLoads) => {
    const { asked, scopes, handler } = bridge();
    handler("sync:resume:response")({ messages: [], currentSeq: 900_000, hasMore: true, horizon: "1300", horizonReset: true });
    assert.equal(unreadLoads(), 1, "loadUnreadCounts");
    assert.deepEqual(scopes, ["sync_resume"], "syncVisibleScopes(\"sync_resume\")");
    assert.deepEqual(asked, ["resume_has_more"], "the Activity list is re-read although no message came");
    assert.equal(useMessageStore.getState().lastSeq, 900_000);
    assert.equal(useMessageStore.getState().syncHorizon, "1300");
  });
});

test("horizonReset alone (the late arm overflowed) re-reads counts and scopes as before; only hasMore asks for Activity", () => {
  useMessageStore.setState({ lastSeq: 40, syncHorizon: "1200" });
  withUnreadCounts((unreadLoads) => {
    const { asked, scopes, handler } = bridge();
    handler("sync:resume:response")({ messages: [], currentSeq: 40, hasMore: false, horizon: "1300", horizonReset: true });
    assert.equal(unreadLoads(), 1);
    assert.deepEqual(scopes, ["sync_resume"]);
    assert.deepEqual(asked, []);

    handler("sync:resume:response")({ messages: [], currentSeq: 40, hasMore: true, horizon: "1300", horizonReset: false });
    assert.equal(unreadLoads(), 2);
    assert.deepEqual(scopes, ["sync_resume", "sync_resume"]);
    assert.deepEqual(asked, ["resume_has_more"]);
  });
});

test("an ordinary answer (no hasMore, no reset) re-reads nothing", () => {
  useMessageStore.setState({ lastSeq: 40, syncHorizon: "1200" });
  withUnreadCounts((unreadLoads) => {
    const { asked, scopes, handler } = bridge();
    handler("sync:resume:response")({ messages: [], currentSeq: 40, hasMore: false, horizon: "1300", horizonReset: false });
    assert.equal(unreadLoads(), 0);
    assert.deepEqual(scopes, []);
    assert.deepEqual(asked, []);
  });
});
