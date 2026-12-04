import { useMemo } from "react";
import { WORKER_V1_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { MachineWorkerRuntimesSection } from "../src/features/computer/MachineWorkerRuntimesSection";
import { useAuthStore } from "../src/store/authStore";
import type { Machine } from "../src/store/machineStore";
import { useMachineStore } from "../src/store/machineStore";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// Worker v1 step 2: the Computer page's "Runtimes for Workers" (MachineWorkerRuntimesSection),
// for Kirby. Two states, light and dark: a Public Computer the viewer connected (every member
// may change it; codex on; Make it mine), and an owned Computer the viewer may not change
// (the switches disabled; the line names the Owner). The real section over the machine store
// primed as the machine list leaves it. React only, no parity gate.

export const COMPUTER_WORKER_RUNTIMES_CASE_IDS = [
  "components.computers.worker-runtimes.public",
  "components.computers.worker-runtimes.public.dark",
  "components.computers.worker-runtimes.owned-read-only",
  "components.computers.worker-runtimes.owned-read-only.dark",
] as const;
export type ComputerWorkerRuntimesCaseId = (typeof COMPUTER_WORKER_RUNTIMES_CASE_IDS)[number];

export function isComputerWorkerRuntimesCase(caseId: string): caseId is ComputerWorkerRuntimesCaseId {
  return (COMPUTER_WORKER_RUNTIMES_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER_ID = fixtureData.server.id;
const OWNER = fixtureData.humans.owner;

function machineFor(caseId: ComputerWorkerRuntimesCaseId): Machine {
  const owned = caseId.includes("owned-read-only");
  return {
    id: "visual-wr-mac",
    name: "studio-mac",
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: null,
    runtimes: ["claude", "codex", "pi", "kimi-sdk"],
    hostname: "studio-mac",
    os: "darwin arm64",
    daemonVersion: "1.25.18",
    lastHeartbeat: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    isComputer: true,
    computerAttachedByCurrentUser: !owned,
    workerRuntimesTurnedOn: owned ? ["codex", "pi"] : ["codex"],
    canChangeWorkerRuntimes: !owned,
    workerRuntimesChangeBy: owned ? "owner_or_admin" : "any_member",
    ownerUserId: owned ? OWNER.id : null,
    owner: owned ? { type: "human", id: OWNER.id, name: OWNER.name, displayName: OWNER.displayName ?? OWNER.name, avatarUrl: null, gravatarHash: "" } : null,
  } as Machine;
}

function prime(caseId: ComputerWorkerRuntimesCaseId) {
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
      role: "member",
    },
    members: [],
  } as never);
  useAuthStore.setState({ user: { id: "visual-wr-viewer" } } as never);
  setServerFeatureFlagForTests(SERVER_ID, WORKER_V1_FEATURE_FLAG_KEY, true);
  useMachineStore.setState({ machines: [machineFor(caseId)] });
}

function Section() {
  const machine = useMachineStore((s) => s.machines[0]!);
  return <MachineWorkerRuntimesSection machine={machine} />;
}

export function ComputerWorkerRuntimesCase({ caseId }: { caseId: ComputerWorkerRuntimesCaseId }) {
  useMemo(() => prime(caseId), [caseId]);
  return (
    <main className="min-h-dvh bg-layer-canvas p-6 font-display text-foreground">
      <div data-visual-case={caseId} className="inline-block w-[560px] bg-layer-canvas">
        <Section />
      </div>
    </main>
  );
}
