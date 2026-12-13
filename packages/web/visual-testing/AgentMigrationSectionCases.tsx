import { useMemo } from "react";
import type { AgentMigrationTargetReason, AgentMigrationTargetsResponse, RuntimeAccountUsageSnapshot } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { AgentMigrationSection } from "../src/components/agentMigration/AgentMigrationSection";
import { AgentMigrationDialog } from "../src/components/agentMigration/AgentMigrationDialog";
import { migrationLeaveOutCandidates } from "../src/components/agentMigration/leaveOut";
import type { AgentMigrationNotice, AgentMigrationStatusResponse } from "../src/components/agentMigration/realtime";
import type { Agent } from "../src/store/agentStore";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import type { Machine } from "../src/store/machineStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import { runtimeAccountUsageClient } from "../src/utils/runtimeAccountUsageClient";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// The Migration section of an agent's profile (AgentMigrationSection with its
// LastMigration card), as the owner on a Pro server, over the server's answer
// to GET /agents/:id/migration that api.get gives here. Kirby's move from
// xxwork to hetzner-ex63-3 failed before the switch: the connection between the
// two computers dropped (MIGRATION_TRANSPORT_LOST). Failed-dismissible is that
// row as it first shows: the card open on why, with its × (close) at the end of
// the summary row. Dismissed is the same row once someone closed it
// (dismissedAt set): the section reads as if there were no last migration.
// React only, no parity gate.
//
// Leave-out (#wg-agent-migration:#26) is the Move dialog's Try again after a
// move over the 10 GiB limit: "Don't move these paths" lists the largest paths
// the failed move measured (Kirby's work/, wt-appshell/, wt-slock-quietrows/),
// and the case's interactions pick work/ and add a typed `**/drizzle`.
//
// Targets (#wg-agent-migration:#33, Artea approved v7; #36 the Server's
// per-target answer, given here by api.get): Olive moves Kirby (Claude Code)
// off hetzner-ex63-3 in Raft Desktop on olive-mbp (This device). Her
// computers, other people's (Tao, Miles, Remy, Noel), the cloud, and those
// the Server refuses: olive-old-laptop offline for 2 hours, tao-nuc below the
// version floor, remy-mini without Claude Code. miles-dev has Claude Code
// signed out and olive-pi its week used up: warnings, still choosable. qa-runner has Codex only: hidden
// until the runtime filter adds Codex (filter-menu). `targets-few` has three
// targets: the same toolbar. shared-ci is Public (no owner), attached by Tao:
// under Other people's computers, its owner slot says Public, not Tao
// (#wg-agent-migration:#37). `targets-phone-runtimes` gives the computers more
// runtimes (pi and pi-sdk among them: one Pi in the filter) and its
// interactions tick six: the filter shows two marks and +4, and the search
// keeps its room.

export const AGENT_MIGRATION_SECTION_CASE_IDS = [
  "components.agent-migration-section.failed-dismissible",
  "components.agent-migration-section.failed-dismissible-dark",
  "components.agent-migration-section.dismissed",
  "components.agent-migration-section.dismissed-dark",
  "components.agent-migration-dialog.leave-out",
  "components.agent-migration-dialog.leave-out-dark",
  "components.agent-migration-dialog.targets",
  "components.agent-migration-dialog.targets-en",
  "components.agent-migration-dialog.targets-sort-menu",
  "components.agent-migration-dialog.targets-filter-menu",
  "components.agent-migration-dialog.targets-few",
  "components.agent-migration-dialog.targets-phone",
  "components.agent-migration-dialog.targets-phone-runtimes",
] as const;
export type AgentMigrationSectionCaseId = (typeof AGENT_MIGRATION_SECTION_CASE_IDS)[number];

export function isAgentMigrationSectionCase(caseId: string): caseId is AgentMigrationSectionCaseId {
  return (AGENT_MIGRATION_SECTION_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER_ID = fixtureData.server.id;
const OWNER = fixtureData.humans.owner;
const NOW = Date.now();
const GIB = 1024 ** 3;

function machine(id: string, name: string, over: Partial<Machine> = {}): Machine {
  return {
    id,
    name,
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: null,
    runtimes: ["claude", "codex"],
    hostname: name,
    os: "linux",
    hostProvider: "hetzner",
    osRelease: "Ubuntu 24.04",
    deviceClass: "server",
    daemonVersion: "0.211.0",
    isComputer: true,
    computerAttachedByCurrentUser: true,
    controlledByCurrentUser: true,
    userId: OWNER.id,
    diskStatus: { availableBytes: 412 * GIB, totalBytes: 937 * GIB },
    memoryStatus: { availableBytes: 41 * GIB, totalBytes: 64 * GIB },
    ...over,
  } as Machine;
}

const MACHINES: Machine[] = [
  machine("mig-xxwork", "xxwork", { hostProvider: null, os: "darwin", osRelease: "macOS 26.1", deviceClass: "laptop" }),
  machine("mig-ex63", "hetzner-ex63-3"),
];

const AGENT = {
  id: "visual-mig-kirby",
  serverId: SERVER_ID,
  name: "kirby",
  displayName: "Kirby",
  avatarUrl: "pixel:robot",
  description: null,
  status: "active",
  runtime: "claude",
  model: "claude-opus-4-7",
  executionMode: "byoc",
  blockedReason: null,
  machineId: "mig-xxwork",
  deletedAt: null,
} as unknown as Agent;

const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

/** The row as GET /agents/:id/migration sends it after the transport dropped (failAgentMigrationTransportLost). */
const FAILED: AgentMigrationNotice = {
  agentId: AGENT.id,
  migrationRef: "mig_01JDQ7V3K8X2M5N9P4R6T1W0YZ",
  state: "failed",
  revision: 9,
  sourceMachineId: "mig-xxwork",
  targetKind: "computer",
  targetMachineId: "mig-ex63",
  failureReason: "MIGRATION_TRANSPORT_LOST",
  abortReason: null,
  transportErrorCode: "MIGRATION_TRANSPORT_LOST",
  transportErrorMessage: "upload stalled: connection reset by peer",
  transportLostAt: minutesAgo(18),
  transportProvisionedAt: minutesAgo(24),
  transportControlRegisteredAt: minutesAgo(21),
  sourceQuiescedAt: minutesAgo(22),
  readyAt: minutesAgo(21),
  flippedAt: null,
  completedAt: null,
  createdAt: minutesAgo(25),
  updatedAt: minutesAgo(18),
  initiatedBy: { id: OWNER.id, name: OWNER.name, displayName: OWNER.displayName },
  retryOfMigrationId: null,
  triggeredByAgentId: null,
  retryComparison: null,
  dismissedAt: null,
};

/** The same move, failed over the size limit with the sizes the source measured (bundleTooLargeTopEntries). */
const TOO_BIG: AgentMigrationNotice = {
  ...FAILED,
  failureReason: "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE",
  transportErrorCode: "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE",
  transportErrorMessage: "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=10737418241:maxBytes=10737418240"
    + `:topEntries=work%2F,${Math.round(4.3 * GIB)};wt-appshell%2F,${Math.round(0.7 * GIB)};wt-slock-quietrows%2F,${Math.round(0.6 * GIB)}`,
  readyAt: null,
  transportControlRegisteredAt: null,
};

function migrationFor(caseId: AgentMigrationSectionCaseId): AgentMigrationStatusResponse {
  const dismissed = caseId.startsWith("components.agent-migration-section.dismissed");
  return {
    migration: dismissed
      ? { ...FAILED, revision: FAILED.revision + 1, dismissedAt: minutesAgo(2), updatedAt: minutesAgo(2) }
      : FAILED,
  };
}

function primeMigrationSection(caseId: AgentMigrationSectionCaseId) {
  useServerStore.setState({
    current: {
      id: SERVER_ID,
      name: fixtureData.server.name,
      avatarUrl: null,
      slug: fixtureData.server.slug,
      ownerId: OWNER.id,
      onboardingAgentId: null,
      hideHumansFromMembers: false,
      plan: "pro",
      role: "owner",
    },
    billing: { plan: "pro", displayName: "Pro", serverPlan: "pro", source: "subscription" },
    loadingBilling: false,
    // The fixture host has no server to answer a reload.
    loadBilling: async () => {},
  } as never);
  useAuthStore.setState({ user: { id: OWNER.id, name: OWNER.name, displayName: OWNER.displayName, email: OWNER.email } } as never);
  useAgentStore.setState({ agents: [AGENT], agentActivities: {}, loading: false, loadAgents: async () => {} } as never);
  useMachineStore.setState({
    machines: MACHINES,
    loading: false,
    loadStatus: "loaded",
    loadError: false,
    loadMachines: async () => {},
  } as never);
  const response = migrationFor(caseId);
  const get = api.get.bind(api);
  api.get = (async (url: string, config?: unknown) => {
    if (url.split("?")[0] === `/agents/${AGENT.id}/migration`) return { data: response };
    return get(url, config as never);
  }) as typeof api.get;
}

const noop = () => {};
const noopAsync = async () => {};

export function AgentMigrationSectionCase({ caseId }: { caseId: AgentMigrationSectionCaseId }) {
  if (caseId.startsWith("components.agent-migration-dialog.targets")) return <AgentMigrationTargetsCase caseId={caseId} />;
  return <AgentMigrationSectionOrLeaveOutCase caseId={caseId} />;
}

function AgentMigrationSectionOrLeaveOutCase({ caseId }: { caseId: AgentMigrationSectionCaseId }) {
  useMemo(() => primeMigrationSection(caseId), [caseId]);
  if (caseId.startsWith("components.agent-migration-dialog.leave-out")) {
    return (
      <main data-visual-case={caseId} className="min-h-dvh bg-layer-canvas font-display text-foreground">
        <AgentMigrationDialog
          entry="retry"
          agent={AGENT}
          machines={MACHINES}
          sourceMachineId="mig-xxwork"
          initialTarget="mig-ex63"
          leaveOutCandidates={migrationLeaveOutCandidates(TOO_BIG, "mig-xxwork")}
          onClose={noop}
          onProRequired={noop}
          onStarted={noopAsync}
        />
      </main>
    );
  }
  return (
    <main className="min-h-dvh bg-layer-canvas p-6 font-display text-foreground">
      {/* The profile panel's column width; the section brings its own separator and inset. */}
      <div data-visual-case={caseId} className="w-[420px] bg-layer-canvas pb-2">
        <AgentMigrationSection agent={AGENT} />
      </div>
    </main>
  );
}

/** Kirby on hetzner-ex63-3, the source of the target cases. */
const TARGETS_AGENT = { ...AGENT, machineId: "mig-ex63" } as Agent;
const OLIVE = { id: OWNER.id, name: "olive", displayName: "Olive", email: OWNER.email };
const HOUR = 3_600_000;
const person = (id: string, displayName: string) => ({ type: "human" as const, id, name: displayName.toLowerCase(), displayName, avatarUrl: null });
const PEOPLE = { Tao: person("visual-human-tao", "Tao"), Miles: person("visual-human-miles", "Miles"), Remy: person("visual-human-remy", "Remy"), Noel: person("visual-human-noel", "Noel") };
/** Disk used, as a share of a 937 GiB disk. */
const diskUsed = (percent: number) => ({ availableBytes: Math.round(937 * GIB * (1 - percent / 100)), totalBytes: 937 * GIB });

interface TargetFixture {
  id: string;
  /** null: Olive's. */
  owner: keyof typeof PEOPLE | null;
  /** A Public Computer (no owner), attached by `owner`. */
  public?: true;
  agents: number;
  /** Claude's 5-hour and weekly windows, used share; "up": used up. */
  usage?: [number | "up", number | "up"];
  over?: Partial<Machine>;
  /** The Server's answer for it; ok when absent. */
  refused?: { code: string; detail?: string; owner?: keyof typeof PEOPLE | "self" };
  warning?: { code: string; detail: string; owner?: keyof typeof PEOPLE; resetAt?: string };
}

const TARGETS: TargetFixture[] = [
  { id: "olive-mbp", owner: null, agents: 2, usage: [0.38, 0.2], over: { os: "darwin", deviceClass: "laptop", runtimes: ["claude", "codex"], diskStatus: diskUsed(40) } },
  { id: "olive-studio", owner: null, agents: 5, usage: [0.15, 0.1], over: { os: "darwin", deviceClass: "desktop", runtimes: ["claude", "codex", "antigravity"], diskStatus: diskUsed(31) } },
  {
    id: "olive-pi", owner: null, agents: 1, usage: [0, "up"], over: { runtimes: ["claude"], diskStatus: diskUsed(58) },
    warning: { code: "TARGET_RUNTIME_NOT_READY", detail: "usage_limit", resetAt: new Date(NOW + 6 * 24 * HOUR).toISOString() },
  },
  { id: "lab-gpu-1", owner: "Remy", agents: 0, usage: [0.6, 0.3], over: { runtimes: ["claude", "antigravity"], diskStatus: diskUsed(12) } },
  { id: "shared-ci", owner: "Tao", public: true, agents: 2, usage: [0.5, 0.4], over: { description: "Team CI runner", runtimes: ["claude", "codex"], diskStatus: diskUsed(64) } },
  { id: "tao-workstation", owner: "Tao", agents: 4, usage: [0.1, 0.05], over: { description: "Tao's build box, ask before using", runtimes: ["claude"], diskStatus: diskUsed(22) } },
  { id: "hetzner-ax102-2", owner: "Miles", agents: 9, usage: [0.3, 0.2], over: { diskStatus: { availableBytes: Math.round(1.9 * GIB), totalBytes: 1880 * GIB } } },
  { id: "miles-dev", owner: "Miles", agents: 1, over: { diskStatus: diskUsed(41) }, warning: { code: "TARGET_RUNTIME_NOT_READY", detail: "signed_out", owner: "Miles" } },
  { id: "qa-runner", owner: "Noel", agents: 3, over: { runtimes: ["codex"], diskStatus: diskUsed(47) }, refused: { code: "COMPUTER_CAPABILITY_INSUFFICIENT", detail: "runtime_missing", owner: "Noel" } },
  {
    id: "olive-old-laptop", owner: null, agents: 0,
    over: { status: "offline", os: "darwin", deviceClass: "laptop", diskStatus: null, memoryStatus: null, lastHeartbeat: new Date(NOW - 2 * HOUR).toISOString() },
    refused: { code: "TARGET_COMPUTER_OFFLINE", owner: "self" },
  },
  { id: "tao-nuc", owner: "Tao", agents: 1, over: { diskStatus: diskUsed(35) }, refused: { code: "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED", owner: "Tao" } },
  { id: "remy-mini", owner: "Remy", agents: 0, over: { runtimes: [], diskStatus: diskUsed(9) }, refused: { code: "COMPUTER_CAPABILITY_INSUFFICIENT", detail: "runtime_missing", owner: "Remy" } },
];
const FEW = new Set(["olive-studio", "tao-workstation", "olive-old-laptop"]);
/** The order the Server lists them in: the order they were attached, mixed. */
const ATTACHED = ["tao-workstation", "shared-ci", "olive-old-laptop", "olive-studio", "hetzner-ax102-2", "miles-dev", "olive-pi", "lab-gpu-1", "remy-mini", "olive-mbp", "qa-runner", "tao-nuc"];

function targetMachine(target: TargetFixture): Machine {
  const owner = target.owner ? PEOPLE[target.owner] : person(OLIVE.id, "Olive");
  return machine(target.id, target.id, {
    hostProvider: target.over?.os === "darwin" ? null : "hetzner",
    computerAttachedByCurrentUser: target.owner === null,
    controlledByCurrentUser: target.owner === null,
    userId: owner.id,
    ownerUserId: target.public ? null : owner.id,
    owner: target.public ? null : owner,
    creator: owner,
    lastHeartbeat: new Date(NOW - 20_000).toISOString(),
    memoryStatus: { availableBytes: 20 * GIB, totalBytes: 64 * GIB },
    ...target.over,
  });
}

function usageSnapshot(index: number, use: [number | "up", number | "up"]): RuntimeAccountUsageSnapshot {
  const window = (id: string, label: string, value: number | "up", resetsAt: string) => (value === "up"
    ? { id, label, status: "limit_reached" as const, usedRatio: 1, resetsAt }
    : { id, label, status: "ok" as const, usedRatio: value, resetsAt });
  return {
    protocolVersion: 2,
    provider: "claude",
    collectedAt: new Date(NOW - 60_000).toISOString(),
    staleAfter: new Date(NOW + 30 * 60_000).toISOString(),
    collectorVersion: "visual",
    sourceVersion: "visual",
    accounts: [{
      accountKey: index.toString(16).padStart(2, "0").padEnd(64, "a"),
      planLabel: "Claude Max",
      health: "ok",
      windows: [
        window("five-hour", "Current session", use[0], new Date(NOW + 3 * HOUR).toISOString()),
        window("week", "Current week (all models)", use[1], new Date(NOW + 6.5 * 24 * HOUR).toISOString()),
      ],
    }],
  } as RuntimeAccountUsageSnapshot;
}

const ownerOf = (owner: keyof typeof PEOPLE | "self" | undefined) => (owner === undefined || owner === "self"
  ? { kind: "self" as const }
  : { kind: "machineOwner" as const, userId: PEOPLE[owner].id, name: owner });

/**
 * targets-phone-runtimes: more runtimes on some computers, pi and pi-sdk both
 * (one Pi in the filter). olive-studio has seven, each its own mark: its row
 * shows five and +2, and its info wraps under them where the row is narrow
 * (#proj-mobile:#533); tao-workstation has two.
 */
const MORE_RUNTIMES: Record<string, string[]> = {
  "olive-studio": ["claude", "codex", "antigravity", "pi", "kimi-sdk", "grok", "opencode"],
  "lab-gpu-1": ["claude", "antigravity", "pi-sdk", "builtin", "grok"],
  "tao-workstation": ["claude", "opencode"],
};

function primeTargets(caseId: AgentMigrationSectionCaseId): Machine[] {
  const targets = (caseId === "components.agent-migration-dialog.targets-few" ? TARGETS.filter((target) => FEW.has(target.id)) : [...TARGETS])
    .map((target) => (caseId === "components.agent-migration-dialog.targets-phone-runtimes" && MORE_RUNTIMES[target.id]
      ? { ...target, over: { ...target.over, runtimes: MORE_RUNTIMES[target.id] } }
      : target))
    .sort((a, b) => ATTACHED.indexOf(a.id) - ATTACHED.indexOf(b.id));
  const source = machine("mig-ex63", "hetzner-ex63-3", { ownerUserId: OLIVE.id, owner: person(OLIVE.id, "Olive"), diskStatus: diskUsed(50) });
  const machines = [source, ...targets.map(targetMachine)];
  // Raft Desktop on olive-mbp: its Computer reports olive-mbp's machine id (This device).
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = {
    computer: { getStatus: async () => ({ servers: [{ serverSlug: fixtureData.server.slug, machineId: "olive-mbp" }] }) },
  };
  primeMigrationSection("components.agent-migration-dialog.leave-out");
  useAuthStore.setState({ user: OLIVE } as never);
  const agent = TARGETS_AGENT;
  const others = targets.flatMap((target) => Array.from({ length: target.agents }, (_, index) => ({
    ...AGENT, id: `visual-mig-${target.id}-${index}`, name: `${target.id}-${index}`, displayName: `${target.id} ${index}`, machineId: target.id,
  }) as Agent));
  useAgentStore.setState({ agents: [agent, ...others], agentActivities: {}, loading: false, loadAgents: async () => {} } as never);
  useMachineStore.setState({ machines, loading: false, loadStatus: "loaded", loadError: false, loadMachines: async () => {} } as never);
  runtimeAccountUsageClient.clear();
  targets.forEach((target, index) => {
    if (target.usage) runtimeAccountUsageClient.storeSnapshot(SERVER_ID, target.id, "claude", usageSnapshot(index, target.usage));
  });
  const answer: AgentMigrationTargetsResponse = {
    targets: targets.map((target) => ({
      machineId: target.id,
      eligibility: target.refused
        ? { ok: false, reasons: [{ code: target.refused.code, blocking: true, owner: ownerOf(target.refused.owner), ...(target.refused.detail ? { detail: target.refused.detail } : {}) } as AgentMigrationTargetReason] }
        : {
            ok: true,
            reasons: target.warning
              ? [{ code: target.warning.code, blocking: false, detail: target.warning.detail, owner: ownerOf(target.warning.owner), ...(target.warning.resetAt ? { resetAt: target.warning.resetAt } : {}) } as AgentMigrationTargetReason]
              : [],
          },
    })),
  };
  const get = api.get.bind(api);
  api.get = (async (url: string, config?: unknown) => {
    if (url.split("?")[0] === `/agents/${AGENT.id}/migration-targets`) return { data: answer };
    return get(url, config as never);
  }) as typeof api.get;
  return machines;
}

function AgentMigrationTargetsCase({ caseId }: { caseId: AgentMigrationSectionCaseId }) {
  const machines = useMemo(() => primeTargets(caseId), [caseId]);
  return (
    <main data-visual-case={caseId} className="min-h-dvh bg-layer-canvas font-display text-foreground">
      <AgentMigrationDialog
        entry="agent_panel"
        agent={TARGETS_AGENT}
        machines={machines}
        sourceMachineId="mig-ex63"
        hostedAvailable
        onClose={noop}
        onProRequired={noop}
        onStarted={noopAsync}
      />
    </main>
  );
}
