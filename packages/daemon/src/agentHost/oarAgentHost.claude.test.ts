import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { CONTEXT_SESSIONS_FILENAME, rememberSessionContext } from "../contextGeneration";
import { spawnCliTransportDir } from "../drivers/cliTransport";
import { harness, makeConfig, message, request, until } from "../testing/oarAgentHostHarness";
import { oarOpenFailureClass, type OarAgentHostDeps } from "./oarAgentHost";
import { OarLaunchDeclined } from "./oarLaunch";
import { WARM_RECYCLE_STOPPED_EVENT } from "../wakeRecycleWarm";

const claudeConfig = (overrides: Parameters<typeof makeConfig>[0] = {}) => makeConfig({
  runtime: "claude",
  model: "sonnet",
  ...overrides,
});

const claudeLaunchDeps = (extra: Partial<OarAgentHostDeps> = {}): Partial<OarAgentHostDeps> => ({
  platform: "linux",
  prepareLaunch: async (ctx) => ({
    runtimeId: "claude",
    installation: { kind: "available", via: "executable", command: "/usr/local/bin/claude" },
    options: {
      cwd: ctx.workingDirectory,
      env: {},
      appendSystemPrompt: ctx.standingPrompt,
      ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}),
      ...(ctx.config.model ? { model: ctx.config.model } : {}),
    },
    busyDelivery: "now",
  }),
  ...extra,
});

test("OarAgentHost.supports allows Claude on Linux, macOS, and Windows (#oar-raft:#64)", async () => {
  const linux = await harness({ deps: { platform: "linux" } });
  const darwin = await harness({ deps: { platform: "darwin" } });
  const win32 = await harness({ deps: { platform: "win32" } });
  try {
    assert.deepEqual(linux.host.supports(request({ config: claudeConfig() })), { ok: true });
    assert.deepEqual(darwin.host.supports(request({ config: claudeConfig() })), { ok: true });
    assert.deepEqual(win32.host.supports(request({ config: claudeConfig() })), { ok: true });
  } finally {
    await Promise.all([linux.cleanup(), darwin.cleanup(), win32.cleanup()]);
  }
});

test("oarOpenFailureClass classifies Claude fast_mode_state serviceTier refusal as settings_not_confirmed", () => {
  const err = new Error("claude reports fast_mode_state off although serviceTier fast was requested (cooldown)");
  assert.equal(oarOpenFailureClass(err), "settings_not_confirmed");
});

test("OarAgentHost runs a Claude turn end-to-end and hands back cleanly on claude_not_found", async () => {
  const h = await harness({
    turn: async (turn) => {
      turn.say("Claude on OAR ready.");
    },
    deps: claudeLaunchDeps(),
  });
  try {
    const started = await h.host.start(request({
      agentId: "agent-claude-1",
      launchId: "launch-1",
      config: claudeConfig(),
      wakeMessage: message("m-1"),
    }));
    assert.deepEqual(started, { kind: "started" });
    await until(() => h.inputs.length === 1, "first Claude turn input delivered");
    assert.equal(h.opened.length, 1);
    assert.equal(h.opened[0]!.options.model, "sonnet");
    assert.ok(h.opened[0]!.options.appendSystemPrompt, "standing prompt carried in appendSystemPrompt");
    await h.host.stopAgent("agent-claude-1", { wait: true });
  } finally {
    await h.cleanup();
  }

  const missing = await harness({
    deps: {
      platform: "linux",
      prepareLaunch: async () => {
        throw new OarLaunchDeclined("claude_not_found", "Claude Code CLI not found");
      },
    },
  });
  try {
    const declined = await missing.host.start(request({
      agentId: "agent-claude-2",
      launchId: "launch-missing",
      config: claudeConfig(),
      wakeMessage: message("m-2"),
    }));
    assert.equal(declined.kind, "fallback");
    if (declined.kind === "fallback") {
      assert.equal(declined.reason, "claude_not_found");
    }
  } finally {
    await missing.cleanup();
  }
});

test("OarAgentHost enforces Claude CLI version floor (2.1.220) on warm-recycle stop", async () => {
  for (const [label, version, expectStopped] of [
    ["unknown version", undefined, false],
    ["below floor 2.1.219", "2.1.219 (Claude Code)", false],
    ["at floor 2.1.220", "2.1.220 (Claude Code)", true],
  ] as const) {
    const h = await harness({
      turn: async (turn) => {
        turn.say("done");
      },
      deps: claudeLaunchDeps({
        detectedRuntimeCliVersion: () => version,
      }),
    });
    try {
      const started = await h.host.start(request({
        agentId: "agent-claude-floor",
        launchId: "launch-floor",
        config: claudeConfig({
          wakeRecycleOar: true,
          wakeRecycleWarm: true,
          envVars: {
            RAFT_WAKE_RECYCLE_WARM_MIN_CONTEXT_TOKENS: "50",
            RAFT_WAKE_RECYCLE_WARM_MIN_WINDOW_TOKENS: "100000",
            RAFT_WAKE_RECYCLE_WARM_CEILING_TOKENS: "100",
          },
        }),
        wakeMessage: message("m-floor"),
      }));
      assert.deepEqual(started, { kind: "started" }, label);
      await until(() => h.framesOf("agent:turn:ended").length > 0, `${label}: turn ended`);
      await until(() => h.sessions[0]!.status().value.kind === "idle", `${label}: idle`);
      if (expectStopped) {
        await until(() => h.events.some((e) => e.name === WARM_RECYCLE_STOPPED_EVENT), `${label}: warm recycle stopped`);
      } else {
        // Give any synchronous/microtask ceiling stop a chance to fire; it must not.
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(h.events.some((e) => e.name === WARM_RECYCLE_STOPPED_EVENT), false, `${label}: must not stop below Claude 2.1.220 floor`);
      }
      await h.host.stopAgent("agent-claude-floor", { wait: true });
    } finally {
      await h.cleanup();
    }
  }
});

test("OarAgentHost recovers a missing Claude session (SessionNotFoundError) in place without handing back to legacy", async () => {
  const opened: Array<string | undefined> = [];
  const inputs: string[] = [];
  const steered: string[] = [];
  const fresh = scriptedRuntime({
    turn: (turn) => {
      inputs.push(turn.input);
      turn.say("fresh claude ok");
      steered.push(...turn.steered);
    },
  });
  let firstOpenReady!: () => void;
  const firstOpenStarted = new Promise<void>((resolve) => { firstOpenReady = resolve; });
  let releaseFirstOpen!: () => void;
  const firstOpenGate = new Promise<void>((resolve) => { releaseFirstOpen = resolve; });
  const h = await harness({
    deps: claudeLaunchDeps({
      openSession: async (launch) => {
        opened.push(launch.options.resume);
        if (launch.options.resume) {
          firstOpenReady();
          await firstOpenGate;
          const error = new Error(`No conversation found with session ID: ${launch.options.resume}`);
          error.name = "SessionNotFoundError";
          throw error;
        }
        return fresh.session({ kind: "available", via: "bundled" }, launch.options);
      },
    }),
  });
  try {
    const transportDir = spawnCliTransportDir({ slockHome: h.dataDir, agentId: "agent-claude-missing", launchId: "launch-missing-session" });
    await mkdir(transportDir, { recursive: true });
    rememberSessionContext(transportDir, "missing-claude-sess-1", "ctx-old-claude");

    const startPromise = h.host.start(request({
      agentId: "agent-claude-missing",
      launchId: "launch-missing-session",
      config: claudeConfig({ sessionId: "missing-claude-sess-1" }),
      wakeMessage: message("m-wake"),
    }));
    await firstOpenStarted;
    // A message arriving while the doomed resume is opening must be carried into the fresh session.
    const carriedPromise = h.host.deliverMessage("agent-claude-missing", message("m-carried", { content: "carried-during-failed-resume" }));
    releaseFirstOpen();

    const outcome = await startPromise;
    assert.deepEqual(outcome, { kind: "started" });
    assert.equal(await carriedPromise, true, "carried delivery accepted by fresh Claude session");
    assert.deepEqual(opened, ["missing-claude-sess-1", undefined], "one refused resume, then one fresh open");
    assert.ok(h.events.some((event) =>
      event.name === "daemon.agent.oar.resume_failed_new_session"
      && event.attrs.runtime === "claude"
      && event.attrs.failure === "SessionNotFoundError"
    ));
    assert.equal(h.events.some((event) => event.name === "daemon.agent.oar.fallback"), false, "must not hand back to legacy");
    assert.deepEqual(
      h.framesOf("agent:session:invalidate").map((frame) => [frame.sessionId, frame.reason]),
      [["missing-claude-sess-1", "missing"]],
    );
    const sessionsMap = (JSON.parse(await readFile(path.join(path.dirname(transportDir), CONTEXT_SESSIONS_FILENAME), "utf8")) as { sessions: Record<string, { contextId: string }> }).sessions;
    assert.equal(sessionsMap["missing-claude-sess-1"], undefined, "rememberSessionContext forgot the missing Claude session");
    await until(() => [...inputs, ...steered].some((text) => text.includes("carried-during-failed-resume") || text.includes("m-carrie")), "carried delivery reached the fresh Claude session");
    await until(() => h.framesOf("agent:activity").some((frame) =>
      frame.entries?.some((entry) => entry.kind === "system" && entry.title === "New Claude Code session" && entry.text.includes("missing-claude-sess-1")),
    ), "Activity Log notice naming the missing session");
    await h.host.stopAgent("agent-claude-missing", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("OarAgentHost does not loop if the fresh Claude open after SessionNotFoundError also fails", async () => {
  const opened: Array<string | undefined> = [];
  const h = await harness({
    deps: claudeLaunchDeps({
      openSession: async (launch) => {
        opened.push(launch.options.resume);
        if (launch.options.resume) {
          const error = new Error("No conversation found with session ID");
          error.name = "SessionNotFoundError";
          throw error;
        }
        const freshError = new Error("fresh open failed");
        freshError.name = "TimeoutError";
        throw freshError;
      },
    }),
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-claude-no-loop",
      launchId: "launch-no-loop",
      config: claudeConfig({ sessionId: "missing-claude-sess-2" }),
      wakeMessage: message("m-no-loop"),
    }));
    assert.deepEqual(opened, ["missing-claude-sess-2", undefined]);
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind === "fallback") {
      assert.equal(outcome.reason, "open_failed:TimeoutError");
      assert.equal(outcome.request.config.sessionId, null);
    }
  } finally {
    await h.cleanup();
  }
});

test("OarAgentHost still hands back non-SessionNotFoundError Claude resume failures without invalidating the session", async () => {
  const h = await harness({
    deps: claudeLaunchDeps({
      openSession: async () => {
        const error = new Error("claude initialize timed out");
        error.name = "TimeoutError";
        throw error;
      },
    }),
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-claude-timeout",
      launchId: "launch-timeout",
      config: claudeConfig({ sessionId: "existing-claude-sess-1" }),
      wakeMessage: message("m-timeout"),
    }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind === "fallback") {
      assert.equal(outcome.reason, "resume_failed:TimeoutError");
      assert.equal(outcome.request.config.sessionId, "existing-claude-sess-1");
    }
    assert.deepEqual(h.framesOf("agent:session:invalidate"), []);
    assert.equal(h.events.some((event) => event.name === "daemon.agent.oar.resume_failed_new_session"), false);
    assert.ok(h.events.some((event) => event.name === "daemon.agent.oar.fallback" && event.attrs.reason === "resume_failed:TimeoutError"));
  } finally {
    await h.cleanup();
  }
});

test("OarAgentHost.supports routes detected Claude CLI < 2.1.280 directly to legacy without entering OAR (#raft-feature-flag:#85)", async () => {
  for (const version of ["2.1.278 (Claude Code)", "2.1.114 (Claude Code)", "2.0.76", "unparseable"]) {
    const h = await harness({ deps: { platform: "linux", detectedRuntimeCliVersion: (id) => (id === "claude" ? version : undefined) } });
    try {
      assert.deepEqual(
        h.host.supports(request({ config: claudeConfig() })),
        { ok: false, reason: "claude_version_unsupported" },
        version,
      );
      // Explicit custom command defers to prepareClaudeOarLaunch so a custom >= 2.1.280 binary can still run on OAR.
      assert.deepEqual(
        h.host.supports(request({
          config: claudeConfig({
            runtimeConfig: {
              version: 1,
              runtime: "claude",
              provider: { kind: "default" },
              model: { kind: "preset", id: "sonnet" },
              mode: { kind: "default" },
              command: "/opt/new-claude/claude",
            } as never,
          }),
        })),
        { ok: true },
        `custom command bypasses host detected version (${version})`,
      );
    } finally {
      await h.cleanup();
    }
  }
  for (const version of ["2.1.280 (Claude Code)", "2.1.326 (Claude Code)", undefined]) {
    const h = await harness({ deps: { platform: "linux", detectedRuntimeCliVersion: (id) => (id === "claude" ? version : undefined) } });
    try {
      assert.deepEqual(h.host.supports(request({ config: claudeConfig() })), { ok: true }, String(version));
    } finally {
      await h.cleanup();
    }
  }
});

test("OarAgentHost skips daemon.agent.oar.fallback on prelaunchRoute decline (#raft-feature-flag:#85)", async () => {
  const h = await harness({
    deps: {
      platform: "linux",
      prepareLaunch: async () => {
        throw new OarLaunchDeclined("claude_version_unsupported", "Claude Code CLI 2.1.278 is older than 2.1.280", { prelaunchRoute: true });
      },
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-claude-old",
      launchId: "launch-old",
      config: claudeConfig({ sessionId: "sess-1" }),
      wakeMessage: message("m-old"),
    }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind === "fallback") {
      assert.equal(outcome.reason, "claude_version_unsupported");
      assert.equal(outcome.prelaunchRoute, true);
    }
    assert.equal(
      h.events.some((event) => event.name === "daemon.agent.oar.fallback"),
      false,
      "pre-launch version route must NOT emit daemon.agent.oar.fallback",
    );
  } finally {
    await h.cleanup();
  }
});
