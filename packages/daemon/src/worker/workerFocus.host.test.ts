// Worker v1, through a WorkerHost (moved from workerHost.test.ts): a Worker's
// object in its parent's Focus (workerFocus.ts).
import assert from "node:assert/strict";
import { fetchAgentApiAsAgent, setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { until } from "../testing/oarAgentHostHarness";
import { WorkerHost } from "./workerHost";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";
import { WorkerFocus } from "./workerFocus";
import { fixture, inTask, parseName, proxyCall, routedTo, task7, worker } from "../testing/workerHost.fixture";

// ── Phase 2a: hand-back, end items, the travelling note ──

test("Focus: the object is focused as the parent when its Worker starts and unfocused when it ends; inbox check and raft focus mark it 'with w1' with its progress line; its messages, focused or not, reach only the Worker", async () => {
  const f = await fixture({ parentConfig: { agentFocus: true } });
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  let focus: WorkerFocus | null = null;
  const workers = new WorkerHost({
    ...f.deps,
    onDelegated: (agentId, worker, object) => { void focus?.delegated(agentId, worker, object); },
    onDelegationEnded: (agentId) => { void focus?.ended(agentId); },
  });
  focus = new WorkerFocus({
    dataDir: f.deps.dataDir,
    holds: (agentId, worker) => workers.holdsObject(agentId, worker),
    focusOn: (agentId) => f.h.host.workerParent(agentId)?.serverFeatures.agentFocus,
    post: (agentId, pathname, body) => fetchAgentApiAsAgent(agentId, pathname, { method: "POST", body }),
    recordEvent: (name, attrs) => { events.push({ name, attrs }); },
  });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers, () => focus ?? null));
  const entry = (target: string) => ({ target, kind: "task", source: "manual", focusedAt: "2026-11-22T10:00:00.000Z", lastActiveAt: "2026-11-22T10:00:00.000Z" });
  f.server.respond.set("/internal/agent-api/focus", { ok: true, focused: entry("#general:#7"), alreadyFocused: false, evicted: [], entries: [entry("#general:#7")], limit: 3 });
  f.server.respond.set("/internal/agent-api/unfocus", { ok: true, target: "#general:#7", wasFocused: true, entries: [], limit: 3 });
  const posts = (pathname: string) => f.server.requests.filter((request) => request.method === "POST" && request.path === pathname);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => posts("/internal/agent-api/focus").length === 1, "the object focused as the parent");
    assert.deepEqual(JSON.parse(posts("/internal/agent-api/focus")[0]!.body), { target: "#general:#7" });
    await until(() => focus!.store.focusHeldOf("agent-1").length === 1, "kept as the daemon's");
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/report", { kind: "progress", text: "Asked @bob about Sunday." })).status, 200);
    // `raft focus`: the entry names its Worker and the progress line.
    const listed = await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/focus");
    const delegated = (listed.json.entries as Array<{ delegated?: { worker: string; object: string; progress?: { text: string; ageMs: number } } }>)[0]!.delegated!;
    assert.deepEqual([delegated.worker, delegated.object, delegated.progress?.text, typeof delegated.progress?.ageMs], ["w1", "#general:#7", "Asked @bob about Sunday.", "number"]);
    // `raft inbox check`: the same on its row.
    f.server.respond.set("/internal/agent-api/inbox/conversations", {
      view: "unread",
      items: [{ target: "#general:#7", kind: "thread", conversationKind: "task", unread: 2, mentions: 0, lastReadSeq: 1, activitySeq: 4, latestSenderName: "bob", latestAt: null }],
      hasMore: false,
      nextBeforeSeq: null,
      totals: { conversations: 1, dms: 0, mentions: 0 },
    });
    const inbox = await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/inbox/conversations?items=true");
    assert.equal((inbox.json.items as Array<{ delegated: { progress: { text: string } } }>)[0]!.delegated.progress.text, "Asked @bob about Sunday.");
    // A message of the object the Server tagged focused goes to the Worker, never to the parent.
    const inputsBefore = f.h.inputs.length;
    assert.equal(routedTo(workers.deliverDelegated("agent-1", { ...inTask("focused-1"), focused: true, content: "FOCUSED-FULL-TEXT" })), "w1");
    assert.equal(workers.isDelegated("agent-1", { ...inTask("focused-2"), focused: true }), true, "left out of a start's input too");
    assert.ok(!f.h.inputs.slice(inputsBefore).some((input) => input.includes("FOCUSED-FULL-TEXT")));
    // Its end: unfocused, as the parent, since the daemon focused it.
    await workers.stopWorker("agent-1", parseName("w1"));
    await until(() => posts("/internal/agent-api/unfocus").length === 1, "unfocused at its end");
    assert.deepEqual(JSON.parse(posts("/internal/agent-api/unfocus")[0]!.body), { target: "#general:#7" });
    await until(() => focus!.store.focusHeldOf("agent-1").length === 0, "nothing left to let go");
    assert.deepEqual(events.filter((event) => event.name === "daemon.worker.focus").map((event) => [event.attrs.action, event.attrs.outcome]), [["focus", "focused"], ["unfocus", "unfocused"]]);
    // w2 takes it; the parent focuses it itself meanwhile (through its proxy): w2's end leaves it focused.
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => focus!.store.focusHeldOf("agent-1").length === 1, "w2's focus");
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/focus", { target: "#general:#7" })).status, 200);
    await until(() => focus!.store.focusHeldOf("agent-1").length === 0, "the daemon's claim forgotten");
    await workers.stopWorker("agent-1", parseName("w2"));
    await until(() => !workers.holdsObject("agent-1", "w2"), "w2's end");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(posts("/internal/agent-api/unfocus").length, 1, "the parent's choice stays");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});
