// Worker v1: one Worker's deliveries (workerDeliveryQueue.ts) against a fake
// session: a refused steer keeps them queued, a stop word while an input is in
// flight offers it again, a busy `promptFirst` prompt puts it back, a message
// handed back mid-steer is taken from its input, and mentions settle through
// the one callback.
import assert from "node:assert/strict";
import type { AgentMessage } from "@botiverse/raft-shared";
import type { AgentDeliveryContext } from "../agentHost/agentLifecycleHost";
import { parseWorkerName } from "./workerIdentity";
import { WorkerDeliveryQueue, type WorkerDelivery, type WorkerDeliverySession } from "./workerDeliveryQueue";

const NAME = parseWorkerName("w1")!;

function delivery(id: string, { human = false, mention = false }: { human?: boolean; mention?: boolean } = {}): WorkerDelivery {
  const message = { message_id: id, channel_type: "channel", channel_name: "general", sender_name: human ? "alice" : "bot", sender_type: human ? "human" : "agent", content: id, seq: Number(id.replace(/\D/gu, "")) || undefined } as unknown as AgentMessage;
  const context: AgentDeliveryContext = mention ? { mentionDelivery: { id } as never } : {};
  return { message, context };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const accepted = { kind: "accepted" } as never;
const rejected = (code: string) => ({ kind: "rejected", code, reason: code }) as never;

/** A fake session: each call answers with what the test gives it; inputs and aborts recorded. */
function fakeSession(answers: { prompt?: () => Promise<unknown>; steer?: () => Promise<unknown>; abort?: () => Promise<unknown> } = {}) {
  const calls: Array<{ kind: "prompt" | "steer" | "abort"; input?: string }> = [];
  const session = {
    prompt: async (input: string) => { calls.push({ kind: "prompt", input }); return (answers.prompt ?? (async () => accepted))(); },
    steer: async (input: string) => { calls.push({ kind: "steer", input }); return (answers.steer ?? (async () => accepted))(); },
    abort: async () => { calls.push({ kind: "abort" }); return (answers.abort ?? (async () => accepted))(); },
  } as unknown as WorkerDeliverySession;
  return { session, calls };
}

function queueOf(): { deliveries: WorkerDeliveryQueue; settled: AgentDeliveryContext[] } {
  const settled: AgentDeliveryContext[] = [];
  return { deliveries: new WorkerDeliveryQueue(NAME, (context) => settled.push(context)), settled };
}

const input = (messages: AgentMessage[]) => messages.map((message) => message.message_id).join(",");
const ids = (list: readonly WorkerDelivery[]) => list.map((each) => each.message.message_id);
/** The landed hook that hands the outcome back as drain's / steer's answer. */
const asIs = <T>(outcome: T): T => outcome;

test("a refused steer (rejected or thrown) keeps the batch queued, oldest first, ahead of what came meanwhile; nothing is settled", async () => {
  const answers: Array<{ answer: () => Promise<unknown>; threw: boolean }> = [
    { answer: async () => rejected("busy"), threw: false },
    { answer: async () => { throw new Error("boom"); }, threw: true },
  ];
  for (const { answer, threw } of answers) {
    const { deliveries, settled } = queueOf();
    const steer = deferred<unknown>();
    const { session, calls } = fakeSession({ steer: () => steer.promise.then(answer) });
    deliveries.queue.push(delivery("m1"), delivery("m2", { human: true, mention: true }));
    const pending = deliveries.steer(session, input, () => false, asIs);
    // In flight: in neither the queue nor the turn.
    assert.deepEqual([deliveries.prompting, ids(deliveries.inFlight), ids(deliveries.queue)], [true, ["m1", "m2"], []]);
    deliveries.queue.push(delivery("m3"));
    steer.resolve(undefined);
    const result = await pending;
    assert.equal(result.kind, "refused");
    if (result.kind === "refused") assert.deepEqual([result.failure, result.outcome === null], threw ? ["boom", true] : [null, false]);
    assert.deepEqual(calls, [{ kind: "steer", input: "m1,m2" }]);
    assert.deepEqual([deliveries.prompting, ids(deliveries.inFlight), ids(deliveries.queue), ids(deliveries.inTurn)], [false, [], ["m1", "m2", "m3"], []]);
    assert.deepEqual(settled, [], "a refused steer settles no mention");
    // Unfinished while queued: the plain ones (a queued mention the Server sends again).
    assert.deepEqual(deliveries.unfinished().map((message) => message.message_id), ["m1", "m3"]);
  }
});

test("a stop word while an input is in flight: it lands `stopped` and is offered again; the aborted turn's own end does not settle what it had, the next one does", async () => {
  const { deliveries } = queueOf();
  const prompt = deferred<unknown>();
  const { session, calls } = fakeSession({ prompt: () => prompt.promise });
  // A turn already holds m0; m1 goes out as the next input.
  deliveries.inTurn.push(delivery("m0"));
  deliveries.queue.push(delivery("m1"));
  const pending = deliveries.drain(session, input, () => false, asIs);
  deliveries.interruptTurn(session);
  assert.deepEqual([ids(deliveries.interrupted), ids(deliveries.inTurn), deliveries.interruptedTurnOpen, deliveries.stopWhileInFlight], [["m0"], [], true, true]);
  assert.equal(await deliveries.abortWithin(1_000), "accepted");
  assert.deepEqual(calls.map((call) => call.kind), ["prompt", "abort"]);
  prompt.resolve(accepted);
  const result = await pending;
  assert.equal(result.kind, "stopped");
  assert.deepEqual([ids(deliveries.queue), ids(deliveries.inTurn), deliveries.stopWhileInFlight, deliveries.prompting], [["m1"], [], false, false]);
  assert.deepEqual(deliveries.unfinished().map((message) => message.message_id), ["m0", "m1"]);
  // The aborted turn ends: m0 stays unhandled. The next turn ends: handled.
  deliveries.turnEnded();
  assert.deepEqual([ids(deliveries.interrupted), deliveries.interruptedTurnOpen], [["m0"], false]);
  deliveries.turnEnded();
  assert.deepEqual(ids(deliveries.interrupted), []);
  // An abort that failed is undone: the turn goes on with what it had.
  deliveries.inTurn.push(delivery("m4"));
  const undoFailed = deliveries.interruptTurn(session);
  undoFailed();
  assert.deepEqual([ids(deliveries.inTurn), ids(deliveries.interrupted), deliveries.interruptedTurnOpen], [["m4"], [], false]);
});

test("a `promptFirst` prompt answered busy puts the batch back ahead of what came meanwhile, with nothing in the turn or in flight", async () => {
  const { deliveries, settled } = queueOf();
  const prompt = deferred<unknown>();
  const { session } = fakeSession({ prompt: () => prompt.promise });
  deliveries.queue.push(delivery("m1", { mention: true }), delivery("m2", { human: true }));
  const pending = deliveries.drain(session, input, () => false, asIs);
  deliveries.queue.push(delivery("m3"));
  prompt.resolve(rejected("busy"));
  const result = await pending;
  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") assert.deepEqual([result.outcome.code, ids(result.landed)], ["busy", ["m1", "m2"]]);
  assert.deepEqual([ids(deliveries.queue), ids(deliveries.inTurn), ids(deliveries.inFlight), deliveries.prompting], [["m1", "m2", "m3"], [], [], false]);
  assert.deepEqual(settled, []);
  // The next prompt lands them in the turn; the host settles the mention through the queue's one callback.
  const { session: idle } = fakeSession();
  const landed = await deliveries.drain(idle, input, () => false, asIs);
  assert.equal(landed.kind, "landed");
  assert.deepEqual(ids(deliveries.inTurn), ["m1", "m2", "m3"]);
  if (landed.kind === "landed") for (const each of landed.landed) deliveries.settleMention(each);
  assert.equal(settled.length, 1, "only the mention");
});

test("a person's message handed back mid-steer is taken from its input when it lands, its mention settled once; a Worker that ended meanwhile keeps the queue as it was", async () => {
  const { deliveries, settled } = queueOf();
  const steer = deferred<unknown>();
  const { session } = fakeSession({ steer: () => steer.promise });
  const person = delivery("m2", { human: true, mention: true });
  deliveries.queue.push(delivery("m1"), person);
  deliveries.unanswered.push(person);
  const pending = deliveries.steer(session, input, () => false, asIs);
  assert.equal(deliveries.takeForHandBack("m2"), person);
  assert.equal(settled.length, 1);
  assert.deepEqual(ids(deliveries.unanswered), []);
  // Unfinished while in flight: never the one the parent has now.
  assert.deepEqual(deliveries.unfinished().map((message) => message.message_id), ["m1"]);
  steer.resolve(accepted);
  const result = await pending;
  assert.equal(result.kind, "landed");
  assert.deepEqual(ids(deliveries.inTurn), ["m1"]);
  assert.equal(deliveries.takeForHandBack("nope"), null);

  const ended = queueOf();
  ended.deliveries.queue.push(delivery("m5", { mention: true }));
  const prompt = deferred<unknown>();
  const late = ended.deliveries.drain(fakeSession({ prompt: () => prompt.promise }).session, input, () => true, asIs);
  // Its end settles the mention in flight (it goes back with the rest).
  ended.deliveries.settleInFlightMentions();
  assert.equal(ended.settled.length, 1);
  prompt.resolve(accepted);
  assert.deepEqual(await late, { kind: "ended" });
  assert.deepEqual([ids(ended.deliveries.queue), ids(ended.deliveries.inTurn)], [[], []]);
});

test("the landed hook runs synchronously right after `land`: an end that comes as the answer lands follows the caller's step, never comes between", async () => {
  for (const via of ["drain", "steer"] as const) {
    const { deliveries } = queueOf();
    const { session } = fakeSession();
    deliveries.queue.push(delivery("m1", { mention: true }));
    const order: string[] = [];
    // `ending` is read right after `land`: an end (an `exited` event's) is queued at that very moment.
    let queued = false;
    const ending = () => {
      if (!queued) queueMicrotask(() => order.push("end"));
      queued = true;
      return false;
    };
    const onLanded = (outcome: { kind: string }) => {
      order.push(`hook:${outcome.kind}:${ids(deliveries.inTurn).join(",")}`);
      return outcome.kind;
    };
    const pending = via === "drain" ? deliveries.drain(session, input, ending, onLanded) : deliveries.steer(session, input, ending, onLanded);
    assert.equal(await pending, "landed", via);
    assert.deepEqual(order, ["hook:landed:m1", "end"], via);
  }
});
