import { useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import type { Readiness } from "@botiverse/raft-shared";
import type { RuntimeFormV2Field, RuntimeFormV2Sources } from "@botiverse/raft-runtime-form";
import { AgentStatusBadge } from "../src/features/agent/AgentStatusBadge";
import { RuntimeFormV2FieldControl } from "../src/components/agent/RuntimeFormV2FieldControl";
import { RuntimeUpgradeTargetContext } from "../src/features/computer/runtimeUpgradeTarget";
import type { RuntimeUpgradeTarget } from "../src/features/computer/runtimeUpgradeTarget";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useMachineStore } from "../src/store/machineStore";
import type { Machine } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

export const COMPUTER_FEATURE_TOO_OLD_CASE_IDS = [
  "components.members.computer-feature-too-old.badges.narrow.en",
  "components.members.computer-feature-too-old.badges.wide.en",
  "components.members.computer-feature-too-old.badges.narrow.zh",
  "components.members.computer-feature-too-old.badges.wide.zh",
  "components.members.computer-feature-too-old.picker.narrow.en",
  "components.members.computer-feature-too-old.picker.wide.en",
  "components.members.computer-feature-too-old.picker.narrow.zh",
  "components.members.computer-feature-too-old.picker.wide.zh",
] as const;

const NOW = fixtureData.locale.nowEpochMillis;
const MINUTE = 60_000;

const M_ONE_CLICK = "visual-cfto-one-click";
const M_NO_CONTROL = "visual-cfto-no-control";
const M_SYSTEM_SERVICE = "visual-cfto-system-service";
const A_BLOCKED_ONE_CLICK = "visual-cfto-blocked-one-click";
const A_BLOCKED_NO_CONTROL = "visual-cfto-blocked-no-control";
const A_ADV_AGY = "visual-cfto-adv-agy";
const A_ADV_OPEN_COMPUTER = "visual-cfto-adv-open-computer";
const A_ADV_BUILTIN_LIVE = "visual-cfto-adv-builtin-live";

const VISUAL_MACHINES: Machine[] = [
  {
    id: M_ONE_CLICK,
    name: "Mac mini",
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: "rk_test",
    hostname: "mac-mini.local",
    os: "darwin",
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
    owner: { id: "visual-user", type: "human", name: "olive", displayName: "Olive", avatarUrl: null },
    lastHeartbeat: "2026-12-04T07:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
  },
  {
    id: M_NO_CONTROL,
    name: "Studio Mac",
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: "rk_test",
    hostname: "studio-mac.local",
    os: "darwin",
    runtimes: ["antigravity", "builtin"],
    isComputer: true,
    controlledByCurrentUser: false,
    computerAttachedByCurrentUser: false,
    computerVersion: "1.52.0",
    daemonVersion: "1.52.0",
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
    owner: { id: "visual-owner", type: "human", name: "olive", displayName: "Olive", avatarUrl: null },
    lastHeartbeat: "2026-12-04T07:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
  },
  {
    id: M_SYSTEM_SERVICE,
    name: "Linux Box",
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: "rk_test",
    hostname: "linux-box.local",
    os: "linux",
    runtimes: ["antigravity", "builtin"],
    isComputer: true,
    controlledByCurrentUser: true,
    computerAttachedByCurrentUser: true,
    computerVersion: "1.25.7",
    daemonVersion: "1.25.7",
    remoteUpgradeSupported: true,
    computerUpgradeAvailable: true,
    upgradeScope: { ok: false, reason: "system_service" },
    computerBroadcastPolicy: {
      eligibility: "eligible",
      targetVersion: "1.54.0",
      targetRole: "post_K",
      migrationClass: "seamless",
      policyRevision: "rev-1",
      reasonCode: "eligible",
    },
    owner: { id: "visual-user", type: "human", name: "olive", displayName: "Olive", avatarUrl: null },
    lastHeartbeat: "2026-12-04T07:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
  },
];

function makeReadiness(
  behaviour: "blocked" | "advisory",
  featureKind: "antigravity_model_selection" | "builtin_catalog_model",
  runtime: string,
  model: string,
  minVersion: string | null,
  currentVersion: string,
  agentId: string,
): Readiness {
  return {
    state: behaviour,
    primary: {
      resource: { kind: "model", key: runtime === "builtin" ? `agent:${agentId}` : `shared:${runtime}`, model },
      code: "computer_feature_too_old",
      behaviour,
      since: NOW - 5 * MINUTE,
      params: { featureKind, runtime, model, minVersion, currentVersion, managedByDesktop: false },
    },
    scope: "agent",
    actor: "computer_owner",
    actorName: "Olive",
    also: [],
  };
}

function makeAgent(id: string, name: string, runtime: string, model: string, machineId: string, readiness: Readiness) {
  return {
    id,
    name,
    displayName: name,
    avatarUrl: null,
    description: null,
    status: "active",
    model,
    runtime,
    serverRole: "member",
    executionMode: "byoc",
    envVars: null,
    machineId,
    reasoningEffort: null,
    creatorType: "user",
    creatorId: "visual-user",
    readiness,
  };
}

const VISUAL_AGENT_IDS = new Set([
  A_BLOCKED_ONE_CLICK,
  A_BLOCKED_NO_CONTROL,
  A_ADV_AGY,
  A_ADV_OPEN_COMPUTER,
  A_ADV_BUILTIN_LIVE,
]);

function prime() {
  useServerStore.setState({ current: { id: "visual-server", slug: "team", name: "Team", role: "member" } } as never);
  useAuthStore.setState({ user: { id: "visual-user" } } as never);
  useMachineStore.setState({
    machines: VISUAL_MACHINES,
    latestComputerVersion: "1.54.0",
    loadStatus: "loaded",
    computerUpgradeSubmitting: {},
    computerUpgradeAccepted: {},
  } as never);
  useAgentStore.setState((state) => ({
    agents: [
      ...state.agents.filter((entry) => !VISUAL_AGENT_IDS.has(entry.id)),
      makeAgent(
        A_BLOCKED_ONE_CLICK,
        "m4-agent",
        "builtin",
        "minimax/MiniMax-M4",
        M_ONE_CLICK,
        makeReadiness("blocked", "builtin_catalog_model", "builtin", "minimax/MiniMax-M4", null, "1.52.0", A_BLOCKED_ONE_CLICK),
      ),
      makeAgent(
        A_BLOCKED_NO_CONTROL,
        "shared-m4",
        "builtin",
        "minimax/MiniMax-M4",
        M_NO_CONTROL,
        makeReadiness("blocked", "builtin_catalog_model", "builtin", "minimax/MiniMax-M4", null, "1.52.0", A_BLOCKED_NO_CONTROL),
      ),
      makeAgent(
        A_ADV_AGY,
        "agy-agent",
        "antigravity",
        "claude-opus-4-6-thinking",
        M_ONE_CLICK,
        makeReadiness("advisory", "antigravity_model_selection", "antigravity", "claude-opus-4-6-thinking", "1.25.8", "1.25.7", A_ADV_AGY),
      ),
      makeAgent(
        A_ADV_OPEN_COMPUTER,
        "agy-sys",
        "antigravity",
        "claude-opus-4-6-thinking",
        M_SYSTEM_SERVICE,
        makeReadiness("advisory", "antigravity_model_selection", "antigravity", "claude-opus-4-6-thinking", "1.25.8", "1.25.7", A_ADV_OPEN_COMPUTER),
      ),
      makeAgent(
        A_ADV_BUILTIN_LIVE,
        "m4-live",
        "builtin",
        "minimax/MiniMax-M4",
        M_ONE_CLICK,
        makeReadiness("advisory", "builtin_catalog_model", "builtin", "minimax/MiniMax-M4", null, "1.52.0", A_ADV_BUILTIN_LIVE),
      ),
    ],
    agentActivities: {
      ...state.agentActivities,
      [A_BLOCKED_ONE_CLICK]: { activity: "offline", activityDetail: "", detailKind: "none" },
      [A_BLOCKED_NO_CONTROL]: { activity: "offline", activityDetail: "", detailKind: "none" },
      [A_ADV_AGY]: { activity: "online", activityDetail: "", detailKind: "idle" },
      [A_ADV_OPEN_COMPUTER]: { activity: "online", activityDetail: "", detailKind: "idle" },
      [A_ADV_BUILTIN_LIVE]: { activity: "working", activityDetail: "", detailKind: "idle" },
    },
  }) as never);
}

const AGY_SOURCES: RuntimeFormV2Sources = {
  model: {
    sourceId: "model",
    kind: "select",
    pointer: "/model",
    status: "live",
    options: [
      { value: "claude-opus-4-6-thinking", label: "Claude Opus 4.6" },
      { value: "gemini-3-pro", label: "Gemini 3 Pro" },
      { value: "gemini-3-flash", label: "Gemini 3 Flash" },
    ],
    defaultValue: "",
  } as RuntimeFormV2Sources[string],
};

const AGY_VALUES = { model: "claude-opus-4-6-thinking" };
const AGY_TARGET: RuntimeUpgradeTarget = {
  serverId: "visual-server",
  machineId: M_ONE_CLICK,
  runtimeId: "antigravity",
  computerVersion: "1.25.7",
  canManage: true,
};
const EMPTY_RETRYING: readonly string[] = [];

function noop() {}

function PickerScene({ caseId }: { caseId: string }) {
  const { formatMessage } = useIntl();
  const openBoxRef = useRef<HTMLDivElement | null>(null);
  const modelField = useMemo<RuntimeFormV2Field>(() => ({
    key: "model",
    label: formatMessage({ id: "agent.runtimeConfig.model" }),
    kind: "select",
    optionSourceId: "model",
    allowEmpty: true,
    required: false,
    advanced: false,
    visibleWhen: [],
  }), [formatMessage]);

  useEffect(() => {
    const host = openBoxRef.current;
    if (!host) return;
    const open = () => {
      const input = host.querySelector<HTMLInputElement>('[data-testid="runtime-form-v2-model"]');
      if (!input) return false;
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      return true;
    };
    if (open()) return;
    const observer = new MutationObserver(() => {
      if (open()) observer.disconnect();
    });
    observer.observe(host, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="flex w-full flex-col gap-4 px-5 py-4">
        <div className="rounded-container border border-line-hairline bg-layer-card p-4">
          <RuntimeUpgradeTargetContext.Provider value={AGY_TARGET}>
            <RuntimeFormV2FieldControl
              runtimeId="antigravity"
              field={modelField}
              sources={AGY_SOURCES}
              values={AGY_VALUES}
              onChange={noop}
              error={undefined}
              editing={false}
              retryingSourceIds={EMPTY_RETRYING}
            />
          </RuntimeUpgradeTargetContext.Provider>
        </div>
        <div ref={openBoxRef} className="rounded-container border border-line-hairline bg-layer-card p-4">
          <RuntimeUpgradeTargetContext.Provider value={AGY_TARGET}>
            <RuntimeFormV2FieldControl
              runtimeId="antigravity"
              field={modelField}
              sources={AGY_SOURCES}
              values={AGY_VALUES}
              onChange={noop}
              error={undefined}
              editing={false}
              retryingSourceIds={EMPTY_RETRYING}
            />
          </RuntimeUpgradeTargetContext.Provider>
        </div>
      </section>
    </main>
  );
}

export function ComputerFeatureTooOldCase({ caseId }: { caseId: string }) {
  useState(() => {
    prime();
    return true;
  });
  if (caseId.includes(".picker.")) {
    return <PickerScene caseId={caseId} />;
  }
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="flex w-full flex-col gap-4 px-5 py-4">
        <div className="rounded-container border border-line-hairline bg-layer-card p-4">
          <AgentStatusBadge agentId={A_BLOCKED_ONE_CLICK} showDetail onOpenModelSettings={noop} />
        </div>
        <div className="rounded-container border border-line-hairline bg-layer-card p-4">
          <AgentStatusBadge agentId={A_BLOCKED_NO_CONTROL} showDetail onOpenModelSettings={noop} />
        </div>
        <div className="rounded-container border border-line-hairline bg-layer-card p-4">
          <AgentStatusBadge agentId={A_ADV_AGY} showDetail onOpenModelSettings={noop} />
        </div>
        <div className="rounded-container border border-line-hairline bg-layer-card p-4">
          <AgentStatusBadge agentId={A_ADV_OPEN_COMPUTER} showDetail onOpenModelSettings={noop} />
        </div>
        <div className="rounded-container border border-line-hairline bg-layer-card p-4">
          <AgentStatusBadge agentId={A_ADV_BUILTIN_LIVE} showDetail onOpenModelSettings={noop} />
        </div>
      </section>
    </main>
  );
}
