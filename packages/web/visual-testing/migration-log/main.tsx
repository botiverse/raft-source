import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import type { AgentMigrationLogEntry, AgentMigrationLogResponse } from "@botiverse/raft-shared";
import api from "../../src/api/client";
import { MigrationLogPage } from "../../src/components/agentMigration/log/MigrationLogPage";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAgentStore } from "../../src/store/agentStore";
import { useMachineStore } from "../../src/store/machineStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// The agent migration log with its filters set (#proj-chat:#62): the real page on
// fake data, no server, for local screenshots.
//   ?mode=light|dark&lang=en|zh-CN plus the page's own filter params, which it reads
//   from this URL: agent=kirby,atlas&computer=m-a,m-b&outcome=failed,canceled
// <html data-case-ready> is set once the log has loaded.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";

const entry = (over: Partial<AgentMigrationLogEntry>): AgentMigrationLogEntry => ({
  migrationRef: "mig_x", agentId: "kirby", sourceMachineId: "m-a", sourceMachineName: "armbian-1", targetKind: "computer",
  targetMachineId: "m-b", targetMachineName: "hetzner-ex63-3", initiatedBy: null, outcome: "completed",
  startedAt: "2026-11-20T10:00:00.000Z", endedAt: "2026-11-20T10:01:30.000Z", bytes: null, files: null, failureKind: null, failureCode: null,
  ...over,
});
const LOG: AgentMigrationLogResponse = {
  truncated: false,
  migrations: [
    entry({ migrationRef: "m1", startedAt: "2026-11-25T10:00:00.000Z" }),
    entry({ migrationRef: "m2", outcome: "failed", failureKind: "network", startedAt: "2026-11-26T10:00:00.000Z" }),
    entry({ migrationRef: "m3", agentId: "atlas", sourceMachineId: "m-b", sourceMachineName: "hetzner-ex63-3", targetMachineId: "m-a", targetMachineName: "armbian-1", outcome: "canceled", startedAt: "2026-11-27T10:00:00.000Z" }),
    entry({ migrationRef: "m4", agentId: "scout", sourceMachineId: "m-studio", sourceMachineName: "mac-studio-2", startedAt: "2026-11-28T10:00:00.000Z" }),
    entry({ migrationRef: "m5", agentId: "tenny", sourceMachineId: "m-b", sourceMachineName: "hetzner-ex63-3", targetMachineId: "m-studio", targetMachineName: "mac-studio-2", startedAt: "2026-11-29T10:00:00.000Z" }),
  ],
};
api.get = (async () => ({ data: LOG })) as unknown as typeof api.get;
const agent = (id: string, displayName: string, machineId: string) => ({ id, name: id, displayName, avatarUrl: null, machineId });
useAgentStore.setState({ agents: [agent("kirby", "Kirby", "m-b"), agent("atlas", "Atlas", "m-a"), agent("scout", "Scout", "m-b"), agent("tenny", "Tenny", "m-studio")] } as never);
useMachineStore.setState({ machines: [{ id: "m-a", name: "armbian-1" }, { id: "m-b", name: "hetzner-ex63-3" }, { id: "m-studio", name: "mac-studio-2" }] } as never);

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <div className="min-h-screen bg-layer-canvas">
        <MigrationLogPage />
      </div>
    </VisualTestingRoot>
  </StrictMode>,
);

function settle() {
  if (!document.querySelector('[data-testid="migration-log-stats"]')) return void requestAnimationFrame(settle);
  void document.fonts.ready.then(() => setTimeout(() => document.documentElement.setAttribute("data-case-ready", ""), 300));
}
const start = () => {
  render();
  requestAnimationFrame(settle);
};
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(start);
else start();
