import assert from "node:assert/strict";
import { test } from "vitest";
import type { ScriptedTask } from "@botiverse/oar/testing";
import { BACKGROUND_TASK_SILENT_MS } from "../backgroundTaskHealth";
import { codexShared, harness, message, request, sleep, until, type Harness } from "../testing/oarAgentHostHarness";

function rows(h: Harness): Array<Record<string, unknown>> {
  return h.framesOf("agent:activity").flatMap((frame) => (frame.entries ?? []).flatMap((entry) => {
    const row = entry as { kind: string; title?: string; subagent?: Record<string, unknown> };
    return row.kind === "system" && row.subagent ? [{ detail: row.title, ...row.subagent }] : [];
  }));
}

type TaskSpec = { taskType: "agent" | "shell" | "tool" | "workflow" | "other"; description?: string; background?: boolean };

function withTask(run: (task: (spec: TaskSpec) => ScriptedTask) => Promise<void> | void) {
  return harness({
    turn: async (turn) => {
      await run((spec) => turn.task(spec));
    },
  });
}

function stopTaskOn(h: Harness, stop: (taskId: string) => Promise<unknown>): void {
  const agent = (h.host as unknown as { agents: Map<string, { session: object }> }).agents.values().next().value!;
  Object.defineProperty(agent.session, "stopTask", { value: stop, configurable: true });
}

test("a sub-agent's life shows as rows; a shell task doesn't", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const h = await withTask(async (task) => {
    const shell = task({ taskType: "shell", description: "ls" });
    shell.end("completed");
    const agent = task({ taskType: "agent", description: "look around" });
    agent.update({ status: "running" });
    agent.end("completed");
    const failed = task({ taskType: "agent" });
    failed.end("failed");
    release();
  });
  try {
    await h.host.start(request());
    await held;
    await until(() => rows(h).length >= 5, "the rows");
    const shown = rows(h);
    assert.deepEqual(shown.map((row) => [row.phase, row.outcome]), [
      ["started", undefined],
      ["progress", undefined],
      ["notification", "done"],
      ["started", undefined],
      ["notification", "failed"],
    ]);
    assert.equal(typeof shown[0]!.taskId, "string");
    assert.equal(shown[0]!.taskId, shown[2]!.taskId);
    assert.equal(shown[0]!.detail, "Subagent started");
  } finally {
    await h.cleanup();
  }
});

test("background sub-agent keeps the agent working after turn end, then returns to idle when it finishes", async () => {
  let task!: ScriptedTask;
  const h = await withTask((start) => {
    task = start({ taskType: "agent", background: true });
  });
  try {
    await h.host.start(request());
    await until(() => rows(h).length >= 1, "the sub-agent started");
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "subagent_activity", "the turn ended while waiting");
    const waiting = h.framesOf("agent:activity").at(-1)!;
    assert.equal(waiting.detailKind, "subagent_activity");
    assert.equal(waiting.detail, "Waiting for 1 background task");
    assert.ok((waiting.entries ?? []).some((e) => (e as { kind: string; detail?: string; detailKind?: string }).kind === "status" && (e as { detail?: string }).detail === "Waiting for 1 background task" && (e as { detailKind?: string }).detailKind === "subagent_activity"));
    task.end("completed");
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "idle", "back to idle once the sub-agent ends");
    const frame = h.framesOf("agent:activity").at(-1)!;
    assert.equal(frame.detailKind, "idle");
    assert.equal(frame.detail, "Idle");
    assert.equal(rows(h).at(-1)!.outcome, "done");
  } finally {
    await h.cleanup();
  }
});

test("a row's frame keeps a typed runtime error: the owner still sees what to do", async () => {
  let task!: ScriptedTask;
  const h = await withTask((start) => {
    task = start({ taskType: "agent", background: true });
    throw new Error("the turn failed");
  });
  try {
    await h.host.start(request());
    await until(() => rows(h).length >= 1, "the sub-agent started");
    await until(() => h.framesOf("agent:activity").some((frame) => frame.detailKind === "runtime_error"), "the failure");
    const failure = h.framesOf("agent:activity").filter((frame) => frame.detailKind === "runtime_error").at(-1)!;
    task.end("completed");
    await until(() => rows(h).length >= 2, "its end");
    const frame = h.framesOf("agent:activity").at(-1)!;
    assert.equal(frame.detailKind, failure.detailKind);
    assert.deepEqual((frame as { runtimeError?: unknown }).runtimeError, (failure as { runtimeError?: unknown }).runtimeError);
  } finally {
    await h.cleanup();
  }
});

test("Stop: what the runtime answers, and a task it isn't running", async () => {
  let task!: ScriptedTask;
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => { finish = resolve; });
  const h = await withTask(async (start) => {
    task = start({ taskType: "agent", background: true });
    await hold;
  });
  try {
    await h.host.start(request());
    await until(() => rows(h).length >= 1, "the sub-agent started");
    const agentId = request().agentId;

    assert.equal(await h.host.interruptSubagent(agentId, task.taskId), "unsupported", "a runtime with no stopTask: Grok, Qwen");

    const asked: string[] = [];
    stopTaskOn(h, async (taskId) => {
      asked.push(taskId);
      return { kind: "accepted" };
    });
    assert.equal(await h.host.interruptSubagent(agentId, "no-such-task"), "not_running", "not asked of the runtime: it may accept an unknown id");
    assert.deepEqual(asked, []);
    assert.equal(await h.host.interruptSubagent(agentId, task.taskId), "interrupted");
    assert.deepEqual(asked, [task.taskId]);
    assert.equal(rows(h).length, 1, "accepted ends nothing: the runtime's own end does");

    stopTaskOn(h, async () => ({ kind: "rejected", code: "no_active_turn" }));
    assert.equal(await h.host.interruptSubagent(agentId, task.taskId), "not_running");
    stopTaskOn(h, async () => ({ kind: "rejected", code: "unsupported" }));
    assert.equal(await h.host.interruptSubagent(agentId, task.taskId), "unsupported");
    stopTaskOn(h, async () => { throw new Error("timed out"); });
    await assert.rejects(h.host.interruptSubagent(agentId, task.taskId), /timed out/);

    task.end("stopped");
    await until(() => rows(h).length >= 2, "its end");
    assert.equal(rows(h).at(-1)!.outcome, "stopped");
    assert.equal(await h.host.interruptSubagent(agentId, task.taskId), "not_running", "already ended");
    finish();
    await sleep(5);
  } finally {
    finish();
    await h.cleanup();
  }
});

test("a sub-agent still running after the turn keeps the agent from idle until it ends", async () => {
  let endTask!: () => void;
  const h = await withTask((task) => {
    const sub = task({ taskType: "agent", description: "background look", background: true });
    endTask = () => sub.end("completed");
  });
  try {
    await h.host.start(request());
    await until(() => rows(h).length >= 1, "the started row");
    const agentId = request().agentId;
    await until(() => h.host.idleNoticeFacts(agentId)?.backgroundTasks === 1, "one background task after the turn");
    endTask();
    await until(() => h.host.idleNoticeFacts(agentId)?.backgroundTasks === 0, "none once it ends");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#87: a non-agent background task (shell) shows no Sub-agents row and rejects Stop, but still holds backgroundTasks until it ends", async () => {
  let shell!: ScriptedTask;
  const h = await withTask((task) => {
    shell = task({ taskType: "shell", description: "long build", background: true });
  });
  try {
    await h.host.start(request());
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "subagent_activity", "the turn ended while shell task runs");
    assert.equal(h.framesOf("agent:activity").at(-1)?.detailKind, "subagent_activity");
    assert.equal(h.framesOf("agent:activity").at(-1)?.detail, "Waiting for 1 background task");
    const agentId = request().agentId;
    await until(() => h.host.idleNoticeFacts(agentId)?.backgroundTasks === 1, "shell task counts toward backgroundTasks");
    assert.deepEqual(rows(h), [], "non-agent tasks stay out of the Sub-agents view");
    const asked: string[] = [];
    stopTaskOn(h, async (taskId) => { asked.push(taskId); return { kind: "accepted" }; });
    assert.equal(await h.host.interruptSubagent(agentId, shell.taskId), "not_running", "Stop only targets sub-agents");
    assert.deepEqual(asked, []);
    shell.end("completed");
    await until(() => h.host.idleNoticeFacts(agentId)?.backgroundTasks === 0, "released once the shell task ends");
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "idle", "returns to idle once shell task ends");
    assert.deepEqual(rows(h), []);
  } finally {
    await h.cleanup();
  }
});

// #oar-raft:#18: a running sub-agent's tool calls are its steps (the web counts
// a sub-agent's `tool_start` rows that carry its lineage); before, every event
// from its own session was dropped and every OAR sub-agent read "0 steps".
test("a running sub-agent's tool calls come out as its steps, in frames that restate the agent's own status", async () => {
  let task!: ScriptedTask;
  const h = await withTask((start) => {
    task = start({ taskType: "agent", background: true });
  });
  try {
    await h.host.start(request());
    await until(() => rows(h).length >= 1, "the sub-agent started");
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "subagent_activity", "the main turn ended while waiting on sub-agent");
    const agent = (h.host as unknown as { agents: Map<string, { session: { id: string } }> }).agents.values().next().value!;
    const host = h.host as unknown as { onEvent(agent: unknown, session: unknown, event: unknown): void };
    const child = (body: Record<string, unknown>, sessionId = task.taskId) => ({ sessionId, agentPath: [], seq: 1, receivedAt: Date.now(), ...body });
    const stepFrames = () => h.framesOf("agent:activity").filter((frame) => (frame.entries ?? []).some((entry) => {
      const row = entry as { kind: string; subagent?: { taskId?: string } };
      return row.subagent?.taskId === task.taskId && row.kind === "tool_start";
    }));
    const framesBefore = h.framesOf("agent:activity").length;

    host.onEvent(agent, agent.session, child({ kind: "tool_call_started", callId: "child-c1", tool: "shell", input: JSON.stringify({ command: "ls" }) }));
    host.onEvent(agent, agent.session, child({ kind: "tool_call_ended", callId: "child-c1", result: "ok" }));
    // Another session no running sub-agent owns, and a sub-agent's text: nothing.
    host.onEvent(agent, agent.session, child({ kind: "tool_call_started", callId: "x", tool: "shell", input: "{}" }, "someone-else"));
    host.onEvent(agent, agent.session, child({ kind: "text_delta", text: "child thinking out loud" }));
    await until(() => stepFrames().length >= 1, "the step");
    await sleep(20);

    const [step] = stepFrames();
    // A sub-agent's step carries the agent's quiet-waiting status (`subagent_activity`).
    assert.equal(step!.detailKind, "subagent_activity", JSON.stringify(step));
    assert.equal(step!.detail, "Waiting for 1 background task", JSON.stringify(step));
    assert.deepEqual((step!.entries ?? []).map((entry) => (entry as { kind: string }).kind), ["tool_start"]);
    assert.equal(h.framesOf("agent:activity").length, framesBefore + 1, "one frame for the start; nothing for its end, another session or text");
    assert.doesNotMatch(JSON.stringify(h.framesOf("agent:activity").slice(framesBefore)), /child thinking out loud/);

    // Ended (returns to idle), then at work again before its task_updated came: its call reopens it and switches status back to working.
    task.end("completed");
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "idle", "returns to idle");
    host.onEvent(agent, agent.session, child({ kind: "tool_call_started", callId: "child-c2", tool: "shell", input: "{}" }));
    await until(() => stepFrames().length === 2, "the reopened step");
    assert.equal(stepFrames()[1]!.detailKind, "subagent_activity");
    assert.equal(stepFrames()[1]!.detail, "Waiting for 1 background task");
    assert.equal(rows(h).at(-1)!.phase, "progress");
  } finally {
    await h.cleanup();
  }
});

test("a sub-agent's step keeps a failed main turn's typed error: its frame restates the error", async () => {
  let task!: ScriptedTask;
  const h = await withTask((start) => {
    task = start({ taskType: "agent", background: true });
    throw new Error("the turn failed");
  });
  try {
    await h.host.start(request());
    await until(() => h.framesOf("agent:activity").some((frame) => frame.detailKind === "runtime_error"), "the failure");
    const agent = (h.host as unknown as { agents: Map<string, { session: { id: string } }> }).agents.values().next().value!;
    const host = h.host as unknown as { onEvent(agent: unknown, session: unknown, event: unknown): void };
    const failure = h.framesOf("agent:activity").filter((frame) => frame.detailKind === "runtime_error").at(-1)!;
    host.onEvent(agent, agent.session, { sessionId: task.taskId, agentPath: [], seq: 1, receivedAt: Date.now(), kind: "tool_call_started", callId: "child-e1", tool: "shell", input: "{}" });
    await until(() => (h.framesOf("agent:activity").at(-1)?.entries ?? []).some((entry) => (entry as { kind: string }).kind === "tool_start"), "the step");
    const step = h.framesOf("agent:activity").at(-1)!;
    assert.equal(step.detailKind, "runtime_error");
    assert.deepEqual(step.runtimeError, failure.runtimeError);
  } finally {
    await h.cleanup();
  }
});

test("#oar-raft:#18 / #proj-runtime:#58: an attributed child's calls are its task's steps; an ended one at work again is reopened", async () => {
  const h = await withTask(() => {});
  try {
    await h.host.start(request());
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "idle", "the turn ended");
    const agent = (h.host as unknown as { agents: Map<string, { session: { id: string } }> }).agents.values().next().value!;
    const host = h.host as unknown as { onEvent(agent: unknown, session: unknown, event: unknown): void };
    const root = agent.session.id;
    const ev = (body: Record<string, unknown>, agentPath: string[] = []) => ({ sessionId: root, agentPath, seq: 1, receivedAt: Date.now(), ...body });
    const lineageRows = () => h.framesOf("agent:activity").flatMap((frame) => (frame.entries ?? []) as Array<{ kind: string; subagent?: { taskId?: string; phase?: string } }>)
      .filter((row) => row.subagent?.taskId === "native-1");

    // Claude: the native task id, the spawning Agent call's tool_use id, the child's events under agentPath [call].
    host.onEvent(agent, agent.session, ev({ kind: "task_started", taskId: "native-1", taskType: "agent", toolCallId: "toolu_A" }));
    host.onEvent(agent, agent.session, ev({ kind: "tool_call_started", callId: "c1", tool: "Read", input: "{}" }, ["toolu_A"]));
    await until(() => lineageRows().some((row) => row.kind === "tool_start"), "the attributed step");

    host.onEvent(agent, agent.session, ev({ kind: "task_ended", taskId: "native-1", status: "completed" }));
    await until(() => lineageRows().some((row) => row.subagent?.phase === "notification"), "its end");
    // Given more work, its task_updated late: its next call reopens it, then counts.
    host.onEvent(agent, agent.session, ev({ kind: "tool_call_started", callId: "c2", tool: "Read", input: "{}" }, ["toolu_A"]));
    await until(() => lineageRows().filter((row) => row.kind === "tool_start").length === 2, "the second step");
    const kinds = lineageRows().map((row) => row.kind === "system" ? row.subagent?.phase : row.kind);
    assert.deepEqual(kinds, ["started", "tool_start", "notification", "progress", "tool_start"]);
  } finally {
    await h.cleanup();
  }
});

test("#oar-raft:#61: child model events publish subagent.model for both child-session and agentPath runtimes without polluting root model", async () => {
  const h = await withTask(() => {});
  try {
    await h.host.start(request());
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "idle", "the turn ended");
    const agent = (h.host as unknown as { agents: Map<string, { session: { id: string } }> }).agents.values().next().value!;
    const host = h.host as unknown as { onEvent(agent: unknown, session: unknown, event: unknown): void };
    const root = agent.session.id;
    const rowsFor = (taskId: string) => h.framesOf("agent:activity")
      .flatMap((frame) => (frame.entries ?? []) as Array<{ kind: string; subagent?: { taskId?: string; phase?: string; model?: string } }>)
      .filter((row) => row.subagent?.taskId === taskId);

    // 1. Nested child session (e.g. DSH / Codex): model event arrives on child session before task_started.
    host.onEvent(agent, agent.session, { sessionId: "child-dsh-1", agentPath: [], seq: 1, receivedAt: Date.now(), kind: "model", model: "deepseek-official/deepseek-flash" });
    host.onEvent(agent, agent.session, { sessionId: root, agentPath: [], seq: 2, receivedAt: Date.now(), kind: "task_started", taskId: "dsh-run-1", taskType: "agent", childSessionId: "child-dsh-1" });
    await until(() => rowsFor("dsh-run-1").some((r) => r.subagent?.model === "deepseek-official/deepseek-flash"), "dsh child model on start");

    // 2. Same-session agentPath (e.g. Claude / Kimi KAP): model arrives after task_started.
    host.onEvent(agent, agent.session, { sessionId: root, agentPath: [], seq: 3, receivedAt: Date.now(), kind: "task_started", taskId: "claude-sub-1", taskType: "agent", toolCallId: "toolu_sub_1", nativeType: "Explore" });
    host.onEvent(agent, agent.session, { sessionId: root, agentPath: ["toolu_sub_1"], seq: 4, receivedAt: Date.now(), kind: "model", model: "claude-haiku-4-5-20251001" });
    await until(() => rowsFor("claude-sub-1").some((r) => r.subagent?.model === "claude-haiku-4-5-20251001"), "claude agentPath model update");

    // 3. task_started.model (e.g. Grok subagent_spawned / Codex subAgentActivity): shown immediately on start.
    host.onEvent(agent, agent.session, { sessionId: root, agentPath: [], seq: 5, receivedAt: Date.now(), kind: "task_started", taskId: "grok-sub-1", taskType: "agent", childSessionId: "grok-child-1", nativeType: "explorer", model: "grok-4-fast" });
    await until(() => rowsFor("grok-sub-1").some((r) => r.subagent?.phase === "started" && r.subagent?.model === "grok-4-fast"), "grok task_started.model on start");

    // Child model reports must never overwrite or trigger a root runtime-profile model report.
    const profileModels = h.framesOf("agent:runtime_profile").map((f) => (f as { model?: string }).model);
    assert.ok(!profileModels.includes("deepseek-official/deepseek-flash"));
    assert.ok(!profileModels.includes("claude-haiku-4-5-20251001"));
    assert.ok(!profileModels.includes("grok-4-fast"));
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#137: multiple background sub-agents decrement the working count, survive outside-turn text, and close the turn summary on final end", async () => {
  let first!: ScriptedTask;
  let second!: ScriptedTask;
  const h = await harness({
    turn: (turn) => {
      turn.tool("Read", "{}");
      turn.say("main reply done");
      first = turn.task({ taskType: "agent", background: true });
      second = turn.task({ taskType: "agent", background: true });
    },
  });
  try {
    await h.host.start(request({ wakeMessage: message("m-1") }));
    await until(() => h.framesOf("agent:activity").at(-1)?.detail === "Waiting for 2 background tasks", "waiting for 2 background tasks");
    const agent = (h.host as unknown as { agents: Map<string, { session: { id: string } }> }).agents.values().next().value!;
    const host = h.host as unknown as { onEvent(agent: unknown, session: unknown, event: unknown): void };

    // Outside-turn text while background sub-agents run must not clobber working back to online/idle.
    host.onEvent(agent, agent.session, { sessionId: agent.session.id, agentPath: [], seq: 99, receivedAt: Date.now(), kind: "text_delta", text: "trailing note" });
    await sleep(20);
    assert.equal(h.framesOf("agent:activity").at(-1)?.detailKind, "subagent_activity");
    assert.equal(h.framesOf("agent:activity").at(-1)?.detail, "Waiting for 2 background tasks");

    // Sub-agent progress keeps reporting detailKind: "subagent_activity" (never "idle").
    first.update({ status: "running" });
    await until(() => rows(h).some((r) => r.phase === "progress"), "subagent progress row");
    assert.equal(h.framesOf("agent:activity").at(-1)?.detailKind, "subagent_activity");

    // Ending one sub-agent decrements to "Waiting for 1 background task" without flipping to idle.
    first.end("completed");
    await until(() => h.framesOf("agent:activity").at(-1)?.detail === "Waiting for 1 background task", "decremented to 1");
    assert.equal(h.framesOf("agent:activity").at(-1)?.detailKind, "subagent_activity");

    // Ending the last sub-agent returns to Idle and closes the completed turn summary.
    second.end("completed");
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "idle", "returned to idle");
    const lastFrame = h.framesOf("agent:activity").at(-1)!;
    assert.equal(lastFrame.detail, "Idle");
    const summaries = h.framesOf("agent:activity").flatMap((f) => (f.entries ?? []).filter((e) => (e as { kind: string }).kind === "turn_summary")) as Array<{ summary?: { outcome?: string } }>;
    assert.equal(summaries.at(-1)?.summary?.outcome, "completed");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#137: quiet background-task wait sends heartbeats and clears to idle once silent tasks expire", async () => {
  let nowMs = 1_700_000_000_000;
  const h = await harness({
    turn: (turn) => {
      turn.task({ taskType: "agent", background: true });
      turn.say("done");
    },
    deps: {
      now: () => nowMs,
      heartbeatIntervalMs: 15,
    },
  });
  try {
    await h.host.start(request());
    await until(() => h.framesOf("agent:activity").at(-1)?.detail === "Waiting for 1 background task", "waiting for 1 background task");
    await until(
      () => h.framesOf("agent:activity").some((f) => f.isHeartbeat === true && f.detailKind === "subagent_activity" && f.detail === "Waiting for 1 background task"),
      "heartbeat sent while quiet turn waits on background task",
    );
    // Advance past BACKGROUND_TASK_SILENT_MS: heartbeat sweep drops the silent task and returns to Idle.
    nowMs += BACKGROUND_TASK_SILENT_MS + 1_000;
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "idle", "silent background task expired back to idle");
    assert.equal(h.framesOf("agent:activity").at(-1)?.detail, "Idle");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#137: a new message arriving while waiting for background tasks closes the prior turn as completed", async () => {
  let turns = 0;
  const h = await harness({
    turn: (turn) => {
      turns += 1;
      turn.tool("Read", "{}");
      if (turns === 1) turn.task({ taskType: "agent", background: true });
      turn.say(`reply-${turns}`);
    },
  });
  try {
    await h.host.start(request({ wakeMessage: message("m-1") }));
    await until(() => h.framesOf("agent:activity").at(-1)?.detail === "Waiting for 1 background task", "waiting after turn 1");
    assert.equal(await h.host.deliverMessage("agent-1", message("m-next", { content: "follow up" })), true);
    await until(() => turns === 2 && h.framesOf("agent:activity").some((f) => (f.entries ?? []).some((e) => (e as { kind: string }).kind === "turn_summary")), "turn 1 summary emitted");
    const summaries = h.framesOf("agent:activity").flatMap((f) => (f.entries ?? []).filter((e) => (e as { kind: string }).kind === "turn_summary")) as Array<{ summary?: { outcome?: string } }>;
    assert.equal(summaries[0]?.summary?.outcome, "completed");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#156: Codex late task_updated after stopped/completed does not stick agent on Waiting for 1 background task; child turn_active reopens it", async () => {
  let task!: ScriptedTask;
  let turns = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const h = await harness({
    turn: async (turn) => {
      turns += 1;
      if (turns === 1) {
        task = turn.task({ taskType: "agent", background: true });
        await held;
      }
      turn.say("done");
    },
  });
  try {
    await h.host.start(request({ config: codexShared() }));
    await until(() => rows(h).length >= 1, "sub-agent started");
    const agentId = request().agentId;
    const agent = (h.host as unknown as { agents: Map<string, { session: { id: string } }> }).agents.values().next().value!;
    const host = h.host as unknown as { onEvent(agent: unknown, session: unknown, event: unknown): void };

    // Parent stops sub-agent, then sends two queue-only messages (subAgentActivity interacted -> task_updated running).
    task.end("stopped");
    await until(() => rows(h).some((r) => r.phase === "notification" && r.outcome === "stopped"), "sub-agent stopped");
    host.onEvent(agent, agent.session, { sessionId: agent.session.id, agentPath: [], seq: 98, receivedAt: Date.now(), kind: "task_updated", taskId: task.taskId, status: "running" });
    host.onEvent(agent, agent.session, { sessionId: agent.session.id, agentPath: [], seq: 99, receivedAt: Date.now(), kind: "task_updated", taskId: task.taskId, status: "running" });
    release();

    // Main turn finishes cleanly to Idle; no spurious progress rows or "Waiting for 1 background task".
    await until(() => h.framesOf("agent:activity").at(-1)?.detailKind === "idle", "returns to idle despite late task_updated");
    assert.equal(h.host.idleNoticeFacts(agentId)?.backgroundTasks, 0);
    assert.deepEqual(rows(h).map((r) => [r.phase, r.outcome]), [
      ["started", undefined],
      ["notification", "stopped"],
    ]);

    // Genuine followup_task: child thread emits turn_active -> reopens sub-agent while quiet, then completes cleanly.
    host.onEvent(agent, agent.session, { sessionId: agent.session.id, agentPath: [], seq: 100, receivedAt: Date.now(), kind: "task_updated", taskId: task.taskId, status: "running" });
    host.onEvent(agent, agent.session, { sessionId: task.taskId, agentPath: [], seq: 101, receivedAt: Date.now(), kind: "turn_active" });
    await until(() => h.framesOf("agent:activity").at(-1)?.detail === "Waiting for 1 background task", "reopened on child turn_active");
    assert.equal(h.host.idleNoticeFacts(agentId)?.backgroundTasks, 1);
    assert.equal(rows(h).at(-1)?.phase, "progress");

    // Child completes, then another late queue-only task_updated(running) arrives: stays at 0 backgroundTasks and returns to Idle after the wake turn.
    host.onEvent(agent, agent.session, { sessionId: agent.session.id, agentPath: [], seq: 102, receivedAt: Date.now(), kind: "task_ended", taskId: task.taskId, status: "completed" });
    await until(() => h.host.idleNoticeFacts(agentId)?.backgroundTasks === 0, "cleared on completion");
    host.onEvent(agent, agent.session, { sessionId: agent.session.id, agentPath: [], seq: 103, receivedAt: Date.now(), kind: "task_updated", taskId: task.taskId, status: "running" });
    await until(() => turns === 2 && h.framesOf("agent:activity").at(-1)?.detailKind === "idle", "returns to idle after completion and wake");
    assert.equal(h.host.idleNoticeFacts(agentId)?.backgroundTasks, 0);
    assert.equal(rows(h).at(-1)?.phase, "notification");
  } finally {
    release();
    await h.cleanup();
  }
});
