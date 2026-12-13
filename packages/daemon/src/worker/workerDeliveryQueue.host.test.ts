// Worker v1, through a WorkerHost (moved from workerHost.test.ts): a Worker's deliveries
// (workerDeliveryQueue.ts): steering into a running turn, a person's message
// waiting for an answer and handed back, stop words and `--interrupt`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { formatConcreteMessagesRuntimeInput } from "../agentRuntimeInput";
import { getDriver } from "../drivers/index";
import path from "node:path";
import { setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { until } from "../testing/oarAgentHostHarness";
import type { Session } from "@botiverse/oar";
import { WorkerHost, type WorkerHostDeps } from "./workerHost";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";
import { fixture, type Fixture, human, inTask, inThread, parseName, proxyCall, queuedIds, routedTo, tableOf, task7, worker } from "../testing/workerHost.fixture";

const named1b = (events: Array<{ name: string; attrs: Record<string, unknown> }>, name: string) => events.filter((event) => event.name === name);

// ── 1b review ──

test("a turn open past the limit with deliveries waiting is traced and offered them once", async () => {
  const f = await fixture();
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const workers = new WorkerHost({ ...f.deps, turnOpenRetryMs: 50, recordEvent: (name, attrs) => { events.push({ name, attrs }); } });
  try {
    // Its first turn stays open; a delivery waits behind it.
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inTask("t-1"))), "w1");
    await until(() => named1b(events, "daemon.worker.turn_open_long").length === 1, "the long-turn trace");
    assert.equal(named1b(events, "daemon.worker.turn_open_long")[0]!.attrs.queued, 1);
    // Offered once into the open turn: handed (a steer) or refused, never silently left.
    await until(() => named1b(events, "daemon.worker.input_handed").length + named1b(events, "daemon.worker.input_rejected").length > 0, "the forced offer");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(named1b(events, "daemon.worker.turn_open_long").length, 1, "once per open turn");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("an input refused while no turn is open is offered again without waiting for another delivery", async () => {
  const f = await fixture();
  let refuseNext = false;
  const workers = new WorkerHost({
    ...f.deps,
    rejectedRetryMs: 30,
    openSession: async (launch) => {
      const session = await f.deps.openSession!(launch);
      const prompt = session.prompt.bind(session);
      return Object.assign(Object.create(session) as Session, {
        prompt: async (input: string, options?: Parameters<Session["prompt"]>[1]) => {
          if (refuseNext) {
            refuseNext = false;
            return { kind: "rejected", seq: 0, requestId: "r", code: "busy", reason: "test" } as Awaited<ReturnType<Session["prompt"]>>;
          }
          return prompt(input, options);
        },
      });
    },
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "the brief's turn");
    await new Promise((resolve) => setTimeout(resolve, 30));
    refuseNext = true;
    workers.deliverDelegated("agent-1", inTask("t-1"));
    await until(() => f.workerInputs.some((input) => input.includes("t-1")), "the retried input");
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

/** A WorkerHost over the fixture with a short answer wait, its events, and its hand-back wakes. */
function answerHost(f: Fixture, extra: Partial<WorkerHostDeps> = {}) {
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const workers = new WorkerHost({ ...f.deps, humanAnswerWaitMs: 150, recordEvent: (name, attrs) => { events.push({ name, attrs }); }, ...extra });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  return { workers, events };
}

// ── Item 2b: a person's message while a Worker's turn runs ──

test("a person's message in a running turn is put into it; unanswered after the wait it goes back to the parent, with one reply allowed there, and the Worker is told", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news on this?"), seq: 501 });
    await until(() => events.some((event) => event.name === "daemon.worker.input_steered"), "put into its turn");
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back after the wait");
    const handed = events.find((event) => event.name === "daemon.worker.handed_to_parent")!.attrs;
    assert.deepEqual([handed.messageId, handed.steered, handed.count], ["p-1", true, 1]);
    const back = workers.parentInbox.pendingHandBack("agent-1");
    assert.deepEqual(back.map((entry) => entry.message.message_id), ["p-1"]);
    const note = back[0]!.message.worker_handed!;
    assert.deepEqual([note.worker, note.object, note.steered], ["w1", "#general:#7", true]);
    // The parent's delivery: the line under the message.
    const rendered = formatConcreteMessagesRuntimeInput([back[0]!.message], getDriver("grok"));
    assert.match(rendered, /\n {2}\(w1 got this in its current turn \d+m ago and has not answered[^\n]*, so it came back to you\. Answer it here yourself \(one reply\): w1 is told not to answer it, so no one else will; its own result still comes later\. See w1: raft worker list "#general:#7"; stop it: raft worker stop "#general:#7"\)/);
    // One reply into the object is the parent's; a second is refused as before.
    const first = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "#general:#7", content: "Checking now." });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const second = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "#general:#7", content: "Again." });
    assert.equal(second.json.code, "worker_scope_refused");
    // The Worker is told, put into its turn.
    f.release();
    await until(() => f.workerSteered.some((input) => /msg=p-1 from @bob: Handed back to @oar-agent at \d\d:\d\dZ because it went 1 minute without a reply; @oar-agent answers it\. Don't reply to it here unless @oar-agent hands it to you again\./.test(input)), "the Worker told");
    // Not the Worker's any more: its end does not hand it back again.
    await workers.stopWorker("agent-1", parseName("w1"));
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["p-1"], "once");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a person's message the Worker answers in time stays the Worker's; an agent's message waits for the turn's end and is never handed back", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...inTask("a-1"), seq: 500 });
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    await until(() => events.some((event) => event.name === "daemon.worker.input_steered"), "put into its turn");
    // It answers there.
    assert.equal((await proxyCall(f, f.workerLaunches[0]!.token, "POST", "/internal/agent-api/send", { target: "#general:#7", content: "Almost done." })).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(!events.some((event) => event.name === "daemon.worker.handed_to_parent"));
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1"), []);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("without steering a person's message waits in the queue; unanswered after the wait it goes back with the 'had this queued' line", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f, {
    openSession: async (launch) => {
      const session = await f.deps.openSession!(launch);
      // A runtime that cannot steer: OAR's Session has no `steer` then.
      return new Proxy(session, { get: (target, key) => (key === "steer" ? undefined : Reflect.get(target, key, target)) });
    },
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back after the wait");
    assert.ok(!events.some((event) => event.name === "daemon.worker.input_steered"));
    const back = workers.parentInbox.pendingHandBack("agent-1");
    assert.equal(back[0]!.message.worker_handed!.steered, false);
    assert.match(formatConcreteMessagesRuntimeInput([back[0]!.message], getDriver("grok")), /\(w1 has not seen this yet: it waits for w1's current turn to end \(\d+m so far; that turn has run \d+m[^\n]*\), so it came back to you\./);
    // Never handed to the Worker as a delivery after all.
    f.release();
    await until(() => f.workerInputs.length === 2, "the next turn: the note only");
    assert.ok(!f.workerInputs[1]!.includes("Any news?"));
    assert.ok(f.workerInputs[1]!.includes("Handed back to @oar-agent"));
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

/** The fixture's sessions with `steer` replaced (a runtime that refuses, throws or hangs on it). */
function withSteer(f: Fixture, steer: (real: NonNullable<Session["steer"]>, input: string) => ReturnType<NonNullable<Session["steer"]>>): Partial<WorkerHostDeps> {
  return {
    openSession: async (launch) => {
      const session = await f.deps.openSession!(launch);
      const real = session.steer!.bind(session);
      return new Proxy(session, { get: (target, key) => (key === "steer" ? (input: string) => steer(real, input) : Reflect.get(target, key, target)) });
    },
  };
}

test("a stop word's aborted turn is never steered into: the stop reaches the Worker's next turn", async () => {
  const f = await fixture();
  // A runtime slow to end an aborted turn: OAR still reads it running while the stop is drained.
  const { workers, events } = answerHost(f, {
    openSession: async (launch) => {
      const session = await f.deps.openSession!(launch);
      const abort = session.abort.bind(session);
      return new Proxy(session, { get: (target, key) => (key === "abort" ? () => new Promise((resolve) => setTimeout(() => resolve(abort()), 150)) : Reflect.get(target, key, target)) });
    },
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    workers.deliverDelegated("agent-1", { ...inTask("working"), content: "HOLD here", seq: 101 });
    await until(() => f.workerInputs.length === 2, "the turn with it");
    workers.deliverDelegated("agent-1", { ...human("stop-1", "stop!"), seq: 102 });
    await until(() => f.workerInputs.some((input) => input.includes("stop!")), "the stop in a turn of its own");
    f.release();
    await until(() => f.workerSteered.length > 0 || f.workerInputs.length > 2, "the turns' ends");
    assert.ok(!f.workerSteered.some((input) => input.includes("stop!")), "not into the aborted turn");
    assert.ok(!events.some((event) => event.name === "daemon.worker.handed_to_parent"), "a stop word is never handed back");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a refused steer keeps the message queued, and a turn that ended meanwhile drains it at once; the send says after_turn", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f, withSteer(f, async () => {
    // The turn ends while the steer is answered, then the runtime refuses it.
    f.release();
    await until(() => workers.listWorkers("agent-1")[0] !== undefined && f.workerInputs.length >= 1, "its turn");
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { kind: "rejected", seq: 0, requestId: "r", code: "unsupported", reason: "no" } as never;
  }));
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const landed = await workers.sendFromParent("agent-1", parseName("w1"), "Look at the vault.");
    assert.equal(landed, "after_turn");
    assert.ok(events.some((event) => event.name === "daemon.worker.steer_rejected"));
    await until(() => f.workerInputs.some((input) => input.includes("Look at the vault.")), "drained into a turn of its own");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("an end the moment a prompt's answer lands (an exit) comes after that input's ack and input_handed, never between the queue's step and the host's", async () => {
  const f = await fixture();
  const order: string[] = [];
  let workers!: WorkerHost;
  const end = () => { order.push("end"); void workers.stopWorker("agent-1", parseName("w1")); };
  ({ workers } = answerHost(f, {
    recordEvent: (name) => { if (name === "daemon.worker.input_handed") order.push("input_handed"); },
    openSession: async (launch) => {
      const session = await f.deps.openSession!(launch);
      const prompt = session.prompt.bind(session);
      return new Proxy(session, {
        get: (target, key) => (key === "prompt"
          ? (input: string, options?: Parameters<Session["prompt"]>[1]) => prompt(input, options).then((outcome) => {
            // Two hops: behind the queue's own continuation on this answer (its `land`), ahead of anything awaiting the queue.
            if (input.includes("END-NOW")) queueMicrotask(() => queueMicrotask(end));
            return outcome;
          })
          : Reflect.get(target, key, target)),
      });
    },
  }));
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1 && workers.listWorkers("agent-1")[0]?.doing !== "starting", "its brief's turn");
    workers.deliverDelegated("agent-1", { ...inTask("t-end"), content: "END-NOW", seq: 101 }, { mentionDelivery: {} as never, onMentionAck: () => { order.push("ack"); } });
    await until(() => order.includes("end"), "the end");
    await until(() => workers.listWorkers("agent-1").length === 0, "it ended");
    // As before the queue's split: the input is acked and traced as handed, then the end takes what its turn had.
    assert.deepEqual(order, ["ack", "input_handed", "end"]);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a person's message whose steer hangs is still handed back after the wait, and not put into the turn when the steer lands; the Worker's end counts one still mid-steer", async () => {
  const f = await fixture();
  let landSteer!: () => void;
  const steered = new Promise<void>((resolve) => { landSteer = resolve; });
  const { workers, events } = answerHost(f, withSteer(f, async (real, input) => {
    await steered;
    return real(input);
  }));
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back though mid-steer");
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["p-1"]);
    landSteer();
    await until(() => events.some((event) => event.name === "daemon.worker.input_steered"), "the steer landed");
    // The runtime got it after all (the steer landed), with the note not to answer it; it is not the Worker's to hand back again.
    f.release();
    await until(() => [...f.workerSteered, ...f.workerInputs].some((input) => input.includes("Handed back to @oar-agent")), "the Worker told");
    await workers.stopWorker("agent-1", parseName("w1"));
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["p-1"], "once");
  } finally {
    landSteer();
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
  // A Worker that ends while a steer is under way hands that message back.
  const g = await fixture();
  let landLater!: () => void;
  const later = new Promise<void>((resolve) => { landLater = resolve; });
  const second = answerHost(g, { humanAnswerWaitMs: 60_000, ...withSteer(g, async (real, input) => { await later; return real(input); }) });
  try {
    await second.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => second.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    second.workers.deliverDelegated("agent-1", { ...human("p-2", "Status?"), seq: 601 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await second.workers.stopWorker("agent-1", parseName("w1"));
    assert.deepEqual(second.workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["p-2"]);
  } finally {
    landLater();
    g.release();
    await second.workers.stopAll();
    await g.cleanup();
  }
});

test("the parent's one reply is used up only by a post the Server sent: a held draft leaves it", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back");
    const send = (content: string) => proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "#general:#7", content });
    f.server.respond.set("/internal/agent-api/v2/send", { ok: true, state: "held", holdReason: "unread_messages" });
    assert.equal((await send("Checking.")).status, 200, "held as a draft by the Server");
    f.server.respond.delete("/internal/agent-api/v2/send");
    assert.equal((await send("Checking now.")).status, 200, "the reply is still there");
    const again = await send("Again.");
    assert.equal(again.json.code, "worker_scope_refused", "used up");
    assert.match(String(again.json.error), /^Your one reply there was posted\. #general:#7 is with w1\./);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("the parent's one reply in a task conversation is the same by its thread form: used up by either name, other threads unaffected", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const send = (target: string, content: string) => proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target, content });
    // Delivered (so its thread form is known), not handed back yet: no reply is the parent's, by either name.
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    const early = await send("#general:7a5c0000", "Early.");
    assert.equal(early.json.code, "worker_scope_refused", "refused by its thread form as by its task ref");
    assert.match(String(early.json.error), /#general:#7 is with w1\./);
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back");
    // Its one reply, posted by the thread form, is used up.
    assert.equal((await send("#general:7a5c0000", "Checking now.")).status, 200);
    const byTask = await send("#general:#7", "Again.");
    assert.equal(byTask.json.code, "worker_scope_refused", "used up by the thread form");
    assert.match(String(byTask.json.error), /^Your one reply there was posted\. #general:#7 is with w1\./);
    const byThread = await send("#general:7A5C0000", "Again.");
    assert.equal(byThread.json.code, "worker_scope_refused");
    assert.match(String(byThread.json.error), /^Your one reply there was posted\. #general:#7 is with w1\./);
    // Another thread in the channel is the parent's as before.
    assert.equal((await send("#general:bbbb2222", "Elsewhere.")).status, 200);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("the parent's one reply posted by the task ref is used up for the thread form too", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back");
    const send = (target: string, content: string) => proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target, content });
    assert.equal((await send("#general:#7", "Checking now.")).status, 200, "the reply by its task ref still works");
    const byThread = await send("#general:7a5c0000", "Again.");
    assert.equal(byThread.json.code, "worker_scope_refused");
    assert.match(String(byThread.json.error), /^Your one reply there was posted\. #general:#7 is with w1\./);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("the thread form with a shorter short id (6 characters) is the task conversation too; another short id is not", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const send = (target: string, content: string) => proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target, content });
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    const early = await send("#general:7a5c00", "Early.");
    assert.equal(early.json.code, "worker_scope_refused", "refused by its 6-character thread form");
    assert.match(String(early.json.error), /#general:#7 is with w1\./);
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back");
    assert.equal((await send("#general:7a5c000", "Checking now.")).status, 200, "its one reply, by a 7-character form");
    const again = await send("#general:#7", "Again.");
    assert.equal(again.json.code, "worker_scope_refused", "used up");
    // Not a prefix of its short id, or another channel: the parent's as before.
    assert.equal((await send("#general:7a5c01", "Elsewhere.")).status, 200);
    assert.equal((await send("#random:7a5c00", "Elsewhere.")).status, 200);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

/** A steer that hangs until released, once; later steers go straight through. */
function hangFirstSteer() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  return {
    release: () => release(),
    steer: async (real: NonNullable<Session["steer"]>, input: string) => {
      calls += 1;
      if (calls === 1) await gate;
      return real(input);
    },
  };
}

test("what came while a steer was answered goes into the same turn once it lands: the Worker's note, and a second person's message", async () => {
  const f = await fixture();
  const hang = hangFirstSteer();
  const { workers, events } = answerHost(f, withSteer(f, hang.steer));
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back mid-steer");
    workers.deliverDelegated("agent-1", { ...human("p-2", "Also: the logs?"), seq: 502 });
    hang.release();
    await until(() => events.filter((event) => event.name === "daemon.worker.input_steered").length >= 2, "the rest steered after it");
    f.release();
    await until(() => f.workerSteered.length > 0, "its turn's end");
    const steered = f.workerSteered.join("\n");
    assert.ok(steered.includes("Don't reply to it here unless @oar-agent hands it to you again."), "the note, in the same turn");
    assert.ok(steered.includes("Also: the logs?"), "the second message, in the same turn");
    assert.equal(f.workerInputs.length, 1, "one turn");
  } finally {
    hang.release();
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a stop word while a steer is in flight: the steered message is offered again, whether the aborted turn ends before or after the steer lands", async () => {
  for (const order of ["turn_ends_first", "steer_lands_first"] as const) {
    const f = await fixture();
    const hang = hangFirstSteer();
    const slowAbort = order === "steer_lands_first";
    const { workers, events } = answerHost(f, {
      humanAnswerWaitMs: 60_000,
      openSession: async (launch) => {
        const session = await f.deps.openSession!(launch);
        const real = session.steer!.bind(session);
        const abort = session.abort.bind(session);
        return new Proxy(session, {
          get: (target, key) => key === "steer" ? (input: string) => hang.steer(real, input)
            : key === "abort" && slowAbort ? () => new Promise((resolve) => setTimeout(() => resolve(abort()), 200))
              : Reflect.get(target, key, target),
        });
      },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
      await until(() => f.workerInputs.length === 1, "its brief");
      workers.deliverDelegated("agent-1", { ...inTask("working"), content: "HOLD here", seq: 100 });
      await until(() => f.workerInputs.length === 2, "the HOLD turn");
      workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
      await new Promise((resolve) => setTimeout(resolve, 30));
      workers.deliverDelegated("agent-1", { ...human("stop-1", "stop! HOLD"), seq: 502 });
      // The aborted turn ends at once (fast abort) or only after the steer lands (slow abort).
      if (order === "turn_ends_first") await new Promise((resolve) => setTimeout(resolve, 100));
      hang.release();
      await until(() => [...f.workerInputs, ...f.workerSteered].some((input, index, all) => input.includes("Any news?") && index > 1 && all.length > 2), `${order}: offered again`, 3000);
      assert.ok(events.some((event) => event.name === "daemon.worker.input_reoffered" || event.name === "daemon.worker.steer_rejected"), order);
    } finally {
      hang.release();
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
});

test("a Server re-send of a message mid-steer is coalesced, never acked as handled", async () => {
  const f = await fixture();
  const hang = hangFirstSteer();
  const { workers } = answerHost(f, withSteer(f, hang.steer));
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const transitions: string[] = [];
    let acks = 0;
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 }, {
      mentionDelivery: { mentionId: "m-1" } as never,
      onMentionTransition: (stage, outcome) => { transitions.push(`${stage}:${outcome}`); },
      onMentionAck: () => { acks += 1; },
    });
    assert.deepEqual([transitions, acks], [["daemon_received:accepted", "daemon_pending:coalesced"], 0]);
  } finally {
    hang.release();
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

// ── Item 3: whatever ends a Worker, a person's message it never answered goes back ──

test("a Worker that ends without answering a person's message it read hands it back; one it answered stays handled", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    // A person asks; its turn takes it and ends without a post in #7.
    f.workers.deliverDelegated("agent-1", { ...human("q-1", "Can you also check the logs?"), seq: 101 });
    await until(() => f.workerInputs.some((input) => input.includes("check the logs")), "the turn with it");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Done.\nWorth remembering:\n- nothing" })).status, 200);
    assert.deepEqual(queuedIds(f.workers), ["q-1"], "unanswered: back to the parent");
    const back = f.workers.parentInbox.pendingHandBack("agent-1")[0]!.message;
    assert.match(formatConcreteMessagesRuntimeInput([back], getDriver("grok")), /\n {2}\(w1 ended without answering this: no one has, so answer it here if it needs a reply\.\)/);
    assert.equal(f.workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!.tail, "It made no output in its last turn.\n#general:#7 is yours again; 1 message it had not handled comes to you next, as a message.");
  } finally {
    f.release();
    await f.cleanup();
  }
  const g = await fixture();
  try {
    await g.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => g.workerInputs.length === 1, "its brief");
    g.workers.deliverDelegated("agent-1", { ...human("q-2", "Can you also check the logs?"), seq: 201 });
    await until(() => g.workerInputs.some((input) => input.includes("check the logs")), "the turn with it");
    // It answers in #7, then ends: nothing goes back.
    assert.equal((await proxyCall(g, worker(g), "POST", "/internal/agent-api/send", { target: "#general:#7", content: "Logs are clean." })).status, 200);
    assert.equal((await proxyCall(g, worker(g), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Done.\nWorth remembering:\n- nothing" })).status, 200);
    assert.deepEqual(queuedIds(g.workers), []);
  } finally {
    g.release();
    await g.cleanup();
  }
});

test("a post clears only what the Worker was handed: a person's message still in flight goes back if the Worker ends without answering it", async () => {
  const f = await fixture();
  // A queued message is shown to the Worker by its post's freshness hold; one in flight (a steer not yet answered) is not.
  const hang = hangFirstSteer();
  const { workers } = answerHost(f, { humanAnswerWaitMs: 60_000, ...withSteer(f, hang.steer) });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...human("q-1", "Which DB?"), seq: 101 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    // A progress post in #7 while the question is in flight: not an answer to it.
    const progress = await proxyCall(f, worker(f), "POST", "/internal/agent-api/send", { target: "#general:#7", content: "Still running the migration." });
    assert.equal(progress.json.state, "sent");
    hang.release();
    f.release();
    await until(() => f.workerSteered.some((input) => input.includes("Which DB?")), "the question reached its turn");
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Done.\nWorth remembering:\n- nothing" })).status, 200);
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["q-1"]);
  } finally {
    hang.release();
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a post settles what the Worker was shown; a person's message not yet shown keeps its wait and goes back to the parent when it runs out", async () => {
  const f = await fixture();
  // B's steer hangs: in flight, not shown to the Worker, and not in a freshness hold (that shows only the queue).
  const hang = hangFirstSteer();
  const { workers, events } = answerHost(f, { humanAnswerWaitMs: 400, ...withSteer(f, hang.steer) });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A starts a turn of its own (shown), held open; B comes while it runs.
    workers.deliverDelegated("agent-1", { ...human("a-shown", "HOLD: which DB?"), seq: 101 });
    await until(() => f.workerInputs.some((input) => input.includes("which DB?")), "the turn with A");
    workers.deliverDelegated("agent-1", { ...human("b-unseen", "And which region?"), seq: 102 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const posted = await proxyCall(f, worker(f), "POST", "/internal/agent-api/send", { target: "#general:#7", content: "The staging one." });
    assert.equal(posted.json.state, "sent");
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "B handed back after its wait");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(events.filter((event) => event.name === "daemon.worker.handed_to_parent").map((event) => event.attrs.messageId), ["b-unseen"]);
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["b-unseen"]);
  } finally {
    hang.release();
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("an answered message leaves the record on disk at once: a daemon restart does not hand it back again", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    // Read in one turn, not answered; that turn ends.
    f.workers.deliverDelegated("agent-1", { ...human("q-1", "Which DB?"), seq: 101 });
    await until(() => f.workerInputs.some((input) => input.includes("Which DB?")), "the turn with it");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const onDisk = () => JSON.parse(readFileSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json"), "utf8")).delegations[0].unfinished.map((message: { message_id: string }) => message.message_id);
    // A later turn, still open, in which it answers.
    f.workers.deliverDelegated("agent-1", { ...inTask("working"), content: "HOLD here", seq: 102 });
    await until(() => f.workerInputs.length === 3, "the next turn");
    assert.deepEqual(onDisk(), ["q-1", "working"]);
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/send", { target: "#general:#7", content: "The staging one." })).status, 200);
    assert.deepEqual(onDisk(), ["working"], "answered: off the record at once (the open turn's own message stays)");
  } finally {
    f.release();
    await f.cleanup();
  }
});

/** Its hand-back to the parent: its id, and whether it is marked as one the Worker never answered. */
const handedBackOf = (workers: WorkerHost) => workers.parentInbox.pendingHandBack("agent-1").map((entry) => ({ id: entry.message.message_id, unanswered: entry.message.worker_unanswered?.worker ?? null }));

// ── A person's message whose turn ended without an answer ──

for (const reason of ["expired", "stopped", "stopped_by_person", "turn_failed"] as const) {
  test(`a person's message read by a turn that ended without an answer goes back once when the Worker ends ${reason}`, async () => {
    const f = await fixture();
    try {
      await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7, ...(reason === "expired" ? { expiresInMs: 1_500 } : {}) });
      await until(() => f.workerInputs.length === 1, "its brief");
      // A person asks; the turn that reads it ends with no post in #7 (the 2-minute wait has not run out).
      f.workers.deliverDelegated("agent-1", { ...human("q-1", "Which DB?"), seq: 101 });
      await until(() => f.workerInputs.some((input) => input.includes("Which DB?")), "the turn with it");
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (reason === "stopped") await f.workers.stopWorker("agent-1", parseName("w1"));
      if (reason === "stopped_by_person") assert.equal(await f.workers.stopByPerson("agent-1", "w1", "alice"), "stopped");
      // Its next turn fails (a usage limit, say): what that turn had goes back too.
      if (reason === "turn_failed") f.workers.deliverDelegated("agent-1", { ...inTask("t-2"), seq: 102, content: "FAIL please" });
      await until(() => f.ended.length === 1, "its end");
      assert.equal(f.ended[0]!.reason, reason);
      const back = handedBackOf(f.workers);
      assert.deepEqual(back.filter((entry) => entry.id === "q-1"), [{ id: "q-1", unanswered: "w1" }], "handed back once, as unanswered");
      if (reason === "turn_failed") assert.deepEqual(back.map((entry) => entry.id), ["q-1", "t-2"], "in order");
      else assert.deepEqual(back.map((entry) => entry.id), ["q-1"]);
    } finally {
      f.release();
      await f.cleanup();
    }
  });
}

test("a person's message put into a running turn that then ends without an answer goes to the parent after the wait, the Worker idle and still running", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f, { humanAnswerWaitMs: 400 });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    await until(() => events.some((event) => event.name === "daemon.worker.input_steered"), "put into its turn");
    // The turn ends well inside the wait, with no post in #7: the Worker is idle.
    f.release();
    await until(() => f.workerSteered.some((input) => input.includes("Any news?")), "the turn read it and ended");
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back after the wait");
    const handed = events.find((event) => event.name === "daemon.worker.handed_to_parent")!.attrs;
    assert.deepEqual([handed.messageId, handed.steered, handed.idle], ["p-1", true, true]);
    assert.equal(workers.listWorkers("agent-1").length, 1, "the Worker still runs");
    const back = workers.parentInbox.pendingHandBack("agent-1");
    assert.deepEqual(back.map((entry) => entry.message.message_id), ["p-1"]);
    assert.match(formatConcreteMessagesRuntimeInput([back[0]!.message], getDriver("grok")), /\(w1 got this \d+m ago and its turn ended without answering it, so it came back to you\./);
    // Told with its next input, a short turn of its own.
    await until(() => f.workerInputs.some((input) => /msg=p-1 from @bob: Handed back to @oar-agent at \d\d:\d\dZ because it went 1 minute without a reply; @oar-agent answers it\. Don't reply to it here unless @oar-agent hands it to you again\./.test(input)), "the Worker told");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a person's message that arrives while the Worker is idle is watched too: unanswered after the wait it goes to the parent", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Idle: the message starts a turn of its own, which ends with no post.
    workers.deliverDelegated("agent-1", { ...human("q-1", "Which DB?"), seq: 101 });
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back after the wait");
    assert.equal(events.find((event) => event.name === "daemon.worker.handed_to_parent")!.attrs.idle, true);
    assert.deepEqual(queuedIds(workers), ["q-1"]);
    assert.equal(workers.listWorkers("agent-1").length, 1, "the Worker still runs");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker that answers a person's message after its turn ended, inside the wait, keeps it: nothing goes to the parent", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f, { humanAnswerWaitMs: 400 });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    workers.deliverDelegated("agent-1", { ...human("q-1", "Which DB?"), seq: 101 });
    await until(() => f.workerInputs.some((input) => input.includes("Which DB?")), "the turn with it");
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/send", { target: "#general:#7", content: "The staging one." })).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(!events.some((event) => event.name === "daemon.worker.handed_to_parent"));
    await workers.stopWorker("agent-1", parseName("w1"));
    assert.deepEqual(queuedIds(workers), []);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker's reaction on a person's message settles it: not handed back after the wait, nor at its end", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f, { humanAnswerWaitMs: 400 });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    workers.deliverDelegated("agent-1", { ...human("q-1", "Thanks, all good now."), seq: 101 });
    await until(() => f.workerInputs.some((input) => input.includes("all good now")), "the turn with it");
    // `raft message react q-1 👍`, through its proxy.
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/messages/q-1/reactions", { emoji: "👍" })).status, 200);
    assert.ok(events.some((event) => event.name === "daemon.worker.reacted"));
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(!events.some((event) => event.name === "daemon.worker.handed_to_parent"));
    await workers.stopWorker("agent-1", parseName("w1"));
    assert.deepEqual(queuedIds(workers), []);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a message handed back after the wait is never handed back again: not at the Worker's end, not by a daemon restart", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    workers.deliverDelegated("agent-1", { ...human("q-1", "Which DB?"), seq: 101 });
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back after the wait");
    const onDisk = () => JSON.parse(readFileSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json"), "utf8")).delegations[0]?.unfinished?.map((message: { message_id: string }) => message.message_id) ?? [];
    assert.deepEqual(onDisk(), [], "off the record it would be handed back from");
    // A crash now: the next daemon finds nothing more of it to hand back.
    const crashed = new WorkerHost(f.deps);
    await crashed.leftoversHandled;
    assert.deepEqual(queuedIds(crashed), ["q-1"], "the one hand-back, still waiting for the parent");
    // And the Worker's own end adds nothing.
    await workers.stopWorker("agent-1", parseName("w1"));
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => ({ id: entry.message.message_id, handed: Boolean(entry.message.worker_handed), unanswered: Boolean(entry.message.worker_unanswered) })), [{ id: "q-1", handed: true, unanswered: false }]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a daemon restart inside the wait hands a person's unanswered message back at once, marked unanswered", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    f.workers.deliverDelegated("agent-1", { ...human("q-1", "Which DB?"), seq: 101 });
    await until(() => f.workerInputs.some((input) => input.includes("Which DB?")), "the turn with it");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // No Worker outlives its daemon: the next start hands it back from the record, without waiting out the rest.
    const crashed = new WorkerHost(f.deps);
    await crashed.leftoversHandled;
    assert.deepEqual(crashed.parentInbox.pendingHandBack("agent-1").map((entry) => ({ id: entry.message.message_id, unanswered: entry.message.worker_unanswered?.worker ?? null })), [{ id: "q-1", unanswered: "w1" }]);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("raft worker send --interrupt stops the running turn; the message starts the next one, and the result says so", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const sent = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/send", { to: "w1", text: "Wrong way: use the staging DB.", interrupt: true });
    assert.deepEqual([sent.status, sent.json], [200, { worker: "w1", object: "#general:#7", landed: "interrupted" }]);
    await until(() => f.workerInputs.length === 2, "its next turn");
    assert.match(f.workerInputs[1]!, /Wrong way: use the staging DB\./);
    assert.ok(!f.workerSteered.some((input) => input.includes("Wrong way")), "not into the aborted turn");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("--interrupt: never while the Worker starts (an ordinary send then); a refused abort says where the message went instead; idle says now; a person's unanswered message still goes back at the end", async () => {
  // ① Starting: its brief's turn runs, but the start has not seen its prompt accepted yet.
  {
    const f = await fixture();
    let releaseBrief!: () => void;
    const brief = new Promise<void>((resolve) => { releaseBrief = resolve; });
    let prompts = 0;
    const { workers, events } = answerHost(f, {
      openSession: async (launch) => {
        const session = await f.deps.openSession!(launch);
        const prompt = session.prompt.bind(session);
        return new Proxy(session, { get: (target, key) => (key === "prompt" ? async (input: string, options: unknown) => { prompts += 1; const answer = await prompt(input, options as never); if (prompts === 1) await brief; return answer; } : Reflect.get(target, key, target)) });
      },
    });
    try {
      const started = workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0] !== undefined, "its record");
      await new Promise((resolve) => setTimeout(resolve, 50));
      const landed = workers.sendFromParent("agent-1", parseName("w1"), "Wrong way.", { interrupt: true });
      releaseBrief();
      assert.equal(await started, "w1");
      assert.notEqual(await landed, "interrupted");
      assert.ok(!events.some((event) => event.name === "daemon.worker.parent_interrupt"), "no abort while it starts");
      assert.equal(workers.listWorkers("agent-1")[0]?.state, "running");
    } finally {
      releaseBrief();
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
  // ② A refused abort: the turn goes on, the message goes into it.
  {
    const f = await fixture();
    const { workers, events } = answerHost(f, {
      openSession: async (launch) => {
        const session = await f.deps.openSession!(launch);
        return new Proxy(session, { get: (target, key) => (key === "abort" ? async () => { throw new Error("runtime refused the abort"); } : Reflect.get(target, key, target)) });
      },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
      assert.equal(await workers.sendFromParent("agent-1", parseName("w1"), "Wrong way.", { interrupt: true }), "into_turn");
      assert.equal(events.find((event) => event.name === "daemon.worker.parent_interrupt")?.attrs.outcome, "abort_failed");
    } finally {
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
  // ③ Idle: nothing to stop.
  {
    const f = await fixture();
    const { workers } = answerHost(f);
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
      await until(() => f.workerInputs.length === 1, "its brief");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(await workers.sendFromParent("agent-1", parseName("w1"), "Next: the logs.", { interrupt: true }), "now");
    } finally {
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
  // ④ A person's message read in the interrupted turn, never answered, still goes back when it ends.
  {
    const f = await fixture();
    const { workers } = answerHost(f, { humanAnswerWaitMs: 60_000 });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
      workers.deliverDelegated("agent-1", { ...human("q-1", "Which DB?"), seq: 101 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(await workers.sendFromParent("agent-1", parseName("w1"), "Wrong way.", { interrupt: true }), "interrupted");
      await until(() => f.workerInputs.some((input) => input.includes("Wrong way.")), "its next turn");
      assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Done.\nWorth remembering:\n- nothing" })).status, 200);
      assert.ok(workers.parentInbox.pendingHandBack("agent-1").some((entry) => entry.message.message_id === "q-1"));
    } finally {
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
});

test("--interrupt while the abort is answered slowly: a Worker that ends meanwhile gets nothing (null); a late abort keeps the message for the next turn (after_turn)", async () => {
  const hangingAbort = (f: Fixture, settle: Promise<void>) => ({
    interruptAbortMs: 100,
    openSession: async (launch: Parameters<NonNullable<WorkerHostDeps["openSession"]>>[0]) => {
      const session = await f.deps.openSession!(launch);
      const abort = session.abort.bind(session);
      return new Proxy(session, { get: (target, key) => (key === "abort" ? async () => { await settle; return abort(); } : Reflect.get(target, key, target)) });
    },
  });
  // It ends while the abort is answered.
  {
    const f = await fixture();
    let settle!: () => void;
    const late = new Promise<void>((resolve) => { settle = resolve; });
    const { workers } = answerHost(f, hangingAbort(f, late));
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
      const landed = workers.sendFromParent("agent-1", parseName("w1"), "Wrong way.", { interrupt: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      await workers.stopWorker("agent-1", parseName("w1"));
      assert.equal(await landed, null);
    } finally {
      settle();
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
  // A late abort: the bookkeeping stays, the message waits for the next turn, never steered into this one.
  {
    const f = await fixture();
    let settle!: () => void;
    const late = new Promise<void>((resolve) => { settle = resolve; });
    const { workers, events } = answerHost(f, hangingAbort(f, late));
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
      await until(() => f.workerInputs.length === 1, "its brief");
      // A turn of its own with a message in it, which the late abort stops before it is handled.
      workers.deliverDelegated("agent-1", { ...inTask("working"), content: "HOLD here", seq: 100 });
      await until(() => f.workerInputs.length === 2, "the long turn");
      assert.equal(await workers.sendFromParent("agent-1", parseName("w1"), "Wrong way. HOLD", { interrupt: true }), "after_turn");
      assert.equal(events.find((event) => event.name === "daemon.worker.parent_interrupt")?.attrs.outcome, "abort_late");
      settle();
      await until(() => f.workerInputs.some((input) => input.includes("Wrong way.")), "its next turn");
      assert.ok(!f.workerSteered.some((input) => input.includes("Wrong way.")), "not into the turn the abort stopped");
      // The stopped turn's message was never handled: ended now (its next turn still open), it goes back.
      await workers.stopWorker("agent-1", parseName("w1"));
      assert.ok(workers.parentInbox.pendingHandBack("agent-1").some((entry) => entry.message.message_id === "working"), "not settled as handled");
    } finally {
      settle();
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
});

test("--interrupt with a late abort and a turn that ended meanwhile: the message still starts the next turn", async () => {
  const f = await fixture();
  let settle!: () => void;
  const late = new Promise<void>((resolve) => { settle = resolve; });
  const { workers } = answerHost(f, {
    interruptAbortMs: 150,
    openSession: async (launch) => {
      const session = await f.deps.openSession!(launch);
      const abort = session.abort.bind(session);
      return new Proxy(session, { get: (target, key) => (key === "abort" ? async () => { await late; return abort(); } : Reflect.get(target, key, target)) });
    },
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const landed = workers.sendFromParent("agent-1", parseName("w1"), "Wrong way.", { interrupt: true });
    // The turn ends on its own while the abort is still unanswered.
    await new Promise((resolve) => setTimeout(resolve, 30));
    f.release();
    assert.equal(await landed, "after_turn");
    await until(() => f.workerInputs.some((input) => input.includes("Wrong way.")), "its next turn, without another event");
  } finally {
    settle();
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

// ── Another model or effort of the parent's runtime (`raft worker start --model / --effort`) ──

test("busyDelivery='after_turn' (Qwen): never steers into a running turn even when session.steer exists; drains after turn end", async () => {
  const f = await fixture();
  const basePrepare = f.deps.prepareLaunch!;
  const { workers, events } = answerHost(f, {
    prepareLaunch: async (ctx) => ({ ...(await basePrepare(ctx)), busyDelivery: "after_turn" }),
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    assert.equal(await workers.sendFromParent("agent-1", parseName("w1"), "Also check staging."), "after_turn");
    assert.equal(f.workerSteered.length, 0, "must not steer when launch.busyDelivery is after_turn");
    assert.equal(events.some((event) => event.name === "daemon.worker.input_steered"), false);
    f.release();
    await until(() => f.workerInputs.some((input) => input.includes("Also check staging.")), "drains as next turn");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("promptFirst=true (OpenCode): prompts first when status reads running; falls back to steer or hold on busy", async () => {
  // 1. Stale running status (OAR #777): session accepts prompt directly without waiting for turn_ended.
  {
    const f = await fixture();
    const basePrepare = f.deps.prepareLaunch!;
    const { workers } = answerHost(f, {
      prepareLaunch: async (ctx) => ({ ...(await basePrepare(ctx)), busyDelivery: "now", promptFirst: true }),
      openSession: async (launch) => {
        const session = await f.deps.openSession!(launch);
        let staleRunning = false;
        const origPrompt = session.prompt.bind(session);
        return new Proxy(session, {
          get: (target, key) => {
            if (key === "status") {
              return () => {
                const real = target.status();
                return staleRunning ? { ...real, value: { kind: "running" as const, sinceSeq: 1 } } : real;
              };
            }
            if (key === "prompt") {
              return async (input: string, options: unknown) => {
                const res = await origPrompt(input, options as never);
                staleRunning = true;
                return res;
              };
            }
            return Reflect.get(target, key, target);
          },
        });
      },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
      await until(() => f.workerInputs.length === 1, "first turn done");
      // Status is forced to "running", yet session accepts prompt immediately.
      assert.equal(await workers.sendFromParent("agent-1", parseName("w1"), "Prompt despite running status."), "now");
      await until(() => f.workerInputs.some((input) => input.includes("Prompt despite running status.")), "prompted immediately");
      assert.equal(f.workerSteered.length, 0);
    } finally {
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }

  // 2. Genuinely busy with steer (OpenCode 1.x / 2.2.7+): prompt rejects busy -> steers human/parent message.
  {
    const f = await fixture();
    const basePrepare = f.deps.prepareLaunch!;
    const { workers, events } = answerHost(f, {
      prepareLaunch: async (ctx) => ({ ...(await basePrepare(ctx)), busyDelivery: "now", promptFirst: true }),
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "first turn running");
      assert.equal(await workers.sendFromParent("agent-1", parseName("w1"), "Urgent steer."), "into_turn");
      assert.equal(events.some((event) => event.name === "daemon.worker.input_steered"), true);
      assert.equal(events.some((event) => event.name === "daemon.worker.input_rejected"), false);
      f.release();
      await until(() => f.workerSteered.some((input) => input.includes("Urgent steer.")), "steered into running turn");
    } finally {
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }

  // 3. Genuinely busy without steer (OpenCode 2.0 < 2.2.7): prompt rejects busy -> holds until turn end, no error rejection trace.
  {
    const f = await fixture();
    const basePrepare = f.deps.prepareLaunch!;
    const { workers, events } = answerHost(f, {
      prepareLaunch: async (ctx) => ({ ...(await basePrepare(ctx)), busyDelivery: "now", promptFirst: true }),
      openSession: async (launch) => {
        const session = await f.deps.openSession!(launch);
        return new Proxy(session, { get: (target, key) => (key === "steer" ? undefined : Reflect.get(target, key, target)) });
      },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "first turn running");
      assert.equal(await workers.sendFromParent("agent-1", parseName("w1"), "Wait for turn end."), "after_turn");
      assert.equal(events.some((event) => event.name === "daemon.worker.input_steered"), false);
      assert.equal(events.some((event) => event.name === "daemon.worker.input_rejected"), false);
      f.release();
      await until(() => f.workerInputs.some((input) => input.includes("Wait for turn end.")), "drains after turn end");
    } finally {
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }

  // 4. Genuinely busy with steer + non-needsNow agent message: holds for turn end (never steers, never spins).
  {
    const f = await fixture();
    const basePrepare = f.deps.prepareLaunch!;
    let prompts = 0;
    const { workers, events } = answerHost(f, {
      prepareLaunch: async (ctx) => ({ ...(await basePrepare(ctx)), busyDelivery: "now", promptFirst: true }),
      openSession: async (launch) => {
        const session = await f.deps.openSession!(launch);
        const origPrompt = session.prompt.bind(session);
        return new Proxy(session, {
          get: (target, key) => (key === "prompt" ? async (input: string, options: unknown) => { prompts += 1; return origPrompt(input, options as never); } : Reflect.get(target, key, target)),
        });
      },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "first turn running");
      workers.deliverDelegated("agent-1", { ...inTask("a-1"), content: "Agent FYI.", seq: 101 });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(prompts, 2, "one initial brief + one promptFirst probe; no busy-spin");
      assert.equal(events.some((event) => event.name === "daemon.worker.input_steered"), false);
      assert.equal(events.some((event) => event.name === "daemon.worker.input_rejected"), false);
      f.release();
      await until(() => f.workerInputs.some((input) => input.includes("Agent FYI.")), "drains cleanly after turn end");
    } finally {
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }

  // 5. promptFirst rejected busy after the in-flight human message was handed back (landed.length === 0):
  // the queued daemon notice and a second human message still steer into the running turn.
  {
    const f = await fixture();
    const basePrepare = f.deps.prepareLaunch!;
    let releaseBusyPrompt!: () => void;
    const busyPromptGate = new Promise<void>((resolve) => { releaseBusyPrompt = resolve; });
    let promptCalls = 0;
    const { workers, events } = answerHost(f, {
      humanAnswerWaitMs: 30,
      prepareLaunch: async (ctx) => ({ ...(await basePrepare(ctx)), busyDelivery: "now", promptFirst: true }),
      openSession: async (launch) => {
        const session = await f.deps.openSession!(launch);
        const origPrompt = session.prompt.bind(session);
        return new Proxy(session, {
          get: (target, key) => (key === "prompt" ? async (input: string, options: unknown) => {
            promptCalls += 1;
            if (promptCalls === 2) await busyPromptGate;
            return origPrompt(input, options as never);
          } : Reflect.get(target, key, target)),
        });
      },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "first turn running");
      workers.deliverDelegated("agent-1", { ...human("p-1", "First question?"), seq: 101 });
      await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "p-1 handed back mid-prompt");
      workers.deliverDelegated("agent-1", { ...human("p-2", "Second question?"), seq: 102 });
      releaseBusyPrompt();
      await until(() => events.some((event) => event.name === "daemon.worker.input_steered"), "queued notice + p-2 steered");
      f.release();
      await until(() => f.workerSteered.join("\n").includes("Second question?"), "p-2 reached running turn");
      assert.ok(f.workerSteered.join("\n").includes("Don't reply to it here unless @oar-agent hands it to you again."));
    } finally {
      releaseBusyPrompt();
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }

  // 6. promptFirst rejected busy when a stop word arrives mid-prompt (both turn-still-running and turn-ended-first):
  // never steers into an aborted or idle turn, preserves the message, and drains cleanly into the next turn.
  for (const order of ["turn_still_running", "turn_ended_first"] as const) {
    const f = await fixture();
    const basePrepare = f.deps.prepareLaunch!;
    let releaseBusyPrompt!: () => void;
    const busyPromptGate = new Promise<void>((resolve) => { releaseBusyPrompt = resolve; });
    let promptCalls = 0;
    let steerCalls = 0;
    const { workers, events } = answerHost(f, {
      prepareLaunch: async (ctx) => ({ ...(await basePrepare(ctx)), busyDelivery: "now", promptFirst: true }),
      openSession: async (launch) => {
        const session = await f.deps.openSession!(launch);
        const origPrompt = session.prompt.bind(session);
        const origSteer = session.steer!.bind(session);
        return new Proxy(session, {
          get: (target, key) => {
            if (key === "prompt") {
              return async (input: string, options: unknown) => {
                promptCalls += 1;
                if (promptCalls === 2) {
                  await busyPromptGate;
                  return { kind: "rejected" as const, code: "busy" as const, reason: "turn active" };
                }
                return origPrompt(input, options as never);
              };
            }
            if (key === "steer") {
              return async (input: string, options: unknown) => {
                steerCalls += 1;
                return origSteer(input, options as never);
              };
            }
            return Reflect.get(target, key, target);
          },
        });
      },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "first turn running");
      workers.deliverDelegated("agent-1", { ...human("q-stop", "Check staging?"), seq: 101 });
      await until(() => promptCalls === 2, "promptFirst in flight");
      workers.deliverDelegated("agent-1", { ...human("s-1", "stop"), seq: 102 });
      if (order === "turn_ended_first") {
        f.release();
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      releaseBusyPrompt();
      if (order === "turn_still_running") {
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(steerCalls, 0, "must not steer into an aborted turn");
        f.release();
      }
      await until(() => f.workerInputs.some((input) => input.includes("Check staging?")), `${order}: drains into next turn`);
      assert.equal(steerCalls, 0, `${order}: never steered into aborted or idle turn`);
      assert.equal(events.some((event) => event.name === "daemon.worker.steer_rejected"), false);
    } finally {
      releaseBusyPrompt();
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
});


// ── #22: a Worker that holds two conversations (the second added through the table; no verb yet) ──

test("a Worker's post in one conversation it holds answers the people waiting there only: a person waiting in its other conversation still goes back after the wait", async () => {
  const f = await fixture();
  const { workers, events } = answerHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const w1 = parseName("w1");
    tableOf(workers).addHolding("agent-1", w1, { worker: w1, mode: "full", object: { kind: "thread", target: "#general:bbbb0001" as never } });
    const steered = () => events.filter((event) => event.name === "daemon.worker.input_steered").length;
    assert.equal(routedTo(workers.deliverDelegated("agent-1", { ...human("p-1", "Any news on #7?"), seq: 501 })), "w1");
    await until(() => steered() === 1, "p-1 put into its turn");
    assert.equal(routedTo(workers.deliverDelegated("agent-1", { ...inThread("q-1", "bbbb0001"), sender_type: "human", sender_name: "carol", content: "And this thread?", seq: 502 })), "w1", "its second conversation is the Worker's too");
    await until(() => steered() === 2, "q-1 put into its turn");
    // It answers in #7 only.
    workers.noteWorkerSent(workers.listWorkers("agent-1")[0]!.key, { target: "#general:#7", messageId: "post-1", content: "On it." });
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "the unanswered one handed back after the wait");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(events.filter((event) => event.name === "daemon.worker.handed_to_parent").map((event) => event.attrs.messageId), ["q-1"], "p-1 was answered; q-1 was not");
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["q-1"]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});
