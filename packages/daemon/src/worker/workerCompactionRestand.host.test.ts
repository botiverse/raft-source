// #raft-airwing-1:#33: on a launch with no native standing-prompt carrier
// (`standingPromptInFirstInput`, Cursor today), a completed compaction sends
// the Worker's standing prompt again, unchanged, after Sage's lead-in.
import assert from "node:assert/strict";
import type { Session } from "@botiverse/oar";
import { setAgentProxyWorkerScope } from "../agentCredentialProxy";
import type { OarLaunch } from "../agentHost/oarLaunch";
import { until } from "../testing/oarAgentHostHarness";
import { fixture, inTask, task7, type Fixture } from "../testing/workerHost.fixture";
import { COMPACTION_RESTAND_LEAD_IN } from "./workerCompactionRestand";
import { WorkerHost } from "./workerHost";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";
import { workerStandingPrompt } from "./workerPrompt";

const LEAD_IN = "[Raft notice: Your conversation was compacted, so your standing instructions follow again, unchanged. Nothing new is asked of you: carry on with what you were doing.]";

type Listener = (event: Parameters<Parameters<Session["events"]>[0]>[0]) => void;

/**
 * A WorkerHost over the fixture's scripted runtime, its launch with or without
 * a native carrier, whose session's events a test can add to (`compacted`)
 * and whose steers it records (`steers`; `refuseSteers` answers them rejected).
 */
function restandHost(f: Fixture, { carrier }: { carrier: boolean }) {
  const listeners = new Set<Listener>();
  const steers: string[] = [];
  let session: Session | null = null;
  let seq = 1_000_000;
  const control = { refuseSteers: false };
  const workers = new WorkerHost({
    ...f.deps,
    prepareLaunch: async (ctx) => {
      const launch = await f.deps.prepareLaunch!(ctx);
      if (carrier) return launch;
      // As Cursor's: no systemPrompt or appendSystemPrompt, the standing prompt in the first input.
      const { systemPrompt: _carried, ...options } = launch.options;
      return { ...launch, options, standingPromptInFirstInput: true } satisfies OarLaunch;
    },
    openSession: async (launch) => {
      const opened = await f.deps.openSession!(launch);
      session = opened;
      return new Proxy(opened, {
        get(target, key) {
          if (key === "events") {
            return (listener: Listener, options?: Parameters<Session["events"]>[1]) => {
              listeners.add(listener);
              const unsubscribe = target.events(listener, options);
              return () => { listeners.delete(listener); unsubscribe(); };
            };
          }
          if (key === "steer") {
            return async (input: string, options?: Parameters<NonNullable<Session["steer"]>>[1]) => {
              steers.push(input);
              if (control.refuseSteers) return { kind: "rejected", code: "no_active_turn", reason: "refused by the test", seq: 0, requestId: "test" };
              return target.steer!(input, options);
            };
          }
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    },
  });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  const compacted = (outcome: "completed" | "failed" | "aborted") => {
    assert.ok(session, "a session is open");
    const event = { kind: "compaction_ended", outcome, sessionId: session.id, agentPath: [], seq: seq++ } as unknown as Parameters<Listener>[0];
    for (const listener of [...listeners]) listener(event);
  };
  const idle = () => session?.status().value.kind === "idle";
  return { workers, steers, compacted, idle, control };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test("the lead-in is Sage's line, word for word (#33 msg 36e5fb8a)", () => {
  assert.equal(COMPACTION_RESTAND_LEAD_IN, LEAD_IN);
});

test("a compaction mid-turn, no native carrier: the lead-in, an empty line, then the standing prompt byte for byte, steered in with nothing after it", async () => {
  const f = await fixture();
  const host = restandHost(f, { carrier: false });
  try {
    await host.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workerInputs.length === 1, "its first turn");
    const standing = workerStandingPrompt({ parentHandle: "oar-agent" });
    assert.ok(f.workerInputs[0]!.startsWith(`${standing}\n\n`), "its first input carried the standing prompt");
    host.compacted("completed");
    await until(() => host.steers.length === 1, "the re-send steered into its turn");
    const steered = host.steers[0]!;
    assert.ok(steered.startsWith(`${LEAD_IN}\n\n`), steered.slice(0, 300));
    assert.equal(steered.slice(`${LEAD_IN}\n\n`.length), standing, "the part after the lead-in is the source string, byte for byte");
    // Taken by the turn: the next input carries nothing extra.
    f.release();
    await until(host.idle, "its turn's end");
    host.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    await until(() => f.workerInputs.length === 2, "its next input");
    assert.ok(!f.workerInputs[1]!.includes(LEAD_IN), f.workerInputs[1]);
  } finally {
    f.release();
    await host.workers.stopAll();
    await f.cleanup();
  }
});

test("a compaction while idle, no native carrier: the next input is lead-in, empty line, standing prompt, section break, the input; the one after it is the input alone", async () => {
  const f = await fixture();
  const host = restandHost(f, { carrier: false });
  try {
    await host.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1 && host.idle(), "its first turn's end");
    host.compacted("completed");
    await settle();
    assert.equal(host.steers.length, 0, "no turn open: nothing steered");
    assert.equal(f.workerInputs.length, 1, "no turn of its own for it");
    host.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    await until(() => f.workerInputs.length === 2 && host.idle(), "its next turn");
    const standing = workerStandingPrompt({ parentHandle: "oar-agent" });
    const head = `${LEAD_IN}\n\n${standing}\n\n`;
    const next = f.workerInputs[1]!;
    assert.ok(next.startsWith(head), next.slice(0, 300));
    assert.equal(next.slice(`${LEAD_IN}\n\n`.length, `${LEAD_IN}\n\n`.length + standing.length), standing, "byte for byte");
    assert.match(next.slice(head.length), /\[target=#general:#7/, "then the input as usual");
    host.workers.deliverDelegated("agent-1", { ...inTask("t-2"), seq: 102 });
    await until(() => f.workerInputs.length === 3, "the input after it");
    assert.ok(!f.workerInputs[2]!.includes(LEAD_IN), "sent once: the mark cleared when that input landed");
  } finally {
    f.release();
    await host.workers.stopAll();
    await f.cleanup();
  }
});

test("a mid-turn steer the runtime refuses: the re-send goes ahead of the next input instead", async () => {
  const f = await fixture();
  const host = restandHost(f, { carrier: false });
  try {
    await host.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workerInputs.length === 1, "its first turn");
    host.control.refuseSteers = true;
    host.compacted("completed");
    await until(() => host.steers.length === 1, "the steer tried");
    host.control.refuseSteers = false;
    f.release();
    await until(host.idle, "its turn's end");
    host.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    await until(() => f.workerInputs.length === 2, "its next input");
    assert.ok(f.workerInputs[1]!.startsWith(`${LEAD_IN}\n\n${workerStandingPrompt({ parentHandle: "oar-agent" })}\n\n`), f.workerInputs[1]!.slice(0, 300));
  } finally {
    f.release();
    await host.workers.stopAll();
    await f.cleanup();
  }
});

for (const { name, carrier, outcome } of [
  { name: "a failed compaction, no native carrier", carrier: false, outcome: "failed" as const },
  { name: "an aborted compaction, no native carrier", carrier: false, outcome: "aborted" as const },
  { name: "a completed compaction on a launch with a native carrier", carrier: true, outcome: "completed" as const },
]) {
  test(`${name}: nothing is sent, mid-turn or with the next input`, async () => {
    const f = await fixture();
    const host = restandHost(f, { carrier });
    try {
      await host.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => f.workerInputs.length === 1, "its first turn");
      host.compacted(outcome);
      await settle();
      assert.equal(host.steers.length, 0, "nothing steered");
      f.release();
      await until(host.idle, "its turn's end");
      host.compacted(outcome);
      host.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
      await until(() => f.workerInputs.length === 2, "its next input");
      assert.ok(!f.workerInputs[1]!.includes(LEAD_IN), f.workerInputs[1]);
    } finally {
      f.release();
      await host.workers.stopAll();
      await f.cleanup();
    }
  });
}
