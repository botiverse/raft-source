import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, render as rtlRender, screen } from "@testing-library/react";
import { useComputerUpgradeCard } from "../../../components/machine/useComputerUpgradeCard";
import { useMachineStore } from "../../../store/machineStore";
import type { Machine, MachineUpgradeRequest } from "../../../store/machineStore";
import { useServerStore } from "../../../store/serverStore";
import type { Server } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { ComputerServiceActionsCard } from "../ComputerServiceActionsCard";

const render: typeof rtlRender = (ui, options) => rtlRender(ui, { wrapper: TestIntlProvider, ...options });

const initialMachineState = useMachineStore.getState();
const initialServerState = useServerStore.getState();

afterEach(() => {
  cleanup();
  useMachineStore.setState(initialMachineState, true);
  useServerStore.setState(initialServerState, true);
});

const server = {
  id: "server-1",
  name: "Acme",
  avatarUrl: null,
  slug: "acme",
  ownerId: "user-owner",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "free",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-10-19T00:00:00.000Z",
} satisfies Server;

/** An online Linux Computer the server would upgrade from the web to 1.0.59. */
function computer(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "m1",
    name: "Build Box",
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: null,
    runtimes: [],
    hostname: "build-box",
    os: "linux x64",
    daemonVersion: "1.0.0",
    computerVersion: "1.0.57",
    lastHeartbeat: null,
    createdAt: "2026-10-19T00:00:00.000Z",
    isComputer: true,
    versionGate: null,
    remoteUpgradeSupported: true,
    computerUpgradeAvailable: true,
    computerBroadcastPolicy: {
      eligibility: "eligible",
      targetVersion: "1.0.59",
      targetRole: "independent_bugfix",
      migrationClass: "seamless",
      policyRevision: "rev-1",
      reasonCode: "eligible",
    },
    ...overrides,
  };
}

/** The Computer page's card, from the hook, as the app wires it. */
function Surfaces({ machine }: { machine: Machine }) {
  const upgrade = useComputerUpgradeCard(machine);
  return (
    <>
      <ComputerServiceActionsCard
        machine={machine}
        computerOperationProgress={null}
        handleComputerRestartClick={() => {}}
        canControl
        cardState={upgrade.cardState}
        versionTier={upgrade.versionTier}
        webUpgradeOn={upgrade.webUpgradeOn}
        upgradeRefusal={upgrade.upgradeRefusal}
        recommendRepair={upgrade.recommendRepair}
        upgradeRequest={upgrade.upgradeRequest}
        requestOutcomeStillTrue={upgrade.requestOutcomeStillTrue}
        upgradeFailureHint={upgrade.upgradeFailureHint}
        upgradeDiskFull={upgrade.upgradeDiskFull}
        handleRemoteUpgradeV2Click={upgrade.startUpgrade}
        computerFreshInstallCommands={{ install: "curl -fsSL https://raft.example/install.sh | sh" } as never}
        statusCommand={null}
        noResponseLine={null}
        releaseNotesForUpdate={null}
        windowsMachine={false}
        copiedCommand={null}
        handleCopy={() => {}}
        machineComputerCommands={null}
        terminalRestartCommand={null}
      />
    </>
  );
}

function renderFor(machine: Machine) {
  useServerStore.setState({ current: server, members: [] });
  useMachineStore.setState({ machines: [machine], latestComputerVersion: "1.0.59", computerUpgradeSubmitting: {} });
  return render(<Surfaces machine={machine} />);
}

function failedRequest(diskFull: MachineUpgradeRequest["diskFull"]): MachineUpgradeRequest {
  return {
    id: "req-1",
    targetVersion: "1.0.59",
    requestedAt: "2026-11-24T00:00:00.000Z",
    state: "failed",
    observedVersion: "1.0.57",
    reason: "disk_full: ...",
    resolvedAt: "2026-11-24T00:01:00.000Z",
    failureHint: null,
    diskFull,
  };
}

test("#140 disk_full with the Computer's sizes: says how much is needed and left, no install command", () => {
  renderFor(computer({ upgradeRequest: failedRequest({ neededBytes: 812_000_000, freeBytes: 300_000_000 }) }));
  const line = screen.getByTestId("computer-upgrade-request-outcome").textContent ?? "";
  assert.match(line, /out of disk space: the upgrade needs about 812\.0 MB free, 300\.0 MB is left\. Free up some space, then click Upgrade again\. Nothing was changed\./);
  assert.ok(screen.queryByTestId("computer-upgrade-failure-manual") === null, "the install command would fail the same way");
  assert.ok(screen.getByTestId("computer-upgrade-actions").textContent?.includes("1.0.59"), "Upgrade stays offered");
});

test("#140 disk_full from the installer (no sizes): the short sentence", () => {
  renderFor(computer({ upgradeRequest: failedRequest({}) }));
  assert.equal(
    screen.getByTestId("computer-upgrade-request-outcome").textContent,
    "This Computer is out of disk space. Free up some space, then click Upgrade again. Nothing was changed.",
  );
  assert.ok(screen.queryByTestId("computer-upgrade-failure-manual") === null, "no install command");
});

test("any other failure keeps the generic line and the install command", () => {
  renderFor(computer({ upgradeRequest: failedRequest(null) }));
  assert.match(screen.getByTestId("computer-upgrade-request-outcome").textContent ?? "", /didn't complete/);
  assert.ok(screen.getByTestId("computer-upgrade-failure-manual"));
});
