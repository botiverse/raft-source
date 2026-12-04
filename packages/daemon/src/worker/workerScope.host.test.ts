// Worker v1, through a WorkerHost and the real proxy (moved from workerHost.test.ts):
// what a Worker and its parent may do (workerScope.ts).
import assert from "node:assert/strict";
import { setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { fixture, inTask, parseName, proxyCall, routedTo, SOURCE, task7 } from "../testing/workerHost.fixture";

// ── Phase 1c, through the real proxy ──

test("through the proxy: a Worker's step outside its object is refused word for word and reaches nothing; inside it goes on", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    const token = f.workerLaunches[0]!.token;
    const before = f.server.requests.length;
    const out = await proxyCall(f, token, "POST", "/internal/agent-api/v2/send", { target: "#announcements", content: "the plan" });
    assert.equal(out.status, 403);
    assert.deepEqual(out.json, {
      error: "You can only post in #general:#7 while it is delegated to you. #announcements is outside it.\n"
        + "Next: ask @oar-agent: raft worker report --kind needs_parent, saying what you would post in #announcements and why (text on stdin).",
      code: "worker_scope_refused",
    });
    const proc = await proxyCall(f, token, "GET", "/internal/agent-api/proc");
    assert.equal(proc.json.error, "raft proc is not available to a Worker: a background job would outlive you.\n"
      + "Next: to run it in the background, ask @oar-agent: raft worker report --kind needs_parent. To run it and wait, run it in your own shell instead.");
    // Its check with nothing queued is answered here, empty: never its parent's stream.
    const events = await proxyCall(f, token, "GET", "/internal/agent-api/events");
    assert.deepEqual([events.status, events.json.events], [200, []]);
    assert.equal(f.server.requests.length, before, "nothing reached the Server");
    // Inside: its task's conversation and its source thread.
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/tasks/reply", { channel: "#general", task_number: 7, content: "on it" })).status, 200);
    assert.equal((await proxyCall(f, token, "GET", `/internal/agent-api/history?channel=${encodeURIComponent(`#general:${SOURCE.slice(0, 8)}`)}`)).status, 200);
    assert.equal(f.server.requests.length, before + 2);
  } finally {
    await f.cleanup();
  }
});

test("through the proxy: the Worker's own done is answered with how to end, and the object stays with it", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    f.server.respond.set("/internal/agent-api/tasks/update-status", { ok: true, status: "done", taskRef: "#general:#7" });
    const done = await proxyCall(f, f.workerLaunches[0]!.token, "POST", "/internal/agent-api/tasks/update-status", { channel: "#general", task_number: 7, status: "done" });
    assert.equal(done.status, 200);
    assert.equal(done.json.workerNotice, "Marked #general:#7 done. Now run raft worker end --done; until then, #general:#7 stays with you.");
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("t-after"))), "w1", "still its");
    assert.deepEqual(f.ended, []);
  } finally {
    await f.cleanup();
  }
});

test("through the proxy: the parent's write into its Worker's object is refused; its inbox shows the object as 'with w1', not unread", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    // The thread the task was asked in stays the parent's: what it reads there carries the line naming the Worker,
    f.server.respond.set("/internal/agent-api/history", { messages: [{ message_id: "s-5", content: "Any news?", sender_name: "bob", sender_type: "human" }] });
    const sourceRead = await proxyCall(f, f.parentLaunch.token, "GET", `/internal/agent-api/history?channel=${encodeURIComponent(`#general:${SOURCE.slice(0, 8)}`)}`);
    const shown = (sourceRead.json.messages as Array<{ worker_source?: { worker: string; task: string } }>)[0]!;
    assert.deepEqual([shown.worker_source?.worker, shown.worker_source?.task], ["w1", "#general:#7"]);
    f.server.respond.delete("/internal/agent-api/history");
    // and it writes there.
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: `#general:${SOURCE.slice(0, 8)}`, content: "on it" })).status, 200);
    const before = f.server.requests.length;
    const write = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "#general:#7", content: "me too" });
    assert.deepEqual(write.json, {
      error: "#general:#7 is with w1. Your messages there would cross its messages.\n"
        + "Next: have w1 say it: raft worker send \"#general:#7\"; see what it is doing: raft worker list \"#general:#7\"; take it back to do it yourself: raft worker stop \"#general:#7\"",
      code: "worker_scope_refused",
    });
    const toWorker = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "worker:w1", content: "hi" });
    assert.equal(toWorker.json.error, "worker:w1 is a Worker's reports, not a conversation. To tell w1 something: raft worker send w1");
    assert.equal(f.server.requests.length, before, "nothing reached the Server");
    // Its reads go on.
    assert.equal((await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/tasks/read?channel=%23general&task_number=7")).status, 200);
    // `raft inbox check`: the Server's page, the delegated row marked.
    f.server.respond.set("/internal/agent-api/inbox/conversations", {
      view: "unread",
      items: [{ target: "#general:#7", kind: "thread", conversationKind: "task", unread: 3, mentions: 0, lastReadSeq: 1, activitySeq: 4, latestSenderName: "bob", latestAt: null }],
      hasMore: false,
      nextBeforeSeq: null,
      totals: { conversations: 1, dms: 0, mentions: 0 },
    });
    const inbox = await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/inbox/conversations?items=true");
    const items = inbox.json.items as Array<Record<string, unknown>>;
    assert.deepEqual([items[0]!.unread, items[0]!.delegated], [0, { worker: "w1", object: "#general:#7", newCount: 3 }]);
    assert.deepEqual(inbox.json.totals, { conversations: 0, dms: 0, mentions: 0 });
    // Once the Worker ends, the parent writes there again.
    await f.workers.stopWorker("agent-1", parseName("w1"));
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "#general:#7", content: "back" })).status, 200);
  } finally {
    await f.cleanup();
  }
});

test("through the proxy: a Worker's token used after it ended is told it has ended, naming its object and parent", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    const token = f.workerLaunches[0]!.token;
    await f.workers.stopWorker("agent-1", parseName("w1"));
    for (const [method, path] of [["GET", "/internal/agent-api/knowledge?topic=index"], ["POST", "/internal/agent-api/v2/send"]] as const) {
      const late = await proxyCall(f, token, method, path, method === "POST" ? { target: "#general:#7", content: "x" } : undefined);
      assert.deepEqual([late.status, late.json], [403, { error: "You have ended: #general:#7 is @oar-agent's again. End your turn now.", code: "worker_scope_refused" }], path);
    }
    // A daemon that no longer knows the Worker (a restart): the short form.
    setAgentProxyWorkerScope({ scopeFor: (owner, agentId) => f.workers.scopeFor(owner, agentId) });
    assert.equal((await proxyCall(f, token, "GET", "/internal/agent-api/knowledge")).json.error, "You have ended. End your turn now.");
  } finally {
    await f.cleanup();
  }
});

// ── Archer / Tenny review (S1, S2, N3, N4) ──

test("through the proxy: a task Worker downloads the screenshots its source thread shows, and opens an artifact linked there; nothing it was not shown", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    const token = f.workerLaunches[0]!.token;
    const shot = "5c4ee000-0000-4000-8000-000000000001";
    const handed = "5c4ee000-0000-4000-8000-000000000002";
    const artifact = "pt_0b7c6d5e-1111-4222-8333-444455556666";
    const before = f.server.requests.length;
    // Not shown yet: refused here, nothing reaches the Server.
    const early = await proxyCall(f, token, "GET", `/internal/agent-api/attachments/${shot}`);
    assert.deepEqual([early.status, early.json.code], [403, "worker_scope_refused"]);
    assert.equal(f.server.requests.length, before);
    // Its read of the source thread shows the screenshot and a link to the artifact.
    f.server.respond.set("/internal/agent-api/history", {
      messages: [{ message_id: "s-1", content: `screens: https://app.raft.build/artifacts/${artifact}`, attachments: [{ id: shot, filename: "screen.png" }] }],
      has_more: false,
    });
    assert.equal((await proxyCall(f, token, "GET", `/internal/agent-api/history?channel=${encodeURIComponent(`#general:${SOURCE.slice(0, 8)}`)}`)).status, 200);
    assert.equal((await proxyCall(f, token, "GET", `/internal/agent-api/attachments/${shot}`)).status, 200);
    assert.equal((await proxyCall(f, token, "GET", `/internal/agent-api/artifacts/${artifact}`)).status, 200);
    // A message of its task conversation it was handed shows its attachment too.
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), attachments: [{ id: handed, filename: "log.txt" }] } as never);
    assert.equal((await proxyCall(f, token, "GET", `/internal/agent-api/attachments/${handed}/url`)).status, 200);
    // Anything else stays refused.
    const other = await proxyCall(f, token, "GET", "/internal/agent-api/attachments/5c4ee000-0000-4000-8000-00000000ffff");
    assert.equal(other.status, 403);
    assert.equal(f.server.requests.length, before + 4);
  } finally {
    await f.cleanup();
  }
});
