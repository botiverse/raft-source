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

afterEach(() => {
  cleanup();
  useAgentStore.setState({ agents: [], agentActivities: {} } as never);
  useMachineStore.setState({ machines: [] } as never);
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
  assert.ok(screen.getByTestId("agent-readiness-advisory").textContent?.includes("Antigravity CLI on this Computer no longer offers gemini-4-neon. Pick another model."));
  fireEvent.click(screen.getByTestId("agent-status-change-model"));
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
