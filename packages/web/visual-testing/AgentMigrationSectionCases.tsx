import { useMemo } from "react";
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

export const AGENT_MIGRATION_SECTION_CASE_IDS = [
  "components.agent-migration-section.failed-dismissible",
  "components.agent-migration-section.failed-dismissible-dark",
  "components.agent-migration-section.dismissed",
  "components.agent-migration-section.dismissed-dark",
  "components.agent-migration-dialog.leave-out",
  "components.agent-migration-dialog.leave-out-dark",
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
