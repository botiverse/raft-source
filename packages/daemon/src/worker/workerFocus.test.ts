// Worker v1: a Worker's object in its parent's Focus while delegated
// (workerFocus.ts): focused at the start as the parent, unfocused at the end
// only when the daemon focused it, a crash's leftovers let go at the next
// session, and nothing visible when Focus is off or a call fails.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkerFocus, WORKER_FOCUS_PATH, WORKER_UNFOCUS_PATH } from "./workerFocus";
import { WorkerFocusStore } from "./workerFocusStore";

type Call = { agentId: string; pathname: string; target: string };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function setup(answer: (call: Call) => Response | null | Promise<Response | null> = (call) => json(200, call.pathname === WORKER_FOCUS_PATH ? { ok: true, alreadyFocused: false, evicted: [] } : { ok: true, wasFocused: true })) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-focus-"));
  const held = new Set<string>();
  const calls: Call[] = [];
  const events: Array<Record<string, unknown>> = [];
  let focusOn: boolean | undefined = true;
  let reply = answer;
  const focus = new WorkerFocus({
    dataDir,
    holds: (_agentId, worker) => held.has(worker),
    focusOn: () => focusOn,
    post: async (agentId, pathname, body) => {
      const call = { agentId, pathname, target: (body as { target: string }).target };
      calls.push(call);
      return reply(call);
    },
    recordEvent: (name, attrs) => { if (name === "daemon.worker.focus") events.push(attrs); },
  });
  return {
    dataDir,
    store: focus.store,
    held,
    calls,
    events,
    focus,
    setFocusOn: (value: boolean | undefined) => { focusOn = value; },
    reply: (next: typeof answer) => { reply = next; },
    outcomes: () => events.map((event) => `${event.action}:${event.outcome}`),
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

test("focused at the start as the parent; unfocused when its delegation ends; kept on disk meanwhile", async () => {
  const t = setup();
  try {
    t.held.add("w1");
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    assert.deepEqual(t.calls, [{ agentId: "agent-1", pathname: WORKER_FOCUS_PATH, target: "#eng:#7" }]);
    assert.deepEqual(new WorkerFocusStore(t.dataDir).focusHeldOf("agent-1"), [{ worker: "w1", target: "#eng:#7" }], "on disk");
    // A flush while it still holds it lets nothing go.
    await t.focus.flush("agent-1");
    assert.equal(t.calls.length, 1);
    t.held.delete("w1");
    await t.focus.ended("agent-1");
    assert.deepEqual(t.calls.at(-1), { agentId: "agent-1", pathname: WORKER_UNFOCUS_PATH, target: "#eng:#7" });
    assert.deepEqual(t.store.focusHeldOf("agent-1"), []);
    assert.deepEqual(t.outcomes(), ["focus:focused", "unfocus:unfocused"]);
    assert.equal(t.events[0]!.evicted_count, 0);
  } finally {
    t.cleanup();
  }
});

test("an object the parent already had in focus stays focused when the Worker ends", async () => {
  const t = setup(() => json(200, { ok: true, alreadyFocused: true, evicted: [] }));
  try {
    t.held.add("w1");
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    t.held.delete("w1");
    await t.focus.ended("agent-1");
    assert.deepEqual(t.calls.map((call) => call.pathname), [WORKER_FOCUS_PATH], "no unfocus");
    assert.deepEqual(t.outcomes(), ["focus:already_focused"]);
  } finally {
    t.cleanup();
  }
});

test("Focus off or unknown (the feature, or the Server's AGENT_FOCUS_DISABLED), a refusal, a failure: nothing kept, nothing thrown, telemetry only", async () => {
  const t = setup();
  try {
    t.held.add("w1");
    t.setFocusOn(false);
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    assert.equal(t.calls.length, 0, "the feature off: no call");
    t.setFocusOn(undefined);
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    assert.equal(t.calls.length, 0, "the feature unknown (an older Server, a launch without it): no call");
    t.setFocusOn(true);
    t.reply(() => json(404, { code: "AGENT_FOCUS_DISABLED", error: "Focus is not switched on for this server yet" }));
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    t.reply(() => json(400, { code: "AGENT_FOCUS_CHANNEL_UNAVAILABLE", error: "x" }));
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    t.reply(() => { throw new TypeError("fetch failed"); });
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    t.reply(() => null);
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    assert.deepEqual(t.store.focusHeldOf("agent-1"), []);
    assert.deepEqual(t.outcomes(), ["focus:focus_off", "focus:focus_off", "focus:focus_off", "focus:refused", "focus:failed", "focus:no_credential"]);
    t.held.delete("w1");
    await t.focus.ended("agent-1");
    assert.equal(t.calls.filter((call) => call.pathname === WORKER_UNFOCUS_PATH).length, 0, "nothing to let go");
  } finally {
    t.cleanup();
  }
});

test("a crash's leftover is unfocused at the parent's next session; until it has a credential it is kept", async () => {
  const t = setup();
  try {
    t.store.holdFocus("agent-1", { worker: "w1", target: "#eng:#7" });
    // The daemon restarts: no Worker holds anything. The parent is not running yet.
    let credential = false;
    const calls: string[] = [];
    const focus = new WorkerFocus({
      dataDir: t.dataDir,
      holds: () => false,
      focusOn: () => undefined,
      post: async (_agentId, pathname, body) => {
        calls.push(`${pathname} ${(body as { target: string }).target}`);
        return credential ? json(200, { ok: true, wasFocused: true }) : null;
      },
    });
    await focus.flush("agent-1");
    assert.deepEqual(focus.store.focusHeldOf("agent-1"), [{ worker: "w1", target: "#eng:#7" }], "kept");
    credential = true;
    await focus.flush("agent-1");
    assert.deepEqual(focus.store.focusHeldOf("agent-1"), []);
    assert.deepEqual(calls, [`${WORKER_UNFOCUS_PATH} #eng:#7`, `${WORKER_UNFOCUS_PATH} #eng:#7`]);
  } finally {
    t.cleanup();
  }
});

test("an end while the focus call is out lets it go at once; one parent's calls run in order", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const t = setup(async (call) => {
    if (call.pathname === WORKER_FOCUS_PATH && call.target === "#eng:#7" && !t.calls.some((each) => each.pathname === WORKER_UNFOCUS_PATH)) await gate;
    return json(200, call.pathname === WORKER_FOCUS_PATH ? { ok: true, alreadyFocused: false, evicted: [] } : { ok: true, wasFocused: true });
  });
  try {
    t.held.add("w1");
    const started = t.focus.delegated("agent-1", "w1", "#eng:#7");
    // It ends (stopped at once), and w2 takes the same object, before the first focus answered.
    t.held.delete("w1");
    const ended = t.focus.ended("agent-1");
    t.held.add("w2");
    const next = t.focus.delegated("agent-1", "w2", "#eng:#7");
    release();
    await Promise.all([started, ended, next]);
    assert.deepEqual(t.calls.map((call) => `${call.pathname.endsWith("unfocus") ? "unfocus" : "focus"} ${call.target}`), ["focus #eng:#7", "unfocus #eng:#7", "focus #eng:#7"]);
    assert.deepEqual(t.store.focusHeldOf("agent-1"), [{ worker: "w2", target: "#eng:#7" }], "w2's focus is the one left");
  } finally {
    t.cleanup();
  }
});

const focusEntry = (target: string, source: "manual" | "auto" = "manual") => ({ target, kind: "thread", source, focusedAt: "2026-11-22T10:00:00.000Z", lastActiveAt: "2026-11-22T10:00:00.000Z" });

test("a parent's own entry the Worker's focus pushed out comes back at its end: only while not focused and with room; an auto one never", async () => {
  let unfocusAnswer: Record<string, unknown> = { ok: true, wasFocused: true, entries: [focusEntry("#a:11111111")], limit: 3 };
  const t = setup((call) => {
    if (call.pathname === WORKER_UNFOCUS_PATH) return json(200, unfocusAnswer);
    if (call.target === "#eng:#7") return json(200, { ok: true, alreadyFocused: false, evicted: [focusEntry("#mine:22222222"), focusEntry("#auto:33333333", "auto")], entries: [] });
    return json(200, { ok: true, alreadyFocused: false, evicted: [], entries: [focusEntry("#a:11111111"), focusEntry(call.target)] });
  });
  try {
    t.held.add("w1");
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    assert.deepEqual(t.store.focusHeldOf("agent-1"), [{ worker: "w1", target: "#eng:#7", restore: ["#mine:22222222"] }], "only the parent's own");
    t.held.delete("w1");
    await t.focus.ended("agent-1");
    assert.deepEqual(t.calls.map((call) => `${call.pathname.endsWith("unfocus") ? "unfocus" : "focus"} ${call.target}`), ["focus #eng:#7", "unfocus #eng:#7", "focus #mine:22222222"]);
    assert.deepEqual(t.outcomes(), ["focus:focused", "unfocus:unfocused", "restore:restored"]);
    assert.equal(t.events[0]!.restore_count, 1);

    // No room left (the parent focused others meanwhile): skipped, nothing pushed out.
    unfocusAnswer = { ok: true, wasFocused: true, entries: [focusEntry("#a:1"), focusEntry("#b:2"), focusEntry("#c:3")], limit: 3 };
    t.held.add("w2");
    await t.focus.delegated("agent-1", "w2", "#eng:#7");
    t.held.delete("w2");
    await t.focus.ended("agent-1");
    assert.equal(t.calls.filter((call) => call.target === "#mine:22222222").length, 1, "not focused again");
    assert.equal(t.outcomes().at(-1), "restore:skipped_full");

    // Already focused again (the parent did it): left as it is.
    unfocusAnswer = { ok: true, wasFocused: true, entries: [focusEntry("#MINE:22222222")], limit: 3 };
    t.held.add("w3");
    await t.focus.delegated("agent-1", "w3", "#eng:#7");
    t.held.delete("w3");
    await t.focus.ended("agent-1");
    assert.equal(t.calls.filter((call) => call.target === "#mine:22222222").length, 1);
    assert.equal(t.outcomes().at(-1), "restore:already_focused");
  } finally {
    t.cleanup();
  }
});

test("the parent's own focus or unfocus of the object, or of an entry waiting to come back, ends the daemon's claim on it", async () => {
  const t = setup((call) => json(200, call.pathname === WORKER_FOCUS_PATH && call.target === "#eng:#7"
    ? { ok: true, alreadyFocused: false, evicted: [focusEntry("#mine:22222222")] }
    : { ok: true, wasFocused: true, entries: [], limit: 3 }));
  try {
    t.held.add("w1");
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    // The parent unfocuses the pushed-out one itself (as given and as named): it is not restored.
    await t.focus.parentTouched("agent-1", ["#Mine:22222222"]);
    assert.deepEqual(t.store.focusHeldOf("agent-1"), [{ worker: "w1", target: "#eng:#7", restore: [] }]);
    // The parent focuses the object itself: the end leaves it focused.
    await t.focus.parentTouched("agent-1", ["#ENG:#7"]);
    assert.deepEqual(t.store.focusHeldOf("agent-1"), []);
    t.held.delete("w1");
    await t.focus.ended("agent-1");
    assert.deepEqual(t.calls.map((call) => call.pathname), [WORKER_FOCUS_PATH], "no unfocus, no restore");
    assert.deepEqual(t.outcomes(), ["focus:focused", "forget:parent_changed_restore", "forget:parent_changed_object"]);
  } finally {
    t.cleanup();
  }
});

test("#22: a Worker handed two conversations keeps both claims, and its end unfocuses both", async () => {
  const t = setup();
  try {
    t.held.add("w1");
    await t.focus.delegated("agent-1", "w1", "#eng:#7");
    await t.focus.delegated("agent-1", "w1", "#eng:abcd1234");
    assert.deepEqual(t.store.focusHeldOf("agent-1").map((each) => each.target), ["#eng:#7", "#eng:abcd1234"]);
    t.held.delete("w1");
    await t.focus.ended("agent-1");
    assert.deepEqual(t.calls.filter((call) => call.pathname === WORKER_UNFOCUS_PATH).map((call) => call.target), ["#eng:#7", "#eng:abcd1234"]);
    assert.deepEqual(t.store.focusHeldOf("agent-1"), []);
  } finally {
    t.cleanup();
  }
});
