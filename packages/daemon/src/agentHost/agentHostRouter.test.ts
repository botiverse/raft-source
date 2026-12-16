import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import type { AgentConfig, AgentInboxAppItem, AgentMessage, MachineToServerMessage } from "@botiverse/raft-shared";
import { exampleMessage } from "../axExampleFixtures";
import type { AgentStartAcceptance } from "../agentStartDispatchProjection";
import { getDriver, registeredRuntimeIds } from "../drivers/index";
import { NON_RETRYABLE_SPAWN_FAILURE_REASONS, UNCOUNTED_SPAWN_FAILURE_REASONS } from "@botiverse/raft-shared";
import { installationSetupUserMessage, OarOnlyStartError, RuntimeExecutableNotFoundError, RuntimeInstallationSetupError, RuntimeNotAllowedStartError } from "../spawnFailureErrors";
import { ALLOWED_RUNTIMES_ENV, resetAllowedRuntimesForTests } from "../allowedRuntimes";
import { RuntimeVersionTooOldError } from "../runtimeLaunchVersion";
import { classifySpawnFailure, startFailureActivity } from "../spawnFailureClassification";
import { SpecHandbacks } from "../specHandbacks";
import { ServerStartLedgerService } from "../serverStartLedgerService";
import { AgentHostRouter, oarOpenFailureDetail } from "./agentHostRouter";
import type { AgentStartRequest, LegacyAgentHost } from "./agentLifecycleHost";
import { OAR_HOSTED_RUNTIMES, type HeldDelivery, type OarAgentHost, type OarHostSupport, type OarStartOutcome } from "./oarAgentHost";

function config(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "a", displayName: null, description: null, model: "default", runtime: "grok", reasoningEffort: null,
    envVars: null, sessionId: "grok-session-1", serverUrl: "http://localhost:3001", authToken: "", runtimeHost: "oar",
    ...overrides,
  };
}

class FakeLegacy {
  state: "none" | "idle" | "active" = "none";
  readonly calls: string[] = [];
  readonly starts: unknown[][] = [];
  readonly delivered: AgentMessage[] = [];
  agentHostState(): "none" | "idle" | "active" { return this.state; }
  startOutcome: "started" | "cancelled" = "started";
  async startAgent(...args: unknown[]): Promise<"started" | "cancelled"> { this.calls.push("start"); this.starts.push(args); this.state = "active"; return this.startOutcome; }
  getAgentStartAcceptance(): AgentStartAcceptance { return { queueState: "queued", queueDepth: 1, queueAgeMs: 0 }; }
  async stopAgent(_agentId: string, options?: { silent?: boolean }): Promise<void> { this.calls.push(`stop:${options?.silent ? "silent" : "loud"}`); this.state = "none"; }
  async stopAll(): Promise<void> {}
  deliverMessage(_agentId: string, message: AgentMessage): boolean { this.delivered.push(message); return true; }
  purgeInboxMessagesForChannels() { return { removedCount: 0 }; }
  respondToActivityProbe() {}
  async interruptTurn() { return { outcome: "not_running" as const }; }
  readonly sideAskCalls: Array<{ agentId: string; kind: string }> = [];
  readonly stoppedSideAsks: string[] = [];
  sideAskResult: { outcome: "answered" | "unsupported_runtime" | "agent_not_running"; text?: string } = { outcome: "answered", text: "legacy" };
  async sideAsk(request: { agentId: string; kind: string }) { this.sideAskCalls.push({ agentId: request.agentId, kind: request.kind }); return this.sideAskResult; }
  stopSideAsk(agentId: string) { this.stoppedSideAsks.push(agentId); }
  async notifyAgentAppInbox() { return true; }
  deliverRuntimeProfileNotification() { return true; }
  getRunningAgentIds() { return []; }
  heldCredentialIds: string[] = [];
  getHeldRunnerCredentialIds(): string[] { return this.heldCredentialIds; }
  getAgentSessionId() { return null; }
  getAgentLaunchId() { return null; }
  setTracer() {}
  setCliTransportTraceDir() {}
  setServerTurnEndedCapable() {}
  readonly features: unknown[] = [];
  applyServerFeatures(features: unknown): void { this.features.push(features); }
}

class FakeOar {
  owned = new Set<string>();
  support: OarHostSupport = { ok: true };
  outcome: OarStartOutcome = { kind: "started" };
  readonly started: AgentStartRequest[] = [];
  owns(agentId: string): boolean { return this.owned.has(agentId); }
  isUnwinding(): boolean { return false; }
  async unwound(): Promise<void> {}
  supports(): OarHostSupport { return this.support; }
  /** Runs inside `start`, before it returns (a wake parked mid-start, say). */
  onStart?: (request: AgentStartRequest) => void;
  start(request: AgentStartRequest): Promise<OarStartOutcome> {
    this.started.push(request);
    this.onStart?.(request);
    this.owned.add(request.agentId);
    const outcome = this.outcome;
    if (outcome.kind === "fallback") this.owned.delete(request.agentId);
    return Promise.resolve(outcome);
  }
  getAgentStartAcceptance(): AgentStartAcceptance { return { queueState: "starting", queueDepth: 0, queueAgeMs: 0 }; }
  async stopAgent(agentId: string): Promise<void> { this.owned.delete(agentId); }
  async stopAll(): Promise<void> {}
  getRunningAgentIds(): string[] { return [...this.owned]; }
  heldCredentialIds: string[] = [];
  getHeldRunnerCredentialIds(): string[] { return this.heldCredentialIds; }
  setTracer() {}
  setCliTransportTraceDir() {}
  setServerTurnEndedCapable() {}
  readonly features: unknown[] = [];
  applyServerFeatures(features: unknown): void { this.features.push(features); }
  readonly droppedReports: Array<{ agentId: string; launchId: string | null; reason: string; eventIds: readonly string[] }> = [];
  readonly sideAskCalls: Array<{ agentId: string; kind: string }> = [];
  readonly stoppedSideAsks: string[] = [];
  sideAskResult: { outcome: "answered" | "unsupported_runtime" | "agent_not_running"; text?: string } = { outcome: "answered", text: "oar" };
  async sideAsk(request: { agentId: string; kind: string }) { this.sideAskCalls.push({ agentId: request.agentId, kind: request.kind }); return this.sideAskResult; }
  stopSideAsk(agentId: string) { this.stoppedSideAsks.push(agentId); }
  readonly codexRealtimeStarts: Array<{ agentId: string; callId: string }> = [];
  readonly codexRealtimeStops: Array<{ agentId: string; callId: string }> = [];
  readonly codexRealtimeAllStops: Array<string | undefined> = [];
  codexRealtimeActive = new Set<string>();
  async startCodexRealtime(request: { agentId: string; callId: string }) {
    this.codexRealtimeStarts.push({ agentId: request.agentId, callId: request.callId });
    this.codexRealtimeActive.add(request.agentId);
    return { outcome: "ready" as const, sdp: "v=0\r\n", realtimeSessionId: "rt-1" };
  }
  stopCodexRealtime(request: { agentId: string; callId: string }) {
    this.codexRealtimeStops.push({ agentId: request.agentId, callId: request.callId });
    this.codexRealtimeActive.delete(request.agentId);
  }
  stopCodexRealtimeForAgent(agentId: string) { this.codexRealtimeActive.delete(agentId); }
  stopAllCodexRealtime(reason?: string) {
    this.codexRealtimeAllStops.push(reason);
    this.codexRealtimeActive.clear();
  }
  codexRealtimeRunning(agentId: string) { return this.codexRealtimeActive.has(agentId); }
  reportDroppedAppEvents(agentId: string, launchId: string | null, reason: string, eventIds: readonly string[]): void {
    this.droppedReports.push({ agentId, launchId, reason, eventIds });
  }
}

function router() {
  const legacy = new FakeLegacy();
  const oar = new FakeOar();
  const traces: Array<Record<string, unknown>> = [];
  const released: string[] = [];
  // The shared store the router ends a handback in (core.ts passes the session state's).
  const specHandbacks = new SpecHandbacks(() => 0);
  const hosts = new AgentHostRouter(legacy as unknown as LegacyAgentHost, oar as unknown as OarAgentHost, {
    specHandbacks,
    recordEvent: (name, attrs) => { if (name === "daemon.agent.host.selected") traces.push(attrs); },
    settleNotSpawned: () => {},
    releaseUnusedCredential: (agentId, config) => { released.push(`${agentId}:${config.agentCredentialId ?? ""}`); },
  });
  return { legacy, oar, traces, hosts, released, specHandbacks };
}

test("no OAR request: the legacy host runs the start as before", async () => {
  const { legacy, oar, traces, hosts } = router();
  await hosts.startAgent("agent-1", config({ runtimeHost: undefined }), undefined, undefined, undefined, "launch-1");
  assert.deepEqual(legacy.calls, ["start"]);
  assert.equal(oar.started.length, 0);
  assert.deepEqual(traces.map((trace) => [trace.requested, trace.host]), [["legacy", "legacy"]]);
});

test("an OAR request the OAR host supports runs there; an idle legacy restart config is dropped first", async () => {
  const { legacy, oar, traces, hosts } = router();
  legacy.state = "idle";
  const started = hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  // Read synchronously by the core right after the call.
  assert.equal(hosts.getAgentStartAcceptance("agent-1").queueState, "starting");
  await started;
  assert.deepEqual(legacy.calls, ["stop:silent"]);
  assert.equal(oar.started[0]!.launchId, "launch-1");
  assert.deepEqual(traces.map((trace) => trace.host), ["oar"]);
});

test("step 11c: a start on the OAR host ends a legacy handback too (it never reaches the legacy host)", async () => {
  const { legacy, oar, hosts, specHandbacks } = router();
  specHandbacks.mark("agent-1");
  specHandbacks.mark("agent-2");
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  assert.equal(oar.started.length, 1);
  assert.deepEqual(legacy.calls, []);
  assert.equal(specHandbacks.has("agent-1"), false, "the start ended its agent's handback in the shared store");
  assert.equal(specHandbacks.has("agent-2"), true, "another agent's handback is kept");
});

test("an unsupported OAR request falls back to the legacy host with the reason traced", async () => {
  const { legacy, oar, traces, hosts } = router();
  oar.support = { ok: false, reason: "platform_unsupported" };
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  assert.deepEqual(legacy.calls, ["start"]);
  assert.equal(traces[0]!.fallback_reason, "platform_unsupported");
});

test("a legacy process or start keeps the agent on the legacy host (never two runtimes)", async () => {
  const { legacy, oar, traces, hosts } = router();
  legacy.state = "active";
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-2");
  assert.deepEqual(legacy.calls, ["start"]);
  assert.equal(oar.started.length, 0);
  assert.equal(traces[0]!.fallback_reason, "legacy_holds_agent");
});

test("an agent running on OAR stays there for a later start even when the flag went off", async () => {
  const { legacy, oar, traces, hosts } = router();
  oar.owned.add("agent-1");
  oar.outcome = { kind: "rebound" };
  await hosts.startAgent("agent-1", config({ runtimeHost: undefined }), undefined, undefined, undefined, "launch-2");
  assert.deepEqual(legacy.calls, []);
  assert.equal(oar.started[0]!.launchId, "launch-2");
  assert.equal(traces[0]!.fallback_reason, "oar_holds_agent");
});

test("a start the OAR host hands back runs on the legacy host with the same session and the held deliveries", async () => {
  const { legacy, oar, traces, hosts } = router();
  const held: AgentMessage = { ...exampleMessage, message_id: "held-1" };
  let settled: boolean | Promise<boolean> | undefined;
  const heldDelivery: HeldDelivery = { message: held, context: {}, droppedAppEventIds: ["evt-1"], settle: (accepted) => { settled = accepted; } };
  oar.outcome = {
    kind: "fallback",
    reason: "resume_failed:SessionNotFoundError",
    request: { agentId: "agent-1", config: config(), launchId: "launch-2", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [heldDelivery],
  };
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  assert.deepEqual(legacy.calls, ["start"]);
  assert.equal((legacy.starts[0]![1] as AgentConfig).sessionId, "grok-session-1", "the legacy host resumes the same session");
  assert.equal(legacy.starts[0]![5], "launch-2", "the newest launch the OAR start carried");
  assert.deepEqual(legacy.delivered, [held]);
  assert.equal(settled, true);
  assert.deepEqual(oar.droppedReports, [], "the legacy host takes them: nothing dropped");
  assert.deepEqual(traces.map((trace) => [trace.host, trace.stage, trace.fallback_reason]), [
    ["oar", "start", undefined],
    ["legacy", "oar_fallback", "resume_failed:SessionNotFoundError"],
  ]);
});

test("a start kept on OAR (failHere) fails without the legacy host; its held app event is reported", async () => {
  const { legacy, oar, hosts } = router();
  let settled: boolean | Promise<boolean> | undefined;
  oar.outcome = {
    kind: "fallback",
    reason: "cursor_sdk_status_unknown",
    request: { agentId: "agent-1", config: config(), launchId: "launch-2", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [{ message: { ...exampleMessage, message_id: "held-1" }, context: {}, droppedAppEventIds: ["evt-1"], settle: (accepted) => { settled = accepted; } }],
    failHere: "Cursor's sign-in could not be read.",
  };
  await rejectsOarOnly(hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1"));
  assert.deepEqual(legacy.calls, []);
  assert.equal(settled, false);
  assert.deepEqual(oar.droppedReports, [{ agentId: "agent-1", launchId: "launch-2", reason: "oar_kept_failed", eventIds: ["evt-1"] }]);
});

// Core acks a delivery it promoted to a start's wake only when the start was
// not cancelled (a start a drain held, ended by a stop or the shutdown).
test("a start's outcome reaches the core: an OAR start a stop ended is cancelled, on either host", async () => {
  const { legacy, oar, hosts } = router();
  oar.outcome = { kind: "stopped" };
  assert.equal(await hosts.startAgent("agent-oar", config(), undefined, undefined, undefined, "launch-1"), "cancelled");
  // A later start carried by the session OAR still holds.
  oar.owned.add("agent-oar");
  assert.equal(await hosts.startAgent("agent-oar", config(), undefined, undefined, undefined, "launch-2"), "cancelled");
  oar.outcome = { kind: "rebound" };
  assert.equal(await hosts.startAgent("agent-oar", config(), undefined, undefined, undefined, "launch-3"), "started");

  legacy.startOutcome = "cancelled";
  assert.equal(await hosts.startAgent("agent-legacy", config({ runtimeHost: undefined }), undefined, undefined, undefined, "launch-4"), "cancelled");
  legacy.startOutcome = "started";
  assert.equal(await hosts.startAgent("agent-legacy-2", config({ runtimeHost: undefined }), undefined, undefined, undefined, "launch-5"), "started");
});

test("lifecycle calls follow the agent's current host", async () => {
  const { legacy, oar, hosts } = router();
  oar.owned.add("agent-1");
  assert.equal(hosts.getAgentStartAcceptance("agent-1").queueState, "starting");
  assert.equal(hosts.getAgentStartAcceptance("agent-2").queueState, "queued");
  assert.deepEqual(hosts.getRunningAgentIds(), ["agent-1"]);
  assert.deepEqual(await hosts.sideAsk({ type: "agent:side-ask", requestId: "req-1", agentId: "agent-1", kind: "status" }), { outcome: "answered", text: "oar" });
  assert.deepEqual(await hosts.sideAsk({ type: "agent:side-ask", requestId: "req-2", agentId: "agent-2", kind: "status" }), { outcome: "answered", text: "legacy" });
  assert.deepEqual(oar.sideAskCalls, [{ agentId: "agent-1", kind: "status" }]);
  assert.deepEqual(legacy.sideAskCalls, [{ agentId: "agent-2", kind: "status" }]);
  hosts.stopSideAsk("agent-1");
  assert.deepEqual(oar.stoppedSideAsks, ["agent-1"]);
  assert.deepEqual(legacy.stoppedSideAsks, ["agent-1"]);
  await hosts.stopAgent("agent-1");
  assert.equal(oar.owns("agent-1"), false);
  assert.deepEqual(legacy.calls, [], "the legacy host held nothing for it");
});

// ── Runtimes with no legacy driver (RuntimeDriver.oarOnly: Qwen Code, Qoder) ──

function oarOnlyConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return config({ runtime: "qwen", sessionId: "qwen-session-1", runtimeHost: undefined, ...overrides });
}

function oarOnlyFallback(reason: string, extra: Partial<Extract<OarStartOutcome, { kind: "fallback" }>> = {}): { outcome: OarStartOutcome; settled: () => unknown } {
  let settled: unknown;
  const held: HeldDelivery = { message: { ...exampleMessage, message_id: "held-1" }, context: {}, droppedAppEventIds: ["evt-1"], settle: (accepted) => { settled = accepted; } };
  return {
    outcome: {
      kind: "fallback",
      reason,
      request: { agentId: "agent-1", config: oarOnlyConfig(), launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
      held: [held],
      ...extra,
    },
    settled: () => settled,
  };
}

async function rejectsOarOnly(promise: Promise<unknown>): Promise<OarOnlyStartError> {
  let thrown: unknown;
  await promise.catch((error: unknown) => { thrown = error; });
  assert.ok(thrown instanceof OarOnlyStartError, `expected OarOnlyStartError, got ${String(thrown)}`);
  return thrown;
}

test("structure: every OAR-only driver has an OAR launch, and its spawn is never a way to run it", () => {
  const oarOnly = registeredRuntimeIds().filter((id) => getDriver(id).oarOnly);
  assert.deepEqual(oarOnly.sort(), ["bottega", "codex", "devin", "dsh", "minimax-code", "muse", "pi", "qoder", "qwen"]);
  for (const id of oarOnly) {
    assert.ok(OAR_HOSTED_RUNTIMES.has(id), `${id} is launched by the OAR host`);
    assert.throws(() => getDriver(id).spawn({} as never), /runs only on the OAR host/);
  }
});

test("an OAR-only runtime runs on the OAR host even when the start did not ask for it", async () => {
  const { legacy, oar, traces, hosts } = router();
  await hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1");
  assert.deepEqual(legacy.calls, []);
  assert.equal(oar.started.length, 1);
  assert.deepEqual(traces.map((trace) => [trace.requested, trace.host]), [["oar", "oar"]]);
});

test("a retired runtime start reaches legacy cleanup instead of throwing before credential/wake release", async () => {
  const { legacy, oar, hosts } = router();
  await hosts.startAgent("agent-1", { ...oarOnlyConfig(), runtime: "gemini", runtimeHost: undefined }, undefined, undefined, undefined, "launch-1");
  assert.equal(legacy.calls.length, 1);
  assert.equal(oar.started.length, 0);
});

test("an OAR-only start the OAR host does not support fails instead of reaching the legacy host", async () => {
  const { legacy, oar, traces, hosts } = router();
  oar.support = { ok: false, reason: "platform_unsupported" };
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  assert.deepEqual(legacy.calls, []);
  assert.equal(oar.started.length, 0);
  assert.equal(error.notSpawnedReason, "start_rejected");
  assert.match(classifySpawnFailure(error).userMessage, /Qwen Code does not run on Windows Computers yet/);
  assert.deepEqual(traces.map((trace) => [trace.host, trace.stage, trace.fallback_reason]), [["none", "oar_only_refused", "platform_unsupported"]]);
});

test("a legacy start holding the agent fails an OAR-only start rather than joining it", async () => {
  const { legacy, hosts } = router();
  legacy.state = "active";
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  assert.equal(error.hostReason, "legacy_holds_agent");
  assert.deepEqual(legacy.calls, []);
});

test("an OAR-only start the OAR host hands back fails with the launch's own error; held deliveries are not taken", async () => {
  const { legacy, oar, traces, hosts } = router();
  const missing = oarOnlyFallback("error:RuntimeExecutableNotFoundError", {
    cause: new RuntimeExecutableNotFoundError({ runtimeId: "qwen", message: "Qwen Code CLI (qwen) was not found on this computer" }),
  });
  oar.outcome = missing.outcome;
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  assert.deepEqual(legacy.calls, []);
  assert.deepEqual(legacy.delivered, []);
  assert.equal(missing.settled(), false);
  // Its app event is reported, to be sent again at the next start.
  assert.deepEqual(oar.droppedReports, [{ agentId: "agent-1", launchId: "launch-1", reason: "oar_only_failed", eventIds: ["evt-1"] }]);
  const classified = classifySpawnFailure(error);
  assert.equal(classified.reason, "runtime_not_found");
  assert.match(classified.userMessage, /Qwen Code is not installed on this Computer/);
  assert.deepEqual(traces.at(-1), {
    agentId: "agent-1", launchId: "launch-1", runtime: "qwen", requested: "oar", host: "none", stage: "oar_only_failed",
    session_id_present: true, fallback_reason: "error:RuntimeExecutableNotFoundError",
  });
});

test("task #113: a launch preparation's own refusal (a Codex access mode this Computer can't run) fails the start in its words, not retried", async () => {
  const { legacy, oar, hosts } = router();
  const text = "This computer can't run Codex's sandbox. On Ubuntu 24.04 or newer, install the bubblewrap package.";
  const refused = oarOnlyFallback("error:OarOnlyStartError", {
    cause: new OarOnlyStartError({ runtimeId: "codex", hostReason: "codex_sandbox_unavailable", userMessage: text, spawnFailureCode: "runtime_config_invalid" }),
  });
  oar.outcome = refused.outcome;
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  assert.deepEqual(legacy.calls, []);
  assert.equal(refused.settled(), false);
  const classified = classifySpawnFailure(error);
  assert.equal(classified.reason, "runtime_config_invalid");
  assert.equal(classified.userMessage, text);
});

test("OAR-only launch version-too-old refusals preserve runtime_version_too_old", async () => {
  const { legacy, oar, hosts } = router();
  const tooOld = new RuntimeVersionTooOldError({
    runtimeId: "pi",
    displayName: "Pi",
    actualVersion: "1.2.0",
    testedGoodVersion: "1.4.0",
  });
  const refused = oarOnlyFallback("error:RuntimeVersionTooOldError", { cause: tooOld });
  oar.outcome = refused.outcome;
  await assert.rejects(
    hosts.startAgent("agent-1", oarOnlyConfig({ runtime: "pi" }), undefined, undefined, undefined, "launch-1"),
    (err: unknown) => {
      assert.equal(err, tooOld);
      assert.equal(classifySpawnFailure(err).reason, "runtime_version_too_old");
      return true;
    },
  );
  assert.deepEqual(legacy.calls, []);
  assert.equal(refused.settled(), false);
});

test("OAR's installation setup refusals fail the start as runtime_config_invalid (not retried), in words per code; held deliveries are not taken", async () => {
  // Every viewer of the agent reads the sentence: a command under the Computer user's home reads `~/…`, anywhere else only its file name.
  const homeCommand = path.join(os.homedir(), ".local", "bin", "qwen");
  const cases = [
    { setupCode: "unrecognized_executable", command: homeCommand, wording: /^Qwen Code at ~\/\.local\/bin\/qwen isn't Qwen Code's own CLI \(another program with the same name\?\)\. Install Qwen Code's CLI on this Computer or put it first on PATH, then restart the agent\.$/ },
    { setupCode: "readiness_failed", command: "/usr/bin/qwen", wording: /^Qwen Code's readiness check failed on this Computer \(`qwen`\): it said no\. Fix or reinstall it, then restart the agent\.$/ },
    { setupCode: "unsupported_node_version", wording: /^Qwen Code can't run on this Computer: it said no\. Fix that, then restart the agent\.$/ },
  ];
  for (const { setupCode, command, wording } of cases) {
    const { legacy, oar, traces, hosts } = router();
    const refused = oarOnlyFallback("error:RuntimeInstallationSetupError", {
      cause: new RuntimeInstallationSetupError({ runtimeId: "qwen", displayName: "Qwen Code", setupCode, setupReason: "it said no", ...(command ? { command } : {}) }),
    });
    oar.outcome = refused.outcome;
    const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
    assert.deepEqual(legacy.calls, [], setupCode);
    assert.equal(refused.settled(), false, "held deliveries stay for the next start");
    assert.deepEqual(oar.droppedReports, [{ agentId: "agent-1", launchId: "launch-1", reason: "oar_installation_setup", eventIds: ["evt-1"] }]);
    const classified = classifySpawnFailure(error);
    assert.equal(classified.reason, "runtime_config_invalid", setupCode);
    assert.ok(NON_RETRYABLE_SPAWN_FAILURE_REASONS.includes(classified.reason), "the server stops automatic relaunches");
    assert.match(classified.userMessage, wording);
    if (command) {
      assert.equal(classified.userMessage.includes(command), false, "never the raw path in the sentence");
      assert.equal(error.startErrorText, `${setupCode} ${command}: it said no`, "the raw path only in the manager-only error text");
    }
    assert.equal(error.hostReason, `installation_${setupCode}`);
    assert.equal(traces.at(-1)?.stage, "oar_installation_setup");
  }
});

test("installationSetupUserMessage never names the Computer user: /Users/alice/... reads ~/..., elsewhere only the file name", () => {
  const problem = (command: string) => ({ setupCode: "unrecognized_executable", setupReason: "x", command });
  assert.match(installationSetupUserMessage("OpenCode", problem("/Users/alice/.opencode/bin/opencode"), "/Users/alice"), /^OpenCode at ~\/\.opencode\/bin\/opencode isn't/);
  assert.match(installationSetupUserMessage("OpenCode", problem("/opt/alice/opencode"), "/Users/alice"), /^OpenCode at `opencode` isn't/);
});

test("an OpenCode setup refusal fails the start too, instead of handing it to the legacy host's same executable", async () => {
  const { legacy, oar, hosts } = router();
  const opencode = config({ runtime: "opencode", sessionId: null });
  const refused = oarOnlyFallback("error:RuntimeInstallationSetupError", {
    cause: new RuntimeInstallationSetupError({ runtimeId: "opencode", displayName: "OpenCode", setupCode: "unrecognized_executable", setupReason: "not OpenCode", command: "/usr/local/bin/opencode" }),
  });
  oar.outcome = { ...refused.outcome, request: { ...(refused.outcome as Extract<OarStartOutcome, { kind: "fallback" }>).request, config: opencode } } as OarStartOutcome;
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", opencode, undefined, undefined, undefined, "launch-1"));
  assert.deepEqual(legacy.calls, [], "never handed to the legacy host");
  const classified = classifySpawnFailure(error);
  assert.equal(classified.reason, "runtime_config_invalid");
  assert.match(classified.userMessage, /^OpenCode at `opencode` isn't OpenCode's own CLI/);
});

test("an OAR-only start refused by the RFC 071 gate fails with the gate's own reason and sentence", async () => {
  const { oar, hosts } = router();
  oar.outcome = oarOnlyFallback("start_refused", { refusal: { reason: "terminal_failure_needs_manual", detail: "Start it by hand to recover." } }).outcome;
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  assert.equal(error.notSpawnedReason, "terminal_failure_needs_manual");
  assert.equal(classifySpawnFailure(error).userMessage, "Start it by hand to recover.");
});

test("an OAR-only open that fails shows the runtime's own reason, not just the error class", async () => {
  // 10-29 (Carl, xxwork): Qoder reported a different model name than it was
  // asked for; the person saw only "open_failed:Error".
  const { oar, hosts } = router();
  oar.outcome = oarOnlyFallback("open_failed:Error", {
    cause: new Error("Qoder did not confirm model \"qfmodel\"; reported \"Qwen3.8-Flash\"\n    at open (session.js:32)"),
  }).outcome;
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  assert.equal(error.hostReason, "open_failed:Error");
  assert.equal(
    classifySpawnFailure(error).userMessage,
    "Qwen Code failed to start on this Computer: Qoder did not confirm model \"qfmodel\"; reported \"Qwen3.8-Flash\". Check the Computer logs for details and retry.",
  );
});

test("oarOpenFailureDetail keeps one short line and masks credentials and URLs", () => {
  assert.equal(oarOpenFailureDetail("not an error"), undefined);
  assert.equal(oarOpenFailureDetail(new Error("   \nsecond line")), undefined);
  const detail = oarOpenFailureDetail(new Error("auth failed for https://api.example.com/v1?key=abc with Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"))!;
  assert.doesNotMatch(detail, /example\.com|sk-ant-api03/);
  assert.ok(Array.from(oarOpenFailureDetail(new Error("x".repeat(500)))!).length <= 200);
  // No emoji cut in half: a lone high surrogate would render as a broken character.
  assert.doesNotMatch(oarOpenFailureDetail(new Error("😀".repeat(300)))!, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test("an OAR-only open that fails without an error message keeps the reason in the generic sentence", async () => {
  const { oar, hosts } = router();
  oar.outcome = oarOnlyFallback("stale_dispatch").outcome;
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  assert.equal(classifySpawnFailure(error).userMessage, "Qwen Code failed to start on this Computer (stale_dispatch). Check the Computer logs for details and retry.");
});

test("an OAR-only session that cannot be resumed asks for a session reset, never a fresh session", async () => {
  const { oar, hosts } = router();
  oar.outcome = oarOnlyFallback("resume_failed:SessionNotFoundError").outcome;
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  const classified = classifySpawnFailure(error);
  assert.equal(classified.reason, "session_needs_reset");
  assert.match(classified.userMessage, /Reset the agent's session/);
});

test("an OAR-only transient resume error stays retryable instead of demanding a session reset", async () => {
  const { oar, hosts } = router();
  oar.outcome = oarOnlyFallback("resume_failed:TimeoutError", {
    cause: new Error("thread/resume timed out after 30000ms"),
  }).outcome;
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig({ runtime: "codex" }), undefined, undefined, undefined, "launch-1"));
  const classified = classifySpawnFailure(error);
  assert.equal(classified.reason, "runtime_spawn_failed");
  assert.equal(classified.errorText, "thread/resume timed out after 30000ms");
  assert.match(classified.userMessage, /thread\/resume timed out/);
  assert.doesNotMatch(classified.userMessage, /Reset the agent's session/);
});

test("an OAR-only fallback carrying failHere preserves its message and spawnFailureCode even on resume", async () => {
  const { oar, hosts, legacy } = router();
  oar.outcome = oarOnlyFallback("resume_failed:SettingsConfirmationError", {
    failHere: "Codex could not change speed to fast on this account.",
  }).outcome;
  const tierError = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig({ runtime: "codex" }), undefined, undefined, undefined, "launch-1"));
  assert.deepEqual(legacy.calls, []);
  const tierClassified = classifySpawnFailure(tierError);
  assert.equal(tierClassified.reason, "runtime_spawn_failed");
  assert.equal(tierClassified.userMessage, "Codex could not change speed to fast on this account.");

  oar.outcome = oarOnlyFallback("open_failed:SettingsConfirmationError", {
    failHere: "Codex rejected model gpt-9.",
    failHereReason: "model_unsupported",
  }).outcome;
  const modelError = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig({ runtime: "codex" }), undefined, undefined, undefined, "launch-2"));
  const modelClassified = classifySpawnFailure(modelError);
  assert.equal(modelClassified.reason, "model_unsupported");
  assert.equal(modelClassified.userMessage, "Codex rejected model gpt-9.");
});

// #proj-runtime:#118: Cursor signed out with no Cursor CLI: the legacy host
// would spawn a missing `cursor-agent`; the start fails with the OAR host's
// sentence and an uncounted reason instead.
test("a Cursor start the OAR host fails here (signed out, no Cursor CLI) never reaches the legacy host and stays uncounted", async () => {
  const { oar, hosts, legacy, traces } = router();
  const text = "The agent didn't start because Cursor isn't signed in on this Computer.";
  oar.outcome = { ...oarOnlyFallback("cursor_sdk_signed_out_no_cli", { failHere: text, failHereReason: "runtime_signed_out" }).outcome };
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", config({ runtime: "cursor", sessionId: null }), undefined, undefined, undefined, "launch-1"));
  assert.deepEqual(legacy.calls, []);
  assert.equal(traces.at(-1)?.stage, "oar_kept_failed");
  const classified = classifySpawnFailure(error);
  assert.equal(classified.reason, "runtime_signed_out");
  assert.equal(classified.userMessage, text);
  assert.ok(UNCOUNTED_SPAWN_FAILURE_REASONS.includes(classified.reason));
});

test("an OAR-only undecided runtime_not_found verdict (probe_timeout) preserves lookupReason and timeout copy", async () => {
  const { oar, hosts } = router();
  const timeoutErr = new RuntimeExecutableNotFoundError({
    runtimeId: "codex",
    reason: "probe_timeout",
    message: "Codex was found on this Computer, but its `app-server` check did not finish within 5000 ms.",
  });
  oar.outcome = oarOnlyFallback("error:RuntimeExecutableNotFoundError", { cause: timeoutErr }).outcome;
  let thrown: unknown;
  await hosts.startAgent("agent-1", oarOnlyConfig({ runtime: "codex" }), undefined, undefined, undefined, "launch-1")
    .catch((error: unknown) => { thrown = error; });
  assert.equal(thrown, timeoutErr);
  const classified = classifySpawnFailure(thrown);
  assert.equal(classified.reason, "runtime_not_found");
  assert.equal(classified.lookupReason, "lookup_timed_out");
  assert.match(classified.userMessage, /did not finish within 5000 ms/);
  assert.doesNotMatch(classified.userMessage, /is not installed/);
});

test("#proj-runtime:#149: an OAR-only confirmed probe-vocabulary miss (not_installed) still maps to the runtime-specific not-installed message", async () => {
  const { oar, hosts } = router();
  const missingErr = new RuntimeExecutableNotFoundError({
    runtimeId: "qwen",
    reason: "not_installed",
    message: "Qwen Code CLI (qwen) was not found on this computer",
  });
  oar.outcome = oarOnlyFallback("error:RuntimeExecutableNotFoundError", { cause: missingErr }).outcome;
  const error = await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  assert.equal(error.spawnFailureCode, "runtime_not_found");
  assert.match(error.userMessage, /Qwen Code is not installed on this Computer/);
});

// #wg-rbac:#27: an OAR-only start no host runs drops its config; the runner
// credential the core minted for it is released (revoked) once, not left valid.
// Teeth: drop releaseCredential in failOarOnly / failOarOnlyFallback -> RED.
test("an OAR-only start no host runs releases its runner credential once", async () => {
  const credentialed = oarOnlyConfig({ agentCredentialKey: "sk_agent_a", agentCredentialId: "cred-a" });
  {
    const { oar, hosts, released } = router();
    oar.support = { ok: false, reason: "platform_unsupported" };
    await rejectsOarOnly(hosts.startAgent("agent-1", credentialed, undefined, undefined, undefined, "launch-1"));
    assert.deepEqual(released, ["agent-1:cred-a"]);
  }
  {
    const { oar, hosts, released } = router();
    const fallback = oarOnlyFallback("open_failed:Error");
    oar.outcome = fallback.outcome.kind === "fallback"
      ? { ...fallback.outcome, request: { ...fallback.outcome.request, config: credentialed } }
      : fallback.outcome;
    await rejectsOarOnly(hosts.startAgent("agent-1", credentialed, undefined, undefined, undefined, "launch-1"));
    assert.deepEqual(released, ["agent-1:cred-a"]);
  }
});

test("holdsAgentStart: what the router would rebind onto", () => {
  const { legacy, oar, hosts } = router();
  assert.equal(hosts.holdsAgentStart("agent-1"), false);
  legacy.state = "idle";
  assert.equal(hosts.holdsAgentStart("agent-1"), false, "an idle restart config is not a rebind target");
  legacy.state = "active";
  assert.equal(hosts.holdsAgentStart("agent-1"), true);
  legacy.state = "none";
  oar.owned.add("agent-1");
  assert.equal(hosts.holdsAgentStart("agent-1"), true);
});

// #wg-rbac:#27: the daemon's ready lists every runner credential either host
// (or a start waiting here for an OAR unwind) holds, each id once.
// Teeth: drop either host's list, or the waiting starts', in the router -> RED.
test("getHeldRunnerCredentialIds: both hosts' credentials and a waiting start's, each once", async () => {
  const { legacy, oar, hosts } = router();
  assert.deepEqual(hosts.getHeldRunnerCredentialIds(), []);
  legacy.heldCredentialIds = ["cred-legacy", "cred-shared"];
  oar.heldCredentialIds = ["cred-oar", "cred-shared"];
  assert.deepEqual(hosts.getHeldRunnerCredentialIds().sort(), ["cred-legacy", "cred-oar", "cred-shared"]);

  let unwound!: () => void;
  oar.isUnwinding = () => true;
  oar.unwound = () => new Promise<void>((resolve) => { unwound = resolve; });
  const started = hosts.startAgent("agent-2", config({ runtimeHost: undefined, agentCredentialKey: "sk_agent_w", agentCredentialId: "cred-waiting" }), undefined, undefined, undefined, "launch-1");
  assert.deepEqual(hosts.getHeldRunnerCredentialIds().sort(), ["cred-legacy", "cred-oar", "cred-shared", "cred-waiting"]);
  unwound();
  await started;
  // Handed to the (fake) legacy host, which now answers for it.
  assert.deepEqual(hosts.getHeldRunnerCredentialIds().sort(), ["cred-legacy", "cred-oar", "cred-shared"]);
});

// Reconciler step 6: a server:features answer reaches both hosts (rows A1, A2).
test("applyServerFeatures: both hosts get the answer", () => {
  const { legacy, oar, hosts } = router();
  hosts.applyServerFeatures({ enabledApps: ["artifacts"] });
  assert.deepEqual(legacy.features, [{ enabledApps: ["artifacts"] }]);
  assert.deepEqual(oar.features, [{ enabledApps: ["artifacts"] }]);
});

// Reconciler step 13: a drain reaches both hosts with one clamped deadline;
// it is quiet only when both are, and the summary names both hosts' agents.
test("beginDrain: both hosts drain with the clamped deadline; the summary is the worse of the two", async () => {
  const { legacy, oar, hosts } = router();
  const asked: number[] = [];
  const ended: string[] = [];
  Object.assign(legacy, {
    beginDrain: async ({ deadlineMs }: { deadlineMs: number }) => {
      asked.push(deadlineMs);
      return { finished: "quiet", deadlineAtMs: 100, durationMs: 5, waitedFor: ["agent-l"], notQuiet: [], live: 2 };
    },
    endDrain: () => { ended.push("legacy"); },
  });
  Object.assign(oar, {
    beginDrain: async ({ deadlineMs }: { deadlineMs: number }) => {
      asked.push(deadlineMs);
      return { finished: "deadline", deadlineAtMs: 101, durationMs: 9, waitedFor: ["agent-o"], notQuiet: [{ agentId: "agent-o", reason: "agent_busy" }], live: 1 };
    },
    endDrain: () => { ended.push("oar"); },
  });
  const summary = await hosts.beginDrain({ deadlineMs: 60 * 60_000 });
  assert.deepEqual(asked, [600_000, 600_000], "clamped to 10 minutes for both hosts");
  assert.deepEqual(summary, {
    finished: "deadline",
    deadlineAtMs: 101,
    durationMs: 9,
    waitedFor: ["agent-l", "agent-o"],
    notQuiet: [{ agentId: "agent-o", reason: "agent_busy" }],
    notRunnable: [],
    live: 3,
  });
  hosts.endDrain();
  assert.deepEqual(ended.sort(), ["legacy", "oar"]);
});

test("a stuck Pi session kept on OAR (failHereReason: session_needs_reset) throws OarOnlyStartError without calling legacy", async () => {
  const { legacy, oar, hosts } = router();
  const piCfg = config({ runtime: "pi", sessionId: "pi-sess-stuck" });
  oar.outcome = {
    kind: "fallback",
    reason: "session_needs_reset",
    request: { agentId: "agent-1", config: piCfg, launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [],
    failHere: "The pi session failed context compaction 3 times in a row and cannot be resumed. Use Reset Session to start fresh.",
    failHereReason: "session_needs_reset",
  };
  const err = await rejectsOarOnly(hosts.startAgent("agent-1", piCfg, undefined, undefined, undefined, "launch-1"));
  assert.equal(err.spawnFailureCode, "session_needs_reset");
  assert.equal(classifySpawnFailure(err).reason, "session_needs_reset");
  assert.deepEqual(legacy.calls, []);
});

test("OAR-only Codex startup config failures map managed preferences to runtime_spawn_failed (5-try) and TOML parse errors to runtime_config_invalid (1-try)", async () => {
  const { legacy, oar, hosts } = router();
  const codexCfg = config({ runtime: "codex" });

  // Multiline OAR processFailure stderr on open_failed: manager-only spawnFailure.message
  // carries the matched raw line (scrubbed), not internal OAR routing text.
  oar.outcome = {
    kind: "fallback",
    reason: "open_failed:Error",
    cause: new Error("Codex app-server open failed", {
      cause: new Error(`app-server exited: exit code 1; signal none\nstderr (tail):\n${"noise\n".repeat(40)}failed to load configuration: Failed to synchronize managed preferences`),
    }),
    request: { agentId: "agent-1", config: codexCfg, launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [],
  };
  const managedErr = await rejectsOarOnly(hosts.startAgent("agent-1", codexCfg, undefined, undefined, undefined, "launch-1"));
  const managedClassified = classifySpawnFailure(managedErr);
  assert.equal(managedErr.spawnFailureCode, "runtime_spawn_failed");
  assert.equal(managedClassified.reason, "runtime_spawn_failed");
  assert.match(managedClassified.userMessage, /macOS managed preferences/i);
  assert.match(managedClassified.userMessage, /@openai\/codex@0\.156\.1/);
  const managedActivity = startFailureActivity(managedClassified, "gpt-6.2-sol");
  assert.equal(managedActivity.spawnFailure.reason, "runtime_spawn_failed");
  assert.equal(managedActivity.spawnFailure.message, "failed to load configuration: Failed to synchronize managed preferences");
  assert.doesNotMatch(managedActivity.spawnFailure.message ?? "", /runs only on the OAR host/);
  assert.deepEqual(legacy.calls, []);

  // Deterministic TOML parse error on resume_failed:Error pauses on attempt 1 and scrubs user home paths.
  oar.outcome = {
    kind: "fallback",
    reason: "resume_failed:Error",
    cause: new Error("failed to load configuration: TOML parse error in /Users/alice/.codex/config.toml at line 2, column 1: expected `=`, found `bar`"),
    request: { agentId: "agent-1", config: codexCfg, launchId: "launch-2", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [],
  };
  const tomlErr = await rejectsOarOnly(hosts.startAgent("agent-1", codexCfg, undefined, undefined, undefined, "launch-2"));
  const tomlClassified = classifySpawnFailure(tomlErr);
  assert.equal(tomlErr.spawnFailureCode, "runtime_config_invalid");
  assert.equal(tomlClassified.reason, "runtime_config_invalid");
  assert.match(tomlClassified.userMessage, /~\/\.codex\/config\.toml/);
  const tomlActivity = startFailureActivity(tomlClassified, "gpt-6.2-sol");
  assert.equal(tomlActivity.spawnFailure.reason, "runtime_config_invalid");
  assert.match(tomlActivity.spawnFailure.message ?? "", /TOML parse error in \[REDACTED_PATH\] at line 2, column 1/);
  assert.doesNotMatch(tomlActivity.spawnFailure.message ?? "", /alice|runs only on the OAR host/);
  assert.deepEqual(legacy.calls, []);
});

// Task #1103 / #151: any start settles a parked server wake. The legacy host
// takes it in its own startAgent; a start the OAR host carries or fails takes
// it in the router; a start the OAR host hands back gets it back first.
function routerWithServerWakes() {
  const legacy = new FakeLegacy();
  const oar = new FakeOar();
  const sent: MachineToServerMessage[] = [];
  const ledger = new ServerStartLedgerService();
  ledger.bindHost({ send: (msg) => { sent.push(msg); }, daemonInstanceId: () => "d-1", nextClientSeq: () => 1, now: () => 1_000, serverConnected: () => true, recordEvent: () => {}, sendInactiveStatus: () => {} });
  // What the legacy host's startAgent does first (agentProcessManager.ts): take the parked wake.
  const legacyTook: Array<string | undefined> = [];
  const legacyStart = legacy.startAgent.bind(legacy);
  legacy.startAgent = async (...args: unknown[]) => { legacyTook.push(ledger.takePendingServerWake(args[0] as string)?.itemId); return legacyStart(...args); };
  const hosts = new AgentHostRouter(legacy as unknown as LegacyAgentHost, oar as unknown as OarAgentHost, {
    specHandbacks: { forget: () => {} },
    recordEvent: () => {},
    settleNotSpawned: () => {},
    releaseUnusedCredential: () => {},
    serverWakes: {
      take: (agentId) => ledger.takePendingServerWake(agentId),
      restore: (agentId, pending) => ledger.restorePendingServerWake(agentId, pending),
    },
  });
  const park = (agentId: string, itemId: string) => {
    ledger.requestServerWake(agentId, { itemId, appId: "system.reminder", sourceRef: { kind: "reminder", id: "r-1" } } as AgentInboxAppItem, 1, () => {});
  };
  const wakeRequests = () => sent.filter((msg): msg is Extract<MachineToServerMessage, { type: "agent:wake:request" }> => msg.type === "agent:wake:request");
  return { legacy, oar, ledger, hosts, park, wakeRequests, legacyTook };
}

test("server wake: a start the OAR host runs takes the parked wake, so the next connect does not resend it", async () => {
  const { ledger, hosts, park, wakeRequests, legacyTook } = routerWithServerWakes();
  park("agent-1", "item-1");
  assert.equal(wakeRequests().length, 1);
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  ledger.resendPendingServerWakes();
  assert.equal(wakeRequests().length, 1, "no resend after the OAR start");
  assert.deepEqual(legacyTook, []);
  // #116: a runtime_installed wake can be parked (and requested) again.
  ledger.requestRuntimeInstalledWake("agent-1", "cursor", "1.4.1");
  assert.deepEqual(wakeRequests().map((msg) => msg.reason), ["app_inbox_notice", "runtime_installed"]);
});

test("server wake: a start carried by an OAR session the agent already has takes it too", async () => {
  const { oar, ledger, hosts, park } = routerWithServerWakes();
  oar.owned.add("agent-1");
  oar.outcome = { kind: "rebound" };
  park("agent-1", "item-1");
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-2");
  assert.equal(ledger.takePendingServerWake("agent-1"), undefined);
});

test("server wake: a start kept on OAR and failed (#116 Cursor SDK installing) takes it, so the install wake is not blocked", async () => {
  const { oar, ledger, hosts, park, wakeRequests } = routerWithServerWakes();
  park("agent-1", "item-1");
  oar.outcome = {
    kind: "fallback",
    reason: "cursor_sdk_installing",
    request: { agentId: "agent-1", config: config(), launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [],
    failHere: "Cursor is being set up on this Computer (first time only).",
  };
  await rejectsOarOnly(hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1"));
  ledger.requestRuntimeInstalledWake("agent-1", "cursor", "1.4.1");
  assert.deepEqual(wakeRequests().map((msg) => msg.reason), ["app_inbox_notice", "runtime_installed"]);
});

test("server wake: a start the OAR host hands back reaches the legacy host with the wake still parked", async () => {
  const { oar, ledger, hosts, park, legacyTook } = routerWithServerWakes();
  park("agent-1", "item-1");
  oar.outcome = {
    kind: "fallback",
    reason: "resume_failed:SessionNotFoundError",
    request: { agentId: "agent-1", config: config(), launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [],
  };
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  assert.deepEqual(legacyTook, ["item-1"], "the legacy start takes it itself (task #925)");
  assert.equal(ledger.takePendingServerWake("agent-1"), undefined);
});

test("server wake: a legacy start is unchanged (the router leaves the wake for the legacy host)", async () => {
  const { hosts, park, legacyTook } = routerWithServerWakes();
  park("agent-1", "item-1");
  await hosts.startAgent("agent-1", config({ runtimeHost: undefined }), undefined, undefined, undefined, "launch-1");
  assert.deepEqual(legacyTook, ["item-1"]);
});

test("server wake: restoring never replaces a wake parked since it was taken", () => {
  const ledger = new ServerStartLedgerService();
  ledger.requestServerWake("a", { itemId: "old", appId: "x", sourceRef: { kind: "reminder", id: "r" } } as AgentInboxAppItem, 1, () => {});
  const taken = ledger.takePendingServerWake("a")!;
  ledger.requestServerWake("a", { itemId: "new", appId: "x", sourceRef: { kind: "reminder", id: "r" } } as AgentInboxAppItem, 1, () => {});
  ledger.restorePendingServerWake("a", taken);
  assert.equal(ledger.takePendingServerWake("a")?.itemId, "new");
  ledger.restorePendingServerWake("a", taken);
  assert.equal(ledger.takePendingServerWake("a")?.itemId, "old");
});

test("server wake: an OAR-only start the OAR host refuses settles it too, as a failed legacy start does", async () => {
  const { oar, ledger, hosts, park, legacyTook } = routerWithServerWakes();
  oar.support = { ok: false, reason: "platform_unsupported" };
  park("agent-1", "item-1");
  await rejectsOarOnly(hosts.startAgent("agent-1", oarOnlyConfig(), undefined, undefined, undefined, "launch-1"));
  assert.deepEqual(legacyTook, []);
  assert.equal(ledger.takePendingServerWake("agent-1"), undefined);
});

test("server wake: a wake parked while the OAR start runs is a new one and survives it", async () => {
  const { oar, ledger, hosts, park } = routerWithServerWakes();
  park("agent-1", "item-old");
  oar.onStart = () => park("agent-1", "item-new");
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  assert.equal(ledger.takePendingServerWake("agent-1")?.itemId, "item-new", "taken before the start ran, not after");
});

test("server wake: a hand-back never puts the old wake over one parked during the OAR start", async () => {
  const { oar, ledger, hosts, park, legacyTook } = routerWithServerWakes();
  park("agent-1", "item-old");
  oar.onStart = () => park("agent-1", "item-new");
  oar.outcome = {
    kind: "fallback",
    reason: "resume_failed:SessionNotFoundError",
    request: { agentId: "agent-1", config: config(), launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [],
  };
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  assert.deepEqual(legacyTook, ["item-new"]);
  assert.equal(ledger.takePendingServerWake("agent-1"), undefined);
});

test("server wake: a hand-back whose legacy start is cancelled while it waits for the OAR unwind leaves no wake to resend", async () => {
  const { oar, ledger, hosts, park, wakeRequests, legacyTook } = routerWithServerWakes();
  park("agent-1", "item-1");
  oar.isUnwinding = () => true;
  oar.unwound = (_agentId?: string, signal?: AbortSignal) => new Promise<void>((resolve) => { signal?.addEventListener("abort", () => resolve(), { once: true }); });
  oar.outcome = {
    kind: "fallback",
    reason: "resume_failed:SessionNotFoundError",
    request: { agentId: "agent-1", config: config(), launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [],
  };
  const started = hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  await new Promise((resolve) => setImmediate(resolve));
  // The person stops the agent while the legacy start waits.
  await hosts.stopAgent("agent-1");
  assert.equal(await started, "cancelled");
  assert.deepEqual(legacyTook, [], "the legacy start never ran");
  ledger.resendPendingServerWakes();
  assert.equal(wakeRequests().length, 1, "only the original request; nothing resent");
  assert.equal(ledger.takePendingServerWake("agent-1"), undefined);
});

test("server wake: a hand-back whose legacy start waits for the OAR unwind gets the wake back when it runs", async () => {
  const { oar, hosts, park, legacyTook } = routerWithServerWakes();
  park("agent-1", "item-1");
  let unwound!: () => void;
  oar.isUnwinding = () => true;
  oar.unwound = () => new Promise<void>((resolve) => { unwound = resolve; });
  oar.outcome = {
    kind: "fallback",
    reason: "resume_failed:SessionNotFoundError",
    request: { agentId: "agent-1", config: config(), launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [],
  };
  const started = hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
  await new Promise((resolve) => setImmediate(resolve));
  unwound();
  await started;
  assert.deepEqual(legacyTook, ["item-1"]);
});

test("server wake: OAR failures that never reach the legacy host keep it taken (installation setup, OAR-only failure)", async () => {
  for (const extra of [
    { cause: new RuntimeInstallationSetupError({ runtimeId: "grok", displayName: "Grok", setupCode: "binary_missing", setupReason: "missing" }) },
    {},
  ]) {
    const { oar, ledger, hosts, park, legacyTook } = routerWithServerWakes();
    park("agent-1", "item-1");
    const cfg = "cause" in extra ? config() : oarOnlyConfig();
    oar.outcome = {
      kind: "fallback",
      reason: "open_failed:Error",
      request: { agentId: "agent-1", config: cfg, launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
      held: [],
      ...extra,
    } as OarStartOutcome;
    await assert.rejects(hosts.startAgent("agent-1", cfg, undefined, undefined, undefined, "launch-1"));
    assert.deepEqual(legacyTook, []);
    assert.equal(ledger.takePendingServerWake("agent-1"), undefined);
  }
});

test("recovery grant: restored before legacy fallback when OAR admitted and handed back, never when refused at gate", async () => {
  const restored: unknown[] = [];
  const legacyCalls: unknown[] = [];
  const legacy = new FakeLegacy();
  legacy.startAgent = (async (...args: unknown[]) => {
    legacyCalls.push(args[11]);
    return "started";
  }) as FakeLegacy["startAgent"];
  const oar = new FakeOar();
  const hosts = new AgentHostRouter(legacy as unknown as LegacyAgentHost, oar as unknown as OarAgentHost, {
    specHandbacks: { forget: () => {} },
    recordEvent: () => {},
    settleNotSpawned: () => {},
    releaseUnusedCredential: () => {},
    restoreRecoveryGrant: (grant) => { restored.push(grant); },
  });

  const grant = { grantId: "g-fallback", agentId: "agent-1", launchId: "launch-1" } as never;
  oar.outcome = {
    kind: "fallback",
    reason: "open_failed:Error",
    request: { agentId: "agent-1", config: config(), launchId: "launch-1", wakeMessageTransient: false, recoveryGrant: grant, claimedConnectionEpochId: null },
    held: [],
    spentRecoveryGrant: grant,
  };
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1", undefined, undefined, undefined, undefined, undefined, grant);
  assert.deepEqual(restored, [grant], "spent grant restored before forwarding to legacy");
  assert.deepEqual(legacyCalls, [grant]);

  restored.length = 0;
  legacyCalls.length = 0;
  oar.outcome = {
    kind: "fallback",
    reason: "start_refused",
    request: { agentId: "agent-1", config: config(), launchId: "launch-2", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
    held: [],
    refusal: { reason: "terminal_failure_needs_manual", detail: "needs a manual start" },
    spentRecoveryGrant: grant,
  };
  await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-2", undefined, undefined, undefined, undefined, undefined, grant);
  assert.deepEqual(restored, [], "a refused start never restores its grant");
  assert.deepEqual(legacyCalls, [null]);
});

test("AgentHostRouter delegates Codex Realtime WebRTC calls to OAR when OAR owns the agent and returns agent_not_running otherwise (#oar-raft:#97)", async () => {
  const { oar, hosts } = router();
  assert.deepEqual(
    await hosts.startCodexRealtime({
      type: "agent:codex-realtime:start",
      agentId: "agent-1",
      requestId: "req-1",
      callId: "call-1",
      sdp: "v=0\r\n",
    }),
    { outcome: "agent_not_running" },
  );
  assert.deepEqual(oar.codexRealtimeStarts, []);

  oar.owned.add("agent-1");
  assert.deepEqual(
    await hosts.startCodexRealtime({
      type: "agent:codex-realtime:start",
      agentId: "agent-1",
      requestId: "req-2",
      callId: "call-2",
      sdp: "v=0\r\n",
    }),
    { outcome: "ready", sdp: "v=0\r\n", realtimeSessionId: "rt-1" },
  );
  assert.equal(hosts.codexRealtimeRunning("agent-1"), true);

  hosts.stopCodexRealtime({ type: "agent:codex-realtime:stop", agentId: "agent-1", callId: "call-2" });
  assert.deepEqual(oar.codexRealtimeStops, [{ agentId: "agent-1", callId: "call-2" }]);
  assert.equal(hosts.codexRealtimeRunning("agent-1"), false);

  hosts.stopAllCodexRealtime("computer_disconnected");
  assert.deepEqual(oar.codexRealtimeAllStops, ["computer_disconnected"]);
});

test("AgentHostRouter records prelaunchRoute declines as stage oar_prelaunch_route (not oar_fallback) and routes supports() claude_version_unsupported directly to legacy (#raft-feature-flag:#85)", async () => {
  // 1. Synchronous supports() rejection: never enters OAR, traces stage="start" + fallback_reason="claude_version_unsupported".
  {
    const { legacy, oar, traces, hosts } = router();
    oar.support = { ok: false, reason: "claude_version_unsupported" };
    const outcome = await hosts.startAgent("agent-1", config({ runtime: "claude" }), undefined, undefined, undefined, "launch-1");
    assert.equal(outcome, "started");
    assert.equal(oar.started.length, 0, "supports() rejection must never call oar.start");
    assert.equal(legacy.calls.length, 1);
    assert.deepEqual(traces, [{
      agentId: "agent-1",
      launchId: "launch-1",
      runtime: "claude",
      requested: "oar",
      host: "legacy",
      stage: "start",
      session_id_present: true,
      fallback_reason: "claude_version_unsupported",
    }]);
  }

  // 2. Async prelaunchRoute decline (e.g. boot pending detection or custom command): routes to legacy under stage="oar_prelaunch_route", never "oar_fallback".
  {
    const { legacy, oar, traces, hosts } = router();
    const claudeCfg = config({ runtime: "claude" });
    oar.outcome = {
      kind: "fallback",
      reason: "claude_version_unsupported",
      prelaunchRoute: true,
      request: { agentId: "agent-1", config: claudeCfg, launchId: "launch-2", wakeMessageTransient: false, recoveryGrant: null, claimedConnectionEpochId: null },
      held: [],
    };
    const outcome = await hosts.startAgent("agent-1", claudeCfg, undefined, undefined, undefined, "launch-2");
    assert.equal(outcome, "started");
    assert.equal(legacy.calls.length, 1);
    assert.equal(traces.some((t) => t.stage === "oar_fallback"), false, "prelaunchRoute must not trace stage=oar_fallback");
    assert.deepEqual(traces.at(-1), {
      agentId: "agent-1",
      launchId: "launch-2",
      runtime: "claude",
      requested: "oar",
      host: "legacy",
      stage: "oar_prelaunch_route",
      session_id_present: true,
      fallback_reason: "claude_version_unsupported",
    });
  }
});

// RAFT_DAEMON_ALLOWED_RUNTIMES: a start of a runtime the Computer leaves out runs on neither host and says why.
// Teeth: drop the router's runtimeNotAllowedReason check -> RED.
test("an unlisted runtime's start is refused before either host, with the allowlist's sentence; unset starts as before", async () => {
  const previous = process.env[ALLOWED_RUNTIMES_ENV];
  try {
    process.env[ALLOWED_RUNTIMES_ENV] = "claude,antigravity,dsh";
    resetAllowedRuntimesForTests();
    for (const cfg of [config(), oarOnlyConfig(), config({ runtime: "cursor", runtimeHost: undefined })]) {
      const { legacy, oar, traces, hosts, released } = router();
      const credentialed = { ...cfg, agentCredentialKey: "sk_agent_a", agentCredentialId: "cred-a" };
      const error = await rejectsOarOnly(hosts.startAgent("agent-1", credentialed, undefined, undefined, undefined, "launch-1"));
      assert.ok(error instanceof RuntimeNotAllowedStartError);
      assert.deepEqual(legacy.calls, []);
      assert.equal(oar.started.length, 0);
      assert.deepEqual(released, ["agent-1:cred-a"]);
      const reason = `Runtime "${cfg.runtime}" is not allowed on this Computer (RAFT_DAEMON_ALLOWED_RUNTIMES=claude,antigravity,dsh).`;
      assert.equal(error.message, reason);
      const classified = classifySpawnFailure(error);
      assert.equal(classified.reason, "runtime_config_invalid");
      assert.equal(classified.userMessage, reason);
      assert.deepEqual(traces.map((trace) => [trace.host, trace.stage, trace.fallback_reason]), [["none", "runtime_not_allowed", "runtime_not_allowed"]]);
    }
    {
      const { oar, hosts } = router();
      await hosts.startAgent("agent-1", config({ runtime: "antigravity" }), undefined, undefined, undefined, "launch-1");
      assert.equal(oar.started.length, 1, "a listed runtime starts");
    }
    delete process.env[ALLOWED_RUNTIMES_ENV];
    resetAllowedRuntimesForTests();
    const { oar, hosts } = router();
    await hosts.startAgent("agent-1", config(), undefined, undefined, undefined, "launch-1");
    assert.equal(oar.started.length, 1, "unset: starts as before");
  } finally {
    if (previous === undefined) delete process.env[ALLOWED_RUNTIMES_ENV];
    else process.env[ALLOWED_RUNTIMES_ENV] = previous;
    resetAllowedRuntimesForTests();
  }
});
