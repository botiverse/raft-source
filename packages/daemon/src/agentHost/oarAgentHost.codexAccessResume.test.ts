// Task #113: the OAR host never resumes a Codex thread created under another
// Codex access mode (Codex keeps a thread's saved sandbox on thread/resume).
import assert from "node:assert/strict";
import { scriptedRuntime } from "@botiverse/oar/testing";
import type { AgentConfig, CodexAccess } from "@botiverse/raft-shared";
import { harness, makeConfig, message, request } from "../testing/oarAgentHostHarness";
import type { OarAgentHostDeps } from "./oarAgentHost";
import type { CodexThreadAccessRead, CodexThreadAccessRecord, CodexThreadAccessStoreLike } from "./codexThreadAccess";

const codexConfig = (sessionId: string | null, codexAccess?: CodexAccess): AgentConfig => makeConfig({
  runtime: "codex",
  model: "gpt-5.5",
  sessionId,
  runtimeConfig: {
    version: 1, runtime: "codex", model: { kind: "preset", id: "gpt-5.5" }, mode: { kind: "default" }, reasoningEffort: null, envVars: null,
    ...(codexAccess ? { codexAccess } : {}),
  },
});

function memoryStore(): CodexThreadAccessStoreLike & { record: CodexThreadAccessRecord | null; unreadable: boolean } {
  const store = {
    record: null as CodexThreadAccessRecord | null,
    unreadable: false,
    read: (): CodexThreadAccessRead => store.unreadable ? { kind: "unreadable" } : store.record ? { kind: "record", record: store.record } : { kind: "none" },
    write: (_agentId: string, record: CodexThreadAccessRecord) => { store.record = record; return true; },
  };
  return store;
}

async function run(store: CodexThreadAccessStoreLike) {
  const opened: Array<string | undefined> = [];
  const steps: string[] = [];
  const runtime = scriptedRuntime({ turn: (turn) => { turn.say("ok"); } });
  const deps: Partial<OarAgentHostDeps> = {
    codexThreadAccess: store,
    stopProcJobsForAgent: async (agentId, reason) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      steps.push(`stop:${agentId}:${reason}`);
    },
    prepareLaunch: async (ctx) => ({
      runtimeId: "codex",
      installation: { kind: "available", via: "bundled" },
      options: { cwd: ctx.workingDirectory, ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}) },
      busyDelivery: "now",
    }),
  };
  const h = await harness({
    deps,
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      steps.push("open");
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  let n = 0;
  const start = async (config: AgentConfig) => {
    n += 1;
    const outcome = await h.host.start(request({ agentId: "agent-cx", launchId: `launch-${n}`, config, wakeMessage: message(`wake-${n}`, { content: "hi" }) }));
    assert.deepEqual(outcome, { kind: "started" });
    await h.host.stopAgent("agent-cx", { wait: true });
  };
  return { h, opened, steps, start };
}

test("a thread created under All Access is never resumed by an Auto launch; an Auto thread is resumed by Auto and not by All Access", async () => {
  const store = memoryStore();
  const { h, opened, start } = await run(store);
  try {
    // A thread from before this feature (no record): All Access, so Auto starts a new one.
    await start(codexConfig("thr_old_full", "auto"));
    assert.deepEqual(opened, [undefined]);
    assert.ok(h.events.some((e) => e.name === "daemon.agent.session_dropped_for_codex_access" && e.attrs.reason === "mode_unproven" && e.attrs.codex_access === "auto"));
    const autoThread = store.record?.threadId;
    assert.ok(autoThread, "the new thread's mode is recorded");
    assert.equal(store.record?.mode, "auto");
    // Auto again: the proven Auto thread resumes.
    await start(codexConfig(autoThread!, "auto"));
    assert.deepEqual(opened, [undefined, autoThread]);
    // Back to All Access: that Auto thread is not resumed.
    await start(codexConfig(autoThread!));
    assert.deepEqual(opened, [undefined, autoThread, undefined]);
    assert.equal(store.record?.mode, "full");
    // And the All Access thread is not resumed in Auto.
    await start(codexConfig(store.record!.threadId, "auto"));
    assert.equal(opened.at(-1), undefined);
  } finally {
    await h.cleanup();
  }
});

test("an unreadable record: Auto starts a new thread; All Access resumes as today", async () => {
  const store = memoryStore();
  store.unreadable = true;
  const { h, opened, start } = await run(store);
  try {
    await start(codexConfig("thr_x", "auto"));
    assert.deepEqual(opened, [undefined]);
    await start(codexConfig("thr_y"));
    assert.deepEqual(opened, [undefined, "thr_y"]);
  } finally {
    await h.cleanup();
  }
});

test("an Auto or Inherit Codex launch opens only after the agent's raft proc jobs were stopped; All Access stops none", async () => {
  const store = memoryStore();
  const { h, steps, start } = await run(store);
  try {
    await start(codexConfig(null));
    assert.deepEqual(steps, ["open"]);
    await start(codexConfig(null, "auto"));
    assert.deepEqual(steps, ["open", "stop:agent-cx:codex_access", "open"]);
  } finally {
    await h.cleanup();
  }
});
