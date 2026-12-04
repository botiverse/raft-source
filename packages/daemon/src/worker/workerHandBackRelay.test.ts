// Worker v1, hand-back (workerHandBackRelay.ts) with a fake parent inbox and
// host: a Server re-send of what was handed back is a duplicate; a newer
// message of a conversation whose hand-back still waits is held behind it;
// a flush issues the hand-back in order (items first), stops at a refusal and
// resumes there, and never issues one twice.
import assert from "node:assert/strict";
import type { AgentMessage } from "@botiverse/raft-shared";
import { formatAgentMessageVisibleTarget } from "../agentVisibleDeliveryLedger";
import { WorkerHandBackRelay, type WorkerHandBackRelayDeps } from "./workerHandBackRelay";

const AGENT = "agent-1";

const message = (id: string, channel = "general"): AgentMessage =>
  ({ message_id: id, channel_type: "channel", channel_name: channel, sender_name: "bob", sender_type: "human", content: id }) as unknown as AgentMessage;

function fakes({ running = true }: { running?: boolean } = {}) {
  const queue: AgentMessage[] = [];
  const handed = new Set<string>();
  const log: string[] = [];
  /** What the fake host answers each delivery (by id): true, false (refused at once), or a promise it settles later. */
  const answers = new Map<string, boolean | Promise<boolean>>();
  const state = { running };
  const inbox: ReturnType<WorkerHandBackRelayDeps["inbox"]> = {
    pendingHandBack: () => queue.filter((each) => !handed.has(each.message_id!)).map((each) => ({ message: each, worker: "w1", object: formatAgentMessageVisibleTarget(each) })),
    withNote: (_agentId, each) => each,
    handedBack: (_agentId, id) => { if (id) handed.add(id); },
    serverDelivery: (_agentId, id) => (id && handed.has(id) ? "drop" : "deliver"),
    pendingFor: (_agentId, target, issued) => queue.some((each) => !handed.has(each.message_id!) && !issued.has(each.message_id ?? "") && formatAgentMessageVisibleTarget(each) === target),
  };
  const relay = new WorkerHandBackRelay({
    inbox: () => inbox,
    runningAgentIds: () => (state.running ? [AGENT] : []),
    deliverMessage: (_agentId, each, context) => {
      log.push(`deliver:${each.message_id}:${context?.deliveryId}`);
      return answers.get(each.message_id!) ?? true;
    },
    flushItems: () => { log.push("items"); },
  });
  return { relay, queue, handed, log, answers, state };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a duplicate is dropped: a re-send of a message handed back, or of one issued and not settled yet; a new one is not", async () => {
  const f = fakes();
  let take!: (taken: boolean) => void;
  f.answers.set("h-2", new Promise<boolean>((resolve) => { take = resolve; }));
  f.queue.push(message("h-1"), message("h-2"));
  f.relay.flush(AGENT);
  await settle();
  // h-1 taken by the host: handed back. h-2 issued, its answer not in yet: in flight.
  assert.deepEqual([...f.handed], ["h-1"]);
  assert.equal(f.relay.isDuplicate(AGENT, "h-1"), true, "handed back");
  assert.equal(f.relay.isDuplicate(AGENT, "h-2"), true, "issued, not settled");
  assert.equal(f.relay.isDuplicate(AGENT, "n-1"), false, "a new message");
  assert.equal(f.relay.isDuplicate(AGENT, undefined), false, "no id");
  assert.equal(f.relay.isDuplicate("agent-2", "h-2"), false, "another parent's");
  take(true);
  await settle();
  assert.equal(f.relay.isDuplicate(AGENT, "h-2"), true, "taken: handed back now");
});

test("a newer message is held behind a hand-back that still waits for the running parent, of its own conversation only; once issued, it is not held", async () => {
  const f = fakes();
  // The host refuses the hand-back at once (busy): it still waits.
  f.answers.set("h-1", false);
  f.queue.push(message("h-1"));
  f.relay.flush(AGENT);
  assert.equal(f.relay.holdsBehind(AGENT, message("n-1")), true, "same conversation: held");
  assert.equal(f.relay.holdsBehind(AGENT, message("n-2", "random")), false, "another conversation: not held");
  f.state.running = false;
  assert.equal(f.relay.holdsBehind(AGENT, message("n-1")), false, "a parent that is not running is woken by it as usual");
  f.state.running = true;
  // Issued now (the host queues it first): the newer one may follow it.
  let take!: (taken: boolean) => void;
  f.answers.set("h-1", new Promise<boolean>((resolve) => { take = resolve; }));
  f.relay.flush(AGENT);
  assert.equal(f.relay.holdsBehind(AGENT, message("n-1")), false, "issued: queued ahead of it");
  take(true);
  await settle();
  assert.equal(f.relay.holdsBehind(AGENT, message("n-1")), false, "handed back");
});

test("a flush goes in order: the items first, then each hand-back once, stopping at a refusal and resuming there; nothing while the parent is not running", async () => {
  const f = fakes({ running: false });
  f.queue.push(message("h-1"), message("h-2"), message("h-3"));
  f.relay.flush(AGENT);
  assert.deepEqual(f.log, ["items"], "not running: its next session takes them");
  f.state.running = true;
  f.log.length = 0;
  let take!: (taken: boolean) => void;
  f.answers.set("h-1", new Promise<boolean>((resolve) => { take = resolve; }));
  f.answers.set("h-2", false);
  f.relay.flush(AGENT);
  assert.deepEqual(f.log, ["items", "deliver:h-1:worker-handback:h-1", "deliver:h-2:worker-handback:h-2"], "h-2 refused: h-3 never overtakes it");
  f.log.length = 0;
  f.answers.delete("h-2");
  f.relay.flush(AGENT);
  assert.deepEqual(f.log, ["items", "deliver:h-2:worker-handback:h-2", "deliver:h-3:worker-handback:h-3"], "h-1 in flight is not issued again; it resumes at h-2");
  await settle();
  take(true);
  await settle();
  assert.deepEqual([...f.handed].sort(), ["h-1", "h-2", "h-3"]);
  f.log.length = 0;
  f.relay.flush(AGENT);
  assert.deepEqual(f.log, ["items"], "nothing left");
});
