// The server features helpers (`./featuresChanged`): what an `agent:start`
// config carries, when two sets of values turn the same things on, and the
// config a daemon runs with after applying new values. The daemon decides
// whether to restart an agent from `agentServerFeaturesEqual`, so a false
// "changed" restarts agents for nothing and a false "same" keeps them on the
// old prompt.
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  AGENT_SERVER_FEATURE_KEYS,
  agentServerFeaturesEqual,
  normalizeAgentServerFeatures,
  pickAgentServerFeatures,
  readWorkerRuntimesFeature,
  withAgentServerFeatures,
  workerRuntimeVerdict,
  type AgentConfig,
} from "./index";

function config(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "alice",
    displayName: "Alice",
    description: null,
    model: "sonnet",
    runtime: "claude",
    reasoningEffort: null,
    envVars: { A: "1" },
    sessionId: "session-1",
    serverUrl: "https://raft.example.test",
    authToken: "",
    ...overrides,
  };
}

test("pick: booleans only when true, enabledApps as given, nothing else", () => {
  const picked = pickAgentServerFeatures(config({
    subagentDelegation: true,
    passiveAx: false,
    reminderApp: true,
    piSessionRotation: undefined,
    taskConversations: true,
    dmReplyPlacement: true,
    inboxItems: true,
    enabledApps: ["b", "a", "b"],
    runtimeHost: "oar",
    installedApps: [{ name: "x", description: null, whenToUse: "y" }],
  }));
  assert.deepEqual(picked, { subagentDelegation: true, reminderApp: true, taskConversations: true, dmReplyPlacement: true, inboxItems: true, enabledApps: ["b", "a", "b"] });
  assert.equal("dmReplyPlacement" in pickAgentServerFeatures(config({ dmReplyPlacement: false })), false, "off is left out, as agent:start leaves it out");
  assert.deepEqual(pickAgentServerFeatures(config()), {}, "an older Server's config: enabledApps stays absent");
  // Focus: a server feature like the others, present only when on.
  assert.ok(AGENT_SERVER_FEATURE_KEYS.includes("agentFocus"));
  assert.deepEqual(pickAgentServerFeatures(config({ agentFocus: true })), { agentFocus: true });
  assert.deepEqual(pickAgentServerFeatures(config({ agentFocus: false })), {});
});

test("normalize: false and absent read the same; enabledApps sorted, de-duplicated, absent as none", () => {
  assert.deepEqual(normalizeAgentServerFeatures({ passiveAx: false, vaultApp: true, enabledApps: ["b", "a", "b"] }), { vaultApp: true, enabledApps: ["a", "b"] });
  assert.deepEqual(normalizeAgentServerFeatures({}), { enabledApps: [] });
});

test("equal: order and duplicates in enabledApps, and false against absent, are never a change", () => {
  assert.equal(agentServerFeaturesEqual({ enabledApps: ["a", "b"] }, { enabledApps: ["b", "a", "a"] }), true);
  assert.equal(agentServerFeaturesEqual({ passiveAx: false }, {}), true);
  assert.equal(agentServerFeaturesEqual({}, { enabledApps: [] }), true);
  assert.equal(agentServerFeaturesEqual({ enabledApps: ["a"] }, { enabledApps: ["a", "b"] }), false);
  assert.equal(agentServerFeaturesEqual({ enabledApps: ["a"] }, { enabledApps: ["b"] }), false);
  for (const key of AGENT_SERVER_FEATURE_KEYS) {
    if (key === "enabledApps" || key === "inboxItemsLaunchAt" || key === "workerRuntimes") continue;
    assert.equal(agentServerFeaturesEqual({ [key]: true }, {}), false, key);
  }
});

test("with: every server feature replaced from the new values, every other field untouched", () => {
  const before = config({
    subagentDelegation: true,
    passiveAx: true,
    taskConversations: true,
    dmReplyPlacement: true,
    enabledApps: ["artifacts"],
    runtimeHost: "oar",
    agentCredentialKey: "sk_agent_x",
  });
  const after = withAgentServerFeatures(before, { passiveAx: true, reminderApp: true, vaultApp: false });
  assert.deepEqual(after, {
    ...config({ runtimeHost: "oar", agentCredentialKey: "sk_agent_x" }),
    passiveAx: true,
    reminderApp: true,
    enabledApps: [],
  });
  assert.equal("subagentDelegation" in after, false, "a flag turned off is removed, as agent:start leaves it out");
  assert.equal("dmReplyPlacement" in after, false);
  assert.equal("vaultApp" in after, false);
  assert.deepEqual(before.enabledApps, ["artifacts"], "the input is not modified");
  assert.equal(agentServerFeaturesEqual(pickAgentServerFeatures(after), { passiveAx: true, reminderApp: true }), true);
});

// RFC 081: `inboxItemsLaunchAt` rides beside `inboxItems` (only then), so the
// daemon can tell reminders fired after the launch from older ones.
const LAUNCH_AT = "2026-01-01T00:00:00.000Z";

test("inboxItemsLaunchAt: picked, normalized and applied beside inboxItems, and only beside it", () => {
  assert.deepEqual(pickAgentServerFeatures(config({ inboxItems: true, inboxItemsLaunchAt: LAUNCH_AT })), { inboxItems: true, inboxItemsLaunchAt: LAUNCH_AT });
  assert.deepEqual(pickAgentServerFeatures(config({ inboxItemsLaunchAt: LAUNCH_AT })), {}, "without inboxItems it is dropped");
  assert.deepEqual(pickAgentServerFeatures(config({ inboxItems: true })), { inboxItems: true }, "an older Server: the boolean alone, unchanged");
  assert.deepEqual(normalizeAgentServerFeatures({ inboxItems: true, inboxItemsLaunchAt: LAUNCH_AT }), { inboxItems: true, inboxItemsLaunchAt: LAUNCH_AT, enabledApps: [] });
  assert.deepEqual(normalizeAgentServerFeatures({ inboxItems: false, inboxItemsLaunchAt: LAUNCH_AT }), { enabledApps: [] });

  const on = withAgentServerFeatures(config(), { inboxItems: true, inboxItemsLaunchAt: LAUNCH_AT });
  assert.equal(on.inboxItems, true);
  assert.equal(on.inboxItemsLaunchAt, LAUNCH_AT);
  const off = withAgentServerFeatures(on, {});
  assert.equal("inboxItems" in off, false);
  assert.equal("inboxItemsLaunchAt" in off, false, "turned off, the launch time goes with the flag");
});

test("inboxItemsLaunchAt: a different launch time is a change; one without inboxItems is not", () => {
  assert.equal(agentServerFeaturesEqual({ inboxItems: true, inboxItemsLaunchAt: LAUNCH_AT }, { inboxItems: true }), false);
  assert.equal(agentServerFeaturesEqual({ inboxItems: true, inboxItemsLaunchAt: LAUNCH_AT }, { inboxItems: true, inboxItemsLaunchAt: "2026-02-01T00:00:00.000Z" }), false);
  assert.equal(agentServerFeaturesEqual({ inboxItems: true, inboxItemsLaunchAt: LAUNCH_AT }, { inboxItems: true, inboxItemsLaunchAt: LAUNCH_AT }), true);
  assert.equal(agentServerFeaturesEqual({ inboxItemsLaunchAt: LAUNCH_AT }, {}), true);
});

// Worker v1 step 2: `workerRuntimes`, per (Server, Computer). A bad value is
// an older Server's (absent): a Worker runs only on its parent's runtime.
const WR = { serverAllows: ["codex", "claude"], ownerTurnedOn: ["pi", "codex", "codex"], owner: { name: "alice" } };

test("workerRuntimes: read sorted and de-duplicated; any other shape is absent", () => {
  assert.deepEqual(readWorkerRuntimesFeature(WR), { serverAllows: ["claude", "codex"], ownerTurnedOn: ["codex", "pi"], owner: { name: "alice" } });
  assert.deepEqual(readWorkerRuntimesFeature({ serverAllows: [], ownerTurnedOn: [], owner: null }), { serverAllows: [], ownerTurnedOn: [], owner: null }, "a Public Computer");
  assert.deepEqual(readWorkerRuntimesFeature({ serverAllows: [], ownerTurnedOn: [], owner: { name: "李雷" } }), { serverAllows: [], ownerTurnedOn: [], owner: { name: "李雷" } });
  // A bad or missing owner never costs the runtimes: it reads as Public.
  for (const owner of [undefined, "alice", { name: "a b" }, { name: "a.b" }, { name: "x".repeat(65) }, { name: 1 }]) {
    assert.deepEqual(readWorkerRuntimesFeature({ serverAllows: ["codex"], ownerTurnedOn: ["codex"], owner }), { serverAllows: ["codex"], ownerTurnedOn: ["codex"], owner: null }, JSON.stringify(owner));
  }
  for (const bad of [undefined, null, "codex", ["codex"], {}, { serverAllows: ["codex"] }, { serverAllows: "codex", ownerTurnedOn: [], owner: null }, { serverAllows: ["Codex"], ownerTurnedOn: [], owner: null }, { serverAllows: [1], ownerTurnedOn: [], owner: null }, { serverAllows: ["kimi sdk"], ownerTurnedOn: [], owner: null }, { serverAllows: Array.from({ length: 65 }, (_, i) => `r${i}`), ownerTurnedOn: [], owner: null }]) {
    assert.equal(readWorkerRuntimesFeature(bad), undefined, JSON.stringify(bad));
  }
});

test("workerRuntimes: picked, normalized, compared and applied as a value; a bad one is dropped", () => {
  assert.deepEqual(pickAgentServerFeatures(config({ workerV1: true, workerRuntimes: WR })), { workerV1: true, workerRuntimes: { serverAllows: ["claude", "codex"], ownerTurnedOn: ["codex", "pi"], owner: { name: "alice" } } });
  assert.deepEqual(pickAgentServerFeatures(config({ workerRuntimes: { serverAllows: ["x"] } as never })), {});
  assert.deepEqual(normalizeAgentServerFeatures({ workerRuntimes: WR }), { workerRuntimes: { serverAllows: ["claude", "codex"], ownerTurnedOn: ["codex", "pi"], owner: { name: "alice" } }, enabledApps: [] });
  assert.equal(agentServerFeaturesEqual({ workerRuntimes: WR }, { workerRuntimes: { serverAllows: ["claude", "codex"], ownerTurnedOn: ["pi", "codex"], owner: { name: "alice" } } }), true, "order and duplicates are no change");
  assert.equal(agentServerFeaturesEqual({ workerRuntimes: WR }, { workerRuntimes: { ...WR, owner: null } }), false, "made Public");
  assert.equal(agentServerFeaturesEqual({ workerRuntimes: WR }, { workerRuntimes: { ...WR, ownerTurnedOn: ["codex"] } }), false, "the owner turned pi off");
  assert.equal(agentServerFeaturesEqual({ workerRuntimes: WR }, { workerRuntimes: { ...WR, serverAllows: ["codex"] } }), false, "the Server withdrew claude");
  assert.equal(agentServerFeaturesEqual({ workerRuntimes: WR }, {}), false);
  assert.equal(agentServerFeaturesEqual({}, {}), true);
  const on = withAgentServerFeatures(config(), { workerRuntimes: WR });
  assert.deepEqual(on.workerRuntimes, { serverAllows: ["claude", "codex"], ownerTurnedOn: ["codex", "pi"], owner: { name: "alice" } });
  assert.equal("workerRuntimes" in withAgentServerFeatures(on, {}), false, "absent from the new values: removed");
});

test("workerRuntimes: the verdict for one runtime, whose decision it is", () => {
  const feature = readWorkerRuntimesFeature(WR);
  assert.equal(workerRuntimeVerdict(feature, "claude", "claude"), "yours");
  assert.equal(workerRuntimeVerdict(undefined, "claude", "claude"), "yours", "its own runtime whatever the Server says");
  assert.equal(workerRuntimeVerdict(feature, "claude", "codex"), "allowed");
  assert.equal(workerRuntimeVerdict(feature, "codex", "claude"), "not_turned_on");
  assert.equal(workerRuntimeVerdict(feature, "claude", "pi"), "not_allowed", "turned on, but not run here by the Server");
  assert.equal(workerRuntimeVerdict(undefined, "claude", "codex"), "not_allowed", "an older Server");
});
