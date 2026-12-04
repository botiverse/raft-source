import assert from "node:assert/strict";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { harness, makeConfig, message, request, until } from "../testing/oarAgentHostHarness";
import type { OarAgentHostDeps } from "./oarAgentHost";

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

test("#proj-raft-computer:#133: Codex SessionUnavailableError(in_use) and RuntimeFailureError keep session and emit diagnostic envelope on oar.fallback", async () => {
  for (const [label, makeErr, expectedReason, expectedExcerpt] of [
    [
      "in_use",
      () => Object.assign(new Error("codex thread/resume failed: thread thr_busy_1 already has an active writer"), { name: "SessionUnavailableError", reason: "in_use" }),
      "resume_failed:SessionUnavailableError",
      "already has an active writer",
    ],
    [
      "runtime_failure",
      () => Object.assign(new Error("codex thread/resume failed: backend rejected rollout with status 502"), { name: "RuntimeFailureError" }),
      "resume_failed:RuntimeFailureError",
      "backend rejected rollout with status 502",
    ],
  ] as const) {
    const h = await harness({
      deps: codexPrepareDeps,
      openSession: async () => {
        throw makeErr();
      },
    });
    try {
      const outcome = await h.host.start(request({
        agentId: `agent-codex-${label}`,
        launchId: `launch-${label}`,
        config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: `thr_${label}` }),
      }));
      assert.equal(outcome.kind, "fallback", label);
      if (outcome.kind !== "fallback") continue;
      assert.equal(outcome.reason, expectedReason, label);
      assert.deepEqual(h.framesOf("agent:session:invalidate"), [], `${label} must NOT invalidate session`);
      const fallback = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
      assert.ok(fallback, `${label} must emit oar.fallback`);
      assert.equal(typeof fallback!.attrs.runtime_error_class, "string", label);
      assert.equal(typeof fallback!.attrs.runtime_error_fingerprint, "string", label);
      assert.ok(
        typeof fallback!.attrs.runtime_error_message_excerpt === "string"
        && fallback!.attrs.runtime_error_message_excerpt.includes(expectedExcerpt),
        `${label}: expected excerpt containing ${expectedExcerpt}, got ${String(fallback!.attrs.runtime_error_message_excerpt)}`,
      );
      if (label === "runtime_failure") {
        assert.equal(fallback!.attrs.runtime_error_http_status, 502, label);
      }
    } finally {
      await h.cleanup();
    }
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
