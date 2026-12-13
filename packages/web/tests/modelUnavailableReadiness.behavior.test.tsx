// DOM behavior tests for #proj-runtime:#121 (`model_unavailable` readiness copy & AgentStatusBadge).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createIntl, createIntlCache } from "react-intl";
import { TooltipProvider } from "@botiverse/raft-ui";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test } from "vitest";
import type { Readiness } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { mergedMessages } from "../src/i18n/messages";
import { useAgentStore } from "../src/store/agentStore";
import { useMachineStore } from "../src/store/machineStore";
import type { Machine } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import { useAuthStore } from "../src/store/authStore";
import { AgentStatusBadge } from "../src/features/agent/AgentStatusBadge";
import AgentActivityDot from "../src/components/agent/AgentActivityDot";
import { formatAttentionItem, formatReadiness, readinessWhoOf } from "../src/utils/readinessCopy";

const AGENT = "agent-muse";
const MACHINE = "machine-mac";

function makeReadiness(behaviour: "blocked" | "advisory"): Readiness {
  return {
    state: behaviour,
    primary: {
      resource: { kind: "model", key: "shared:antigravity", model: "gemini-4-neon" },
      code: "model_unavailable",
      behaviour,
      since: 1_000,
      params: { model: "gemini-4-neon" },
    },
    scope: "agent",
    actor: "agent_owner",
    actorName: "Agnes",
    also: [],
  };
}

function seed(readiness: Readiness, activity: "offline" | "online" = "offline") {
  useServerStore.setState({ current: { id: "server-1", slug: "team", name: "Team", role: "member" } } as never);
  useAuthStore.setState({ user: { id: "user-owner" } } as never);
  useMachineStore.setState({ machines: [{ id: MACHINE, name: "Mac mini", status: "online", runtimes: ["antigravity"] }] } as never);
  useAgentStore.setState({
    agents: [{
      id: AGENT, name: "muse", displayName: "Muse", avatarUrl: null, description: null, status: "active",
      model: "gemini-4-neon", runtime: "antigravity", serverRole: "member", executionMode: "byoc",
      envVars: null, machineId: MACHINE, reasoningEffort: null, creatorType: "user", creatorId: "user-owner",
      readiness,
    }],
    agentActivities: { [AGENT]: { activity, activityDetail: "", detailKind: "none" } },
  } as never);
}

const originalLoadMachines = useMachineStore.getState().loadMachines;

afterEach(() => {
  cleanup();
  useAgentStore.setState({ agents: [], agentActivities: {} } as never);
  useMachineStore.setState({
    machines: [],
    latestComputerVersion: null,
    loadStatus: "loaded",
    loadMachines: originalLoadMachines,
    computerUpgradeSubmitting: {},
    computerUpgradeAccepted: {},
  } as never);
});

function mount(node: ReactNode, locale: "en" | "zh-cn" = "en") {
  return render(
    <TestIntlProvider locale={locale}>
      <MemoryRouter><TooltipProvider>{node}</TooltipProvider></MemoryRouter>
    </TestIntlProvider>,
  );
}

test("formatReadiness renders Kirby's exact EN and ZH copy for model_unavailable and handles unknown future codes/actions safely", () => {
  const enMessages = mergedMessages("en");
  const zhMessages = mergedMessages("zh-cn");
  const enIntl = createIntl({ locale: "en", messages: enMessages }, createIntlCache());
  const zhIntl = createIntl({ locale: "zh-cn", messages: zhMessages }, createIntlCache());
  const blocked = makeReadiness("blocked");

  const enCopy = formatReadiness(enIntl.formatMessage, blocked, "antigravity", true);
  assert.equal(enCopy.title, "Model unavailable");
  assert.equal(enCopy.detail, "Antigravity CLI on this Computer no longer offers gemini-4-neon. Pick another model.");

  const zhCopy = formatReadiness(zhIntl.formatMessage, blocked, "antigravity", true);
  assert.equal(zhCopy.title, "模型不可用");
  assert.equal(zhCopy.detail, "这台 Computer 上的 Antigravity CLI 已不再提供 gemini-4-neon，换一个模型就能继续用。");

  const attention = formatAttentionItem(enIntl.formatMessage, {
    code: "model_unavailable",
    resource: { kind: "model", key: "shared:antigravity", model: "gemini-4-neon" },
    actor: "agent_owner",
    actorName: "Agnes",
    action: "change_model",
    agentIds: [AGENT],
    agentCount: 1,
  });
  assert.equal(attention.title, "Antigravity CLI: Model unavailable");
  assert.equal(attention.who, "Agnes can change the model");

  // Additive forward-compat: unknown code and unknown action fall back cleanly.
  const unknownCopy = formatReadiness(enIntl.formatMessage, {
    state: "blocked",
    primary: { resource: { kind: "model", key: "shared:antigravity", model: "x" }, code: "future_model_code", behaviour: "blocked", since: 1 },
    scope: "agent",
    actor: "agent_owner",
    actorName: "Agnes",
    action: "future_action" as never,
    also: [],
  });
  assert.equal(unknownCopy.title, enMessages["readiness.generic.title"]);
  assert.equal(readinessWhoOf(enIntl.formatMessage, { actor: "agent_owner", actorName: "Agnes", action: "future_action" }), "Agnes can fix it");
});

test("AgentStatusBadge shows Model unavailable + Change model for blocked managers, hides Change model for non-managers, and keeps live warm sessions green with advisory note", () => {
  let opened = 0;
  const openSettings = () => { opened += 1; };
  seed(makeReadiness("blocked"), "offline");
  mount(<AgentStatusBadge agentId={AGENT} showDetail onOpenModelSettings={openSettings} />);
  assert.equal(screen.getByTestId("agent-status-chip").textContent, "Model unavailable");
  assert.equal(screen.getByTestId("agent-status-chip").getAttribute("data-readiness-code"), "model_unavailable");
  assert.ok(screen.getByTestId("agent-readiness-detail").textContent?.includes("Antigravity CLI on this Computer no longer offers gemini-4-neon. Pick another model."));
  fireEvent.click(screen.getByTestId("agent-status-change-model"));
  assert.equal(opened, 1);
  cleanup();

  // Trimmed member readiness (no primary, no edit callback): shows generic blocked copy, no Change model button.
  seed({ state: "blocked", primary: null, scope: null, actor: "agent_owner", actorName: "Agnes", action: "fix", also: [] }, "offline");
  mount(<AgentStatusBadge agentId={AGENT} showDetail />);
  assert.equal(screen.getByTestId("agent-status-chip").textContent, mergedMessages("en")["readiness.generic.title"]);
  assert.ok(screen.getByTestId("agent-readiness-detail").textContent?.includes("Agnes can fix it."));
  assert.ok(screen.queryByTestId("agent-status-change-model") === null);
  cleanup();

  // Live warm session: advisory keeps green/online status chip and shows owner-only advisory note + Change model.
  seed(makeReadiness("advisory"), "online");
  mount(<AgentStatusBadge agentId={AGENT} showDetail onOpenModelSettings={openSettings} />);
  assert.notEqual(screen.getByTestId("agent-status-chip").textContent, "Model unavailable");
  const advisory = screen.getByTestId("agent-readiness-advisory");
  assert.ok(advisory.textContent?.includes("Antigravity CLI on this Computer no longer offers gemini-4-neon. Pick another model."));
  // Its Change model is the status row's outline Button, right after the chip; the sentence is its own line.
  assert.equal(screen.getAllByTestId("agent-status-change-model").length, 1);
  const advisoryChangeModel = screen.getByRole("button", { name: "Change model" });
  assert.equal(advisoryChangeModel.getAttribute("data-testid"), "agent-status-change-model");
  assert.ok(screen.getByTestId("agent-status-row").contains(advisoryChangeModel), "Change model sits in the status row");
  assert.ok(advisoryChangeModel.previousElementSibling === screen.getByTestId("agent-status-chip"), "Change model comes right after the chip");
  assert.ok(!advisory.contains(advisoryChangeModel), "the advisory sentence holds no action");
  fireEvent.click(advisoryChangeModel);
  assert.equal(opened, 2);
});

test("AgentActivityDot and AgentStatusBadge agree on Model unavailable, and stored start failures use short title without bogus Retry on session_needs_reset", () => {
  const noop = () => {};
  // Joint check (#17124 + #17127): blocked readiness dot + chip both name Model unavailable,
  // with the dot's accessible name carrying title + sentence and the chip offering Change model.
  seed(makeReadiness("blocked"), "offline");
  const { container } = mount(
    <div>
      <AgentActivityDot agentId={AGENT} />
      <AgentStatusBadge agentId={AGENT} showDetail onOpenModelSettings={noop} />
    </div>,
  );
  const dot = container.querySelector('[role="img"]');
  assert.ok(dot !== null);
  assert.ok(dot.getAttribute("aria-label")?.startsWith("Model unavailable: "));
  assert.ok(dot.getAttribute("aria-label")?.includes("Antigravity CLI on this Computer no longer offers gemini-4-neon."));
  assert.equal(screen.getByTestId("agent-status-chip").textContent, "Model unavailable");
  assert.ok(screen.queryByTestId("agent-status-change-model") !== null);
  cleanup();

  // Stored model_unsupported before activity loads: short title in chip (not "Error: ..."), sentence below, Change model shown.
  useServerStore.setState({ current: { id: "server-1", slug: "team", name: "Team", role: "member" } } as never);
  useAuthStore.setState({ user: { id: "user-owner" } } as never);
  useMachineStore.setState({ machines: [{ id: MACHINE, name: "Mac mini", status: "online", runtimes: ["antigravity"] }] } as never);
  useAgentStore.setState({
    agents: [{
      id: AGENT, name: "muse", displayName: "Muse", avatarUrl: null, description: null, status: "inactive",
      model: "gemini-4-neon", runtime: "antigravity", serverRole: "member", executionMode: "byoc",
      envVars: null, machineId: MACHINE, reasoningEffort: null, creatorType: "user", creatorId: "user-owner",
      lastRuntimeError: { at: "2026-11-26T10:00:00Z", message: "model gone", actionRequired: true, spawnFailureReason: "model_unsupported" },
    }],
    agentActivities: {},
  } as never);
  mount(<AgentStatusBadge agentId={AGENT} showDetail canRestart onOpenModelSettings={noop} />);
  assert.equal(screen.getByTestId("agent-status-chip").textContent, "Model unavailable");
  assert.ok(screen.getByTestId("agent-start-failure-detail").textContent?.includes("gemini-4-neon"));
  assert.ok(screen.queryByTestId("agent-status-change-model") !== null);
  cleanup();

  // Stored session_needs_reset before activity loads: short title "Needs a restart", Change model shown, NO Retry.
  useAgentStore.setState({
    agents: [{
      id: AGENT, name: "muse", displayName: "Muse", avatarUrl: null, description: null, status: "inactive",
      model: "gemini-4-neon", runtime: "antigravity", serverRole: "member", executionMode: "byoc",
      envVars: null, machineId: MACHINE, reasoningEffort: null, creatorType: "user", creatorId: "user-owner",
      lastRuntimeError: { at: "2026-11-26T10:00:00Z", message: "context too large", actionRequired: true, spawnFailureReason: "session_needs_reset" },
    }],
    agentActivities: {},
  } as never);
  mount(<AgentStatusBadge agentId={AGENT} showDetail canRestart credentialAgent={useAgentStore.getState().agents[0]} onOpenModelSettings={noop} />);
  assert.equal(screen.getByTestId("agent-status-chip").textContent, "Needs a restart");
  assert.ok(screen.queryByTestId("agent-status-change-model") !== null);
  assert.ok(screen.queryByTestId("agent-status-retry") === null, "session_needs_reset must not show Retry before activity loads");
});

test("the status row holds one action, the one most likely to get the agent working again: Change model for model_unsupported even where Retry is allowed (#triage:01ad51b6)", () => {
  useServerStore.setState({ current: { id: "server-1", slug: "team", name: "Team", role: "member" } } as never);
  useAuthStore.setState({ user: { id: "user-owner" } } as never);
  useMachineStore.setState({ machines: [{ id: MACHINE, name: "Mac mini", status: "online", runtimes: ["antigravity"] }] } as never);
  const seedFailure = (reason: "model_unsupported" | "runtime_spawn_failed") => useAgentStore.setState({
    agents: [{
      id: AGENT, name: "muse", displayName: "Muse", avatarUrl: null, description: null, status: "inactive",
      model: "gemini-4-neon", runtime: "antigravity", serverRole: "member", executionMode: "byoc",
      envVars: null, machineId: MACHINE, reasoningEffort: null, creatorType: "user", creatorId: "user-owner",
    }],
    agentActivities: {
      [AGENT]: {
        activity: "offline", activityDetail: "start failed", detailKind: "runtime_unavailable",
        spawnFailure: { reason, model: "gemini-4-neon", autoRestartPaused: true },
      },
    },
  } as never);
  const noop = () => {};

  // model_unsupported, restart allowed: Change model is the row's one action, an outline Button; no Retry.
  seedFailure("model_unsupported");
  let agent = useAgentStore.getState().agents[0]!;
  mount(<AgentStatusBadge agentId={AGENT} showDetail canRestart credentialAgent={agent} onOpenModelSettings={noop} />);
  const row = screen.getByTestId("agent-status-row");
  const changeModel = screen.getByTestId("agent-status-change-model");
  assert.ok(row.contains(changeModel), "Change model sits in the status row");
  assert.equal(changeModel.tagName, "BUTTON");
  assert.equal(changeModel.getAttribute("data-slot"), "button");
  assert.ok(screen.queryByTestId("agent-status-retry") === null, "Retry must not join Change model in the row");
  cleanup();

  // Any other failed start a restart can fix: Retry, and no Change model.
  seedFailure("runtime_spawn_failed");
  agent = useAgentStore.getState().agents[0]!;
  mount(<AgentStatusBadge agentId={AGENT} showDetail canRestart credentialAgent={agent} onOpenModelSettings={noop} />);
  const retry = screen.getByTestId("agent-status-retry");
  assert.ok(screen.getByTestId("agent-status-row").contains(retry), "Retry sits in the status row");
  assert.equal(retry.getAttribute("data-slot"), "button");
  assert.ok(screen.queryByTestId("agent-status-change-model") === null, "no Change model for a failure a model change does not fix");
});

function makeFeatureMachine(overrides: Partial<Machine> = {}): Machine {
  return {
    id: MACHINE,
    name: "Mac mini",
    status: "online",
    runtimes: ["antigravity", "builtin"],
    isComputer: true,
    controlledByCurrentUser: true,
    computerAttachedByCurrentUser: true,
    computerVersion: "1.25.7",
    daemonVersion: "1.25.7",
    remoteUpgradeSupported: true,
    computerUpgradeAvailable: true,
    computerBroadcastPolicy: {
      eligibility: "eligible",
      targetVersion: "1.54.0",
      targetRole: "post_K",
      migrationClass: "seamless",
      policyRevision: "rev-1",
      reasonCode: "eligible",
    },
    owner: { id: "user-olive", name: "olive", displayName: "Olive" },
    lastHeartbeat: "2026-12-04T07:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeFeatureReadiness(opts: {
  behaviour: "blocked" | "advisory";
  featureKind: "antigravity_model_selection" | "builtin_catalog_model";
  runtime: string;
  model: string;
  minVersion: string | null;
  currentVersion: string | null;
  managedByDesktop?: boolean;
}): Readiness {
  return {
    state: opts.behaviour,
    primary: {
      resource: { kind: "model", key: opts.runtime === "builtin" ? `agent:${AGENT}` : `shared:${opts.runtime}`, model: opts.model },
      code: "computer_feature_too_old",
      behaviour: opts.behaviour,
      since: 1_000,
      params: {
        featureKind: opts.featureKind,
        runtime: opts.runtime,
        model: opts.model,
        minVersion: opts.minVersion,
        currentVersion: opts.currentVersion,
        managedByDesktop: opts.managedByDesktop ?? false,
      },
    },
    scope: "agent",
    actor: "computer_owner",
    actorName: "Olive",
    also: [],
  };
}

function seedFeatureStores(opts: {
  readiness: Readiness;
  activity: "online" | "offline";
  runtime: string;
  model: string;
  machine?: Machine | null;
  loadStatus?: "loading" | "loaded" | "error";
  latestComputerVersion?: string | null;
  userId?: string;
}) {
  useServerStore.setState({ current: { id: "server-1", slug: "team", name: "Team", role: "member" } } as never);
  useAuthStore.setState({ user: { id: opts.userId ?? "user-olive" } } as never);
  useMachineStore.setState({
    machines: opts.machine === null ? [] : [opts.machine ?? makeFeatureMachine()],
    latestComputerVersion: opts.latestComputerVersion === undefined ? "1.54.0" : opts.latestComputerVersion,
    loadStatus: opts.loadStatus ?? "loaded",
    computerUpgradeSubmitting: {},
    computerUpgradeAccepted: {},
  } as never);
  useAgentStore.setState({
    agents: [{
      id: AGENT,
      name: "muse",
      displayName: "Muse",
      avatarUrl: null,
      description: null,
      status: "active",
      model: opts.model,
      runtime: opts.runtime,
      serverRole: "member",
      executionMode: "byoc",
      envVars: null,
      machineId: MACHINE,
      reasoningEffort: null,
      creatorType: "user",
      creatorId: "user-agent-owner",
      readiness: opts.readiness,
    }],
    agentActivities: { [AGENT]: { activity: opts.activity, activityDetail: "", detailKind: "none" } },
  } as never);
}

test("#proj-runtime:#150: AgentStatusBadge blocked computer_feature_too_old keeps one row action, opens named Computer confirm, and hydrates missing machine rows", () => {
  let openedSettings = 0;
  const openSettings = () => { openedSettings += 1; };
  const blocked = makeFeatureReadiness({
    behaviour: "blocked",
    featureKind: "builtin_catalog_model",
    runtime: "builtin",
    model: "minimax/MiniMax-M4",
    minVersion: null,
    currentVersion: "1.52.0",
  });

  // 1. One-click eligible + control + target > current -> Upgrade computer (no Change model), clicking opens confirm naming Mac mini.
  seedFeatureStores({
    readiness: blocked,
    activity: "offline",
    runtime: "builtin",
    model: "minimax/MiniMax-M4",
    machine: makeFeatureMachine({ computerVersion: "1.52.0", daemonVersion: "1.52.0" }),
  });
  mount(<AgentStatusBadge agentId={AGENT} showDetail onOpenModelSettings={openSettings} />);
  assert.equal(screen.getByTestId("agent-status-chip").textContent, "Computer update needed");
  assert.equal(screen.getByTestId("agent-status-chip").getAttribute("data-readiness-code"), "computer_feature_too_old");
  const upgradeBtn = screen.getByTestId("agent-status-upgrade-computer");
  assert.equal(upgradeBtn.textContent, "Upgrade computer");
  assert.ok(screen.queryByTestId("agent-status-change-model") === null, "never two buttons in the row");
  fireEvent.click(upgradeBtn);
  assert.ok(screen.getByText("Upgrade Mac mini to v1.54.0?"), "confirm title names the Computer");
  assert.ok(screen.getByTestId("computer-upgrade-confirm"));
  cleanup();

  // 2. Viewer without control -> no Upgrade button, Change model falls back into the row, copy asks owner.
  seedFeatureStores({
    readiness: blocked,
    activity: "offline",
    runtime: "builtin",
    model: "minimax/MiniMax-M4",
    userId: "user-other",
    machine: makeFeatureMachine({
      computerVersion: "1.52.0",
      daemonVersion: "1.52.0",
      controlledByCurrentUser: false,
      computerAttachedByCurrentUser: false,
    }),
  });
  mount(<AgentStatusBadge agentId={AGENT} showDetail onOpenModelSettings={openSettings} />);
  assert.ok(screen.queryByTestId("agent-status-upgrade-computer") === null);
  fireEvent.click(screen.getByTestId("agent-status-change-model"));
  assert.equal(openedSettings, 1);
  assert.ok(screen.getByTestId("agent-readiness-detail").textContent?.includes("Ask Olive, who owns Mac mini, to upgrade it."));
  cleanup();

  // 3. Managed by Raft Desktop -> no Upgrade button, copy says Update Raft Desktop, Change model in row.
  seedFeatureStores({
    readiness: { ...blocked, primary: { ...blocked.primary!, params: { ...blocked.primary!.params, managedByDesktop: true } } },
    activity: "offline",
    runtime: "builtin",
    model: "minimax/MiniMax-M4",
    machine: makeFeatureMachine({
      computerVersion: "1.52.0",
      daemonVersion: "1.52.0",
      computerBroadcastPolicy: {
        eligibility: "no_broadcast",
        targetVersion: null,
        targetRole: null,
        migrationClass: null,
        policyRevision: "rev-1",
        reasonCode: "managed_by_desktop",
      },
    }),
  });
  mount(<AgentStatusBadge agentId={AGENT} showDetail onOpenModelSettings={openSettings} />);
  assert.ok(screen.queryByTestId("agent-status-upgrade-computer") === null);
  assert.ok(screen.getByTestId("agent-readiness-detail").textContent?.includes("Update Raft Desktop on Mac mini."));
  assert.ok(screen.getByTestId("agent-status-change-model"));
  cleanup();

  // 4. Target below min (upToDate) -> no Upgrade button, says no update supports this yet + Pick another model.
  seedFeatureStores({
    readiness: makeFeatureReadiness({
      behaviour: "blocked",
      featureKind: "builtin_catalog_model",
      runtime: "builtin",
      model: "minimax/MiniMax-M4",
      minVersion: null,
      currentVersion: "1.54.0",
    }),
    activity: "offline",
    runtime: "builtin",
    model: "minimax/MiniMax-M4",
    latestComputerVersion: "1.54.0",
    machine: makeFeatureMachine({
      computerVersion: "1.54.0",
      daemonVersion: "1.54.0",
      computerUpgradeAvailable: false,
      computerBroadcastPolicy: {
        eligibility: "no_broadcast",
        targetVersion: "1.54.0",
        targetRole: "post_K",
        migrationClass: null,
        policyRevision: "rev-1",
        reasonCode: "already_current",
      },
    }),
  });
  mount(<AgentStatusBadge agentId={AGENT} showDetail onOpenModelSettings={openSettings} />);
  assert.ok(screen.queryByTestId("agent-status-upgrade-computer") === null);
  const detail = screen.getByTestId("agent-readiness-detail").textContent ?? "";
  assert.ok(detail.includes("No Raft Computer update supports this yet."));
  assert.ok(detail.includes("Pick another model."));
  cleanup();

  // 5. Missing machine row while store is loading -> triggers loadMachines and shows NO action button (reading).
  let loadCalls = 0;
  seedFeatureStores({
    readiness: blocked,
    activity: "offline",
    runtime: "builtin",
    model: "minimax/MiniMax-M4",
    machine: null,
    loadStatus: "loading",
  });
  useMachineStore.setState({ loadMachines: async () => { loadCalls += 1; } } as never);
  mount(<AgentStatusBadge agentId={AGENT} showDetail onOpenModelSettings={openSettings} />);
  assert.equal(loadCalls, 1, "missing machine row triggers loadMachines()");
  assert.ok(screen.queryByTestId("agent-status-upgrade-computer") === null);
  assert.ok(screen.queryByTestId("agent-status-change-model") === null, "reading state renders no action button");
});

test("#proj-runtime:#150: AgentStatusBadge advisory computer_feature_too_old handles Upgrade, Upgrading…, openComputer link, Built-in live session, and floor suppression", () => {
  const agyAdvisory = makeFeatureReadiness({
    behaviour: "advisory",
    featureKind: "antigravity_model_selection",
    runtime: "antigravity",
    model: "claude-opus-4-6-thinking",
    minVersion: "1.25.8",
    currentVersion: "1.25.7",
  });

  // 1. Eligible -> green chip ("Online"), Upgrade computer in row, advisory sentence below.
  seedFeatureStores({
    readiness: agyAdvisory,
    activity: "online",
    runtime: "antigravity",
    model: "claude-opus-4-6-thinking",
    machine: makeFeatureMachine({ computerVersion: "1.25.7" }),
  });
  mount(<AgentStatusBadge agentId={AGENT} showDetail />);
  assert.equal(screen.getByTestId("agent-status-chip").textContent, "Online");
  const row = screen.getByTestId("agent-status-row");
  const upgradeBtn = screen.getByTestId("agent-status-upgrade-computer");
  assert.ok(row.contains(upgradeBtn), "Upgrade computer sits in the status row");
  assert.equal(
    screen.getByTestId("agent-readiness-advisory").textContent,
    "Antigravity CLI on Mac mini is using its default model, not the one you picked: picking a model needs Raft Computer v1.25.8 or later; it has v1.25.7.",
  );
  fireEvent.click(upgradeBtn);
  assert.ok(screen.getByText("Upgrade Mac mini to v1.54.0?"));
  cleanup();

  // 2. Upgrading in flight -> button shows Upgrading… spinner.
  seedFeatureStores({
    readiness: agyAdvisory,
    activity: "online",
    runtime: "antigravity",
    model: "claude-opus-4-6-thinking",
    machine: makeFeatureMachine({ computerVersion: "1.25.7" }),
  });
  useMachineStore.setState({ computerUpgradeSubmitting: { [MACHINE]: "1.54.0" } } as never);
  mount(<AgentStatusBadge agentId={AGENT} showDetail />);
  const upgradingBtn = screen.getByTestId("agent-status-upgrade-computer");
  assert.equal(upgradingBtn.getAttribute("data-loading"), "true");
  assert.ok(upgradingBtn.querySelector('[aria-label="Upgrading…"]') !== null, "spinner carries Upgrading… label");
  cleanup();

  // 3. openComputer (systemService) on advisory -> no button, sentence ends with interactive link to Computer page (Kirby review #3).
  seedFeatureStores({
    readiness: agyAdvisory,
    activity: "online",
    runtime: "antigravity",
    model: "claude-opus-4-6-thinking",
    machine: makeFeatureMachine({ computerVersion: "1.25.7", upgradeScope: { ok: false, reason: "system_service" } }),
  });
  mount(<AgentStatusBadge agentId={AGENT} showDetail />);
  assert.ok(screen.queryByTestId("agent-status-upgrade-computer") === null);
  const advisoryText = screen.getByTestId("agent-readiness-advisory").textContent ?? "";
  assert.ok(advisoryText.includes("See how to upgrade it on Mac mini's page."));
  const openLink = screen.getByTestId("agent-advisory-open-computer");
  assert.equal(openLink.textContent, "Mac mini's page");
  cleanup();

  // 4. Built-in live warm session advisory -> "This session keeps going…" copy (Kirby review #2).
  seedFeatureStores({
    readiness: makeFeatureReadiness({
      behaviour: "advisory",
      featureKind: "builtin_catalog_model",
      runtime: "builtin",
      model: "minimax/MiniMax-M4",
      minVersion: null,
      currentVersion: "1.52.0",
    }),
    activity: "online",
    runtime: "builtin",
    model: "minimax/MiniMax-M4",
    machine: makeFeatureMachine({ computerVersion: "1.52.0", daemonVersion: "1.52.0" }),
  });
  mount(<AgentStatusBadge agentId={AGENT} showDetail />);
  assert.equal(
    screen.getByTestId("agent-readiness-advisory").textContent,
    "minimax/MiniMax-M4 needs a newer Raft Computer; Mac mini has v1.52.0. This session keeps going; once it ends, the agent won't start again until Mac mini is upgraded.",
  );
  cleanup();

  // 5. Below-floor computer_too_old suppresses stale advisory computer_feature_too_old (Tenny / Archer #5).
  seedFeatureStores({
    readiness: makeFeatureReadiness({
      behaviour: "advisory",
      featureKind: "antigravity_model_selection",
      runtime: "antigravity",
      model: "claude-opus-4-6-thinking",
      minVersion: "1.25.8",
      currentVersion: "1.0.50",
    }),
    activity: "online",
    runtime: "antigravity",
    model: "claude-opus-4-6-thinking",
    machine: makeFeatureMachine({ computerVersion: "1.0.50" }),
  });
  useAgentStore.setState((state) => ({
    ...state,
    agents: state.agents.map((a) => ({ ...a, blockedReason: "computer_version_unsupported" })),
  }) as never);
  mount(<AgentStatusBadge agentId={AGENT} showDetail />);
  assert.ok(screen.queryByTestId("agent-readiness-advisory") === null, "floor computer_too_old suppresses feature advisory");
  assert.ok(screen.queryByTestId("agent-status-upgrade-computer") === null);
});
