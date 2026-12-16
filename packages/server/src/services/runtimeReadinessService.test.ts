import assert from "node:assert/strict";
import {
  LEGACY_DAEMON_MODEL_CATALOG_MAX_ENTRIES,
  RUNTIME_MODELS,
  type ReadinessFact,
} from "@botiverse/raft-shared";
import {
  agentReadinessForViewer,
  COMPUTER_RESTART_GRACE_MS,
  composeAgentReadiness,
  computerAttentionForViewer,
  computerReadinessForViewer,
  newlyBlockedFacts,
  pruneReadinessNotified,
  READINESS_NOTIFIED_MAX_KEYS,
  READINESS_RENOTIFY_AFTER_MS,
  readinessFactsToNotify,
  readinessNoticePlan,
  readinessViewerForRole,
  serverFactsForComputer,
  type ComputerReadinessInputs,
  type ComputerServerFactInput,
  type ReadinessOwnedAgent,
} from "./runtimeReadinessService";

const NOW = 10_000_000;
const verify = (key: string): ReadinessFact => ({ resource: { kind: "login", key }, code: "verification_required", behaviour: "blocked", since: 5_000 });
const online: ComputerServerFactInput = { online: true, lastSeenAtMs: 9_900_000, outage: null, upgrade: null, managed: true, versionHeld: false, managedByDesktop: false, confirmedRuntimes: ["claude", "codex"] };

const onMachineLogin = { id: "a1", name: "ada", runtime: "claude", model: "sonnet", creatorType: "user", creatorId: "agent-owner", ownerUserId: "agent-owner" };
const alsoOnMachineLogin = { id: "a3", name: "bo", runtime: "claude", model: "opus", creatorType: "user", creatorId: "someone", ownerUserId: "someone" };
const ownHome = { id: "a2", name: "cy", runtime: "claude", model: "sonnet", envVars: { HOME: "/srv/a2" }, creatorType: "user", creatorId: "agent-owner", ownerUserId: "agent-owner" };
const onCodex = { id: "a4", name: "di", runtime: "codex", model: "gpt", creatorType: "user", creatorId: "agent-owner", ownerUserId: "agent-owner" };

function computer(server: Partial<ComputerServerFactInput> = {}, daemonFacts: ReadinessFact[] = []): ComputerReadinessInputs {
  return { server: { ...online, ...server }, ownerUserIds: ["computer-owner", "connector"], ownerName: "Olive", daemonFacts };
}

test("a disconnect reads the outage machinery: inside the dwell reconnecting (advisory), told offline (blocked), planned restarting (waiting)", () => {
  const offline = { ...online, online: false, versionHeld: true };
  assert.deepEqual(serverFactsForComputer({ ...offline, outage: { state: "pending", sinceMs: 9_500_000 } }, ["kimi"], NOW), [
    { resource: { kind: "computer" }, code: "computer_reconnecting", behaviour: "advisory", since: 9_500_000 },
  ]);
  assert.deepEqual(serverFactsForComputer({ ...offline, outage: { state: "notified", sinceMs: 9_500_000 } }, ["kimi"], NOW), [
    { resource: { kind: "computer" }, code: "computer_offline", behaviour: "blocked", since: 9_500_000 },
  ]);
  assert.deepEqual(serverFactsForComputer({ ...offline, outage: null }, ["kimi"], NOW), [
    { resource: { kind: "computer" }, code: "computer_restarting", behaviour: "waiting", since: 9_900_000 },
  ]);
  // A legacy daemon or a revoked Computer has no outage machinery: offline is offline.
  assert.deepEqual(serverFactsForComputer({ ...offline, managed: false }, ["kimi"], NOW), [
    { resource: { kind: "computer" }, code: "computer_offline", behaviour: "blocked", since: 9_900_000 },
  ]);
  // Reconnecting is advisory: a login hold behind it is still the answer; offline is not.
  const reconnecting = serverFactsForComputer({ ...offline, outage: { state: "pending", sinceMs: 9_500_000 } }, ["claude"], NOW);
  assert.equal(composeAgentReadiness(onMachineLogin, [...reconnecting, verify("shared:claude")], NOW).primary?.code, "verification_required");
  assert.equal(composeAgentReadiness(onMachineLogin, reconnecting, NOW).state, "advisory");
});

test("a planned restart is restarting for 5 min after the last heartbeat, then offline since that heartbeat", () => {
  const stopped = { ...online, online: false, outage: null };
  const lastSeenAtMs = NOW - COMPUTER_RESTART_GRACE_MS + 1;
  assert.deepEqual(serverFactsForComputer({ ...stopped, lastSeenAtMs }, [], NOW), [
    { resource: { kind: "computer" }, code: "computer_restarting", behaviour: "waiting", since: lastSeenAtMs },
  ]);
  assert.deepEqual(serverFactsForComputer({ ...stopped, lastSeenAtMs: NOW - COMPUTER_RESTART_GRACE_MS }, [], NOW), [
    { resource: { kind: "computer" }, code: "computer_offline", behaviour: "blocked", since: NOW - COMPUTER_RESTART_GRACE_MS },
  ]);
  // Told offline (a notified outage) wins over a planned stop, with the outage's time.
  assert.deepEqual(serverFactsForComputer({ ...stopped, lastSeenAtMs, outage: { state: "notified", sinceMs: 7 }, upgrade: { requestedAtMs: 1, deadlineAtMs: NOW + 1 } }, [], NOW), [
    { resource: { kind: "computer" }, code: "computer_offline", behaviour: "blocked", since: 7 },
  ]);
});

test("offline while the upgrade the server sent it runs: updating until the request's deadline, then offline", () => {
  const upgrading = { ...online, online: false, lastSeenAtMs: NOW - 20 * 60_000, upgrade: { requestedAtMs: NOW - 21 * 60_000, deadlineAtMs: NOW + 60_000 } };
  assert.deepEqual(serverFactsForComputer(upgrading, [], NOW), [
    { resource: { kind: "computer" }, code: "computer_updating", behaviour: "waiting", since: NOW - 21 * 60_000, until: NOW + 60_000 },
  ]);
  // Inside the dwell too: updating, not reconnecting.
  assert.equal(serverFactsForComputer({ ...upgrading, outage: { state: "pending", sinceMs: NOW - 1_000 } }, [], NOW)[0]!.code, "computer_updating");
  // Past the deadline: offline since its last heartbeat.
  assert.deepEqual(serverFactsForComputer({ ...upgrading, upgrade: { ...upgrading.upgrade, deadlineAtMs: NOW } }, [], NOW), [
    { resource: { kind: "computer" }, code: "computer_offline", behaviour: "blocked", since: NOW - 20 * 60_000 },
  ]);
  // Online, an open request says nothing.
  assert.deepEqual(serverFactsForComputer({ ...upgrading, online: true }, [], NOW), []);
});

test("server facts: version floor; a runtime missing only once detection confirmed the list", () => {
  assert.deepEqual(serverFactsForComputer({ ...online, versionHeld: true, managedByDesktop: true }, ["claude"], NOW), [
    { resource: { kind: "computer" }, code: "computer_too_old", behaviour: "blocked", since: NOW, params: { managedByDesktop: true } },
  ]);
  assert.deepEqual(serverFactsForComputer(online, ["claude", "kimi", "kimi"], NOW), [
    { resource: { kind: "runtime", runtime: "kimi" }, code: "runtime_missing", behaviour: "blocked", since: NOW },
  ]);
  // A Computer whose detection never reported: unknown, never missing.
  assert.deepEqual(serverFactsForComputer({ ...online, confirmedRuntimes: null }, ["kimi"], NOW), []);
});

test("a machine-login fact holds every agent on that login and no other; the chain's first broken link wins", () => {
  const facts = [verify("shared:claude")];
  assert.equal(composeAgentReadiness(onMachineLogin, facts, NOW).primary?.code, "verification_required");
  assert.equal(composeAgentReadiness(alsoOnMachineLogin, facts, NOW).scope, "computer");
  assert.equal(composeAgentReadiness(ownHome, facts, NOW).state, "ready");
  assert.equal(composeAgentReadiness(onCodex, facts, NOW).state, "ready");
  assert.equal(composeAgentReadiness(ownHome, [verify("agent:a2")], NOW).scope, "agent");

  const offlineFirst = [...facts, ...serverFactsForComputer({ ...online, online: false, outage: { state: "notified", sinceMs: 1 } }, ["claude"], NOW)];
  const readiness = composeAgentReadiness(onMachineLogin, offlineFirst, NOW);
  assert.equal(readiness.primary?.code, "computer_offline");
  assert.deepEqual(readiness.also.map((fact) => fact.code), ["verification_required"]);
});

test("per-viewer trimming: the Computer's owner or connector, the agent's owner and admins see the reason; a member sees the state alone", () => {
  const inputs = computer({}, [verify("shared:claude")]);
  const full = agentReadinessForViewer(onMachineLogin, inputs, { userId: "member", isServerAdmin: true }, NOW);
  assert.equal(full.primary?.code, "verification_required");
  assert.equal(full.actor, "computer_owner");
  for (const userId of ["computer-owner", "connector", "agent-owner"]) {
    assert.equal(agentReadinessForViewer(onMachineLogin, inputs, { userId, isServerAdmin: false }, NOW).primary?.code, "verification_required", userId);
  }
  // A member keeps who can fix it: the Computer's owner, by display name.
  assert.deepEqual(agentReadinessForViewer(onMachineLogin, inputs, { userId: "member", isServerAdmin: false }, NOW), {
    state: "blocked", primary: null, scope: null, actor: "computer_owner", actorName: "Olive", action: "fix", also: [],
  });
  // Agent owner is not the Computer owner: the broken resource's owner is named.
  assert.deepEqual(agentReadinessForViewer(ownHome, computer({}, [verify("agent:a2")]), { userId: "member", isServerAdmin: false }, NOW, "Agnes"), {
    state: "blocked", primary: null, scope: null, actor: "agent_owner", actorName: "Agnes", action: "fix", also: [],
  });
  // A personal assistant's person is its owner.
  assert.equal(agentReadinessForViewer({ ...onMachineLogin, assistantOwnerUserId: "person" }, inputs, { userId: "person", isServerAdmin: false }, NOW).primary?.code, "verification_required");

  const runtimeRow = computerReadinessForViewer(["claude", "codex"], inputs, { userId: "computer-owner", isServerAdmin: false }, NOW);
  assert.equal(runtimeRow.state, "ready", "the Computer itself is fine");
  assert.equal(runtimeRow.runtimes.claude?.primary?.code, "verification_required");
  assert.equal(runtimeRow.runtimes.codex?.state, "ready");
  const memberRow = computerReadinessForViewer(["claude"], inputs, { userId: "member", isServerAdmin: false }, NOW);
  assert.deepEqual(memberRow.runtimes.claude, { state: "blocked", primary: null, scope: null, actor: "computer_owner", actorName: "Olive", action: "fix", also: [] });
  // Tenny (#14587): nothing a member receives names the account problem.
  const memberPayload = JSON.stringify([memberRow, agentReadinessForViewer(onMachineLogin, inputs, { userId: "member", isServerAdmin: false }, NOW)]);
  for (const leak of ["verify_account", "sign_in", "verification_required"]) assert.ok(!memberPayload.includes(leak), leak);
});

test("notice: one per newly blocked fact, listing every agent on that login; machine login to the Computer's owner, own login to the agent's owner", () => {
  const agents = [onMachineLogin, alsoOnMachineLogin, ownHome, onCodex];
  assert.deepEqual(readinessNoticePlan(verify("shared:claude"), agents, "computer-owner"), {
    recipientUserId: "computer-owner",
    agents: [{ id: "a1", name: "ada" }, { id: "a3", name: "bo" }],
  });
  assert.deepEqual(readinessNoticePlan(verify("agent:a2"), agents, "computer-owner"), {
    recipientUserId: "agent-owner",
    agents: [{ id: "a2", name: "cy" }],
  });
  assert.equal(readinessNoticePlan(verify("shared:kimi"), agents, "computer-owner"), null, "no agent on it: nobody to tell");

  // Appear → told once → not again while it stays → again after it was gone.
  const first = newlyBlockedFacts([], [verify("shared:claude")]);
  assert.equal(first.length, 1);
  assert.deepEqual(newlyBlockedFacts([verify("shared:claude")], [{ ...verify("shared:claude"), since: 9 }]), []);
  assert.deepEqual(newlyBlockedFacts([verify("shared:claude")], []), []);
  assert.equal(newlyBlockedFacts([], [verify("shared:claude")]).length, 1);
  assert.deepEqual(newlyBlockedFacts([], [{ ...verify("shared:claude"), behaviour: "waiting" }]), []);
});

test("a hold that comes back after a Retry is not told again within 24 h; a day later it is", () => {
  const key = "shared:claude|verification_required";
  // Retry ended the hold (the fact went away), the next call brought it back.
  assert.deepEqual(readinessFactsToNotify([], [verify("shared:claude")], { [key]: NOW - 60_000 }, NOW), []);
  assert.deepEqual(readinessFactsToNotify([], [verify("shared:claude")], { [key]: NOW - READINESS_RENOTIFY_AFTER_MS }, NOW), [verify("shared:claude")]);
  // Another login or another code is its own notice.
  assert.deepEqual(readinessFactsToNotify([], [verify("agent:a2")], { [key]: NOW - 60_000 }, NOW), [verify("agent:a2")]);
  assert.deepEqual(readinessFactsToNotify([], [verify("shared:claude")], {}, NOW), [verify("shared:claude")]);
  // Still there in the next report: not news, whatever the window says.
  assert.deepEqual(readinessFactsToNotify([verify("shared:claude")], [verify("shared:claude")], {}, NOW), []);
});

test("needs attention: the agents' blocks and the update, named; a member keeps the count and who can fix each", () => {
  const inputs = computer({}, [verify("shared:claude"), verify("agent:a2"), verify("shared:kimi")]);
  const agents = [onMachineLogin, alsoOnMachineLogin, ownHome, onCodex];
  const owners = new Map([["agent-owner", "Agnes"]]);
  const owner = computerAttentionForViewer(inputs, agents, "available", { userId: "computer-owner", isServerAdmin: false }, NOW, owners);
  assert.equal(owner.count, 3, "machine login, a2's own login, the update; kimi's login holds nobody");
  assert.deepEqual(owner.items.map((item) => [item.code, item.actorName, item.agentIds]), [
    ["verification_required", "Olive", ["a1", "a3"]],
    ["verification_required", "Agnes", ["a2"]],
    ["computer_update_available", "Olive", []],
  ]);
  const member = computerAttentionForViewer(inputs, agents, "available", { userId: "member", isServerAdmin: false }, NOW, owners);
  assert.deepEqual(member, {
    count: 3,
    items: [
      { actor: "computer_owner", actorName: "Olive", action: "fix", agentCount: 2 },
      { actor: "agent_owner", actorName: "Agnes", action: "fix", agentCount: 1 },
      { actor: "computer_owner", actorName: "Olive", action: "update_computer", agentCount: 0 },
    ],
    waitingAgents: 0,
  });
  // Restarting is a wait, not attention; 5 min later it is offline, and counts.
  const stopped = computer({ online: false, lastSeenAtMs: NOW - 60_000 });
  assert.deepEqual(computerAttentionForViewer(stopped, agents, null, { userId: "member", isServerAdmin: false }, NOW), { count: 0, items: [], waitingAgents: 4, waitingByRuntime: [{ agentCount: 4 }] });
  assert.equal(computerAttentionForViewer(computer({ online: false, lastSeenAtMs: NOW - COMPUTER_RESTART_GRACE_MS }), agents, null, { userId: "member", isServerAdmin: false }, NOW).count, 1);

  // Per-runtime waiting breakdown (#triage:#750): manager, member, and guest each get per-runtime counts & recovery times without leaking reasons or names.
  const waitingInputs = computer({}, [
    { resource: { kind: "login", key: "shared:claude" }, code: "rate_limited", behaviour: "waiting", since: NOW - 1_000, until: NOW + 10_000 },
    { resource: { kind: "login", key: "shared:codex" }, code: "quota_exhausted", behaviour: "waiting", since: NOW - 1_000, until: NOW + 60_000 },
  ]);
  const expectedWaiting = [
    { runtime: "claude", agentCount: 2, waitingUntil: NOW + 10_000 },
    { runtime: "codex", agentCount: 1, waitingUntil: NOW + 60_000 },
  ];
  for (const viewer of [
    { userId: "computer-owner", isServerAdmin: false },
    { userId: "member", isServerAdmin: false },
    { userId: "guest", isServerAdmin: false, isGuest: true },
  ]) {
    const attn = computerAttentionForViewer(waitingInputs, agents, null, viewer, NOW, owners);
    assert.equal(attn.waitingAgents, 3);
    assert.equal(attn.waitingUntil, NOW + 10_000);
    assert.deepEqual(attn.waitingByRuntime, expectedWaiting);
    if (viewer.userId !== "computer-owner") {
      const serialized = JSON.stringify(attn);
      for (const leak of ["rate_limited", "quota_exhausted", "shared:claude", "shared:codex", "Olive", "Agnes"]) {
        assert.ok(!serialized.includes(leak), `non-manager waiting payload must not leak ${leak}`);
      }
    }
  }
});

test("a guest gets who fixes it and how, never their name; a member still gets the name", () => {
  assert.deepEqual(readinessViewerForRole("g", "guest"), { userId: "g", isServerAdmin: false, isGuest: true });
  assert.deepEqual(readinessViewerForRole("m", "member"), { userId: "m", isServerAdmin: false, isGuest: false });
  assert.deepEqual(readinessViewerForRole("a", "admin"), { userId: "a", isServerAdmin: true, isGuest: false });
  const inputs = computer({}, [verify("shared:claude"), verify("agent:a2")]);
  const agents = [onMachineLogin, alsoOnMachineLogin, ownHome, onCodex];
  const owners = new Map([["agent-owner", "Agnes"]]);
  const guest = readinessViewerForRole("guest", "guest");
  const member = readinessViewerForRole("member", "member");

  assert.deepEqual(agentReadinessForViewer(onMachineLogin, inputs, guest, NOW), {
    state: "blocked", primary: null, scope: null, actor: "computer_owner", action: "fix", also: [],
  });
  assert.deepEqual(agentReadinessForViewer(ownHome, inputs, guest, NOW, "Agnes"), {
    state: "blocked", primary: null, scope: null, actor: "agent_owner", action: "fix", also: [],
  });
  const guestRow = computerReadinessForViewer(["claude"], inputs, guest, NOW);
  assert.deepEqual(guestRow.runtimes.claude, { state: "blocked", primary: null, scope: null, actor: "computer_owner", action: "fix", also: [] });
  const guestAttention = computerAttentionForViewer(inputs, agents, "available", guest, NOW, owners);
  assert.deepEqual(guestAttention.items, [
    { actor: "computer_owner", action: "fix", agentCount: 2 },
    { actor: "agent_owner", action: "fix", agentCount: 1 },
    { actor: "computer_owner", action: "update_computer", agentCount: 0 },
  ]);
  const guestPayload = JSON.stringify([guestRow, guestAttention, agentReadinessForViewer(ownHome, inputs, guest, NOW, "Agnes")]);
  for (const leak of ["actorName", "Olive", "Agnes"]) assert.ok(!guestPayload.includes(leak), leak);

  assert.equal(agentReadinessForViewer(onMachineLogin, inputs, member, NOW).actorName, "Olive");
  assert.equal(computerReadinessForViewer(["claude"], inputs, member, NOW).runtimes.claude?.actorName, "Olive");
  assert.deepEqual(computerAttentionForViewer(inputs, agents, "available", member, NOW, owners).items.map((item) => item.actorName), ["Olive", "Agnes", "Olive"]);
});

test("only codes the notice has words for are told: 1,000 made-up codes tell nobody", () => {
  const madeUp = Array.from({ length: 1_000 }, (_, index): ReadinessFact => ({ resource: { kind: "login", key: "shared:claude" }, code: `made_up_${index}`, behaviour: "blocked", since: 1 }));
  assert.deepEqual(readinessFactsToNotify([], madeUp, {}, NOW), []);
  // A known code that is not a login problem the notice explains is not told either.
  assert.deepEqual(readinessFactsToNotify([], [{ resource: { kind: "login", key: "shared:claude" }, code: "runtime_missing", behaviour: "blocked", since: 1 }], {}, NOW), []);
  assert.deepEqual(readinessFactsToNotify([], [verify("shared:claude")], {}, NOW), [verify("shared:claude")]);
});

test("an agent key tells its owner only when that agent is bound to this Computer", () => {
  const here = [onMachineLogin, ownHome];
  assert.equal(readinessNoticePlan(verify("agent:somewhere-else"), here, "computer-owner"), null);
  assert.equal(readinessNoticePlan(verify("agent:a1"), here, "computer-owner"), null, "a1 uses the machine login, not its own");
  assert.equal(readinessNoticePlan(verify("agent:a2"), here, "computer-owner")?.recipientUserId, "agent-owner");
  assert.equal(readinessNoticePlan(verify("shared:made-up"), here, "computer-owner"), null);
});

test("the remembered notices stay bounded: older than the window out, then the newest kept", () => {
  assert.deepEqual(pruneReadinessNotified({ old: NOW - READINESS_RENOTIFY_AFTER_MS, recent: NOW - 1 }, NOW), { recent: NOW - 1 });
  const many = Object.fromEntries(Array.from({ length: READINESS_NOTIFIED_MAX_KEYS + 50 }, (_, index) => [`k${index}`, NOW - index]));
  const kept = pruneReadinessNotified(many, NOW);
  assert.equal(Object.keys(kept).length, READINESS_NOTIFIED_MAX_KEYS);
  assert.ok("k0" in kept && !(`k${READINESS_NOTIFIED_MAX_KEYS}` in kept));
});

test("#proj-runtime:#121: model_unavailable flags closed-catalog retired models with stale-catalog, empty-catalog, and live-session guards", () => {
  const agySetAt = new Date(NOW - 60_000);
  const freshCatalogAt = new Date(NOW - 10_000).toISOString();
  const staleCatalogAt = new Date(NOW - 120_000).toISOString();
  const offered = [
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
  ];
  const muse: ReadinessOwnedAgent = {
    id: "muse", runtime: "antigravity", model: "gemini-4-neon",
    runtimeConfig: null, reasoningEffort: null, envVars: null,
    creatorType: "user", creatorId: "agent-owner", modelSetAt: agySetAt,
  };
  const flex: ReadinessOwnedAgent = {
    id: "flex", runtime: "antigravity", model: "gemini-4-hydrogen-xhigh",
    runtimeConfig: null, reasoningEffort: null, envVars: null,
    creatorType: "user", creatorId: "agent-owner", modelSetAt: agySetAt,
  };
  const claudeCustom: ReadinessOwnedAgent = {
    id: "claude-custom", runtime: "claude", model: "my-custom-bedrock-id",
    runtimeConfig: null, reasoningEffort: null, envVars: null,
    creatorType: "user", creatorId: "agent-owner", modelSetAt: agySetAt,
  };
  const freshComputer = computer({
    confirmedRuntimes: ["antigravity", "claude"],
    modelCatalog: { runtimes: { antigravity: { models: offered, updatedAt: freshCatalogAt }, claude: { models: [{ id: "sonnet", label: "Sonnet" }], updatedAt: freshCatalogAt } } },
  });
  const owner = { userId: "agent-owner", isServerAdmin: false };
  const member = { userId: "member", isServerAdmin: false };

  // Cold retired Antigravity model -> blocked with model_unavailable for owner, trimmed to fix for member.
  const cold = agentReadinessForViewer(muse, freshComputer, owner, NOW, "Agnes", { hasLiveSession: false });
  assert.equal(cold.state, "blocked");
  assert.equal(cold.primary?.code, "model_unavailable");
  assert.deepEqual(cold.primary?.params, { model: "gemini-4-neon" });
  assert.equal(cold.actor, "agent_owner");
  assert.equal(cold.actorName, "Agnes");
  const coldMember = agentReadinessForViewer(muse, freshComputer, member, NOW, "Agnes", { hasLiveSession: false });
  assert.deepEqual(coldMember, { state: "blocked", primary: null, scope: null, actor: "agent_owner", actorName: "Agnes", action: "fix", also: [] });

  // Live warm session -> advisory (never blocked), trimmed to READY for non-privileged member.
  const warm = agentReadinessForViewer(muse, freshComputer, owner, NOW, "Agnes", { hasLiveSession: true });
  assert.equal(warm.state, "advisory");
  assert.equal(warm.primary?.code, "model_unavailable");
  assert.equal(agentReadinessForViewer(muse, freshComputer, member, NOW, "Agnes", { hasLiveSession: true }).state, "ready");

  // Effort-suffixed model matching base catalog entry -> ready.
  assert.equal(agentReadinessForViewer(flex, freshComputer, owner, NOW).state, "ready");

  // Open-catalog runtime (Claude) -> never blocked by catalog absence.
  assert.equal(agentReadinessForViewer(claudeCustom, freshComputer, owner, NOW).state, "ready");

  // Condition 1: stale catalog (updatedAt <= agent.modelSetAt) or missing timestamp -> unknown (ready).
  const staleComputer = computer({ confirmedRuntimes: ["antigravity"], modelCatalog: { runtimes: { antigravity: { models: offered, updatedAt: staleCatalogAt } } } });
  assert.equal(agentReadinessForViewer(muse, staleComputer, owner, NOW).state, "ready");
  const noTimeComputer = computer({ confirmedRuntimes: ["antigravity"], modelCatalog: { runtimes: { antigravity: { models: offered, updatedAt: "" } } } });
  assert.equal(agentReadinessForViewer(muse, noTimeComputer, owner, NOW).state, "ready");
  assert.equal(agentReadinessForViewer({ ...muse, modelSetAt: null }, freshComputer, owner, NOW).state, "ready");

  // Empty or absent catalog -> unknown (ready).
  const emptyComputer = computer({ confirmedRuntimes: ["antigravity"], modelCatalog: { runtimes: { antigravity: { models: [], updatedAt: freshCatalogAt } } } });
  assert.equal(agentReadinessForViewer(muse, emptyComputer, owner, NOW).state, "ready");
  assert.equal(agentReadinessForViewer(muse, computer({ confirmedRuntimes: ["antigravity"] }), owner, NOW).state, "ready");

  // Default / auto / empty model -> ready.
  for (const model of ["", "default", "auto"]) {
    assert.equal(agentReadinessForViewer({ ...muse, model }, freshComputer, owner, NOW).state, "ready", model);
  }

  // Computer attention includes cold retired agent and skips live warm session.
  const owners = new Map([["agent-owner", "Agnes"]]);
  const attnCold = computerAttentionForViewer(freshComputer, [muse, flex], null, { userId: "computer-owner", isServerAdmin: false }, NOW, owners);
  assert.equal(attnCold.count, 1);
  assert.equal(attnCold.items[0]?.code, "model_unavailable");
  assert.equal(attnCold.items[0]?.action, "change_model");
  assert.deepEqual(attnCold.items[0]?.agentIds, ["muse"]);
  const attnWarm = computerAttentionForViewer(freshComputer, [muse, flex], null, { userId: "computer-owner", isServerAdmin: false }, NOW, owners, new Set(["muse"]));
  assert.equal(attnWarm.count, 0);
});

test("#proj-runtime:#150: computer_feature_too_old flags Antigravity <1.25.8 (advisory) and Built-in catalog mismatch (blocked/advisory), yielding to computer_too_old", () => {
  const agyExplicit: ReadinessOwnedAgent = {
    id: "agy-explicit", runtime: "antigravity", model: "claude-opus-4-6-thinking",
    runtimeConfig: null, reasoningEffort: null, envVars: null,
    creatorType: "user", creatorId: "agent-owner",
  };
  const agyDefault: ReadinessOwnedAgent = {
    id: "agy-default", runtime: "antigravity", model: "default",
    runtimeConfig: null, reasoningEffort: null, envVars: null,
    creatorType: "user", creatorId: "agent-owner",
  };
  const builtinPresetMissing: ReadinessOwnedAgent = {
    id: "bi-m4", runtime: "builtin", model: "minimax/MiniMax-M4",
    runtimeConfig: {
      version: 1,
      runtime: "builtin",
      provider: { kind: "preset", providerId: "minimax", apiKey: "secret" },
      model: { kind: "preset", id: "minimax/MiniMax-M4" },
      mode: { kind: "default" },
      hostUserState: "forbidden",
    },
    reasoningEffort: null, envVars: null,
    creatorType: "user", creatorId: "agent-owner",
  };
  const builtinCustomLimitsMissing: ReadinessOwnedAgent = {
    id: "bi-m4-limits", runtime: "builtin", model: "MiniMax-M4",
    runtimeConfig: {
      version: 1,
      runtime: "builtin",
      provider: { kind: "preset", providerId: "minimax", apiKey: "secret" },
      model: { kind: "custom", name: "MiniMax-M4", contextWindow: 128000 },
      mode: { kind: "default" },
      hostUserState: "forbidden",
    },
    reasoningEffort: null, envVars: null,
    creatorType: "user", creatorId: "agent-owner",
  };
  const builtinUnknownLegacy: ReadinessOwnedAgent = {
    id: "bi-retired", runtime: "builtin", model: "minimax/MiniMax-DoesNotExist",
    runtimeConfig: {
      version: 1,
      runtime: "builtin",
      provider: { kind: "preset", providerId: "minimax", apiKey: "secret" },
      model: { kind: "preset", id: "minimax/MiniMax-DoesNotExist" },
      mode: { kind: "default" },
      hostUserState: "forbidden",
    },
    reasoningEffort: null, envVars: null,
    creatorType: "user", creatorId: "agent-owner",
  };
  const freshCatalogAt = new Date(NOW - 5_000).toISOString();
  const oldComputer = computer({
    confirmedRuntimes: ["antigravity", "builtin"],
    computerVersion: "1.25.7",
    managedByDesktop: true,
    modelCatalog: {
      runtimes: {
        builtin: {
          models: [{ id: "minimax/MiniMax-M2.5", label: "MiniMax M2.5" }],
          updatedAt: freshCatalogAt,
        },
      },
    },
  });
  const upgradedComputer = computer({
    confirmedRuntimes: ["antigravity", "builtin"],
    computerVersion: "1.25.8",
    modelCatalog: {
      runtimes: {
        builtin: {
          models: [
            { id: "minimax/MiniMax-M2.5", label: "MiniMax M2.5" },
            { id: "minimax/MiniMax-M4", label: "MiniMax M4" },
          ],
          updatedAt: freshCatalogAt,
        },
      },
    },
  });

  const agentOwner = { userId: "agent-owner", isServerAdmin: false };
  const member = { userId: "member", isServerAdmin: false };
  const guest = { userId: "guest", isServerAdmin: false, isGuest: true };

  // 1. Antigravity explicit model on < 1.25.8 -> advisory with computer_owner actorName (Olive) for agent owner, READY for member/guest.
  const agyAdv = agentReadinessForViewer(agyExplicit, oldComputer, agentOwner, NOW, "Agnes");
  assert.equal(agyAdv.state, "advisory");
  assert.equal(agyAdv.primary?.code, "computer_feature_too_old");
  assert.equal(agyAdv.actor, "computer_owner");
  assert.equal(agyAdv.actorName, "Olive");
  assert.deepEqual(agyAdv.primary?.params, {
    featureKind: "antigravity_model_selection",
    runtime: "antigravity",
    model: "claude-opus-4-6-thinking",
    minVersion: "1.25.8",
    currentVersion: "1.25.7",
    managedByDesktop: true,
  });
  assert.equal(agentReadinessForViewer(agyExplicit, oldComputer, member, NOW, "Agnes").state, "ready");
  assert.equal(agentReadinessForViewer(agyExplicit, oldComputer, guest, NOW, "Agnes").state, "ready");
  // Default model and >= 1.25.8 are ready.
  assert.equal(agentReadinessForViewer(agyDefault, oldComputer, agentOwner, NOW).state, "ready");
  assert.equal(agentReadinessForViewer(agyExplicit, upgradedComputer, agentOwner, NOW).state, "ready");

  // 2. Built-in server-listed model missing from older Computer's catalog -> blocked when cold, advisory when live.
  const biCold = agentReadinessForViewer(builtinPresetMissing, oldComputer, agentOwner, NOW, "Agnes", { hasLiveSession: false });
  assert.equal(biCold.state, "blocked");
  assert.equal(biCold.primary?.code, "computer_feature_too_old");
  assert.equal(biCold.actor, "computer_owner");
  assert.equal(biCold.actorName, "Olive");
  assert.deepEqual(biCold.primary?.params, {
    featureKind: "builtin_catalog_model",
    runtime: "builtin",
    model: "minimax/MiniMax-M4",
    minVersion: null,
    currentVersion: "1.25.7",
    managedByDesktop: true,
  });
  // Member sees trimmed update_computer + computer owner name; guest sees no owner name.
  assert.deepEqual(agentReadinessForViewer(builtinPresetMissing, oldComputer, member, NOW, "Agnes", { hasLiveSession: false }), {
    state: "blocked", primary: null, scope: null, actor: "computer_owner", actorName: "Olive", action: "update_computer", also: [],
  });
  assert.deepEqual(agentReadinessForViewer(builtinPresetMissing, oldComputer, guest, NOW, "Agnes", { hasLiveSession: false }), {
    state: "blocked", primary: null, scope: null, actor: "computer_owner", action: "update_computer", also: [],
  });
  // Live session stays advisory.
  const biWarm = agentReadinessForViewer(builtinPresetMissing, oldComputer, agentOwner, NOW, "Agnes", { hasLiveSession: true });
  assert.equal(biWarm.state, "advisory");
  assert.equal(biWarm.primary?.code, "computer_feature_too_old");
  // Custom-limits MiniMax-M4 matches agent.model ("MiniMax-M4") on the chain while reporting canonical catalogId in params.model.
  const biCustom = agentReadinessForViewer(builtinCustomLimitsMissing, oldComputer, agentOwner, NOW, "Agnes", { hasLiveSession: false });
  assert.equal(biCustom.state, "blocked");
  assert.equal(biCustom.primary?.code, "computer_feature_too_old");
  assert.equal(biCustom.primary?.params?.model, "minimax/MiniMax-M4");
  // Non-server-listed model is NOT blamed on Computer version; upgraded Computer clears it.
  assert.equal(agentReadinessForViewer(builtinUnknownLegacy, oldComputer, agentOwner, NOW).state, "ready");
  assert.equal(agentReadinessForViewer(builtinPresetMissing, upgradedComputer, agentOwner, NOW).state, "ready");

  // 3. Floor computer_too_old wins when both apply (Tenny (c) & Archer #5).
  const floorComputer = computer({
    confirmedRuntimes: ["antigravity", "builtin"],
    computerVersion: "1.0.50",
    versionHeld: true,
    modelCatalog: oldComputer.server.modelCatalog,
  });
  assert.equal(agentReadinessForViewer(agyExplicit, floorComputer, agentOwner, NOW).primary?.code, "computer_too_old");
  assert.equal(agentReadinessForViewer(builtinPresetMissing, floorComputer, agentOwner, NOW).primary?.code, "computer_too_old");

  // 4. Computer attention includes cold blocked Built-in mismatch (attributed to computer_owner), skips live session and advisory Antigravity.
  const attnCold = computerAttentionForViewer(oldComputer, [agyExplicit, builtinPresetMissing], null, { userId: "computer-owner", isServerAdmin: false }, NOW);
  assert.equal(attnCold.count, 1);
  assert.equal(attnCold.items[0]?.code, "computer_feature_too_old");
  assert.equal(attnCold.items[0]?.actor, "computer_owner");
  assert.equal(attnCold.items[0]?.action, "update_computer");
  assert.deepEqual(attnCold.items[0]?.agentIds, ["bi-m4"]);
  const attnWarm = computerAttentionForViewer(oldComputer, [agyExplicit, builtinPresetMissing], null, { userId: "computer-owner", isServerAdmin: false }, NOW, new Map(), new Set(["bi-m4"]));
  assert.equal(attnWarm.count, 0);
});

test("#proj-runtime:#164: legacy 300-entry truncated Built-in catalog does not false-block openrouter/openrouter/free", () => {
  const truncatedModels = (RUNTIME_MODELS.builtin ?? [])
    .slice(0, LEGACY_DAEMON_MODEL_CATALOG_MAX_ENTRIES)
    .map((m) => ({ id: m.id, label: m.label }));
  const legacyComputer = computer({
    confirmedRuntimes: ["builtin"],
    computerVersion: "1.65.0",
    modelCatalog: {
      runtimes: {
        builtin: {
          models: truncatedModels,
          updatedAt: new Date(NOW - 5_000).toISOString(),
        },
      },
    },
  });
  const openrouterFreeAgent = {
    id: "bi-or-free",
    name: "orfree",
    runtime: "builtin",
    model: "openrouter/openrouter/free",
    runtimeConfig: {
      version: 1,
      runtime: "builtin",
      provider: { kind: "preset", providerId: "openrouter", apiKey: "sk-or-test" },
      model: { kind: "preset", id: "openrouter/openrouter/free" },
      mode: { kind: "default" },
      hostUserState: "forbidden",
    },
    creatorType: "user",
    creatorId: "agent-owner",
    ownerUserId: "agent-owner",
  };
  const viewer = { userId: "agent-owner", isServerAdmin: false, isGuest: false };
  const readiness = agentReadinessForViewer(openrouterFreeAgent, legacyComputer, viewer, NOW, "Agnes", { hasLiveSession: false });
  assert.equal(readiness.state, "ready");
  assert.equal(readiness.primary, null);
});

test("#proj-runtime:#165: optimistic Built-in Computers evaluate readiness from static builtInPresetGap with real minVersion, and truncated dynamic catalogs never mark models unavailable", () => {
  const viewer = { userId: "agent-owner", isServerAdmin: false, isGuest: false };
  const openrouterFreeAgent = {
    id: "bi-or-free-opt",
    name: "orfree",
    runtime: "builtin",
    model: "openrouter/openrouter/free",
    runtimeConfig: {
      version: 1,
      runtime: "builtin",
      provider: { kind: "preset", providerId: "openrouter", apiKey: "sk-or-test" },
      model: { kind: "preset", id: "openrouter/openrouter/free" },
      mode: { kind: "default" },
      hostUserState: "forbidden",
    },
    creatorType: "user",
    creatorId: "agent-owner",
    ownerUserId: "agent-owner",
  };
  const minimaxM4Agent = {
    ...openrouterFreeAgent,
    id: "bi-m4-opt",
    model: "minimax/MiniMax-M4",
    runtimeConfig: {
      version: 1,
      runtime: "builtin",
      provider: { kind: "preset", providerId: "minimax", apiKey: "sk-mm-test" },
      model: { kind: "preset", id: "minimax/MiniMax-M4" },
      mode: { kind: "default" },
      hostUserState: "forbidden",
    },
  };

  // Capable Computer with NO builtin Redis slice: openrouter/openrouter/free is ready (even if a stale slice existed).
  const capable168 = computer({
    confirmedRuntimes: ["builtin"],
    computerVersion: "1.68.0",
    builtinOptimisticModelsCapable: true,
    modelCatalog: { runtimes: {} },
  });
  assert.equal(agentReadinessForViewer(openrouterFreeAgent, capable168, viewer, NOW, "Agnes", { hasLiveSession: false }).state, "ready");
  assert.equal(agentReadinessForViewer(minimaxM4Agent, capable168, viewer, NOW, "Agnes", { hasLiveSession: false }).state, "ready");

  // Capable Computer below MiniMax-M4's static minVersion gets a real minVersion ("1.60.0", never null).
  const capableOld = computer({
    confirmedRuntimes: ["builtin"],
    computerVersion: "1.59.0",
    builtinOptimisticModelsCapable: true,
    modelCatalog: { runtimes: {} },
  });
  const m4Readiness = agentReadinessForViewer(minimaxM4Agent, capableOld, viewer, NOW, "Agnes", { hasLiveSession: false });
  assert.equal(m4Readiness.state, "blocked");
  assert.equal(m4Readiness.primary?.code, "computer_feature_too_old");
  assert.equal(m4Readiness.primary?.params?.minVersion, "1.60.0");

  // Truncated dynamic catalog on a closed-catalog runtime (antigravity) is display-only: never emits model_unavailable.
  const truncatedDynamicComputer = computer({
    confirmedRuntimes: ["antigravity"],
    computerVersion: "1.68.0",
    modelCatalog: {
      runtimes: {
        antigravity: {
          models: [{ id: "gemini-3-pro", label: "Gemini 3 Pro" }],
          updatedAt: new Date(NOW - 1_000).toISOString(),
          truncated: true,
        },
      },
    },
  });
  const agyAgent = {
    id: "agy-trunc",
    name: "agy",
    runtime: "antigravity",
    model: "gemini-4-neon",
    modelSetAt: new Date(NOW - 60_000).toISOString(),
    creatorType: "user",
    creatorId: "agent-owner",
    ownerUserId: "agent-owner",
  };
  assert.equal(agentReadinessForViewer(agyAgent, truncatedDynamicComputer, viewer, NOW, "Agnes", { hasLiveSession: false }).state, "ready");
});
