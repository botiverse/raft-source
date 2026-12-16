// Worker v1, through a WorkerHost (moved from workerHost.test.ts): a start's checks
// (workerStartChecks.ts): another model or effort, another runtime, sign-in and quota.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { harness, limitEvents, makeConfig, message, request, until, withFailure } from "../testing/oarAgentHostHarness";
import type { Session } from "@botiverse/oar";
import { WorkerHost, type WorkerHostDeps } from "./workerHost";
import { workerChoicePin, workerCrossRuntimeLaunchConfig } from "./workerLaunchConfig";
import type { AgentConfig } from "@botiverse/raft-shared";
import { RuntimePreflightHost } from "../runtimePreflight";
import { ownProviderLimitCredentialKey, ProviderLimitLedger, providerLimitCredentialKey, providerLimitCredentialKeyKind, workerProviderLimitCredentialKey } from "../providerLimitLedger";
import { hydrateRuntimeConfig, runtimeConfigCodexAccess, runtimeConfigModelValue, workerChoicePinnedRefusal, workerEffortUnknownRefusal, workerModelUnknownRefusal, type RuntimeModelSet, type WorkerRuntimesFeature } from "@botiverse/raft-shared";
import { handleWorkerApiRequest } from "./workerApi";
import { endItemOf, fixture, type Fixture, inTask, inThread, task7, worker } from "../testing/workerHost.fixture";

/** The model list this Computer last read for grok: two models and the levels each takes. */
const GROK_MODELS: RuntimeModelSet = {
  models: [
    { id: "grok-4", label: "Grok 4", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    { id: "grok-4-fast", label: "Grok 4 Fast", supportedReasoningEfforts: ["low"] },
  ],
  default: "grok-4",
};

/** A parent on grok-4, its model and effort in both the legacy fields and its runtimeConfig. */
const grokParent = (): Partial<AgentConfig> => ({
  model: "grok-4",
  reasoningEffort: "high",
  runtimeConfig: hydrateRuntimeConfig({ runtime: "grok", model: "grok-4", reasoningEffort: "high" }),
});

const apiStart = (workers: WorkerHost, body: Record<string, unknown>) =>
  handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", method: "POST", verb: "start", query: new URLSearchParams(), body: { brief: "go", ...body } });

// ── Another model or effort of the parent's runtime (`raft worker start --model / --effort`) ──

test("a Worker on another model and effort of its parent's runtime: its launch carries them in config and runtimeConfig, and the answer, its row, the snapshot and the trace say what it runs on", async () => {
  const f = await fixture({ parentConfig: grokParent() });
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const workers = new WorkerHost({ ...f.deps, runtimeModels: (runtime) => (runtime === "grok" ? GROK_MODELS : null), recordEvent: (name, attrs) => { events.push({ name, attrs }); } });
  try {
    const answer = await apiStart(workers, { target: "#general:aaaa1111", model: "grok-4-fast", reasoningEffort: "low" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { worker: "w1", object: "#general:aaaa1111", runtime: "grok", model: "grok-4-fast", reasoningEffort: "low", sameAsYours: false });
    const [launch] = f.workerLaunches;
    assert.equal(launch!.ctx.config.model, "grok-4-fast");
    assert.equal(launch!.ctx.config.reasoningEffort, "low");
    // The parent's model kind is kept (grok-4 is not a bundled preset: custom).
    assert.deepEqual(launch!.ctx.config.runtimeConfig?.model, { kind: "custom", name: "grok-4-fast" });
    assert.equal(launch!.ctx.config.runtimeConfig?.reasoningEffort, "low");
    // What the launch preparers run: the config rebuilt from runtimeConfig.
    const hydrated = hydrateRuntimeConfig(launch!.ctx.config);
    assert.deepEqual([runtimeConfigModelValue(hydrated), hydrated.reasoningEffort], ["grok-4-fast", "low"]);
    // Provider and credential stay the parent's; the parent's own launch is untouched.
    assert.equal(launch!.ctx.config.agentCredentialKey, f.parentLaunch.ctx.config.agentCredentialKey);
    assert.equal(f.parentLaunch.ctx.config.model, "grok-4");
    assert.equal(workers.listWorkers("agent-1")[0]!.model, "grok-4-fast");
    const listed = await handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", method: "GET", verb: "list", query: new URLSearchParams(), body: {} });
    const [row] = (listed.body as { workers: Array<Record<string, unknown>> }).workers;
    assert.deepEqual([row!.runtime, row!.model, row!.reasoningEffort, row!.sameAsYours], ["grok", "grok-4-fast", "low", false]);
    assert.equal(workers.snapshotRows(false)[0]!.model, "grok-4-fast");
    const started = events.find((event) => event.name === "daemon.worker.started");
    assert.deepEqual([started?.attrs.runtime, started?.attrs.model, started?.attrs.model_chosen, started?.attrs.effort_chosen], ["grok", "grok-4-fast", true, true]);

    // One Worker per conversation: a start on another model is refused, naming what the holder runs on.
    const again = await apiStart(workers, { target: "#general:aaaa1111", model: "grok-4", workerId: "another-id" });
    assert.equal(again.status, 409);
    assert.match(String(again.body.error), /^#general:aaaa1111 is already with w1 \(since \d\d:\d\dZ, on grok \/ grok-4-fast, effort low\)\.\nNext: see what it is doing: raft worker list "#general:aaaa1111"; take it back first: raft worker stop "#general:aaaa1111"\nTo run it on another model: raft worker stop "#general:aaaa1111", then start it again with --model\.$/u);
    assert.equal(workers.listWorkers("agent-1").length, 1);
    // `--model default` is no choice: the plain refusal, without the step to another model.
    const plain = await apiStart(workers, { target: "#general:aaaa1111", model: "Default", workerId: "a-third-id" });
    assert.match(String(plain.body.error), /take it back first: raft worker stop "#general:aaaa1111"$/u);

    // `raft worker runtimes` (and the probe the CLI runs before --model / --effort): the parent's runtime, its model and effort, the list's models, levels and default level.
    const probe = await handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", method: "GET", verb: "runtimes", query: new URLSearchParams(), body: {} });
    assert.deepEqual(probe.body, { runtimes: [{ id: "grok", yours: true, state: "yours", quota: { kind: "not_checked" }, model: "grok-4", effort: "high", defaultModel: "grok-4", models: [{ id: "grok-4", efforts: ["low", "high"], defaultEffort: "high" }, { id: "grok-4-fast", efforts: ["low"] }] }] });
    // A verb this daemon does not have: its own 404, word for word (the CLI tells an older daemon from one with no Worker routes by it).
    const unknownVerb = await handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", method: "GET", verb: "nope", query: new URLSearchParams(), body: {} });
    assert.deepEqual(unknownVerb, { status: 404, body: { error: "No raft worker nope." } });

    // Without a choice: the parent's model, and the answer says so.
    const own = await apiStart(workers, { target: "#general:bbbb2222" });
    assert.deepEqual(own.body, { worker: "w2", object: "#general:bbbb2222", runtime: "grok", model: "grok-4", reasoningEffort: "high", sameAsYours: true });
    assert.equal(f.workerLaunches[1]!.ctx.config.runtimeConfig, f.parentLaunch.ctx.config.runtimeConfig, "the parent's config as it is");
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a model or effort the parent's runtime does not list is refused before anything starts, with the choices and the command; another model without --effort takes its own level when it does not take the parent's", async () => {
  const f = await fixture({ parentConfig: grokParent() });
  // The list is read once more before a model it lacks is refused; that read adds grok-5.
  let list: RuntimeModelSet = GROK_MODELS;
  const reads: string[] = [];
  const workers = new WorkerHost({
    ...f.deps,
    runtimeModels: () => list,
    refreshRuntimeModels: async (runtime) => { reads.push(runtime); list = { ...GROK_MODELS, models: [...GROK_MODELS.models, { id: "grok-5", label: "Grok 5" }] }; },
  });
  try {
    const unknown = await apiStart(workers, { target: "#general:aaaa1111", model: "grok-9" });
    assert.equal(unknown.status, 400);
    assert.deepEqual(reads, ["grok"], "read once more, then refused");
    // The refusal lists what that read found.
    assert.equal(unknown.body.error, workerModelUnknownRefusal({ target: "#general:aaaa1111", runtime: "grok", model: "grok-9", available: ["grok-4", "grok-4-fast", "grok-5"], own: "grok-4" }));
    assert.match(String(unknown.body.error), /^Worker not started: "grok-9" is not a model grok offers on this Computer\.\nIts models: grok-4, grok-4-fast, grok-5\.\nNext: raft worker start --target "#general:aaaa1111" --model <id>, /u);
    list = GROK_MODELS;
    const effort = await apiStart(workers, { target: "#general:aaaa1111", model: "grok-4-fast", reasoningEffort: "high" });
    assert.equal(effort.status, 400);
    assert.equal(effort.body.error, workerEffortUnknownRefusal({ target: "#general:aaaa1111", runtime: "grok", model: "grok-4-fast", effort: "high", accepted: ["low"], chosenModel: "grok-4-fast" }));
    assert.deepEqual([f.workerLaunches.length, workers.listWorkers("agent-1").length], [0, 0], "nothing started, no name spent");
    // grok-4-fast does not take the parent's `high`: it runs on its own default (none listed: the runtime's).
    const other = await apiStart(workers, { target: "#general:aaaa1111", model: "grok-4-fast" });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    assert.equal(other.body.worker, "w1");
    assert.equal(hydrateRuntimeConfig(f.workerLaunches[0]!.ctx.config).reasoningEffort, null);
    assert.deepEqual(reads, ["grok"], "a listed model reads nothing again");
    // A model the last list lacks but the next read has: it starts.
    const listedNow = await apiStart(workers, { target: "#general:bbbb2222", model: "grok-5" });
    assert.equal(listedNow.status, 200, JSON.stringify(listedNow.body));
    assert.deepEqual([reads.length, f.workerLaunches[1]!.ctx.config.model], [2, "grok-5"]);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("an env var of the parent's that would win over --model or --effort refuses the start before anything starts, naming it", async () => {
  const claude = (envVars: Record<string, string>) => makeConfig({ runtime: "claude", model: "opus", envVars });
  assert.deepEqual(workerChoicePin(claude({ ANTHROPIC_DEFAULT_SONNET_MODEL: "my-sonnet" }), { model: "sonnet", effort: false }), { variable: "ANTHROPIC_DEFAULT_SONNET_MODEL", flag: "--model" });
  assert.deepEqual(workerChoicePin(claude({ ANTHROPIC_DEFAULT_SONNET_MODEL: "my-sonnet" }), { model: "Sonnet[1m]", effort: false }), { variable: "ANTHROPIC_DEFAULT_SONNET_MODEL", flag: "--model" });
  assert.equal(workerChoicePin(claude({ ANTHROPIC_DEFAULT_SONNET_MODEL: "my-sonnet" }), { model: "claude-sonnet-5-5", effort: false }), null, "a full model id is not routed");
  assert.equal(workerChoicePin(claude({ ANTHROPIC_DEFAULT_SONNET_MODEL: "my-sonnet" }), { model: "haiku", effort: false }), null);
  assert.deepEqual(workerChoicePin(claude({ CLAUDE_CODE_EFFORT_LEVEL: "high" }), { model: null, effort: true }), { variable: "CLAUDE_CODE_EFFORT_LEVEL", flag: "--effort" });
  assert.equal(workerChoicePin(claude({ CLAUDE_CODE_EFFORT_LEVEL: "high" }), { model: "sonnet", effort: false }), null, "no --effort: the parent's level either way");
  assert.deepEqual(workerChoicePin(makeConfig({ runtime: "kimi-sdk", model: "k2", envVars: { KIMI_MODEL_NAME: "k2" } }), { model: "k3", effort: false }), { variable: "KIMI_MODEL_NAME", flag: "--model" });
  const opencode = (content: unknown) => makeConfig({ runtime: "opencode", model: "a/m1", envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify(content) } });
  assert.deepEqual(workerChoicePin(opencode({ agent: { slock: { model: "a/m1" } } }), { model: "b/m2", effort: false }), { variable: "OPENCODE_CONFIG_CONTENT", flag: "--model" });
  assert.equal(workerChoicePin(opencode({ model: "a/m1" }), { model: "b/m2", effort: false }), null, "a top-level model loses to the session's");
  assert.equal(workerChoicePin(makeConfig({ runtime: "codex", model: "gpt-a", envVars: { ANTHROPIC_MODEL: "x" } }), { model: "gpt-b", effort: true }), null);

  // Through the start: refused (400) with the variable's name, nothing launched.
  const f = await fixture({ parentConfig: { runtime: "claude", model: "opus", envVars: { ANTHROPIC_DEFAULT_SONNET_MODEL: "my-sonnet" } } });
  try {
    const answer = await apiStart(f.workers, { target: "#general:aaaa1111", model: "sonnet" });
    assert.equal(answer.status, 400);
    assert.equal(answer.body.error, workerChoicePinnedRefusal({ variable: "ANTHROPIC_DEFAULT_SONNET_MODEL", flag: "--model" }));
    assert.deepEqual([f.workerLaunches.length, f.workers.listWorkers("agent-1").length], [0, 0]);
  } finally {
    await f.cleanup();
  }
});

test("with no model list read (or a parent on its own provider), a chosen model is taken as given", async () => {
  const f = await fixture({ parentConfig: grokParent() });
  const none = new WorkerHost({ ...f.deps });
  try {
    const answer = await apiStart(none, { target: "#general:aaaa1111", model: "grok-anything" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(runtimeConfigModelValue(hydrateRuntimeConfig(f.workerLaunches[0]!.ctx.config)), "grok-anything");
    const probe = await handleWorkerApiRequest(none, { owner: "agent-1", agentId: "agent-1", method: "GET", verb: "runtimes", query: new URLSearchParams(), body: {} });
    // No live list: Raft's own grok names, marked as suggested; they did not refuse the start above.
    const own = (probe.body as { runtimes: Array<{ models: Array<{ id: string }> | null; modelsSuggested?: boolean }> }).runtimes[0]!;
    assert.equal(own.modelsSuggested, true);
    assert.ok(own.models && own.models.length > 0 && !own.models.some((entry) => entry.id === "grok-anything"));
  } finally {
    await none.stopAll();
    await f.cleanup();
  }
  // A Claude parent on a custom endpoint: the Computer's Claude list is not its provider's; not checked.
  const custom = await fixture({ parentConfig: { runtime: "claude", model: "opus", envVars: { ANTHROPIC_BASE_URL: "https://llm.example.test", ANTHROPIC_API_KEY: "sk-test" } } });
  const workers = new WorkerHost({ ...custom.deps, runtimeModels: () => ({ models: [{ id: "opus", label: "Opus" }] }) });
  try {
    const answer = await apiStart(workers, { target: "#general:aaaa1111", model: "my-gateway-model" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(custom.workerLaunches[0]!.ctx.config.model, "my-gateway-model");
  } finally {
    await workers.stopAll();
    await custom.cleanup();
  }
});

// ── `raft worker runtimes` with no list read on this Computer (dsh with its key in the agent's env) ──

/** A dsh parent whose DeepSeek key is only in its own Environment Variables. */
const dshParent = (): Partial<AgentConfig> => ({ runtime: "dsh", envVars: { DEEPSEEK_API_KEY: "sk-agent-only" } });
const DSH_LIVE: RuntimeModelSet = { models: [{ id: "deepseek-official/deepseek-flash", label: "Flash", supportedReasoningEfforts: ["low", "high"] }], default: "deepseek-official/deepseek-flash" };
const runtimesOf = async (workers: WorkerHost) =>
  ((await handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", method: "GET", verb: "runtimes", query: new URLSearchParams(), body: {} })).body as { runtimes: Array<{ id: string; models: Array<{ id: string; efforts?: string[] }> | null; modelsSuggested?: boolean; defaultModel?: string }> }).runtimes;

test("raft worker runtimes, no list read for the parent's own runtime: listed once with the parent's env (cached), live and unmarked", async () => {
  const f = await fixture({ parentConfig: dshParent() });
  const calls: Array<{ runtime: string; env: Record<string, string> }> = [];
  const workers = new WorkerHost({ ...f.deps, runtimeModels: () => null, listRuntimeModelsWithEnv: async (runtime, env) => { calls.push({ runtime, env: { ...env } }); return DSH_LIVE; } });
  try {
    const own = (await runtimesOf(workers))[0]!;
    assert.equal(own.id, "dsh");
    assert.deepEqual(own.models, [{ id: "deepseek-official/deepseek-flash", efforts: ["low", "high"] }]);
    assert.equal(own.defaultModel, "deepseek-official/deepseek-flash");
    assert.equal(own.modelsSuggested, undefined);
    await runtimesOf(workers);
    assert.deepEqual(calls, [{ runtime: "dsh", env: { DEEPSEEK_API_KEY: "sk-agent-only" } }], "one listing per runtime and env");
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("raft worker runtimes, still not live: Raft's own dsh names marked suggested; a --model outside them still starts", async () => {
  const f = await fixture({ parentConfig: dshParent() });
  const workers = new WorkerHost({ ...f.deps, runtimeModels: () => null, listRuntimeModelsWithEnv: async () => null });
  try {
    const own = (await runtimesOf(workers))[0]!;
    assert.equal(own.modelsSuggested, true);
    assert.deepEqual(own.models?.map((entry) => entry.id), ["deepseek-official/deepseek-flash", "deepseek-official/deepseek-v4-pro"], "without `default`");
    const answer = await apiStart(workers, { target: "#general:aaaa1111", model: "deepseek-official/not-in-any-list" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("raft worker runtimes: no env listing for a parent without Environment Variables, or when the Computer's own list is read", async () => {
  let calls = 0;
  const lister = async () => { calls += 1; return DSH_LIVE; };
  const bare = await fixture({ parentConfig: { runtime: "dsh" } });
  const noEnv = new WorkerHost({ ...bare.deps, runtimeModels: () => null, listRuntimeModelsWithEnv: lister });
  try {
    assert.equal((await runtimesOf(noEnv))[0]!.modelsSuggested, true);
  } finally {
    await noEnv.stopAll();
    await bare.cleanup();
  }
  const f = await fixture({ parentConfig: dshParent() });
  const read = new WorkerHost({ ...f.deps, runtimeModels: () => DSH_LIVE, listRuntimeModelsWithEnv: lister });
  try {
    assert.equal((await runtimesOf(read))[0]!.modelsSuggested, undefined);
  } finally {
    await read.stopAll();
    await f.cleanup();
  }
  assert.equal(calls, 0);
});

/** The Worker's sessions report every failed turn as `failure` (the scripted runtime's own is `unknown`). */
function failingAs(f: Fixture, failure: "quota" | "auth" | "model_unavailable" | "billing" | "unknown", reason = "You've hit your usage limit.", extra: Record<string, unknown> = {}): Partial<WorkerHostDeps> {
  return {
    openSession: async (launch) => {
      const session = await f.deps.openSession!(launch);
      return new Proxy(session, {
        get(target, property, receiver) {
          if (property === "status") {
            return () => {
              const status = target.status();
              const value = status.value as { lastTurnOutcome?: { kind: string } } | undefined;
              if (value?.lastTurnOutcome?.kind !== "failed") return status;
              return { ...status, value: { ...value, lastTurnOutcome: { ...value.lastTurnOutcome, failure, reason, ...extra } } };
            };
          }
          const result = Reflect.get(target, property, receiver) as unknown;
          return typeof result === "function" ? (result as (...args: unknown[]) => unknown).bind(target) : result;
        },
      }) as Session;
    },
  };
}

test("a Worker's turn failing on a used-up quota or a rejected sign-in is recorded in the parent's provider limit ledger, under the parent's id", async () => {
  for (const failure of ["quota", "auth"] as const) {
    const f = await fixture();
    const recorded: string[] = [];
    const workers = new WorkerHost({
      ...f.deps,
      ...failingAs(f, failure),
      onWorkerTurnFailed: (agentId, outcome, launchConfig, worker) => { recorded.push(`${agentId}:${f.h.host.recordWorkerTurnFailure(agentId, outcome, launchConfig, worker)}`); },
      onWorkerEnded: (end) => { f.ended.push(end); },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
      workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101, content: "FAIL please" });
      await until(() => f.ended.length === 1, "its end");
      assert.deepEqual(recorded, [`agent-1:${failure === "quota" ? "provider_limit" : "credential_invalid"}`], failure);
      if (failure === "quota") assert.equal(limitEvents(f.h, "agent-1").length, 1, "the parent's credential is held, as for its own failed turn");
      else assert.equal(f.h.events.filter((event) => event.name === "daemon.agent.credential_invalid.recorded" && event.attrs.agentId === "agent-1").length, 1);
    } finally {
      await workers.stopAll();
      await f.cleanup();
    }
  }
});

test("a Worker on another provider's model failing on its sign-in or quota does not hold the parent; on the parent's provider it does", async () => {
  // A Pi parent on provider a; its Worker on provider b's model, or on another of provider a's.
  const parentConfig: Partial<AgentConfig> = { runtime: "pi", model: "a/m1" };
  for (const failure of ["quota", "auth"] as const) {
    for (const model of ["b/m2", "a/m3"]) {
      const sameProvider = model.startsWith("a/");
      const ledger = new ProviderLimitLedger();
      const f = await fixture({ parentConfig, ledger });
      const recorded: string[] = [];
      const workers = new WorkerHost({
        ...f.deps,
        ...failingAs(f, failure),
        onWorkerTurnFailed: (agentId, outcome, launchConfig, worker) => { recorded.push(`${agentId}:${f.h.host.recordWorkerTurnFailure(agentId, outcome, launchConfig, worker)}`); },
        onWorkerEnded: (end) => { f.ended.push(end); },
      });
      const label = `${failure} on ${model}`;
      try {
        await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7, model });
        await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
        workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101, content: "FAIL please" });
        await until(() => f.ended.length === 1, "its end");
        const key = providerLimitCredentialKey("agent-1", makeConfig(parentConfig));
        const parentHeld = ledger.get(key, Date.now(), "provider:a") !== undefined || ledger.invalidFor(key, "a/m1") !== undefined;
        assert.equal(parentHeld, sameProvider, label);
        if (failure === "quota") {
          // Recorded either way, in the pool of the Worker's own provider: provider b's agents wait for it.
          assert.deepEqual(recorded, ["agent-1:provider_limit"], label);
          assert.ok(ledger.get(key, Date.now(), sameProvider ? "provider:a" : "provider:b"), label);
        } else {
          assert.deepEqual(recorded, [sameProvider ? "agent-1:credential_invalid" : "agent-1:null"], label);
        }
      } finally {
        await workers.stopAll();
        await f.cleanup();
      }
    }
  }
});

/** The Server allows codex, claude, pi and kimi-sdk here; the Computer's owner (@alice) turned on codex, claude and kimi-sdk; not pi. */
const WORKER_RUNTIMES: WorkerRuntimesFeature = { serverAllows: ["claude", "codex", "pi"], ownerTurnedOn: ["claude", "codex", "kimi-sdk"], owner: { name: "alice" } };

/** A grok parent with a key, an account home, fast mode and an effort of its own: none of it may reach a Worker on another runtime. */
const crossParent = (): Partial<AgentConfig> => ({
  model: "grok-4",
  reasoningEffort: "high",
  envVars: { XAI_API_KEY: "xai-parent-secret", CODEX_HOME: "/parent/codex", CLAUDE_CONFIG_DIR: "/parent/claude" },
  runtimeConfig: hydrateRuntimeConfig({ runtime: "grok", model: "grok-4", reasoningEffort: "high" }),
  workerRuntimes: WORKER_RUNTIMES,
  managedMcpFingerprint: "parent-fingerprint",
});

function crossHost(f: Fixture, extra: Partial<WorkerHostDeps> = {}) {
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const signIn: Record<string, "signed_in" | "not_signed_in" | "unknown"> = { codex: "signed_in", claude: "not_signed_in", pi: "signed_in", "kimi-sdk": "signed_in" };
  const workers = new WorkerHost({
    ...f.deps,
    readyRuntimes: () => ["grok", "codex", "claude", "pi", "kimi-sdk", "qwen"],
    signInStatus: async (runtime) => signIn[runtime] ?? "unknown",
    quotaUsedUp: () => null,
    recordEvent: (name, attrs) => { events.push({ name, attrs }); },
    ...extra,
  });
  return { workers, events, signIn };
}

// ── Worker v1 step 2: a Worker on another runtime (`raft worker start --runtime`) ──

test("--runtime: each check refuses before anything starts, in order, with its reason, the ready runtimes and the command to run again", async () => {
  const f = await fixture({ parentConfig: { ...crossParent(), workerRuntimes: { ...WORKER_RUNTIMES, serverAllows: ["claude", "codex", "pi", "qwen"] } } });
  // qwen allowed and turned on but this host has no OAR launch for it here: modelled by leaving it out of the ready list below.
  const { workers } = crossHost(f, { readyRuntimes: () => ["grok", "codex", "claude", "pi", "kimi-sdk"] });
  const start = (runtime: string, extra: Record<string, unknown> = {}) => apiStart(workers, { target: "#general:aaaa1111", runtime, rule: "threads with work go out", expiresInMs: 90 * 60_000, ...extra });
  const tail = (next: string) => `\nReady: grok (yours), codex.\n${next}`;
  // Sage: the brief sentence on its own line, then each command on its own line with nothing after it.
  const another = "Send the brief again on stdin or --brief-file.\nNext, on a ready runtime: raft worker start --target \"#general:aaaa1111\" --runtime <id> --rule \"threads with work go out\" --expires-in 1h30m\nOr on your own runtime: raft worker start --target \"#general:aaaa1111\" --rule \"threads with work go out\" --expires-in 1h30m";
  try {
    const cases: Array<[string, number, string]> = [
      ["nope", 400, `Worker not started: "nope" is not a runtime Raft runs.${tail(another)}`],
      ["qwen", 403, `Worker not started: qwen is not installed on this Computer.${tail(another)}`],
      ["kimi-sdk", 403, `Worker not started: this server does not run kimi-sdk Workers on this Computer; you can't change this.${tail(another)}`],
      ["pi", 403, `Worker not started: pi is not turned on for Workers on this Computer. @alice, this Computer's owner, can turn it on from the Computer page.${tail("Send the brief again on stdin or --brief-file.\nUntil then, on your own runtime: raft worker start --target \"#general:aaaa1111\" --rule \"threads with work go out\" --expires-in 1h30m")}`],
      ["claude", 403, `Worker not started: claude is not signed in on this Computer. A server owner or admin, or whoever connected this Computer, can sign in to claude on its Computer page.${tail(another)}`],
    ];
    for (const [runtime, status, text] of cases) {
      const answer = await start(runtime);
      assert.deepEqual([answer.status, answer.body.error], [status, text], runtime);
    }
    assert.equal(f.workerLaunches.length, 0, "nothing started");
    assert.equal(workers.listWorkers("agent-1").length, 0);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("--runtime: not turned on on a Public Computer says any member can turn it on; a used-up quota on the target's sign-in refuses with its reset", async () => {
  const f = await fixture({ parentConfig: { ...crossParent(), workerRuntimes: { ...WORKER_RUNTIMES, owner: null } } });
  const { workers } = crossHost(f, { quotaUsedUp: (_agentId, config) => (config.runtime === "codex" ? { resetsAt: "2026-11-27T14:20:00.000Z" } : null) });
  try {
    const pi = await apiStart(workers, { target: "#general:aaaa1111", runtime: "pi" });
    assert.match(String(pi.body.error), /^Worker not started: pi is not turned on for Workers on this Computer\. Any member of this server can turn it on from the Computer page\.\nReady: grok \(yours\)\.\nSend the brief again on stdin or --brief-file\.\nUntil then, on your own runtime: raft worker start --target "#general:aaaa1111"$/u);
    const codex = await apiStart(workers, { target: "#general:aaaa1111", runtime: "codex" });
    assert.equal(codex.status, 403);
    assert.match(String(codex.body.error), /^Worker not started: codex's quota on this Computer is used up until 2026-11-27 14:20Z\. Pick a ready runtime below, or start it on codex after that\.\nReady: grok \(yours\)\.\nSend the brief again on stdin or --brief-file\.\nNext, on a ready runtime: /u);
    assert.equal(f.workerLaunches.length, 0);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("--runtime codex: the Worker runs on codex's own defaults, none of the parent's env, keys, effort or fast mode; the answer and trace say so", async () => {
  const f = await fixture({ parentConfig: crossParent() });
  const { workers, events } = crossHost(f);
  try {
    const answer = await apiStart(workers, { target: "#general:aaaa1111", runtime: "codex" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.runtime, "codex");
    assert.equal(answer.body.sameAsYours, false);
    const [launch] = f.workerLaunches;
    const config = launch!.ctx.config;
    assert.equal(config.runtime, "codex");
    assert.equal(config.runtimeConfig?.runtime, "codex");
    assert.deepEqual(config.runtimeConfig?.mode, { kind: "default" });
    assert.deepEqual(config.envVars, {}, "nothing of the parent's: it runs in the daemon's environment, on the Computer's own sign-in");
    assert.equal(config.reasoningEffort, null);
    assert.equal(config.sessionId, null);
    assert.equal(config.managedMcpFingerprint, undefined);
    assert.equal(config.agentCredentialKey, f.parentLaunch.ctx.config.agentCredentialKey, "it acts as the parent");
    assert.equal(config.name, f.parentLaunch.ctx.config.name);
    assert.equal(JSON.stringify(config).includes("xai-parent-secret"), false);
    assert.equal(workers.listWorkers("agent-1")[0]!.runtimeId, "codex");
    const started = events.find((event) => event.name === "daemon.worker.started");
    assert.deepEqual([started?.attrs.runtime, started?.attrs.runtime_chosen], ["codex", true]);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("workerCrossRuntimeLaunchConfig keeps the parent's Raft fields and nothing of its runtime", () => {
  const parent = makeConfig({ ...crossParent(), agentCredentialKey: "sk_agent_parent", sessionId: "s-1", runtimeProfileControl: { kind: "x" } as never });
  const config = workerCrossRuntimeLaunchConfig(parent, "claude");
  assert.equal(config.runtime, "claude");
  assert.equal(config.agentCredentialKey, "sk_agent_parent");
  assert.equal(config.serverUrl, parent.serverUrl);
  assert.equal(config.workerRuntimes, parent.workerRuntimes, "its server features stay");
  assert.deepEqual(config.envVars, {});
  assert.equal(config.sessionId, null);
  assert.equal(config.reasoningEffort, null);
  assert.equal("runtimeProfileControl" in config, false);
  assert.equal("managedMcpFingerprint" in config, false);
  assert.equal(hydrateRuntimeConfig(config).runtime, "claude");
});

test("--runtime reads the parent's live features: the owner turning a runtime on lets the next start through without a restart, and the parent is told once with its next input", async () => {
  const f = await fixture({ parentConfig: crossParent() });
  const { workers } = crossHost(f);
  try {
    assert.equal((await apiStart(workers, { target: "#general:aaaa1111", runtime: "pi" })).status, 403);
    const features = f.h.host.workerParent("agent-1")!.serverFeatures;
    f.h.host.applyServerFeatures({ ...features, workerRuntimes: { ...WORKER_RUNTIMES, ownerTurnedOn: ["claude", "codex", "kimi-sdk", "pi"] } });
    const answer = await apiStart(workers, { target: "#general:aaaa1111", runtime: "pi" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.runtime, "pi");
    // Told once, ahead of its next input, never woken for it.
    const before = f.h.inputs.length;
    await f.h.host.deliverMessage("agent-1", message("m-after", { content: "next one" }));
    await until(() => f.h.inputs.length > before, "the parent's next input");
    assert.ok(f.h.inputs.at(-1)!.startsWith("[Raft Worker runtimes: pi is now turned on for Workers on this Computer. See what you can choose: raft worker runtimes]\n\n"), f.h.inputs.at(-1));
    await f.h.host.deliverMessage("agent-1", message("m-again", { content: "and another" }));
    await until(() => f.h.inputs.length > before + 1, "the input after");
    assert.equal(f.h.inputs.at(-1)!.includes("pi is now turned on"), false, "said once");
    // Turned off again: the running Worker keeps running; the next start is refused; the parent is told that it keeps running.
    f.h.host.applyServerFeatures({ ...features, workerRuntimes: WORKER_RUNTIMES });
    assert.equal(workers.listWorkers("agent-1").length, 1);
    assert.equal((await apiStart(workers, { target: "#general:bbbb2222", runtime: "pi" })).status, 403);
    await f.h.host.deliverMessage("agent-1", message("m-off", { content: "after off" }));
    await until(() => f.h.inputs.length > before + 2, "the input after off");
    assert.ok(f.h.inputs.at(-1)!.startsWith("[Raft Worker runtimes: pi is now turned off for Workers on this Computer. Workers already running on it keep running. See what you can choose: raft worker runtimes]\n\n"), f.h.inputs.at(-1));
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("raft worker runtimes: the parent's own runtime first, then each other with its state, sign-in, quota and models; who can turn one on", async () => {
  const f = await fixture({ parentConfig: crossParent() });
  const { workers } = crossHost(f, {
    runtimeModels: (runtime) => (runtime === "codex" ? { models: [{ id: "gpt-5.5", label: "GPT-5.5", supportedReasoningEfforts: ["low", "high"] }], default: "gpt-5.5" } : runtime === "grok" ? GROK_MODELS : null),
    quotaUsedUp: (_agentId, config) => (config.runtime === "codex" ? { resetsAt: "2026-11-27T14:20:00.000Z" } : null),
  });
  try {
    const answer = await handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", method: "GET", verb: "runtimes", query: new URLSearchParams(), body: {} });
    const body = answer.body as { runtimes: Array<Record<string, unknown>>; turnOnBy?: unknown };
    assert.deepEqual(body.runtimes.map((row) => [row.id, row.state, row.signIn ?? null]), [
      ["grok", "yours", null],
      ["claude", "ready", "not_signed_in"],
      ["codex", "ready", "signed_in"],
      ["kimi-sdk", "not_allowed", null],
      ["pi", "not_turned_on", null],
      ["qwen", "not_allowed", null],
    ]);
    const codex = body.runtimes.find((row) => row.id === "codex")!;
    assert.deepEqual(codex.quota, { kind: "used_up", resetsAt: "2026-11-27T14:20:00.000Z" });
    assert.deepEqual(codex.models, [{ id: "gpt-5.5", efforts: ["low", "high"] }]);
    assert.equal(codex.model, null, "another runtime starts on its own default, none of the parent's");
    assert.equal(body.runtimes.find((row) => row.id === "pi")!.models, null);
    assert.deepEqual(body.turnOnBy, { owner: "alice" });
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

/** The keys the ledger recorded on (limits and rejections), in order. */
function recordedKeys(ledger: ProviderLimitLedger): string[] {
  const keys: string[] = [];
  ledger.subscribe((change) => { if (change.kind === "recorded" || change.kind === "invalid_recorded") keys.push(change.key); });
  return keys;
}

test("a Worker on another runtime failing on a used-up quota is recorded under that runtime's own sign-in (shared:codex), never the parent's", async () => {
  const ledger = new ProviderLimitLedger();
  const keys = recordedKeys(ledger);
  const f = await fixture({ parentConfig: crossParent(), ledger });
  const recorded: string[] = [];
  const { workers } = crossHost(f, {
    ...failingAs(f, "quota"),
    onWorkerTurnFailed: (agentId, outcome, launchConfig, worker) => { recorded.push(`${agentId}:${f.h.host.recordWorkerTurnFailure(agentId, outcome, launchConfig, worker)}`); },
    onWorkerEnded: (end) => { f.ended.push(end); },
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7, runtime: "codex" });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101, content: "FAIL please" });
    await until(() => f.ended.length === 1, "its end");
    assert.deepEqual(recorded, ["agent-1:provider_limit"]);
    // The key it landed on, read from the ledger itself.
    assert.deepEqual(keys, ["shared:codex"]);
    const parentKey = providerLimitCredentialKey("agent-1", makeConfig(crossParent()));
    assert.equal(ledger.get(parentKey, Date.now()), undefined, "the parent's sign-in is not held");
    // A shared sign-in's records stay after the Worker ends (every agent on it shares them): the next codex start sees it.
    assert.ok(f.h.host.workerQuotaUsedUp("agent-1", workerCrossRuntimeLaunchConfig(makeConfig(crossParent()), "codex")));
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("an agent whose own start lacks workerRuntimes (the Server could not read it then) uses the latest machine-level answer, never the gap", async () => {
  const f = await fixture({ parentConfig: crossParent() });
  try {
    const features = f.h.host.workerParent("agent-1")!.serverFeatures;
    f.h.host.applyServerFeatures(features);
    assert.deepEqual(f.h.host.workerParent("agent-1")!.serverFeatures.workerRuntimes, WORKER_RUNTIMES);
    // A second agent started after that answer, on a start that left the field out.
    const { workerRuntimes: _left, ...withoutField } = crossParent();
    assert.deepEqual(await f.h.host.start(request({ agentId: "agent-2", config: makeConfig({ serverUrl: f.server.url, workerV1: true, ...withoutField }) })), { kind: "started" });
    await until(() => f.h.host.workerParent("agent-2") !== null, "the second agent runs");
    assert.deepEqual(f.h.host.workerParent("agent-2")!.serverFeatures.workerRuntimes, WORKER_RUNTIMES);
    // worker_v1 off in the latest answer: nothing to fall back to.
    f.h.host.applyServerFeatures({ ...features, workerV1: undefined, workerRuntimes: undefined });
    assert.equal(f.h.host.workerParent("agent-1")!.serverFeatures.workerRuntimes, undefined, "the daemon drops it with worker_v1");
  } finally {
    await f.cleanup();
  }
});

/** codex, claude, pi, cursor allowed and turned on, the Computer owned by @alice. */
const ALL_ON: WorkerRuntimesFeature = { serverAllows: ["claude", "codex", "cursor", "pi"], ownerTurnedOn: ["claude", "codex", "cursor", "pi"], owner: { name: "alice" } };

// ── Review round 2 (B1–B6) ──

test("a Worker on a runtime with no shared sign-in key (cursor) failing its sign-in or quota lands on its own key, never its parent's on its own provider; the next cursor start is refused on it; the parent's explicit stop clears it", async () => {
  for (const failure of ["auth", "quota"] as const) {
    const ledger = new ProviderLimitLedger();
    const keys = recordedKeys(ledger);
    // The parent on its own provider key (`agent:agent-1`): the key a fallback would have wrongly held.
    const parentPartial = { ...crossParent(), workerRuntimes: ALL_ON, runtimeConfig: hydrateRuntimeConfig({ runtime: "grok", model: "grok-4", envVars: { XAI_API_KEY: "xai-parent-secret" } }) };
    const f = await fixture({ parentConfig: parentPartial, ledger });
    const recorded: string[] = [];
    const { workers, events } = crossHost(f, {
      readyRuntimes: () => ["grok", "codex", "claude", "pi", "cursor"],
      signInStatus: async () => "signed_in",
      ...failingAs(f, failure, failure === "auth" ? "Invalid API key" : "You've hit your usage limit."),
      credentialInvalid: (agentId, config) => f.h.host.workerCredentialInvalid(agentId, config),
      quotaUsedUp: (agentId, config) => f.h.host.workerQuotaUsedUp(agentId, config),
      onWorkerTurnFailed: (agentId, outcome, launchConfig, worker) => { recorded.push(`${agentId}:${f.h.host.recordWorkerTurnFailure(agentId, outcome, launchConfig, worker)}`); },
      onWorkerEnded: (end) => { f.ended.push(end); },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7, runtime: "cursor" });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
      workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101, content: "FAIL please" });
      await until(() => f.ended.length === 1, "its end");
      const parentConfig = makeConfig(parentPartial);
      const parentKey = providerLimitCredentialKey("agent-1", parentConfig);
      assert.equal(parentKey, "agent:agent-1", "the parent is on its own provider");
      const workerKey = workerProviderLimitCredentialKey("agent-1", workerCrossRuntimeLaunchConfig(parentConfig, "cursor"), true);
      assert.equal(workerKey, "agent:agent-1:worker:cursor");
      assert.deepEqual(recorded, [failure === "auth" ? "agent-1:credential_invalid" : "agent-1:provider_limit"], failure);
      // The key it landed on, from the ledger itself: the Worker's own, never the parent's.
      assert.deepEqual(keys, [workerKey], failure);
      assert.equal(ledger.get(parentKey, Date.now()), undefined, failure);
      assert.equal(ledger.invalidFor(parentKey, "grok-4"), undefined, failure);
      // Kept after the Worker's end (it is what the next start reads), and traced as a Worker's key.
      assert.equal(failure === "auth" ? ledger.hasInvalid(workerKey) : ledger.has(workerKey), true, failure);
      const next = await apiStart(workers, { target: "#general:bbbb2222", runtime: "cursor" });
      assert.equal(next.status, 403, failure);
      assert.match(String(next.body.error), failure === "auth"
        ? /^Worker not started: cursor's sign-in on this Computer no longer works\./u
        : /^Worker not started: cursor's quota on this Computer is used up\./u, failure);
      assert.equal(workers.listWorkers("agent-1").length, 0, "nothing started again");
      // The parent's explicit stop (the manual Retry) clears what its Workers recorded on their own keys.
      await f.h.host.stopAgent("agent-1", { wait: true });
      assert.equal(ledger.has(workerKey), false, failure);
      assert.equal(ledger.hasInvalid(workerKey), false, failure);
      const recordedEvent = f.h.events.find((event) => event.name === (failure === "auth" ? "daemon.agent.credential_invalid.recorded" : "daemon.agent.runtime_error_delivery_backoff"));
      assert.equal(recordedEvent?.attrs.credential_key_kind, "worker", failure);
      void events;
    } finally {
      await workers.stopAll();
      await f.cleanup();
    }
  }
});

test("an env that sets a runtime's credential home keys its Worker's hits to the Worker, not to the runtime's shared sign-in or the parent", () => {
  const parent = makeConfig(crossParent());
  const shared = workerProviderLimitCredentialKey("agent-1", workerCrossRuntimeLaunchConfig(parent, "codex"), true);
  const homed = workerProviderLimitCredentialKey("agent-1", { ...workerCrossRuntimeLaunchConfig(parent, "codex"), envVars: { CODEX_HOME: "/computer/codex" } }, true);
  assert.equal(shared, "shared:codex");
  assert.equal(homed, "agent:agent-1:worker:codex");
  assert.equal(workerProviderLimitCredentialKey("agent-1", parent, false), providerLimitCredentialKey("agent-1", parent), "its own runtime: the agent's key, as always");
});

test("--runtime: a feature change during the start's awaits is checked again (the runtime turned off meanwhile is refused); a retry of the same start gets its Worker", async () => {
  const f = await fixture({ parentConfig: crossParent() });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { workers } = crossHost(f, { signInStatus: async () => { await gate; return "signed_in"; } });
  try {
    const pending = apiStart(workers, { target: "#general:aaaa1111", runtime: "codex" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const features = f.h.host.workerParent("agent-1")!.serverFeatures;
    f.h.host.applyServerFeatures({ ...features, workerRuntimes: { ...WORKER_RUNTIMES, ownerTurnedOn: ["claude"] } });
    release();
    const answer = await pending;
    assert.equal(answer.status, 403);
    assert.match(String(answer.body.error), /^Worker not started: codex is not turned on for Workers on this Computer\./u);
    assert.equal(f.workerLaunches.length, 0);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
  // Two retries of one start (the same workerId) at once: both get the one Worker.
  const g = await fixture({ parentConfig: crossParent() });
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  const retry = crossHost(g, { signInStatus: async () => { await opened; return "signed_in"; } });
  try {
    const first = retry.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: { target: "#general:aaaa1111" }, runtime: "codex", workerId: "same-start" });
    const second = retry.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: { target: "#general:aaaa1111" }, runtime: "codex", workerId: "same-start" });
    open();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a, b);
    assert.equal(retry.workers.listWorkers("agent-1").length, 1);
  } finally {
    await retry.workers.stopAll();
    await g.cleanup();
  }
});

test("--runtime: two starts of one conversation on two runtimes at once: one Worker, the other refused naming it", async () => {
  const f = await fixture({ parentConfig: { ...crossParent(), workerRuntimes: ALL_ON } });
  const { workers } = crossHost(f, { signInStatus: async () => "signed_in" });
  try {
    const [codex, pi] = await Promise.all([
      apiStart(workers, { target: "#general:aaaa1111", runtime: "codex" }),
      apiStart(workers, { target: "#general:aaaa1111", runtime: "pi", workerId: "another" }),
    ]);
    assert.deepEqual([codex.status, pi.status].sort(), [200, 409]);
    const refused = codex.status === 409 ? codex : pi;
    assert.match(String(refused.body.error), /is already with w1 \(since \d\d:\d\dZ, on (codex|pi) \//u);
    assert.equal(workers.listWorkers("agent-1").length, 1);
    const piStart = await apiStart(workers, { target: "#general:bbbb2222", runtime: "pi" });
    assert.equal(piStart.status, 200, JSON.stringify(piStart.body));
    assert.deepEqual(f.workerLaunches.at(-1)!.ctx.config.envVars, {});
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("the first workerRuntimes answer an agent sees (its start had none) is not announced as a change", async () => {
  const { workerRuntimes: _none, ...withoutField } = crossParent();
  const f = await fixture({ parentConfig: withoutField });
  try {
    const features = f.h.host.workerParent("agent-1")!.serverFeatures;
    assert.equal(features.workerRuntimes, undefined);
    f.h.host.applyServerFeatures({ ...features, workerRuntimes: WORKER_RUNTIMES });
    const before = f.h.inputs.length;
    await f.h.host.deliverMessage("agent-1", message("m-first", { content: "hello" }));
    await until(() => f.h.inputs.length > before, "its next input");
    assert.equal(f.h.inputs.at(-1)!.includes("for Workers"), false, f.h.inputs.at(-1));
  } finally {
    await f.cleanup();
  }
});

test("WORKER_CROSS_RUNTIME_FIELDS: a Worker on another runtime takes only the parent's raft fields", () => {
  const parent = makeConfig({ ...crossParent(), agentCredentialKey: "sk", runtimeProfileControl: { kind: "x" } as never, configRevision: 4 });
  const config = workerCrossRuntimeLaunchConfig(parent, "codex");
  for (const [key, value] of Object.entries(parent)) {
    const kept = (config as unknown as Record<string, unknown>)[key];
    if (["model", "runtime", "runtimeConfig", "reasoningEffort", "envVars", "sessionId"].includes(key)) continue;
    if (["managedMcpFingerprint", "runtimeProfileControl"].includes(key)) assert.equal(key in config, false, key);
    else assert.deepEqual(kept, value, key);
  }
});

/** The fields of AgentRuntimeContext (shared index.ts): identity, machine and workspace, nothing of a runtime's. */
const RUNTIME_CONTEXT_FIELDS = ["agentId", "serverId", "machineId", "machineName", "machineDescription", "machineHostname", "machineOs", "daemonVersion", "workspacePath"];

// ── Tenny's questions (T1–T3) ──

test("T1: a Worker on another runtime gets the same Raft launch as one on its parent's runtime (agent credential, server, runtime context) and nothing of the parent runtime's: no MCP fingerprint, profile, env or keys", async () => {
  const f = await fixture({ parentConfig: { ...crossParent(), workerRuntimes: ALL_ON } });
  const { workers } = crossHost(f, { readyRuntimes: () => ["grok", "codex", "claude", "pi", "cursor"], signInStatus: async () => "signed_in" });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: { target: "#general:aaaa1111" }, runtime: "codex" });
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: { target: "#general:bbbb2222" } });
    await until(() => f.workerLaunches.length === 2, "both launched");
    const [cross, same] = f.workerLaunches.map((launch) => launch.ctx.config);
    assert.equal(cross!.runtime, "codex");
    assert.equal(same!.runtime, "grok");
    // The managed MCP list is the Server's for the agent (`/internal/agent-api/mcp/tools`, read per launch with
    // the agent credential, behind a launch-scoped proxy token): the same inputs as a Worker on its own runtime.
    assert.equal(cross!.agentCredentialKey, same!.agentCredentialKey);
    assert.equal(cross!.serverUrl, same!.serverUrl);
    // The same context but each Worker's own workspace.
    const { workspacePath: _crossWorkspace, ...crossContext } = cross!.runtimeContext ?? {};
    const { workspacePath: _sameWorkspace, ...sameContext } = same!.runtimeContext ?? {};
    assert.deepEqual(crossContext, sameContext);
    for (const key of Object.keys(cross!.runtimeContext ?? {})) assert.ok(RUNTIME_CONTEXT_FIELDS.includes(key), `runtimeContext.${key}`);
    assert.equal("managedMcpFingerprint" in cross!, false, "the parent's MCP fingerprint stays with the parent");
    assert.equal("runtimeProfileControl" in cross!, false);
    const text = JSON.stringify({ config: cross, env: f.workerLaunches[0]!.env });
    for (const secret of ["xai-parent-secret", "/parent/codex", "/parent/claude", "parent-fingerprint"]) assert.equal(text.includes(secret), false, secret);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("T2: the Worker key agent:<id>:worker:<runtime> is its own credential: kind worker, nothing under the agent's own key, and the parent's deliveries are not held by a rejection recorded there", async () => {
  const ledger = new ProviderLimitLedger();
  const f = await fixture({ parentConfig: crossParent(), ledger });
  try {
    const parentConfig = makeConfig(crossParent());
    const workerConfig = workerCrossRuntimeLaunchConfig(parentConfig, "cursor");
    const key = workerProviderLimitCredentialKey("agent-1", workerConfig, true);
    assert.equal(key, "agent:agent-1:worker:cursor");
    // Telemetry (credential_key_kind) says it is a Worker's own (N3); the disk watch reads only the `shared:` prefix.
    assert.equal(providerLimitCredentialKeyKind(key), "worker");
    assert.equal(providerLimitCredentialKeyKind(ownProviderLimitCredentialKey("agent-1")), "agent");
    const now = Date.now();
    ledger.record(key, { attempts: 1, reason: "quota", untilMs: now + 60_000, providerLimitKind: "quota_exhausted", recordedAtMs: now }, { host: "oar", agentId: "agent-1" });
    ledger.recordInvalid(key, { invalidReason: "user_reauth", recordedAtMs: now }, { host: "oar", agentId: "agent-1" }, workerConfig);
    // Every reader matches a key exactly (holds, trials, account-usage release): the agent's own key has nothing.
    const own = ownProviderLimitCredentialKey("agent-1");
    for (const parentKey of [own, providerLimitCredentialKey("agent-1", parentConfig)]) {
      assert.equal(ledger.get(parentKey, now), undefined, parentKey);
      assert.equal(ledger.hasInvalid(parentKey), false, parentKey);
    }
    assert.deepEqual(ledger.invalidKeys(), [key]);
    const before = f.h.inputs.length;
    await f.h.host.deliverMessage("agent-1", message("m-t2", { content: "still yours" }));
    await until(() => f.h.inputs.length > before, "the parent's delivery is not held");
  } finally {
    await f.cleanup();
  }
});

test("T3: on a shared sign-in, only a Worker's sign-in failure (auth, not a 403) records it invalid, holding every agent on it; a model it may not use, billing or a 403 records nothing", async () => {
  const cases: Array<{ name: string; failure: "auth" | "model_unavailable" | "billing" | "unknown"; reason: string; extra?: Record<string, unknown> }> = [
    { name: "auth", failure: "auth", reason: "Not logged in. Please run codex login." },
    // A 401 is the sign-in refused: recorded, as one with no status.
    { name: "auth 401", failure: "auth", reason: "Invalid API key.", extra: { status: 401 } },
    { name: "model_unavailable", failure: "model_unavailable", reason: "The model gpt-5.5-pro is not available on your plan." },
    { name: "billing", failure: "billing", reason: "Your credit balance is too low." },
    // OAR keeps the request's status on `auth` (oar runtimes/claude/failure.js:85): a 403 for a model the Worker chose is not the sign-in.
    { name: "auth 403", failure: "auth", reason: "Your organization does not have access to this model.", extra: { status: 403 } },
    // The plan lacks the model (the daemon's user_model_access, read from the text): OAR leaves it `unknown`.
    { name: "model access", failure: "unknown", reason: "Your plan does not include access to the model gpt-5.5-pro." },
  ];
  for (const { name, failure, reason, extra } of cases) {
    const ledger = new ProviderLimitLedger();
    const f = await fixture({ parentConfig: { ...crossParent(), workerRuntimes: ALL_ON }, ledger });
    const recorded: string[] = [];
    const { workers } = crossHost(f, {
      readyRuntimes: () => ["grok", "codex"],
      signInStatus: async () => "signed_in",
      ...failingAs(f, failure, reason, extra),
      onWorkerTurnFailed: (agentId, outcome, launchConfig, worker) => { recorded.push(`${agentId}:${f.h.host.recordWorkerTurnFailure(agentId, outcome, launchConfig, worker)}`); },
      onWorkerEnded: (end) => { f.ended.push(end); },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7, runtime: "codex" });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
      workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101, content: "FAIL please" });
      await until(() => f.ended.length === 1, "its end");
      const workerConfig = workerCrossRuntimeLaunchConfig(makeConfig(crossParent()), "codex");
      assert.equal(workerProviderLimitCredentialKey("agent-1", workerConfig, true), "shared:codex");
      if (name === "auth" || name === "auth 401") {
        assert.deepEqual(recorded, ["agent-1:credential_invalid"]);
        assert.equal(ledger.invalidFor("shared:codex", workerConfig.model)?.invalidReason, "user_reauth");
      } else {
        // The Worker host passes only quota and auth on (workerHost.ts); a 403 `auth` is dropped by the host's own reading.
        assert.deepEqual(recorded, failure === "auth" ? ["agent-1:null"] : [], name);
        assert.equal(f.h.host.recordWorkerTurnFailure("agent-1", { kind: "failed", failure, reason, ...extra } as never, workerConfig, { crossRuntime: true }), null, name);
        assert.equal(ledger.hasInvalid("shared:codex"), false, name);
        assert.equal(ledger.get("shared:codex", Date.now()), undefined, name);
      }
      assert.equal(ledger.hasInvalid(providerLimitCredentialKey("agent-1", makeConfig(crossParent()))), false, "never the parent's own");
    } finally {
      await workers.stopAll();
      await f.cleanup();
    }
  }
});

// ── Archer / Tenny review (S1, S2, N3, N4) ──

test("S1: a sign-in the ledger holds as rejected is `expired`: refused with its own text, shown in the table, not counted ready; the sign-in read is the preflight's, one per runtime at a time", async () => {
  const f = await fixture({ parentConfig: { ...crossParent(), workerRuntimes: ALL_ON } });
  const { workers } = crossHost(f, {
    signInStatus: async () => "signed_in",
    credentialInvalid: (_agentId, config) => config.runtime === "codex",
  });
  try {
    const answer = await apiStart(workers, { target: "#general:aaaa1111", runtime: "codex" });
    assert.equal(answer.status, 403);
    assert.equal(answer.body.error, "Worker not started: codex's sign-in on this Computer no longer works. Pick a ready runtime below, or ask a server owner or admin, or whoever connected this Computer, to sign in to codex again on its Computer page.\n"
      + "Ready: grok (yours), claude, pi.\n"
      + "Send the brief again on stdin or --brief-file.\n"
      + "Next, on a ready runtime: raft worker start --target \"#general:aaaa1111\" --runtime <id>\n"
      + "Or on your own runtime: raft worker start --target \"#general:aaaa1111\"");
    const rows = (await workers.workerRuntimes("agent-1")).runtimes;
    assert.equal(rows.find((row) => row.id === "codex")?.signIn, "expired");
    assert.equal(f.workerLaunches.length, 0);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
  // The preflight's read: starts and listings at once make one sign-in read per runtime.
  let reads = 0;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const preflight = new RuntimePreflightHost({
    readStatus: async () => { reads += 1; await pending; return { kind: "logged_in" } as never; },
    ledger: () => undefined,
    send: () => {},
    recordEvent: () => {},
    now: () => Date.now(),
  });
  const all = Promise.all([preflight.signInStatus("codex"), preflight.signInStatus("codex"), preflight.signInStatus("claude")]);
  finish();
  await all;
  assert.equal(reads, 2, "codex once, claude once");
});

test("S2 case A: an agent whose config names no runtime (its host reads it as claude) records its own failures under its own credential key, never a Worker's", async () => {
  const ledger = new ProviderLimitLedger();
  const keys = recordedKeys(ledger);
  const h = await harness({
    deps: { providerLimits: ledger },
    wrapSession: (session) => withFailure(session, "quota"),
    turn: () => { throw new Error("You have reached your usage limit."); },
  });
  try {
    const config = makeConfig({ runtime: "" });
    assert.deepEqual(await h.host.start(request({ agentId: "agent-1", config })), { kind: "started" });
    await until(() => keys.length > 0, "its quota recorded");
    assert.deepEqual(keys, [providerLimitCredentialKey("agent-1", config)]);
    assert.equal(keys.some((key) => key.includes(":worker:")), false);
  } finally {
    await h.cleanup();
  }
});

test("S2 case B: the parent restarted onto the requested runtime during the start's awaits: the Worker is one on its own runtime (its config and key), never built from another runtime's defaults", async () => {
  const ledger = new ProviderLimitLedger();
  const keys = recordedKeys(ledger);
  const f = await fixture({ parentConfig: { ...crossParent(), workerRuntimes: ALL_ON }, ledger });
  let switched = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const onCursor = (launch: NonNullable<ReturnType<typeof f.h.host.workerParent>>) => ({
    ...launch,
    runtimeId: "cursor",
    launchConfig: { ...launch.launchConfig, runtime: "cursor", model: "composer-2", runtimeConfig: hydrateRuntimeConfig({ runtime: "cursor", model: "composer-2", envVars: { CURSOR_API_KEY: "parent-cursor-key" } }) },
  });
  const recorded: string[] = [];
  const { workers } = crossHost(f, {
    readyRuntimes: () => ["grok", "cursor"],
    parent: (agentId) => { const live = f.h.host.workerParent(agentId); return live && switched ? onCursor(live) : live; },
    signInStatus: async () => { await gate; return "signed_in"; },
    ...failingAs(f, "quota"),
    onWorkerTurnFailed: (agentId, outcome, launchConfig, worker) => { recorded.push(`${worker.crossRuntime}`); f.h.host.recordWorkerTurnFailure(agentId, outcome, launchConfig, worker); },
    onWorkerEnded: (end) => { f.ended.push(end); },
  });
  try {
    const pending = workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7, runtime: "cursor" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    switched = true;
    release();
    await pending;
    const [info] = workers.listWorkers("agent-1");
    assert.equal(info!.runtimeId, "cursor");
    assert.equal(info!.sameAsParent, true, "a Worker on its parent's own runtime");
    assert.equal(f.workerLaunches[0]!.ctx.config.model, "composer-2", "built from the parent's config, not cursor's defaults");
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101, content: "FAIL please" });
    await until(() => f.ended.length === 1, "its end");
    assert.deepEqual(recorded, ["false"]);
    assert.equal(keys.some((key) => key.includes(":worker:")), false, `${keys.join(",")}`);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("--runtime: the parent stopping during the start's awaits refuses it, and nothing starts", async () => {
  const f = await fixture({ parentConfig: crossParent() });
  let gone = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { workers } = crossHost(f, {
    parent: (agentId) => (gone ? null : f.h.host.workerParent(agentId)),
    signInStatus: async () => { await gate; return "signed_in"; },
  });
  try {
    const pending = apiStart(workers, { target: "#general:aaaa1111", runtime: "codex" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    gone = true;
    release();
    const answer = await pending;
    assert.equal(answer.status, 403);
    assert.equal(f.workerLaunches.length, 0);
    assert.equal(workers.listWorkers("agent-1").length, 0);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("--runtime naming the parent's own runtime is a start on its own runtime: no sign-in read, its own config, same as yours", async () => {
  const f = await fixture({ parentConfig: crossParent() });
  let reads = 0;
  const { workers } = crossHost(f, { signInStatus: async () => { reads += 1; return "signed_in"; } });
  try {
    const answer = await apiStart(workers, { target: "#general:aaaa1111", runtime: "grok" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.runtime, "grok");
    assert.equal(answer.body.sameAsYours, true);
    assert.equal(reads, 0);
    assert.equal(f.workerLaunches[0]!.ctx.config.model, "grok-4");
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("N4: on another runtime, this Computer's environment pinning the model or effort refuses --model / --effort with Sage's text; the parent's own runtime keeps its text", async () => {
  const f = await fixture({ parentConfig: { ...crossParent(), workerRuntimes: ALL_ON } });
  const { workers } = crossHost(f, {
    signInStatus: async () => "signed_in",
    computerEnv: () => ({ ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5", CLAUDE_CODE_EFFORT_LEVEL: "high" }),
  });
  try {
    const model = await apiStart(workers, { target: "#general:aaaa1111", runtime: "claude", model: "opus" });
    assert.equal(model.status, 400);
    assert.equal(model.body.error, "Worker not started: this Computer's settings for claude fix its model to claude-opus-5-5, so --model can't change it. Leave out --model, or pick another runtime.");
    const effort = await apiStart(workers, { target: "#general:aaaa1111", runtime: "claude", reasoningEffort: "low" });
    assert.equal(effort.status, 400);
    assert.equal(effort.body.error, "Worker not started: this Computer's settings for claude fix its effort to high, so --effort can't change it. Leave out --effort, or pick another runtime.");
    assert.equal(f.workerLaunches.length, 0);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("S1 on the real ledger: a rejection recorded on shared:codex refuses the next codex start; one recorded during the start's await is caught by the check after it", async () => {
  const ledger = new ProviderLimitLedger();
  const f = await fixture({ parentConfig: { ...crossParent(), workerRuntimes: ALL_ON }, ledger });
  let release!: () => void;
  let gate: Promise<void> = Promise.resolve();
  const { workers } = crossHost(f, {
    signInStatus: async () => { await gate; return "signed_in"; },
    credentialInvalid: (agentId, config) => f.h.host.workerCredentialInvalid(agentId, config),
    quotaUsedUp: (agentId, config) => f.h.host.workerQuotaUsedUp(agentId, config),
  });
  try {
    ledger.recordInvalid("shared:codex", { invalidReason: "user_reauth", recordedAtMs: Date.now() }, { host: "legacy", agentId: "another-agent" });
    const refused = await apiStart(workers, { target: "#general:aaaa1111", runtime: "codex" });
    assert.equal(refused.status, 403);
    assert.match(String(refused.body.error), /^Worker not started: codex's sign-in on this Computer no longer works\./u);
    assert.equal((await workers.workerRuntimes("agent-1")).runtimes.find((row) => row.id === "codex")?.signIn, "expired");
    // A model-only finding is not the sign-in's: no refusal for it.
    ledger.releaseInvalid("shared:codex", "credentials_changed", { host: "legacy" });
    ledger.recordInvalid("shared:codex", { invalidReason: "user_model_access", model: "gpt-x", recordedAtMs: Date.now() }, { host: "legacy", agentId: "another-agent" });
    assert.notEqual((await workers.workerRuntimes("agent-1")).runtimes.find((row) => row.id === "codex")?.signIn, "expired");
    ledger.releaseInvalid("shared:codex", "credentials_changed", { host: "legacy" });
    // Recorded while the start awaits its sign-in read: the check after the await refuses it.
    gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = apiStart(workers, { target: "#general:aaaa1111", runtime: "codex" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    ledger.recordInvalid("shared:codex", { invalidReason: "user_reauth", recordedAtMs: Date.now() }, { host: "legacy", agentId: "another-agent" });
    release();
    const late = await pending;
    assert.equal(late.status, 403);
    assert.match(String(late.body.error), /^Worker not started: codex's sign-in on this Computer no longer works\./u);
    assert.equal(f.workerLaunches.length, 0);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

// ── S-8: a parent with a Codex access choice (task #113) and `--runtime` ──

/** A Codex parent: All Access (no codexAccess), Auto, or this Computer's Codex config. */
const codexParent = (codexAccess?: "auto" | "inherit"): Partial<AgentConfig> => ({
  runtime: "codex",
  model: "gpt-a",
  runtimeConfig: { version: 1, runtime: "codex", model: { kind: "preset", id: "gpt-a" }, mode: { kind: "default" }, ...(codexAccess ? { codexAccess } : {}) } as AgentConfig["runtimeConfig"],
  workerRuntimes: WORKER_RUNTIMES,
});

/** crossHost for a Codex parent: the fixture's scripted launch reports grok, a Codex agent's launch reports codex. */
function codexHost(f: Fixture, extra: Partial<WorkerHostDeps> = {}) {
  return crossHost(f, {
    parent: (agentId) => {
      const parent = f.h.host.workerParent(agentId);
      return parent && { ...parent, runtimeId: "codex" };
    },
    readyRuntimes: () => ["codex", "grok", "claude", "pi", "kimi-sdk"],
    ...extra,
  });
}

test("S-8: a parent with a Codex access choice cannot start a Worker on another runtime: refused before any other check, with why and the command on its own runtime; nothing starts", async () => {
  const runAgain = "Send the brief again on stdin or --brief-file.\nNext, run it again without --runtime (the Worker then runs on codex with your Codex access): raft worker start --target \"#general:aaaa1111\" --rule \"threads with work go out\" --expires-in 1h30m";
  const why: Record<"auto" | "inherit", (runtime: string) => string> = {
    auto: (runtime) => `Worker not started: you run in Codex Auto mode, which keeps Codex's writes inside its workspace; a Worker on ${runtime} would run without that limit, so this Computer won't start it. Workers on other runtimes need Full access: ask a person who manages you to set your Access to Full access.\n${runAgain}`,
    inherit: (runtime) => `Worker not started: you run with this Computer's Codex config; a Worker on ${runtime} would run outside it, so this Computer won't start it. Workers on other runtimes need Full access: ask a person who manages you to set your Access to Full access.\n${runAgain}`,
  };
  for (const codexAccess of ["auto", "inherit"] as const) {
    const f = await fixture({ parentConfig: codexParent(codexAccess) });
    const signIns: string[] = [];
    // claude reads signed in here: only the Codex access check stands between it and a start.
    const { workers, events } = codexHost(f, { signInStatus: async (runtime) => { signIns.push(runtime); return "signed_in"; } });
    try {
      // A ready runtime, one not turned on, one Raft does not run: the same refusal, before their own checks.
      for (const runtime of ["claude", "grok", "pi", "nope"]) {
        const answer = await apiStart(workers, { target: "#general:aaaa1111", runtime, rule: "threads with work go out", expiresInMs: 90 * 60_000 });
        assert.deepEqual([answer.status, answer.body.error], [403, why[codexAccess](runtime)], `${codexAccess} ${runtime}`);
      }
      assert.deepEqual(signIns, [], "no sign-in read: refused before the cross-runtime checks");
      assert.deepEqual([f.workerLaunches.length, workers.listWorkers("agent-1").length], [0, 0], "nothing started, no name spent");
      assert.equal(events.some((event) => event.name === "daemon.worker.started"), false);

      // Its own runtime, named or not: it starts, and the Worker keeps the parent's Codex access.
      for (const [target, runtime] of [["#general:aaaa1111", "codex"], ["#general:bbbb2222", undefined]] as const) {
        const own = await apiStart(workers, { target, ...(runtime ? { runtime } : {}) });
        assert.equal(own.status, 200, JSON.stringify(own.body));
        assert.equal(own.body.runtime, "codex");
      }
      for (const launch of f.workerLaunches) {
        assert.equal(runtimeConfigCodexAccess(launch.ctx.config.runtimeConfig), codexAccess, "the launch config carries it");
        assert.equal(runtimeConfigCodexAccess(hydrateRuntimeConfig(launch.ctx.config)), codexAccess, "and the launch preparers read it");
      }
    } finally {
      await workers.stopAll();
      await f.cleanup();
    }
  }
});

test("S-8: a Worker of a Codex parent on another model keeps the parent's Codex access", async () => {
  const f = await fixture({ parentConfig: codexParent("auto") });
  const { workers } = codexHost(f);
  try {
    const answer = await apiStart(workers, { target: "#general:aaaa1111", model: "gpt-b", reasoningEffort: "low" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const config = f.workerLaunches[0]!.ctx.config;
    assert.deepEqual([config.runtimeConfig?.model, config.runtimeConfig?.reasoningEffort, runtimeConfigCodexAccess(config.runtimeConfig)], [{ kind: "preset", id: "gpt-b" }, "low", "auto"]);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("S-8: a Codex parent with All Access (no Codex access choice) still starts Workers on another runtime", async () => {
  const f = await fixture({ parentConfig: codexParent() });
  const { workers } = codexHost(f, { signInStatus: async () => "signed_in" });
  try {
    const answer = await apiStart(workers, { target: "#general:aaaa1111", runtime: "claude" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.runtime, "claude");
    assert.equal(f.workerLaunches[0]!.ctx.config.runtime, "claude");
    // The other checks still run: pi is not turned on here.
    const pi = await apiStart(workers, { target: "#general:bbbb2222", runtime: "pi" });
    assert.match(String(pi.body.error), /^Worker not started: pi is not turned on for Workers on this Computer\./u);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

// ── S-8 follow-up: the parent's Codex access changes while its Workers run ──

/**
 * A Codex parent whose OAR host reports its releases, idleness and config
 * changes to this test's WorkerHost (as core.ts wires them): a live Worker
 * holds its spec restart, so the end at a config change is the Worker host's.
 */
async function codexParentWithWorkers(codexAccess?: "auto" | "inherit", parentBusy: () => boolean = () => false) {
  let workers: WorkerHost | null = null;
  const f = await fixture({
    parentConfig: codexParent(codexAccess),
    hostDeps: {
      featuresSweepMs: 20,
      onAgentReleased: (agentId, release) => workers?.parentReleased(agentId, release),
      onAgentConfigTaken: (agentId, config) => workers?.parentConfigChanged(agentId, config),
      // `parentBusy` stands for the parent's own running turn: it holds the spec restart as a live Worker does.
      liveWorkerCount: (agentId) => (parentBusy() ? 1 : 0) + (workers?.liveWorkerCount(agentId) ?? 0),
    },
  });
  const ended: string[] = [];
  const host = codexHost(f, { signInStatus: async () => "signed_in", onWorkerEnded: (end) => { ended.push(`${end.name}:${end.reason}`); } });
  workers = host.workers;
  const push = (access: "auto" | "inherit" | undefined, extra: Partial<AgentConfig> = {}, revision = 2) =>
    f.h.host.applyConfig("agent-1", makeConfig({ serverUrl: f.server.url, workerV1: true, ...codexParent(access), ...extra }), revision);
  return { f, workers: host.workers, events: host.events, ended, push };
}

test("S-8: a Codex parent switched from All Access to Auto ends at once its Worker on another runtime and its Codex Worker launched on All Access; each end item says why, and the conversation is the parent's again", async () => {
  const { f, workers, events, ended, push } = await codexParentWithWorkers();
  try {
    assert.equal((await apiStart(workers, { target: "#general:aaaa1111", runtime: "claude", brief: "HOLD" })).status, 200);
    assert.equal((await apiStart(workers, { target: "#general:bbbb2222", brief: "HOLD" })).status, 200);
    await until(() => f.workerInputs.filter((input) => input.includes("HOLD")).length === 2, "both Workers' turns running");
    push("auto");
    await until(() => ended.length === 2, "both Workers' ends");
    assert.deepEqual([...ended].sort(), ["w1:codex_access_changed", "w2:codex_access_changed"], "ended for the access change, not by a parent restart");
    assert.deepEqual(events.filter((event) => event.name === "daemon.worker.codex_access_end").map((event) => [event.attrs.worker, event.attrs.codex_access, event.attrs.cross_runtime]).sort(), [["w1", "auto", true], ["w2", "auto", false]]);
    for (const [name, object] of [["w1", "#general:aaaa1111"], ["w2", "#general:bbbb2222"]] as const) {
      const [item] = endItemOf(workers, `worker:${name}`);
      assert.ok(item, `${name}'s end item`);
      assert.equal(item.head, `${name} (${object}) ended: your Codex access changed, and it ran outside the new access. ${object} is yours again.`);
    }
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("S-8: a Codex parent switched from Auto to this Computer's Codex config ends its Worker launched in Auto", async () => {
  const { f, workers, ended, push } = await codexParentWithWorkers("auto");
  try {
    assert.equal((await apiStart(workers, { target: "#general:aaaa1111", brief: "HOLD" })).status, 200);
    await until(() => f.workerInputs.some((input) => input.includes("HOLD")), "the Worker's turn running");
    push("inherit");
    await until(() => ended.length === 1, "the Worker's end");
    assert.deepEqual(ended, ["w1:codex_access_changed"]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("S-8: a parent that changes something else keeps its Workers: one staying on All Access keeps its Worker on another runtime, one staying in Auto its Codex Worker", async () => {
  for (const access of [undefined, "auto"] as const) {
    const { f, workers, events, ended, push } = await codexParentWithWorkers(access);
    try {
      const start = access ? { target: "#general:aaaa1111", brief: "HOLD" } : { target: "#general:aaaa1111", runtime: "claude", brief: "HOLD" };
      assert.equal((await apiStart(workers, start)).status, 200);
      await until(() => f.workerInputs.some((input) => input.includes("HOLD")), "the Worker's turn running");
      push(access, { model: "gpt-b", runtimeConfig: { version: 1, runtime: "codex", model: { kind: "preset", id: "gpt-b" }, mode: { kind: "default" }, ...(access ? { codexAccess: access } : {}) } as AgentConfig["runtimeConfig"] });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(ended, [], `${access ?? "all access"}: no Worker ended`);
      assert.deepEqual(workers.listWorkers("agent-1").map((row) => row.name), ["w1"]);
      assert.equal(events.some((event) => event.name === "daemon.worker.codex_access_end"), false);
    } finally {
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
});

test("S-8: after a push from All Access to Auto ends the Workers, the parent (still in its old session) cannot start one on another runtime, and a new Codex Worker runs in Auto, not with full access", async () => {
  // The parent stays in its old session: it reads the end item in a turn and starts a Worker again in it.
  const { f, workers, ended, push } = await codexParentWithWorkers(undefined, () => true);
  try {
    assert.equal((await apiStart(workers, { target: "#general:aaaa1111", runtime: "claude", brief: "HOLD" })).status, 200);
    await until(() => f.workerInputs.some((input) => input.includes("HOLD")), "the Worker's turn running");
    push("auto");
    await until(() => ended.length === 1, "the Worker's end");
    assert.equal(runtimeConfigCodexAccess(hydrateRuntimeConfig(f.h.host.workerParent("agent-1")!.launchConfig)), undefined, "the parent's session still runs on All Access");

    const again = await apiStart(workers, { target: "#general:aaaa1111", runtime: "claude", brief: "HOLD" });
    assert.equal(again.status, 403);
    assert.match(String(again.body.error), /^Worker not started: you run in Codex Auto mode, .* a Worker on claude would run without that limit/u);
    assert.equal(workers.listWorkers("agent-1").length, 0, "nothing started");

    const launches = f.workerLaunches.length;
    const own = await apiStart(workers, { target: "#general:bbbb2222" });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.runtime, "codex");
    const config = f.workerLaunches[launches]!.ctx.config;
    assert.equal(runtimeConfigCodexAccess(hydrateRuntimeConfig(config)), "auto", "the new Codex Worker launches in the access the parent took");
    // ...and the next push keeps it: it already runs within Auto.
    push("auto", {}, 3);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(workers.listWorkers("agent-1").map((row) => row.name), ["w2"]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("S-8: a parent on another runtime that has taken a Codex config with an access choice starts no Worker until it restarts into it", async () => {
  const f = await fixture();
  const { workers } = codexHost(f, {
    parent: (agentId) => {
      const parent = f.h.host.workerParent(agentId);
      return parent && { ...parent, runtimeId: "grok", taken: { runtime: "codex", codexAccess: "auto" } };
    },
  });
  try {
    const answer = await apiStart(workers, { target: "#general:aaaa1111" });
    assert.deepEqual([answer.status, answer.body.error], [403, "Worker not started: you were switched to Codex Auto mode and haven't restarted into it yet; a Worker started now would run outside it, so this Computer won't start it.\nSend the brief again on stdin or --brief-file.\nNext, end your turn: you restart into it once idle, and can start the Worker then."]);
    assert.equal(f.workerLaunches.length, 0);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("#40 --cwd on Codex Auto (Tenny, bc8430d7): the answer and the frame say it can change files there but not commit; All Access says nothing", async () => {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-codex-")));
  try {
    for (const codexAccess of ["auto", undefined] as const) {
      const f = await fixture({ parentConfig: codexParent(codexAccess) });
      const { workers } = codexHost(f);
      // #45: an Auto parent's --cwd is inside its workspace; All Access keeps any directory.
      const outside = codexAccess === "auto" ? path.join(realpathSync(f.h.dataDir), "agent-1", "code", "wt") : scratch;
      mkdirSync(outside, { recursive: true });
      try {
        const answer = await apiStart(workers, { target: "#general:aaaa1111", cwd: outside });
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        assert.equal(answer.body.cwd, outside);
        assert.equal(answer.body.cwdNoCommit, codexAccess === "auto" ? true : undefined);
        await until(() => f.workerInputs.length > 0, "the Worker's first input");
        assert.equal(f.workerInputs[0]!.includes(`\nYou can change files in ${outside} but cannot commit there: this runtime's sandbox keeps the repository's own data read-only. Do not try to commit; report what you changed with raft worker report --kind delivered, naming the files, and @${f.parentLaunch.ctx.config.name} commits.\n`), codexAccess === "auto", String(codexAccess));
      } finally {
        await workers.stopAll();
        await f.cleanup();
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ── #45 (Tenny a24f12f1, Cato's audit): a parent whose own writes are limited gives its Worker no writable root it lacks ──

/** Sage's text (a756e743): "Full access" is the label the owner sees, "a person who manages you" who can set it. */
const outsideParentWritable = (workspace: string, shown: string) =>
  `Without Full access, a Worker of yours can start only inside your workspace (${workspace}), and ${shown} is outside it. No Worker was started.\nNext: give a directory inside your workspace (for a git repository: clone it into your workspace and use the clone or a worktree of it), or ask a person who manages you to set your Access to Full access.`;

test("#45 --cwd from a parent on Codex Auto or this Computer's Codex config: only inside its workspace, on the real path (a ~/.ssh-like directory, a link in the workspace pointing out); All Access keeps any directory; nothing starts when refused", async () => {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-limit-")));
  const ssh = path.join(scratch, "home", ".ssh");
  mkdirSync(ssh, { recursive: true });
  try {
    for (const codexAccess of ["auto", "inherit", undefined] as const) {
      const f = await fixture({ parentConfig: codexParent(codexAccess) });
      const { workers } = codexHost(f);
      const workspace = path.join(realpathSync(f.h.dataDir), "agent-1");
      const inside = path.join(workspace, "code", "wt");
      mkdirSync(inside, { recursive: true });
      const link = path.join(workspace, "code", "keys");
      symlinkSync(ssh, link);
      try {
        const start = (cwd: string, n: number) => apiStart(workers, { target: `#general:aaaa111${n}`, cwd });
        if (codexAccess) {
          for (const [given, n] of [[ssh, 1], [link, 2]] as const) {
            const answer = await start(given, n);
            // The real path is shown, so the link explains itself.
            assert.deepEqual([answer.status, answer.body.error], [400, outsideParentWritable(workspace, ssh)], `${codexAccess} ${given}`);
          }
          assert.equal(f.workerLaunches.length, 0, "nothing started");
          assert.equal(workers.listWorkers("agent-1").length, 0);
        } else {
          // All Access: unchanged (#40).
          const answer = await start(ssh, 1);
          assert.equal(answer.status, 200, JSON.stringify(answer.body));
          assert.equal(answer.body.cwd, ssh);
        }
        const allowed = await start(inside, 3);
        assert.equal(allowed.status, 200, `${codexAccess} ${JSON.stringify(allowed.body)}`);
        assert.equal(allowed.body.cwd, inside);
      } finally {
        await workers.stopAll();
        await f.cleanup();
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("#45 --cwd with a Worker on another runtime than its parent's: the limit is the parent's; a parent on a runtime not known to run with full access is limited (fail closed), one with full access is not", async () => {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-cross-")));
  try {
    for (const parentRuntime of ["grok", "qwen"] as const) {
      const f = await fixture({ parentConfig: crossParent() });
      const { workers } = crossHost(f, {
        parent: (agentId) => {
          const parent = f.h.host.workerParent(agentId);
          return parent && { ...parent, runtimeId: parentRuntime };
        },
      });
      const workspace = path.join(realpathSync(f.h.dataDir), "agent-1");
      const inside = path.join(workspace, "code", "wt");
      mkdirSync(inside, { recursive: true });
      try {
        const outside = await apiStart(workers, { target: "#general:aaaa1111", runtime: "codex", cwd: scratch });
        if (parentRuntime === "qwen") {
          assert.deepEqual([outside.status, outside.body.error], [400, outsideParentWritable(workspace, scratch)]);
          assert.equal(f.workerLaunches.length, 0, "nothing started");
        } else {
          assert.equal(outside.status, 200, JSON.stringify(outside.body));
          assert.equal(f.workerLaunches[0]!.ctx.sessionCwd, scratch);
        }
        const answer = await apiStart(workers, { target: "#general:aaaa1112", runtime: "codex", cwd: inside });
        assert.equal(answer.status, 200, `${parentRuntime} ${JSON.stringify(answer.body)}`);
        assert.equal(answer.body.cwd, inside);
      } finally {
        await workers.stopAll();
        await f.cleanup();
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("#45 (Tenny ecf3fa74) an Auto parent's Worker whose --cwd is swapped for a link pointing outside its workspace does not start there: before its next turn it ends cwd_moved, with Sage's words (a4ff5955)", async () => {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-swap-")));
  const ssh = path.join(scratch, "home", ".ssh");
  mkdirSync(ssh, { recursive: true });
  try {
    // Before its next turn: started inside, running, then the directory becomes a link to ~/.ssh.
    {
      const f = await fixture({ parentConfig: codexParent("auto") });
      const { workers } = codexHost(f);
      const inside = path.join(realpathSync(f.h.dataDir), "agent-1", "code", "wt");
      mkdirSync(inside, { recursive: true });
      try {
        const answer = await apiStart(workers, { target: "#general:aaaa1111", cwd: inside });
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        await until(() => workers.listWorkers("agent-1")[0]?.state === "running" && f.workerInputs.length === 1, "the Worker runs");
        rmSync(inside, { recursive: true, force: true });
        symlinkSync(ssh, inside);
        workers.deliverDelegated("agent-1", inThread("g-1", "aaaa1111"));
        await until(() => f.ended.length > 0, "the Worker ended");
        assert.equal(f.workerInputs.length, 1, "no turn in the swapped directory");
        const [item] = endItemOf(workers);
        assert.equal(item?.head, `w1 (#general:aaaa1111) ended: the directory it started in now leads somewhere else (${inside} is now ${ssh}). #general:aaaa1111 is yours again; 1 message it had not handled comes to you next, as a message.`);
        assert.ok(item?.tail?.split("\n").includes("Next: its own notes are kept as for any ended Worker. Start another with --cwd on the directory you mean."), item?.tail ?? "");
      } finally {
        await workers.stopAll();
        await f.cleanup();
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("#45 (Tenny ecf3fa74) the gap between the start's --cwd check and its first launch: swapped for a link pointing outside meanwhile, no session opens and it ends cwd_moved", async () => {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-swap-")));
  const ssh = path.join(scratch, "home", ".ssh");
  mkdirSync(ssh, { recursive: true });
  try {
    // The gap between the start's check and its first launch: swapped while the launch is prepared.
    {
      const f = await fixture({ parentConfig: codexParent("auto") });
      const inside = path.join(realpathSync(f.h.dataDir), "agent-1", "code", "wt");
      mkdirSync(inside, { recursive: true });
      let opened = 0;
      const { workers } = codexHost(f, {
        prepareLaunch: async (ctx) => {
          rmSync(inside, { recursive: true, force: true });
          symlinkSync(ssh, inside);
          return f.deps.prepareLaunch!(ctx);
        },
        openSession: (launch) => { opened += 1; return f.deps.openSession!(launch); },
      });
      try {
        const answer = await apiStart(workers, { target: "#general:aaaa1111", cwd: inside });
        assert.notEqual(answer.status, 200, JSON.stringify(answer.body));
        assert.equal(opened, 0, "no session opened in the swapped directory");
        assert.equal(f.workerInputs.length, 0);
        const [item] = endItemOf(workers);
        assert.ok(item?.head.includes(`ended: the directory it started in now leads somewhere else (${inside} is now ${ssh})`), item?.head ?? "no end item");
      } finally {
        await workers.stopAll();
        await f.cleanup();
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
