// #154 on the OAR host: an idle end (here the cold-idle stop) while the
// agent has a running `raft proc` job keeps the launch's credential and proxy
// registration as its dormant launch (no revoke); without a job, and at a
// person's stop, it is revoked as before. The dormant launch is never a live
// one: not in the host's running ids, not in its held credentials, not the
// proxy's live registration.
// Reverse-verified: drop `keepLaunchDormantForJobs` from release() and the
// first test sees the credential revoked; take IDLE_HANDOVER_REASONS out of
// its condition and the stop test keeps it.
import assert from "node:assert/strict";
import type { AgentConfig } from "@botiverse/raft-shared";
import { harness, makeConfig, message, request, until, type Harness } from "../testing/oarAgentHostHarness";
import { __resetAgentCredentialProxyForTest, hasDormantAgentCredentialProxy, registerAgentCredentialProxy } from "../agentCredentialProxy";
import { __resetDormantLaunchesForTest, dormantRunnerCredentialIds, installDormantLaunches } from "../agentDormantLaunch";

const HOUR_MS = 60 * 60_000;
const config = (overrides: Partial<AgentConfig> = {}): AgentConfig => makeConfig({
  sessionId: "sess-cold",
  envVars: { RAFT_WAKE_RECYCLE_MIN_CONTEXT_TOKENS: "50" },
  wakeRecycleOar: true,
  ...overrides,
});

async function withHost(jobs: boolean, fn: (h: Harness, offset: { ms: number }, dormantStarts: Array<Record<string, unknown>>) => Promise<void>, startConfig: AgentConfig = config()): Promise<void> {
  const dormantStarts: Array<Record<string, unknown>> = [];
  installDormantLaunches({ hasRunningJob: () => jobs, recordEvent: (name, attrs) => { if (name === "daemon.agent.dormant.started") dormantStarts.push(attrs); } });
  const offset = { ms: 0 };
  const h = await harness({
    deps: {
      now: () => Date.now() + offset.ms,
      featuresSweepMs: 10,
      // As the real launch preparation does (cliTransport.ts): the launch's credential proxy registration.
      prepareLaunch: async (ctx) => {
        await registerAgentCredentialProxy({
          agentId: ctx.agentId,
          launchId: ctx.launchId ?? null,
          serverUrl: ctx.config.serverUrl,
          apiKey: ctx.config.agentCredentialKey!,
          activeCapabilities: "read",
        });
        return {
          runtimeId: "grok",
          installation: { kind: "available", via: "bundled" },
          options: { cwd: ctx.workingDirectory, systemPrompt: ctx.standingPrompt, ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}) },
          busyDelivery: "after_turn",
        };
      },
    },
  });
  try {
    assert.deepEqual(await h.host.start(request({ config: startConfig, wakeMessage: message("m-1") })), { kind: "started" });
    await until(() => h.framesOf("agent:turn:ended").length > 0, "the first turn's end");
    await until(() => h.sessions[0]!.status().value.kind === "idle", "idle");
    await fn(h, offset, dormantStarts);
  } finally {
    await h.cleanup();
    __resetDormantLaunchesForTest();
    await __resetAgentCredentialProxyForTest();
  }
}

const coldStopped = (h: Harness) => h.events.some((event) => event.name === "daemon.agent.cold_idle_stop");

test("#154 OAR: the cold-idle end with a running job keeps the credential for it, and the agent is not running", async () => {
  await withHost(true, async (h, offset) => {
    offset.ms = 2 * HOUR_MS;
    await until(() => coldStopped(h), "the cold-idle stop");
    await h.host.unwound("agent-1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(h.revokes, [], "no revoke: the job keeps the credential");
    assert.equal(hasDormantAgentCredentialProxy("agent-1"), true);
    assert.deepEqual(dormantRunnerCredentialIds(), ["cred-1"]);
    assert.deepEqual(h.host.getRunningAgentIds(), [], "never a live launch");
    assert.deepEqual(h.host.getHeldRunnerCredentialIds(), [], "held as the dormant launch's, not the host's");
    assert.equal(h.host.owns("agent-1"), false);
  });
});

test("#154 OAR: the cold-idle end without a running job revokes as before", async () => {
  await withHost(false, async (h, offset) => {
    offset.ms = 2 * HOUR_MS;
    await until(() => coldStopped(h), "the cold-idle stop");
    await until(() => h.revokes.length > 0, "revoked");
    assert.equal(hasDormantAgentCredentialProxy("agent-1"), false);
  });
});

test("#154 OAR: a person's stop revokes even with a running job (a stop is no idle end)", async () => {
  await withHost(true, async (h) => {
    await h.host.stopAgent("agent-1");
    await until(() => h.revokes.length > 0, "revoked");
    assert.equal(hasDormantAgentCredentialProxy("agent-1"), false);
  });
});

// The other two OAR idle ends (IDLE_HANDOVER_REASONS), each with a running job.
const WARM = makeConfig({
  sessionId: "sess-warm",
  envVars: { RAFT_WAKE_RECYCLE_WARM_MIN_CONTEXT_TOKENS: "50", RAFT_WAKE_RECYCLE_WARM_MIN_WINDOW_TOKENS: "100000", RAFT_WAKE_RECYCLE_WARM_QUIET_MS: "50" },
  wakeRecycleWarm: true,
  wakeRecycleOar: true,
});
const IDLE_STOP = makeConfig({ runtime: "codex", sessionId: "sess-idle" });

for (const [reason, startConfig, stopEvent, advance] of [
  ["warm_recycle", WARM, "daemon.agent.wake_recycle.warm_stopped", false],
  ["idle_process_stop", IDLE_STOP, "daemon.agent.idle_process_stop", true],
] as const) {
  test(`#154 OAR: the ${reason} end with a running job keeps the credential for it`, async () => {
    await withHost(true, async (h, offset, dormantStarts) => {
      if (advance) offset.ms = 2 * HOUR_MS;
      await until(() => h.events.some((event) => event.name === stopEvent), reason);
      await h.host.unwound("agent-1");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(h.revokes, [], "no revoke: the job keeps the credential");
      assert.equal(hasDormantAgentCredentialProxy("agent-1"), true);
      assert.deepEqual(dormantStarts.map((attrs) => attrs.reason), [reason]);
      assert.deepEqual(h.host.getRunningAgentIds(), [], "never a live launch");
    }, startConfig);
  });
}
