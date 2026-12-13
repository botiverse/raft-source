// Reconciler step 9 (#proj-raft-computer:#48, rule 3 / E2, rows C14 and C15)
// on the legacy host: a process stalled with work queued is broken; reconcile
// stops it at once and the close path starts it again with the queued work,
// resuming its session. What decides is stalledWithWork (stalledWithWork.ts);
// what reaches it is the delivery, the 10-minute sweep and one stall-deadline
// timer per process (no fixed recheck interval).
//
// RED proof (reverse-verified): drop the deadline timer (armStallDeadline arms
// nothing) and the acceptance test replaces nothing at the threshold (only
// the sweep at minute 20 would); drop the delivery-hold fact and the three
// hold tests replace the process at the sweep; drop the streak cap and the
// loop test replaces a third time; drop the app-notice fact (or the
// reconcile at a refused busy notice) and the app-notice test arms no
// deadline; drop the after-turn wake at the stall stop and nothing restarts.
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asAxSurfaceText, type AgentMessage, type MachineToServerMessage } from "@botiverse/raft-shared";
import { createAgentAppInboxStore, type AgentAppInboxStore } from "./agentAppInbox";
import { AgentProcessManager } from "./agentProcessManager";
import { REMINDER_AGENT_INBOX_REGISTRY } from "./apps/reminder/inboxDefinition";
import { setDaemonFetchImplForTests } from "./daemonFetch";
import type { ParsedEvent, RuntimeDriver } from "./drivers/index";
import type { ProcessTreeEntry } from "./drivers/processTree";
import { providerLimitCredentialKey } from "./providerLimitLedger";
import { promptConfig } from "./testing/promptFixture";
import { drainAgentManagerForTests } from "./testing/agentManagerTeardown";

const AGENT = "agent-stalled-with-work";
const MIN = 60_000;
const THRESHOLD_MS = 15 * MIN;

class FakeChild extends EventEmitter {
  /** Set only for a test that reads the runtime's process tree. */
  pid?: number;
  exitCode: number | null = null;
  readonly signalCode = null;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = { write: () => true };
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    queueMicrotask(() => this.end(0));
    return true;
  }
  end(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

type Process = {
  inbox: AgentMessage[];
  sessionId: string | null;
  stallDeadlineTimer?: unknown;
  gatedSteering: { expectedTerminationReason: string | null; isIdle: boolean };
  config: Parameters<typeof providerLimitCredentialKey>[1];
  runtimeErrorDeliveryBackoff: unknown;
};

type Harness = {
  manager: AgentProcessManager;
  children: FakeChild[];
  events: Array<{ name: string; attrs: Record<string, unknown> }>;
  sent: MachineToServerMessage[];
  process: () => Process | undefined;
  internals: any;
  /** Runtime events on the newest process. */
  emit: (events: ParsedEvent[]) => Promise<void>;
  sweep: () => Promise<void>;
  /** What each spawn was started with, and every stdin write (with its mode). */
  spawnPrompts: string[];
  writes: Array<{ text: string; mode: string | undefined }>;
  /** The runtime refuses input written into a running turn (codex between steerable points). */
  refuseBusyWrites: { value: boolean };
};

let seq = 0;
function message(content: string): AgentMessage {
  seq += 1;
  return {
    channel_id: "channel-1", channel_name: "general", channel_type: "channel",
    sender_id: "user-1", sender_name: "andy", sender_type: "human",
    content, timestamp: "2026-11-05T00:00:00.000Z",
    message_id: `m-stall-${seq}`, seq,
  };
}

async function withManager(
  run: (h: Harness) => Promise<void>,
  options: {
    appInbox?: AgentAppInboxStore;
    /** The runtime's live descendants, as the silent-background-task sweep reads them (the tree is unreadable without). */
    runtimeDescendants?: () => readonly ProcessTreeEntry[];
    /** The runtime takes a native turn interrupt (Claude's control request). */
    nativeInterrupt?: boolean;
  } = {},
): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-stalled-with-work-test-"));
  const children: FakeChild[] = [];
  const parsed = new Map<string, ParsedEvent[]>();
  const spawnPrompts: string[] = [];
  const writes: Harness["writes"] = [];
  const refuseBusyWrites = { value: false };
  const driver: RuntimeDriver = {
    id: "prompt-test",
    lifecycle: { kind: "persistent", stdin: "direct", inFlightWake: "steer" },
    communication: { chat: "slock_cli", runtimeControl: "none" },
    session: { recovery: "resume_or_fresh", compaction: "reported", compactionFailure: "does_not_stick" } as const,
    model: { detectedModelsVerifiedAs: "suggestion_only" },
    supportsStdinNotification: true,
    busyDeliveryMode: "direct",
    supportsNativeStandingPrompt: true,
    buildSystemPrompt: () => asAxSurfaceText("standing"),
    spawn: (ctx) => {
      spawnPrompts.push(String(ctx.prompt ?? ""));
      const child = new FakeChild();
      if (options.runtimeDescendants) child.pid = 4242;
      children.push(child);
      return { process: child as unknown as ChildProcess };
    },
    parseLine: (line) => parsed.get(line) ?? [],
    ...(options.nativeInterrupt ? { encodeInterruptRequest: () => "{\"type\":\"interrupt\"}" } : {}),
    encodeStdinMessage: (text, _sessionId, opts) => {
      if (refuseBusyWrites.value && opts?.mode === "busy") return null;
      writes.push({ text, mode: opts?.mode });
      return text;
    },
  };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.includes("/internal/computer/runners/") && method === "POST") {
      return Response.json({ apiKey: "sk_agent_prompt_test", credentialId: "prompt-test" }, { status: 201 });
    }
    if (url.includes("/internal/computer/runners/") && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  setDaemonFetchImplForTests(fetch as never);
  // The sweep interval is faked too: it runs every 10 minutes, so a
  // replacement at minute 15 can only come from the stall deadline.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const sent: MachineToServerMessage[] = [];
  const manager = new AgentProcessManager((msg) => sent.push(msg), "sk_machine_test", {
    dataDir, slockHome: dataDir, runtimeSessionHomeDir: dataDir,
    daemonVersion: "1.0.1-test", computerVersion: "2.0.1-test",
    serverUrl: "https://raft.example.test", driverResolver: () => driver,
    runtimeStartScheduler: { minStartIntervalMs: 0 },
    ...(options.appInbox ? { appInboxForAgent: () => options.appInbox! } : {}),
    ...(options.runtimeDescendants ? { readRuntimeDescendants: async () => options.runtimeDescendants!() } : {}),
  });
  const events: Harness["events"] = [];
  const internals = manager as any;
  const recordDaemonEvent = internals.recordDaemonEvent.bind(manager);
  internals.recordDaemonEvent = (name: string, attrs: Record<string, unknown>, ...rest: unknown[]) => {
    events.push({ name, attrs });
    recordDaemonEvent(name, attrs, ...rest);
  };
  let line = 0;
  const emit = async (parsedEvents: ParsedEvent[]) => {
    const key = `line-${line++}`;
    parsed.set(key, parsedEvents);
    children.at(-1)!.stdout.emit("data", Buffer.from(`${key}\n`));
    await settle();
  };
  try {
    await run({
      manager,
      children,
      events,
      sent,
      internals,
      process: () => internals.agents.get(AGENT),
      emit,
      spawnPrompts,
      writes,
      refuseBusyWrites,
      sweep: async () => {
        await internals.sweepColdIdleRuntimes();
        await settle();
      },
    });
  } finally {
    vi.useRealTimers();
    await drainAgentManagerForTests(manager);
    try {
      await manager.stopAll();
    } finally {
      fetch.mockRestore();
      setDaemonFetchImplForTests(undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  }
}

/** Lets real I/O (session files, credential mint) settle without moving the fake clock. */
async function settle(until: () => boolean = () => false, realMs = 100): Promise<void> {
  const deadline = performance.now() + realMs;
  while (!until() && performance.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

/** A started process in a turn (a session, a first event), `queued` delivered behind it. */
async function startBusyWithQueued(h: Harness, queued: AgentMessage[], config: { openToolCap?: boolean } = {}): Promise<Process> {
  await h.manager.startAgent(AGENT, promptConfig({ name: AGENT, displayName: AGENT, sessionId: "session-1", ...config }));
  await h.emit([{ kind: "session_init", sessionId: "session-1" }]);
  for (const each of queued) await h.manager.deliverMessage(AGENT, each);
  await settle();
  const ap = h.process()!;
  expect(ap.gatedSteering.isIdle, "precondition: a turn is under way").toBe(false);
  expect(ap.inbox.map((each) => each.message_id), "precondition: the deliveries wait in the inbox").toEqual(queued.map((each) => each.message_id));
  return ap;
}

const named = (h: Harness, name: string) => h.events.filter((event) => event.name === name).map((event) => event.attrs);
const replacements = (h: Harness) => named(h, "daemon.runtime.stall.recovery_action");

test("acceptance: stalled past the threshold with queued messages, replaced at the threshold by the stall deadline; the messages reach the new process once each", async () => {
  await withManager(async (h) => {
    const queued = [message("first queued"), message("second queued")];
    const t0 = Date.now();
    await startBusyWithQueued(h, queued);
    expect(h.process()!.stallDeadlineTimer, "the delivery arms one deadline").toBeDefined();

    await advance(THRESHOLD_MS - 1 - (Date.now() - t0));
    expect(h.children[0]!.killedSignals, "not yet past the threshold").toEqual([]);
    expect(replacements(h)).toEqual([]);

    await advance(1);
    await settle(() => h.children.length > 1, 2_000);
    expect(h.children[0]!.killedSignals, "killed without waiting for idle (E2)").toEqual(["SIGTERM"]);
    expect(h.children.length, "started again for the queued work").toBe(2);
    expect(replacements(h)).toEqual([expect.objectContaining({ trigger: "stall_deadline", streak: 1, action: "terminate_for_restart" })]);
    expect(Date.now() - t0, "at the threshold, not at a poll").toBe(THRESHOLD_MS);

    await h.emit([{ kind: "session_init", sessionId: "session-1" }]);
    const next = h.process()!;
    expect(next.sessionId, "the session is resumed").toBe("session-1");
    expect(next.inbox.map((each) => each.message_id), "every queued message, once, in order").toEqual(queued.map((each) => each.message_id));
  });
});

test("progress re-arms the deadline: the threshold counts from the last progress", async () => {
  await withManager(async (h) => {
    const t0 = Date.now();
    await startBusyWithQueued(h, [message("queued")]);
    await advance(10 * MIN);
    await h.emit([{ kind: "thinking", text: "still thinking" }]);
    await advance(THRESHOLD_MS - 10 * MIN);
    expect(h.children[0]!.killedSignals, "the deadline that fired found recent progress").toEqual([]);
    await advance(10 * MIN - 1);
    expect(h.children[0]!.killedSignals).toEqual([]);
    await advance(1);
    expect(h.children[0]!.killedSignals, "15 minutes after the last progress").toEqual(["SIGTERM"]);
    expect(Date.now() - t0).toBe(10 * MIN + THRESHOLD_MS);
  });
});

test("an open tool still doing work is not replaced", async () => {
  await withManager(async (h) => {
    await startBusyWithQueued(h, []);
    await h.emit([{ kind: "tool_call", name: "bash", input: { command: "make build" }, callId: "call-1" }]);
    await h.manager.deliverMessage(AGENT, message("queued behind the build"));
    await settle();
    // What the runtime says of the open tool: its command still runs.
    h.internals.agents.get(AGENT).runtime.emitToolDiagnosticSnapshots = () => [{
      toolExecutionInstanceId: "tool-execution-1",
      runtimeToolCallId: "call-1",
      toolPending: true,
      progressState: "stale",
      negativeEvidenceBucket: "none",
      classification: "running_no_observed_progress",
      processLiveness: "alive",
    }];
    await advance(45 * MIN);
    await h.sweep();
    expect(h.children[0]!.killedSignals).toEqual([]);
    expect(h.children.length).toBe(1);
    expect(named(h, "daemon.runtime.stall.open_tool_recovery").map((attrs) => attrs.decision)).toContain("alive_silent_blocked");
  });
});

// #proj-raft-computer:#183: a Claude sub-agent (`Agent` tool call) whose
// background task the silent-task sweep presumed ended (silent an hour, no
// live descendant) left its call open, and the open call blocked the stall
// replacement for hours with messages queued.
const AGENT_CALL = "toolu_agent_1";
async function startSubagentWithQueued(h: Harness, extraOpenCalls: ParsedEvent[] = []): Promise<void> {
  await startBusyWithQueued(h, []);
  await h.emit([{ kind: "tool_call", name: "Agent", input: { description: "look around" }, callId: AGENT_CALL }]);
  await h.emit([{
    kind: "subagent_progress", source: "claude_task_lifecycle", phase: "started",
    taskId: "task-agent-1", parentToolUseId: AGENT_CALL, subagentType: "general-purpose", taskKind: "agent",
  }]);
  if (extraOpenCalls.length > 0) await h.emit(extraOpenCalls);
  await h.manager.deliverMessage(AGENT, message("queued behind the sub-agent"));
  await settle();
}

test("#183 (a): an open sub-agent call whose task was presumed ended holds no live work: replaced, resuming the session", async () => {
  await withManager(async (h) => {
    await startSubagentWithQueued(h);
    await advance(65 * MIN);
    await h.sweep();
    await settle(() => h.children.length > 1, 2_000);
    expect(named(h, "daemon.runtime.background_task.presumed_ended")).toEqual([
      expect.objectContaining({ task_kind: "agent", removed: true, descendants_alive: 0 }),
    ]);
    expect(named(h, "daemon.runtime.stall.open_tool_recovery").map((attrs) => attrs.decision)).toContain("subagent_presumed_ended");
    expect(h.children[0]!.killedSignals, "the stall replacement ran").toEqual(["SIGTERM"]);
    expect(h.children.length).toBe(2);
    await h.emit([{ kind: "session_init", sessionId: "session-1" }]);
    expect(h.process()!.sessionId, "the session is resumed").toBe("session-1");
    expect(h.process()!.inbox.map((each) => each.content)).toEqual(["queued behind the sub-agent"]);
  }, { runtimeDescendants: () => [] });
});

test("#183 (b): the same, with a Bash call open beside it: not replaced", async () => {
  await withManager(async (h) => {
    await startSubagentWithQueued(h, [{ kind: "tool_call", name: "Bash", input: { command: "make build" }, callId: "call-bash" }]);
    await advance(65 * MIN);
    await h.sweep();
    await advance(30 * MIN);
    await h.sweep();
    expect(named(h, "daemon.runtime.background_task.presumed_ended")).toEqual([
      expect.objectContaining({ task_kind: "agent", removed: true, descendants_alive: 0 }),
    ]);
    expect(named(h, "daemon.runtime.stall.open_tool_recovery").map((attrs) => attrs.decision)).not.toContain("subagent_presumed_ended");
    expect(h.children[0]!.killedSignals).toEqual([]);
    expect(h.children.length).toBe(1);
  }, { runtimeDescendants: () => [] });
});

test("#183 (c): a sub-agent whose task was not presumed ended (a live descendant): not replaced", async () => {
  await withManager(async (h) => {
    // The tree holds a process with no readable start time: it may be the sub-agent's work, so the task is kept.
    await startSubagentWithQueued(h);
    await advance(65 * MIN);
    await h.sweep();
    await advance(30 * MIN);
    await h.sweep();
    expect(named(h, "daemon.runtime.background_task.presumed_ended").every((attrs) => attrs.removed === false)).toBe(true);
    expect(named(h, "daemon.runtime.stall.open_tool_recovery").map((attrs) => attrs.decision)).not.toContain("subagent_presumed_ended");
    expect(h.children[0]!.killedSignals).toEqual([]);
    expect(h.children.length).toBe(1);
  }, { runtimeDescendants: () => [{ pid: 5151, pgid: 5151 }] });
});

test("stalled without queued messages is only a fact (C15): not replaced, no deadline", async () => {
  await withManager(async (h) => {
    const ap = await startBusyWithQueued(h, []);
    expect(ap.stallDeadlineTimer).toBeUndefined();
    await advance(2 * 60 * MIN);
    expect(h.children[0]!.killedSignals).toEqual([]);
    expect(replacements(h)).toEqual([]);
  });
});

// Production (Computer 1.25.4): a reminder hit a busy turn, the runtime
// refused the busy write and the busy flag could not be cleared, so the
// notice waited for a turn end that never came. With no message queued the
// silent turn was only a fact (C15): the agent sat behind it for good.
test("stalled past the threshold with only an app Inbox notice waiting (no messages): replaced at the threshold, the notice reaches the new process", async () => {
  const store = createAgentAppInboxStore({ registry: REMINDER_AGENT_INBOX_REGISTRY });
  await withManager(async (h) => {
    const t0 = Date.now();
    await startBusyWithQueued(h, []);
    expect(h.process()!.stallDeadlineTimer, "precondition: no queued work, no deadline").toBeUndefined();

    h.refuseBusyWrites.value = true;
    const minted = store.mint({
      appId: "system.reminder",
      notificationClass: "due",
      sourceRef: { kind: "reminder", id: "11111111-1111-4111-8111-111111111111", revision: "1" },
    });
    if (!minted.ok) throw new Error("failed to mint the reminder item");
    expect(await h.manager.notifyAgentAppInbox(AGENT, minted.item), "the busy write is refused").toBe(false);
    expect(named(h, "daemon.agent.app_inbox_notice").map((attrs) => attrs.outcome)).toEqual(["write_failed"]);
    expect(h.process()!.stallDeadlineTimer, "the refused notice arms one deadline").toBeDefined();

    await advance(THRESHOLD_MS - 1 - (Date.now() - t0));
    expect(h.children[0]!.killedSignals, "not yet past the threshold").toEqual([]);

    await advance(1);
    await settle(() => h.children.length > 1, 2_000);
    expect(h.children[0]!.killedSignals, "killed without waiting for idle (E2)").toEqual(["SIGTERM"]);
    expect(replacements(h)).toEqual([expect.objectContaining({ trigger: "stall_deadline", streak: 1, app_inbox_notice_waiting: true })]);
    expect(h.children.length, "started again for the waiting notice").toBe(2);
    expect(named(h, "daemon.agent.app_inbox_notice").map((attrs) => attrs.outcome)).toEqual(["write_failed", "restart_requested"]);
    expect(named(h, "daemon.agent.app_inbox_notice").at(-1)).toMatchObject({ item_id: minted.item.itemId, busy_retry_attempts: 1 });
    expect(h.spawnPrompts.at(-1), "the restart carries the notice").toContain("App items pending: 1");

    await h.emit([{ kind: "session_init", sessionId: "session-1" }]);
    expect(h.process()!.sessionId, "the session is resumed").toBe("session-1");
  }, { appInbox: store });
});

test("an app notice that is advisory, or whose item the agent acknowledged in its turn, is no queued work: not replaced", async () => {
  for (const variant of ["advisory", "acknowledged"] as const) {
    const store = createAgentAppInboxStore({ registry: REMINDER_AGENT_INBOX_REGISTRY });
    await withManager(async (h) => {
      await startBusyWithQueued(h, []);
      h.refuseBusyWrites.value = true;
      const minted = store.mint({
        appId: "system.reminder",
        notificationClass: "due",
        sourceRef: { kind: "reminder", id: "11111111-1111-4111-8111-111111111111", revision: "1" },
      });
      if (!minted.ok) throw new Error("failed to mint the reminder item");
      expect(await h.manager.notifyAgentAppInbox(AGENT, minted.item, variant === "advisory" ? { startStoppedAgent: false } : undefined)).toBe(false);
      if (variant === "acknowledged") expect(store.ack(minted.item.itemId)).toBe(true);
      await advance(THRESHOLD_MS);
      await h.sweep();
      expect(h.children[0]!.killedSignals, variant).toEqual([]);
      expect(replacements(h), variant).toEqual([]);
    }, { appInbox: store });
  }
});

const HOLDS: Array<{ hold: string; apply: (h: Harness, ap: Process) => void }> = [
  {
    hold: "provider_limit",
    apply: (h, ap) => h.internals.lifecycleRecords.setProviderLimit(providerLimitCredentialKey(AGENT, ap.config), {
      attempts: 1, reason: "rate_limited", untilMs: Date.now() + 3 * 60 * MIN, providerLimitKind: "quota_exhausted", recordedAtMs: Date.now(),
    }),
  },
  {
    hold: "credential_invalid",
    apply: (h, ap) => h.internals.lifecycleRecords.providerLimitLedger.recordInvalid(
      providerLimitCredentialKey(AGENT, ap.config),
      { invalidReason: "user_reauth", recordedAtMs: Date.now() },
      { host: "legacy", agentId: AGENT },
    ),
  },
  {
    hold: "runtime_error_backoff",
    apply: (_h, ap) => {
      ap.runtimeErrorDeliveryBackoff = { kind: "backing_off", attempts: 1, reason: "provider_connection", untilMs: Date.now() + 3 * 60 * MIN, timer: null };
    },
  },
];

test.each(HOLDS)("held deliveries ($hold) with queued messages past the threshold are not stalled", async ({ apply }) => {
  await withManager(async (h) => {
    const ap = await startBusyWithQueued(h, [message("queued before the hold")]);
    apply(h, ap);
    await advance(40 * MIN);
    await h.sweep();
    expect(h.children[0]!.killedSignals, "a hold makes no progress by design").toEqual([]);
    expect(replacements(h)).toEqual([]);
  });
});

test("two stalled replacements in a row: the third stall gives up (traced, shown once); progress in between resets the streak", async () => {
  await withManager(async (h) => {
    await startBusyWithQueued(h, [message("one"), message("two")]);
    // Each replacement resumes the session, says so, and stalls again.
    for (const n of [1, 2]) {
      await advance(THRESHOLD_MS);
      await settle(() => h.children.length > n, 2_000);
      expect(h.children.length, `replacement ${n}`).toBe(n + 1);
      await h.emit([{ kind: "session_init", sessionId: "session-1" }]);
    }
    expect(replacements(h).map((attrs) => attrs.streak)).toEqual([1, 2]);

    await advance(THRESHOLD_MS);
    await h.sweep();
    await advance(THRESHOLD_MS);
    expect(h.children.length, "no third replacement").toBe(3);
    expect(h.children[2]!.killedSignals).toEqual([]);
    expect(named(h, "daemon.agent.stalled_recovery.gave_up")).toEqual([expect.objectContaining({ streak: 2, queued_messages_count: 2 })]);
    const shown = h.sent.filter((msg) => msg.type === "agent:activity" && (msg as { detail?: string }).detail?.includes("stalled repeatedly with queued messages; restart it to retry"));
    expect(shown.length, "shown once").toBe(1);

    // Model output: the streak ends, and the next stall is replaced again.
    await h.emit([{ kind: "text", text: "back" }]);
    await advance(THRESHOLD_MS);
    await settle(() => h.children.length > 3, 2_000);
    expect(h.children.length).toBe(4);
    expect(replacements(h).map((attrs) => attrs.streak)).toEqual([1, 2, 1]);
  });
});

// #proj-raft-computer:#183 step 2, the open tool cap: a Claude-shaped
// (direct-stdin) turn whose open Bash call has been silent for 3 hours while
// messages wait is stopped (the turn, never the session), once, and the
// agent's next input leads with one Raft line. Off (the Server's
// `openToolCap` absent), an empty inbox or less than 3 hours: nothing.
describe("open tool cap", () => {
  const HOUR = 60 * MIN;
  const CAP_LINE = "Your previous turn was stopped by Raft: tool call Bash (call-bash-1) was silent for 3 h while 1 message waited. Its result is unknown; check or re-run it before relying on it.";

  /** A turn with an open Bash call the runtime says still runs, one message queued behind it; returns when the call went silent. */
  async function busyOnSilentBash(h: Harness, options: { openToolCap: boolean; queue: boolean }): Promise<number> {
    await startBusyWithQueued(h, [], options.openToolCap ? { openToolCap: true } : {});
    await h.emit([{ kind: "tool_call", name: "Bash", input: { command: "sleep 99999" }, callId: "call-bash-1" }]);
    const silentFrom = Date.now();
    h.internals.agents.get(AGENT).runtime.emitToolDiagnosticSnapshots = () => [{
      toolExecutionInstanceId: "tool-execution-1",
      runtimeToolCallId: "call-bash-1",
      toolPending: true,
      progressState: "stale",
      negativeEvidenceBucket: "none",
      classification: "running_no_observed_progress",
      processLiveness: "alive",
    }];
    if (options.queue) await h.manager.deliverMessage(AGENT, message("queued behind the silent call"));
    await settle();
    return silentFrom;
  }

  const capInterrupts = (h: Harness) => named(h, "daemon.runtime.stall.cap_interrupt");

  test("silent 3 h with a message queued: the turn is restarted at the cap by the deadline, traced once, and the restart's input leads with the line", async () => {
    await withManager(async (h) => {
      const silentFrom = await busyOnSilentBash(h, { openToolCap: true, queue: true });
      await advance(3 * HOUR - 1 - (Date.now() - silentFrom));
      expect(h.children[0]!.killedSignals, "not before the cap").toEqual([]);
      expect(capInterrupts(h)).toEqual([]);

      await advance(1);
      await settle(() => h.children.length > 1, 2_000);
      expect(Date.now() - silentFrom, "at the cap, not at a sweep").toBe(3 * HOUR);
      expect(h.children[0]!.killedSignals, "the runtime has no native interrupt: the turn interrupt restarts it").toEqual(["SIGTERM"]);
      expect(named(h, "daemon.agent.turn_interrupt")).toEqual([expect.objectContaining({ outcome: "restarted", method: "restart", source: "open_tool_cap", tool: "Bash" })]);
      expect(replacements(h), "not a stall replacement").toEqual([]);
      expect(capInterrupts(h)).toEqual([expect.objectContaining({
        host: "legacy", tool_kind: "Bash", queued_count: 1, method: "restart", silent_ms_bucket: expect.any(String),
      })]);
      expect(JSON.stringify(capInterrupts(h)), "the tool's name only, never its arguments").not.toContain("sleep 99999");
      expect(h.children.length, "started again for the queued message").toBe(2);
      expect(h.spawnPrompts.at(-1)!.startsWith(CAP_LINE), "the next input leads with the line").toBe(true);
      expect(h.spawnPrompts.at(-1)).toContain("queued behind the silent call");

      await h.emit([{ kind: "session_init", sessionId: "session-1" }]);
      expect(h.process()!.sessionId, "the session is kept").toBe("session-1");
      await advance(4 * HOUR);
      expect(capInterrupts(h), "once").toHaveLength(1);
      expect(h.writes.filter((write) => write.text.includes("Your previous turn was stopped by Raft")), "the line is not written again").toEqual([]);
    });
  });

  test("a runtime with a native interrupt: the turn ends in place and the queued message's delivery leads with the line", async () => {
    await withManager(async (h) => {
      const silentFrom = await busyOnSilentBash(h, { openToolCap: true, queue: true });
      await advance(3 * HOUR - (Date.now() - silentFrom));
      await h.emit([{ kind: "turn_end", sessionId: "session-1", interrupted: true }]);
      await settle(() => capInterrupts(h).length > 0, 2_000);
      expect(h.children.length, "the process is kept").toBe(1);
      expect(h.children[0]!.killedSignals).toEqual([]);
      expect(capInterrupts(h)).toEqual([expect.objectContaining({ method: "native", tool_kind: "Bash", queued_count: 1 })]);
      const delivered = h.writes.filter((write) => write.text.includes("queued behind the silent call"));
      expect(delivered.length).toBeGreaterThan(0);
      expect(delivered.at(-1)!.text.startsWith(CAP_LINE), "the delivery leads with the line").toBe(true);
    }, { nativeInterrupt: true });
  });

  test("once per turn: a delivery (another reconcile) while the native interrupt is in flight stops nothing more", async () => {
    await withManager(async (h) => {
      const silentFrom = await busyOnSilentBash(h, { openToolCap: true, queue: true });
      await advance(3 * HOUR - (Date.now() - silentFrom));
      expect(named(h, "daemon.agent.turn_interrupt.native_fallback"), "precondition: the interrupt waits for the turn's end").toEqual([]);
      await h.manager.deliverMessage(AGENT, message("arrives while the interrupt waits"));
      await h.sweep();
      await h.emit([{ kind: "turn_end", sessionId: "session-1", interrupted: true }]);
      await settle(() => capInterrupts(h).length > 0, 2_000);
      expect(named(h, "daemon.agent.turn_interrupt"), "one stop").toHaveLength(1);
      expect(capInterrupts(h)).toHaveLength(1);
      expect(h.children.length).toBe(1);
    }, { nativeInterrupt: true });
  });

  test("the Server's openToolCap off: nothing at the cap or after", async () => {
    await withManager(async (h) => {
      await busyOnSilentBash(h, { openToolCap: false, queue: true });
      await advance(4 * HOUR);
      await h.sweep();
      expect(h.children[0]!.killedSignals).toEqual([]);
      expect(capInterrupts(h)).toEqual([]);
      expect(named(h, "daemon.agent.turn_interrupt")).toEqual([]);
    });
  });

  test("no message queued: nothing", async () => {
    await withManager(async (h) => {
      await busyOnSilentBash(h, { openToolCap: true, queue: false });
      await advance(4 * HOUR);
      await h.sweep();
      expect(h.children[0]!.killedSignals).toEqual([]);
      expect(capInterrupts(h)).toEqual([]);
    });
  });

  test("silent 2 h 59 min: nothing yet", async () => {
    await withManager(async (h) => {
      const silentFrom = await busyOnSilentBash(h, { openToolCap: true, queue: true });
      await advance(3 * HOUR - MIN - (Date.now() - silentFrom));
      await h.sweep();
      expect(h.children[0]!.killedSignals).toEqual([]);
      expect(capInterrupts(h)).toEqual([]);
      expect(named(h, "daemon.agent.turn_interrupt")).toEqual([]);
    });
  });
});
