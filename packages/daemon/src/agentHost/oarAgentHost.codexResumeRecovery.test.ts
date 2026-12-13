import assert from "node:assert/strict";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { harness, makeConfig, message, request, until } from "../testing/oarAgentHostHarness";
import {
  CODEX_RESUME_IN_USE_BACKOFF_MS,
  isCodexResumeInUseError,
  type OarAgentHostDeps,
} from "./oarAgentHost";

const codexPrepareDeps: Partial<OarAgentHostDeps> = {
  prepareLaunch: async (ctx) => ({
    runtimeId: "codex",
    installation: { kind: "available", via: "bundled" },
    options: {
      cwd: ctx.workingDirectory,
      appendSystemPrompt: ctx.standingPrompt,
      ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}),
    },
    busyDelivery: "now",
  }),
  sessionCapabilities: async () => ({
    steer: true,
    queue: true,
    resume: true,
    compact: true,
    contextUsage: { tokens: true, contextWindow: true },
  }),
};

test("#proj-raft-computer:#133: Codex SessionNotFoundError invalidates missing session and starts fresh with visible notice", async () => {
  const opened: Array<string | undefined> = [];
  const runtime = scriptedRuntime({ turn: (turn) => { turn.say("fresh codex ok"); } });
  const h = await harness({
    deps: codexPrepareDeps,
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      if (launch.options.resume) {
        const err = new Error(`codex thread/resume failed: no rollout found for thread id ${launch.options.resume}`);
        err.name = "SessionNotFoundError";
        throw err;
      }
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-missing",
      launchId: "launch-codex-missing",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_missing_1" }),
      wakeMessage: message("wake-1", { content: "hello" }),
    }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.deepEqual(opened, ["thr_missing_1", undefined]);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.fallback"), false, "must not fall back and loop");
    assert.ok(h.events.some((e) =>
      e.name === "daemon.agent.oar.resume_failed_new_session"
      && e.attrs.runtime === "codex"
      && e.attrs.failure === "SessionNotFoundError"
    ));
    assert.deepEqual(
      h.framesOf("agent:session:invalidate").map((f) => [f.sessionId, f.reason]),
      [["thr_missing_1", "missing"]],
    );
    await until(() => h.framesOf("agent:activity").some((f) =>
      f.entries?.some((entry) => entry.kind === "system" && entry.title === "New Codex CLI session" && entry.text.includes("thr_missing_1")),
    ), "New Codex CLI session Activity Log notice");
    await h.host.stopAgent("agent-codex-missing", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#133: Codex SessionUnavailableError(archived) invalidates archived session and starts fresh with archived notice", async () => {
  const opened: Array<string | undefined> = [];
  const runtime = scriptedRuntime({ turn: (turn) => { turn.say("fresh after archive"); } });
  const h = await harness({
    deps: codexPrepareDeps,
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      if (launch.options.resume) {
        const err = Object.assign(
          new Error(`codex thread/resume failed: session ${launch.options.resume} is archived.`),
          { name: "SessionUnavailableError", reason: "archived" },
        );
        throw err;
      }
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-archived",
      launchId: "launch-codex-archived",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_archived_1" }),
      wakeMessage: message("wake-2", { content: "hello" }),
    }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.deepEqual(opened, ["thr_archived_1", undefined]);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.fallback"), false);
    assert.ok(h.events.some((e) =>
      e.name === "daemon.agent.oar.resume_failed_new_session"
      && e.attrs.runtime === "codex"
      && e.attrs.failure === "SessionUnavailableError:archived"
    ));
    assert.deepEqual(
      h.framesOf("agent:session:invalidate").map((f) => [f.sessionId, f.reason]),
      [["thr_archived_1", "missing"]],
    );
    await until(() => h.framesOf("agent:activity").some((f) =>
      f.entries?.some((entry) =>
        entry.kind === "system"
        && entry.title === "New Codex CLI session"
        && entry.text.includes("thr_archived_1")
        && entry.text.includes("archived"),
      ),
    ), "New Codex CLI session archived notice");
    await h.host.stopAgent("agent-codex-archived", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#133: Codex RuntimeFailureError keeps session and emits diagnostic envelope on oar.fallback", async () => {
  const h = await harness({
    deps: codexPrepareDeps,
    openSession: async () => {
      throw Object.assign(new Error("codex thread/resume failed: backend rejected rollout with status 502"), { name: "RuntimeFailureError" });
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-runtime_failure",
      launchId: "launch-runtime_failure",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_runtime_failure" }),
    }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind === "fallback") {
      assert.equal(outcome.reason, "resume_failed:RuntimeFailureError");
    }
    assert.deepEqual(h.framesOf("agent:session:invalidate"), [], "runtime_failure must NOT invalidate session");
    const fallback = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
    assert.ok(fallback, "runtime_failure must emit oar.fallback");
    assert.equal(typeof fallback!.attrs.runtime_error_class, "string");
    assert.equal(typeof fallback!.attrs.runtime_error_fingerprint, "string");
    assert.ok(
      typeof fallback!.attrs.runtime_error_message_excerpt === "string"
      && fallback!.attrs.runtime_error_message_excerpt.includes("backend rejected rollout with status 502"),
    );
    assert.equal(fallback!.attrs.runtime_error_http_status, 502);
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#151: isCodexResumeInUseError and default backoff schedule", () => {
  assert.deepEqual(CODEX_RESUME_IN_USE_BACKOFF_MS, [5_000]);
  const inUseErr = Object.assign(new Error("thread thr_1 already has an active writer"), { name: "SessionUnavailableError", reason: "in_use" });
  const archivedErr = Object.assign(new Error("session thr_1 is archived."), { name: "SessionUnavailableError", reason: "archived" });
  assert.equal(isCodexResumeInUseError("codex", "thr_1", inUseErr), true);
  assert.equal(isCodexResumeInUseError("claude", "thr_1", inUseErr), false);
  assert.equal(isCodexResumeInUseError("codex", undefined, inUseErr), false);
  assert.equal(isCodexResumeInUseError("codex", "", inUseErr), false);
  assert.equal(isCodexResumeInUseError("codex", "thr_1", archivedErr), false);
  assert.equal(isCodexResumeInUseError("codex", "thr_1", new Error("active writer")), false);
  assert.equal(isCodexResumeInUseError("codex", "thr_1", { name: "SessionUnavailableError", reason: "in_use" }), false);
});

test("#proj-raft-computer:#151: Codex SessionUnavailableError(in_use) backs off and resumes same thread when lock clears", async () => {
  const opened: Array<string | undefined> = [];
  const inputs: string[] = [];
  const runtime = scriptedRuntime({
    turn: (turn) => {
      inputs.push(turn.input);
      turn.say("resumed after backoff");
    },
  });
  const h = await harness({
    deps: { ...codexPrepareDeps, codexResumeInUseBackoffMs: [5, 15, 45] },
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      if (opened.length <= 2) {
        throw Object.assign(
          new Error(`codex thread/resume failed: thread ${launch.options.resume} already has an active writer`),
          { name: "SessionUnavailableError", reason: "in_use" },
        );
      }
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-inuse-recover",
      launchId: "launch-inuse-recover",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_busy_recover" }),
      wakeMessage: message("wake-inuse-1", { content: "ping after lock" }),
    }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.deepEqual(opened, ["thr_busy_recover", "thr_busy_recover", "thr_busy_recover"]);
    const backoffs = h.events.filter((e) => e.name === "daemon.agent.oar.resume_in_use_backoff");
    assert.deepEqual(backoffs.map((e) => [e.attrs.attempt, e.attrs.delay_ms]), [[1, 5], [2, 15]]);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_new_session"), false);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.fallback"), false);
    assert.deepEqual(h.framesOf("agent:session:invalidate"), []);
    await until(() => inputs.length > 0, "first turn input");
    assert.equal(inputs[0]!.includes("Your previous Codex session"), false);
    assert.ok(inputs[0]!.includes("ping after lock"));
    await h.host.stopAgent("agent-codex-inuse-recover", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#151: Codex SessionUnavailableError(in_use) opens fresh session after backoff cap with MEMORY.md + unread prompt notice and never re-grabs old thread", async () => {
  const opened: Array<string | undefined> = [];
  const inputs: string[] = [];
  const runtime = scriptedRuntime({
    turn: (turn) => {
      inputs.push(turn.input);
      turn.say("fresh codex after in_use");
    },
  });
  const h = await harness({
    deps: { ...codexPrepareDeps, codexResumeInUseBackoffMs: [5, 15, 45] },
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      if (launch.options.resume) {
        throw Object.assign(
          new Error(`codex thread/resume failed: thread ${launch.options.resume} already has an active writer`),
          { name: "SessionUnavailableError", reason: "in_use" },
        );
      }
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-inuse-cap",
      launchId: "launch-inuse-cap",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_busy_cap" }),
      wakeMessage: message("wake-inuse-2", { content: "please check status" }),
    }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.deepEqual(opened, ["thr_busy_cap", "thr_busy_cap", "thr_busy_cap", "thr_busy_cap", undefined]);
    const backoffs = h.events.filter((e) => e.name === "daemon.agent.oar.resume_in_use_backoff");
    assert.deepEqual(backoffs.map((e) => [e.attrs.attempt, e.attrs.delay_ms]), [[1, 5], [2, 15], [3, 45]]);
    const newSessionEvent = h.events.find((e) => e.name === "daemon.agent.oar.resume_in_use_new_session");
    assert.ok(newSessionEvent, "must emit daemon.agent.oar.resume_in_use_new_session");
    assert.equal(newSessionEvent!.attrs.runtime, "codex");
    assert.equal(newSessionEvent!.attrs.attempts, 4);
    assert.equal(newSessionEvent!.attrs.total_backoff_ms, 65);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.fallback"), false);
    assert.deepEqual(
      h.framesOf("agent:session:invalidate").map((f) => [f.sessionId, f.reason]),
      [["thr_busy_cap", "session_in_use"]],
    );
    await until(() => inputs.length > 0, "fresh session first input");
    assert.ok(inputs[0]!.includes("thr_busy_cap"), "prompt must name the occupied previous session");
    assert.ok(inputs[0]!.includes("NOT carried over"), "prompt must say prior session context is not carried over");
    assert.ok(inputs[0]!.includes("MEMORY.md"), "prompt must instruct agent to read MEMORY.md");
    assert.ok(inputs[0]!.includes("unread"), "prompt must instruct agent to check unread messages");
    assert.ok(inputs[0]!.includes("please check status"), "original wake message must still be delivered");
    await until(() => h.framesOf("agent:activity").some((f) =>
      f.entries?.some((entry) =>
        entry.kind === "system"
        && entry.title === "New Codex CLI session"
        && entry.text.includes("thr_busy_cap")
        && entry.text.includes("not carried over"),
      ),
    ), "New Codex CLI session in_use Activity Log notice");

    await h.host.stopAgent("agent-codex-inuse-cap", { wait: true });

    // Even if a stale server start later sends thr_busy_cap again, this daemon must never attempt to resume it.
    opened.length = 0;
    inputs.length = 0;
    const secondOutcome = await h.host.start(request({
      agentId: "agent-codex-inuse-cap",
      launchId: "launch-inuse-cap-stale",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_busy_cap" }),
      wakeMessage: message("wake-inuse-3", { content: "follow up" }),
    }));
    assert.deepEqual(secondOutcome, { kind: "started" });
    assert.deepEqual(opened, [undefined], "must never re-attempt resuming a detached in_use thread");
    assert.deepEqual(
      h.framesOf("agent:session:invalidate").map((f) => [f.sessionId, f.reason]),
      [["thr_busy_cap", "session_in_use"], ["thr_busy_cap", "session_in_use"]],
    );
    await until(() => inputs.length > 0, "stale start fresh session first input");
    assert.ok(inputs[0]!.includes("thr_busy_cap") && inputs[0]!.includes("MEMORY.md"), "stale start fresh turn must still include prompt notice");
    assert.ok(inputs[0]!.includes("follow up"));
    await h.host.stopAgent("agent-codex-inuse-cap", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#151: explicit stop during Codex in_use backoff cancels immediately without invalidating session", async () => {
  const opened: Array<string | undefined> = [];
  let backoffReached!: () => void;
  const waitingForBackoff = new Promise<void>((resolve) => { backoffReached = resolve; });
  const h = await harness({
    deps: {
      ...codexPrepareDeps,
      codexResumeInUseBackoffMs: [60_000, 60_000],
    },
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      throw Object.assign(
        new Error(`codex thread/resume failed: thread ${launch.options.resume} already has an active writer`),
        { name: "SessionUnavailableError", reason: "in_use" },
      );
    },
  });
  try {
    const starting = h.host.start(request({
      agentId: "agent-codex-inuse-stop",
      launchId: "launch-inuse-stop",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_busy_stop" }),
    }));
    void until(() => h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_backoff"), "backoff event").then(backoffReached);
    await waitingForBackoff;
    await h.host.stopAgent("agent-codex-inuse-stop", { wait: true, reason: "explicit" });
    const outcome = await starting;
    assert.deepEqual(outcome, { kind: "stopped" });
    assert.deepEqual(opened, ["thr_busy_stop"]);
    assert.deepEqual(h.framesOf("agent:session:invalidate"), []);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_new_session"), false);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.fallback"), false);
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#151: non-in_use error on Codex backoff retry exits backoff and falls back normally", async () => {
  const opened: Array<string | undefined> = [];
  const h = await harness({
    deps: { ...codexPrepareDeps, codexResumeInUseBackoffMs: [5, 15, 45] },
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      if (opened.length === 1) {
        throw Object.assign(new Error("thread thr_busy_err already has an active writer"), { name: "SessionUnavailableError", reason: "in_use" });
      }
      throw Object.assign(new Error("backend returned HTTP 502"), { name: "RuntimeFailureError" });
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-inuse-other-err",
      launchId: "launch-inuse-other-err",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_busy_err" }),
    }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind === "fallback") {
      assert.equal(outcome.reason, "resume_failed:RuntimeFailureError");
    }
    assert.deepEqual(opened, ["thr_busy_err", "thr_busy_err"]);
    assert.equal(h.events.filter((e) => e.name === "daemon.agent.oar.resume_in_use_backoff").length, 1);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_new_session"), false);
    assert.deepEqual(h.framesOf("agent:session:invalidate"), []);
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#151: stale claim during Codex in_use backoff returns stale_dispatch immediately without sleeping or detaching", async () => {
  // Case 1: claim goes stale during attempt 1 -> exits immediately without sleeping or emitting backoff.
  {
    let stale = false;
    const opened: Array<string | undefined> = [];
    const h = await harness({
      deps: {
        ...codexPrepareDeps,
        codexResumeInUseBackoffMs: [60_000, 60_000],
        isStaleClaim: () => stale,
      },
      openSession: async (launch) => {
        opened.push(launch.options.resume);
        stale = true;
        throw Object.assign(new Error("thread thr_busy_stale_1 already has an active writer"), { name: "SessionUnavailableError", reason: "in_use" });
      },
    });
    try {
      const outcome = await h.host.start(request({
        agentId: "agent-codex-inuse-stale-1",
        launchId: "launch-inuse-stale-1",
        config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_busy_stale_1" }),
      }));
      assert.equal(outcome.kind, "fallback");
      if (outcome.kind === "fallback") {
        assert.equal(outcome.reason, "stale_dispatch");
      }
      assert.deepEqual(opened, ["thr_busy_stale_1"]);
      assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_backoff"), false);
      assert.deepEqual(h.framesOf("agent:session:invalidate"), []);
    } finally {
      await h.cleanup();
    }
  }

  // Case 2: claim goes stale on final attempt -> must NOT detach or send agent:session:invalidate.
  {
    let stale = false;
    const opened: Array<string | undefined> = [];
    const h = await harness({
      deps: {
        ...codexPrepareDeps,
        codexResumeInUseBackoffMs: [5],
        isStaleClaim: () => stale,
      },
      openSession: async (launch) => {
        opened.push(launch.options.resume);
        if (opened.length === 2) stale = true;
        throw Object.assign(new Error("thread thr_busy_stale_final already has an active writer"), { name: "SessionUnavailableError", reason: "in_use" });
      },
    });
    try {
      const outcome = await h.host.start(request({
        agentId: "agent-codex-inuse-stale-final",
        launchId: "launch-inuse-stale-final",
        config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_busy_stale_final" }),
      }));
      assert.equal(outcome.kind, "fallback");
      if (outcome.kind === "fallback") {
        assert.equal(outcome.reason, "stale_dispatch");
      }
      assert.deepEqual(opened, ["thr_busy_stale_final", "thr_busy_stale_final"]);
      assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_new_session"), false);
      assert.deepEqual(h.framesOf("agent:session:invalidate"), []);
    } finally {
      await h.cleanup();
    }
  }
});

test("#proj-raft-computer:#151: in-flight deliveries during Codex in_use backoff are preserved on both recovery and detach-to-fresh", async () => {
  for (const mode of ["recover", "detach"] as const) {
    const opened: Array<string | undefined> = [];
    const inputs: string[] = [];
    const runtime = scriptedRuntime({
      turn: (turn) => {
        inputs.push(turn.input, ...turn.steered);
        turn.say("handled");
      },
    });
    const h = await harness({
      deps: { ...codexPrepareDeps, codexResumeInUseBackoffMs: [25, 25] },
      openSession: async (launch) => {
        opened.push(launch.options.resume);
        if (launch.options.resume && (mode === "detach" || opened.length === 1)) {
          throw Object.assign(
            new Error(`thread ${launch.options.resume} already has an active writer`),
            { name: "SessionUnavailableError", reason: "in_use" },
          );
        }
        const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
        h.sessions.push(session);
        return session;
      },
    });
    try {
      const agentId = `agent-codex-inflight-${mode}`;
      const starting = h.host.start(request({
        agentId,
        launchId: `launch-inflight-${mode}`,
        config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: `thr_inflight_${mode}`, agentFocus: true }),
        wakeMessage: message("msg-wake", { channel_type: "dm", seq: 101, focused: true, content: "original wake body" }),
      }));
      await until(() => h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_backoff"), "first backoff");
      assert.equal(h.host.deliverMessage(agentId, message("msg-during", { channel_type: "dm", seq: 102, focused: true, content: "arrived during backoff" })), true);
      assert.deepEqual(await starting, { kind: "started" });
      await until(
        () => inputs.join("\n").includes("original wake body") && inputs.join("\n").includes("arrived during backoff"),
        `both messages delivered (${mode})`,
      );
      const combined = inputs.join("\n");
      assert.equal(combined.split("original wake body").length - 1, 1, `${mode}: wake must not duplicate`);
      assert.equal(combined.split("arrived during backoff").length - 1, 1, `${mode}: in-flight delivery must not duplicate`);
      await h.host.stopAgent(agentId, { wait: true });
    } finally {
      await h.cleanup();
    }
  }
});

test("#proj-raft-computer:#151: SessionNotFoundError on Codex in_use backoff retry routes through missing-session recovery (not session_in_use)", async () => {
  const opened: Array<string | undefined> = [];
  const runtime = scriptedRuntime({ turn: (turn) => { turn.say("ok"); } });
  const h = await harness({
    deps: { ...codexPrepareDeps, codexResumeInUseBackoffMs: [5, 15] },
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      if (launch.options.resume && opened.length === 1) {
        throw Object.assign(new Error("thread thr_vanished already has an active writer"), { name: "SessionUnavailableError", reason: "in_use" });
      }
      if (launch.options.resume && opened.length === 2) {
        const err = new Error("codex thread/resume failed: no rollout found for thread id thr_vanished");
        err.name = "SessionNotFoundError";
        throw err;
      }
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-inuse-vanished",
      launchId: "launch-inuse-vanished",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_vanished" }),
      wakeMessage: message("wake-vanished", { content: "hi" }),
    }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.deepEqual(opened, ["thr_vanished", "thr_vanished", undefined]);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_new_session"), false);
    assert.ok(h.events.some((e) => e.name === "daemon.agent.oar.resume_failed_new_session" && e.attrs.failure === "SessionNotFoundError"));
    assert.deepEqual(h.framesOf("agent:session:invalidate").map((f) => [f.sessionId, f.reason]), [["thr_vanished", "missing"]]);
    await h.host.stopAgent("agent-codex-inuse-vanished", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#151: recoveryGrant is restored when Codex in_use backoff detaches to fresh session", async () => {
  const restored: unknown[] = [];
  const runtime = scriptedRuntime({ turn: (turn) => { turn.say("ok"); } });
  const grant = { agentId: "agent-codex-grant", launchId: "launch-grant", issuedAtMs: Date.now() };
  let grantAvailable = true;
  const h = await harness({
    deps: {
      ...codexPrepareDeps,
      codexResumeInUseBackoffMs: [5],
      gate: {
        waitForCapability: () => ({ confirmed: Promise.resolve(true), cancel: () => {} }),
        startRefusal: (_agentId: string, _launchId: string | null, recoveryGrant: unknown) => {
          if (recoveryGrant && grantAvailable) {
            grantAvailable = false;
            return null;
          }
          return { reason: "runtime_repeated_failure", detail: "no grant" } as never;
        },
        openProcess: () => true,
        processNotStarted: () => {},
        restoreRecoveryGrant: (g: unknown) => {
          restored.push(g);
          grantAvailable = true;
        },
      } as never,
    },
    openSession: async (launch) => {
      if (launch.options.resume) {
        throw Object.assign(new Error("thread thr_grant already has an active writer"), { name: "SessionUnavailableError", reason: "in_use" });
      }
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-grant",
      launchId: "launch-grant",
      recoveryGrant: grant as never,
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_grant" }),
      wakeMessage: message("wake-grant", { content: "hi" }),
    }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.equal(restored.length, 1, "spent recoveryGrant must be restored for replacement start");
    await h.host.stopAgent("agent-codex-grant", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#151: non-Codex SessionUnavailableError(in_use) does not backoff or detach", async () => {
  const opened: Array<string | undefined> = [];
  const h = await harness({
    deps: {
      codexResumeInUseBackoffMs: [5, 15],
      prepareLaunch: async (ctx) => ({
        runtimeId: "claude",
        installation: { kind: "available", via: "bundled" },
        options: { cwd: ctx.workingDirectory, ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}) },
        busyDelivery: "now",
      }),
    },
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      throw Object.assign(new Error("claude session in use"), { name: "SessionUnavailableError", reason: "in_use" });
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-claude-inuse",
      launchId: "launch-claude-inuse",
      config: makeConfig({ runtime: "claude", sessionId: "claude-sess-1" }),
    }));
    assert.equal(outcome.kind, "fallback");
    assert.deepEqual(opened, ["claude-sess-1"]);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_backoff"), false);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_new_session"), false);
    assert.deepEqual(h.framesOf("agent:session:invalidate"), []);
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#151: rebinding to a different valid session during a detached-session launch does not leak invalidate or prompt notice", async () => {
  const opened: Array<string | undefined> = [];
  const inputs: string[] = [];
  const runtime = scriptedRuntime({
    turn: (turn) => {
      inputs.push(turn.input);
      turn.say("ok");
    },
  });
  let hostRef: { start(req: ReturnType<typeof request>): Promise<unknown> } | null = null;
  const h = await harness({
    deps: {
      ...codexPrepareDeps,
      codexResumeInUseBackoffMs: [5],
    },
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      if (launch.options.resume === "thr_detached_race") {
        throw Object.assign(new Error("thread thr_detached_race already has an active writer"), { name: "SessionUnavailableError", reason: "in_use" });
      }
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  hostRef = h.host;
  try {
    // 1. Exhaust backoff to detach thr_detached_race.
    assert.deepEqual(await h.host.start(request({
      agentId: "agent-codex-race",
      launchId: "launch-race-1",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_detached_race" }),
      wakeMessage: message("wake-race-1", { content: "first" }),
    })), { kind: "started" });
    await until(() => inputs.length > 0, "step 1 fresh turn");
    await h.host.stopAgent("agent-codex-race", { wait: true });

    // 2. Next start arrives with stale thr_detached_race, then immediately rebinds onto a valid thr_new_valid while launch is still settling.
    opened.length = 0;
    inputs.length = 0;
    const invalidatesBefore = h.framesOf("agent:session:invalidate").length;
    const start1 = hostRef.start(request({
      agentId: "agent-codex-race",
      launchId: "launch-race-2",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_detached_race" }),
      wakeMessage: message("wake-race-2", { content: "second" }),
    }));
    // Rebind synchronously before initializeLaunchWorkspace finishes so the do...while loop sees thr_new_valid.
    const start2 = hostRef.start(request({
      agentId: "agent-codex-race",
      launchId: "launch-race-3",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_new_valid" }),
      wakeMessage: message("wake-race-3", { content: "third" }),
    }));
    assert.deepEqual(await start1, { kind: "started" });
    assert.deepEqual(await start2, { kind: "rebound" });
    assert.deepEqual(opened, ["thr_new_valid"]);
    assert.equal(h.framesOf("agent:session:invalidate").length, invalidatesBefore, "rebound valid session must not emit invalidate for thr_detached_race");
    await until(() => inputs.length > 0, "rebound valid session input");
    assert.equal(inputs[0]!.includes("thr_detached_race"), false, "rebound valid session must not receive stale detached prompt notice");
    await h.host.stopAgent("agent-codex-race", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#151: config push during Codex in_use backoff does not short-circuit backoff or clobber a concurrent runtime switch", async () => {
  const opened: Array<{ runtime: string; resume: string | undefined }> = [];
  const runtime = scriptedRuntime({ turn: (turn) => { turn.say("ok"); } });
  const h = await harness({
    deps: {
      codexResumeInUseBackoffMs: [40],
      prepareLaunch: async (ctx) => ({
        runtimeId: (ctx.config.runtime === "claude" ? "claude" : "codex") as "claude" | "codex",
        installation: { kind: "available", via: "bundled" },
        options: { cwd: ctx.workingDirectory, ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}) },
        busyDelivery: "now",
      }),
      sessionCapabilities: codexPrepareDeps.sessionCapabilities,
    },
    openSession: async (launch) => {
      opened.push({ runtime: launch.runtimeId, resume: launch.options.resume });
      if (launch.runtimeId === "codex" && launch.options.resume) {
        throw Object.assign(new Error("thread thr_switch_rt already has an active writer"), { name: "SessionUnavailableError", reason: "in_use" });
      }
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  try {
    const starting = h.host.start(request({
      agentId: "agent-codex-switch-rt",
      launchId: "launch-switch-rt",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_switch_rt" }),
      wakeMessage: message("wake-switch-rt", { content: "hi" }),
    }));
    await until(() => h.events.some((e) => e.name === "daemon.agent.oar.resume_in_use_backoff"), "in_use backoff started");
    h.host.applyConfig("agent-codex-switch-rt", makeConfig({ runtime: "claude", model: "sonnet", sessionId: "claude-kept-1" }), 2);
    const outcome = await starting;
    assert.deepEqual(outcome, { kind: "started" });
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.restart_wait_ended"), false);
    // After Codex backoff exhausts, replacement start runs on claude with a fresh session (never passing the detached Codex thread ID to claude, and never attaching Codex notices).
    assert.deepEqual(opened, [
      { runtime: "codex", resume: "thr_switch_rt" },
      { runtime: "codex", resume: "thr_switch_rt" },
      { runtime: "claude", resume: undefined },
    ]);
    assert.equal(h.framesOf("agent:activity").some((f) => f.entries?.some((e) => e.kind === "system" && e.title === "New Codex CLI session")), false);
    await h.host.stopAgent("agent-codex-switch-rt", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("#proj-raft-computer:#133: Codex fresh open failure after SessionNotFoundError does not loop and emits oar.fallback diagnostics", async () => {
  const opened: Array<string | undefined> = [];
  const h = await harness({
    deps: codexPrepareDeps,
    openSession: async (launch) => {
      opened.push(launch.options.resume);
      if (launch.options.resume) {
        const err = new Error(`codex thread/resume failed: no rollout found for thread id ${launch.options.resume}`);
        err.name = "SessionNotFoundError";
        throw err;
      }
      const err = new Error("codex thread/start failed: backend returned HTTP 503");
      err.name = "RuntimeFailureError";
      throw err;
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-double-fail",
      launchId: "launch-codex-double-fail",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_missing_2" }),
    }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind === "fallback") {
      assert.equal(outcome.reason, "open_failed:RuntimeFailureError");
    }
    assert.deepEqual(opened, ["thr_missing_2", undefined], "must attempt fresh open once and stop without looping");
    assert.deepEqual(
      h.framesOf("agent:session:invalidate").map((f) => [f.sessionId, f.reason]),
      [["thr_missing_2", "missing"]],
    );
    const fallback = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
    assert.ok(fallback, "failed fresh open must emit daemon.agent.oar.fallback");
    assert.equal(fallback!.attrs.reason, "open_failed:RuntimeFailureError");
    assert.equal(fallback!.attrs.runtime_error_http_status, 503);
    assert.match(String(fallback!.attrs.runtime_error_message_excerpt), /HTTP 503/);
  } finally {
    await h.cleanup();
  }
});
