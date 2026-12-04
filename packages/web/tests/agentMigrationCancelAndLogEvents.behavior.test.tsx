// Cancel a running move, and the migration log's links (cindyz, 2026-11-22): the cancel confirm records
// one agent_migration_cancel_dialog_opened (hosted or not) and at most one agent_migration_cancel_dialog_closed
// (`confirmed` once the request was accepted, `failed` when it was refused, else `kept`); each View migration
// log link records agent_migration_log_opened with where it was. No agent, computer or server id.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { AgentMigrationCancelDialog } from "../src/components/agentMigration/AgentMigrationCancelDialog";
import { AgentMigrationSection } from "../src/components/agentMigration/AgentMigrationSection";
import { ComputerMigrationLogLink } from "../src/features/computer/ComputerMigrationLogLink";
import type { AgentMigrationNotice } from "../src/components/agentMigration/realtime";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { useMachineStore } from "../src/store/machineStore";
import type { Agent } from "../src/store/agentStore";
import type { Machine } from "../src/store/machineStore";

const fixture = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  trackEvent: vi.fn(),
  toMigrationLog: vi.fn(),
  /** What the section's status read says now (useAgentMigrationStatus is mocked). */
  migration: null as unknown,
}));
vi.mock("../src/api/client", () => ({ default: fixture.api }));
vi.mock("../src/analytics/track", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/analytics/track")>()),
  trackEvent: fixture.trackEvent,
  getProductEventServerId: () => "server-1",
}));
vi.mock("../src/hooks/useAppNavigate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/hooks/useAppNavigate")>()),
  useAppNavigate: () => ({ toMigrationLog: fixture.toMigrationLog }),
}));
// No migration under way unless a test sets one: the section shows its links and Move.
vi.mock("../src/components/agentMigration/useAgentMigrationStatus", () => ({
  useAgentMigrationStatus: () => ({ model: { migration: fixture.migration }, error: null, refresh: async () => {} }),
}));
vi.mock("../src/components/agentMigration/useHostedMigrationAvailable", () => ({ useHostedMigrationAvailable: () => false }));

const AGENT_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const SOURCE_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const TARGET_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";

const agent = { id: AGENT_ID, name: "atlas", displayName: "Atlas", runtime: "custom", machineId: SOURCE_ID, executionMode: "byoc" } as unknown as Agent;
const machine = (id: string, name: string) => ({ id, name, status: "online", runtimes: [], isComputer: true }) as unknown as Machine;
const machines = [machine(SOURCE_ID, "Source"), machine(TARGET_ID, "Target")];

function notice(overrides: Partial<AgentMigrationNotice> = {}): AgentMigrationNotice {
  return { agentId: AGENT_ID, migrationRef: "mig_x", state: "prep", revision: 3, sourceMachineId: SOURCE_ID, targetKind: "computer", targetMachineId: TARGET_ID, ...overrides } as AgentMigrationNotice;
}

const onClose = vi.fn();
const onRefresh = vi.fn(async () => {});

function renderCancelDialog(migration = notice()) {
  return render(
    <StrictMode>
      <TestIntlProvider>
        <AgentMigrationCancelDialog agentId={AGENT_ID} notice={migration} machines={machines} onClose={onClose} onRefresh={onRefresh} />
      </TestIntlProvider>
    </StrictMode>,
  );
}

function sent(prefix: string): Array<[string, Record<string, unknown>]> {
  return fixture.trackEvent.mock.calls
    .filter(([event]) => String(event).startsWith(prefix))
    .map(([event, properties]) => [event as string, properties as Record<string, unknown>]);
}
const cancelEvents = () => sent("agent_migration_cancel_dialog_");
const logEvents = () => sent("agent_migration_log_");

function seedServer(plan: string) {
  useServerStore.setState({
    current: { id: "server-1", slug: "acme", name: "Acme", plan, role: "owner" } as Server,
    billing: { plan, usage: { humans: 1, agents: 1, universalSeats: 1 } } as never,
    loadBilling: async () => {},
  });
  useMachineStore.setState({ machines });
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.migration = null;
  fixture.api.get.mockResolvedValue({ data: {} });
});
afterEach(() => {
  cleanup();
  useServerStore.setState(useServerStore.getInitialState(), true);
  useMachineStore.setState(useMachineStore.getInitialState(), true);
});

test("opening records whether it is a move to the cloud, once under StrictMode, with no ids", () => {
  renderCancelDialog(notice({ targetKind: "hosted", targetMachineId: null }));
  expect(cancelEvents()).toEqual([["agent_migration_cancel_dialog_opened", { hosted: true }]]);
  expect(fixture.trackEvent.mock.calls[0]![2]).toEqual({ serverId: "server-1" });
});

test("Keep migrating records one kept", () => {
  renderCancelDialog();
  fireEvent.click(screen.getByRole("button", { name: "Keep migrating" }));
  fireEvent.click(screen.getByRole("button", { name: "Keep migrating" }));
  expect(onClose).toHaveBeenCalled();
  expect(cancelEvents()).toEqual([
    ["agent_migration_cancel_dialog_opened", { hosted: false }],
    ["agent_migration_cancel_dialog_closed", { hosted: false, outcome: "kept" }],
  ]);
});

test("an accepted cancel records confirmed before the re-read, and no kept after it", async () => {
  fixture.api.post.mockResolvedValue({ data: {} });
  let resolveRefresh!: () => void;
  onRefresh.mockReturnValueOnce(new Promise<void>((resolve) => { resolveRefresh = resolve; }));
  renderCancelDialog();
  fireEvent.click(screen.getByRole("button", { name: "Cancel migration" }));
  await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  expect(fixture.api.post).toHaveBeenCalledWith(`/agents/${AGENT_ID}/migration/cancel`, { migrationRef: "mig_x", expectedRevision: 3 });
  // Recorded already: the re-read may make the section stop rendering the dialog.
  expect(cancelEvents().slice(1)).toEqual([["agent_migration_cancel_dialog_closed", { hosted: false, outcome: "confirmed" }]]);
  resolveRefresh();
  // ConfirmDialog then closes it through onClose: no kept.
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(cancelEvents().slice(1)).toEqual([["agent_migration_cancel_dialog_closed", { hosted: false, outcome: "confirmed" }]]);
});

test("Escape records one kept", () => {
  renderCancelDialog();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(cancelEvents().slice(1)).toEqual([["agent_migration_cancel_dialog_closed", { hosted: false, outcome: "kept" }]]);
});

const STALE = { response: { status: 409, data: { code: "MIGRATION_REVISION_STALE" } } };

test("a stale revision retried with the re-read one records one confirmed, no failed", async () => {
  fixture.api.post.mockRejectedValueOnce(STALE).mockResolvedValueOnce({ data: {} });
  fixture.api.get.mockResolvedValue({ data: { migration: notice({ revision: 4 }) } });
  renderCancelDialog();
  fireEvent.click(screen.getByRole("button", { name: "Cancel migration" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(fixture.api.post).toHaveBeenNthCalledWith(2, `/agents/${AGENT_ID}/migration/cancel`, { migrationRef: "mig_x", expectedRevision: 4 });
  expect(cancelEvents().slice(1)).toEqual([["agent_migration_cancel_dialog_closed", { hosted: false, outcome: "confirmed" }]]);
});

test("stale revisions until the retries run out record one failed", async () => {
  fixture.api.post.mockRejectedValue(STALE);
  fixture.api.get.mockResolvedValue({ data: { migration: notice({ revision: 4 }) } });
  renderCancelDialog();
  fireEvent.click(screen.getByRole("button", { name: "Cancel migration" }));
  await screen.findByText(/The migration moved on before your request went through/);
  expect(fixture.api.post).toHaveBeenCalledTimes(3);
  expect(cancelEvents().slice(1)).toEqual([["agent_migration_cancel_dialog_closed", { hosted: false, outcome: "failed" }]]);
});

test("a refused cancel records failed, and closing it after the error records nothing more", async () => {
  fixture.api.post.mockRejectedValue({ response: { status: 500, data: { code: "INTERNAL" } } });
  renderCancelDialog();
  fireEvent.click(screen.getByRole("button", { name: "Cancel migration" }));
  await screen.findByText(/Couldn't cancel the migration/);
  expect(onClose).not.toHaveBeenCalled();
  expect(cancelEvents().slice(1)).toEqual([["agent_migration_cancel_dialog_closed", { hosted: false, outcome: "failed" }]]);
  fireEvent.click(screen.getByRole("button", { name: "Keep migrating" }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(cancelEvents().slice(1)).toEqual([["agent_migration_cancel_dialog_closed", { hosted: false, outcome: "failed" }]]);
});

test("a dialog the section stops rendering records no close", () => {
  const { unmount } = renderCancelDialog();
  unmount();
  expect(cancelEvents()).toEqual([["agent_migration_cancel_dialog_opened", { hosted: false }]]);
});

function sectionTree() {
  return (
    <MemoryRouter>
      <TestIntlProvider>
        <AgentMigrationSection agent={agent} />
      </TestIntlProvider>
    </MemoryRouter>
  );
}

function renderSection() {
  return render(sectionTree());
}

test("the agent profile's log link records agent_panel", () => {
  seedServer("pro");
  renderSection();
  fireEvent.click(screen.getByTestId("agent-migration-log-link"));
  expect(fixture.toMigrationLog).toHaveBeenCalledWith({ agent: AGENT_ID });
  expect(logEvents()).toEqual([["agent_migration_log_opened", { entry: "agent_panel" }]]);
});

test("the log link under the Free upgrade banner records upgrade_banner", () => {
  seedServer("free");
  renderSection();
  expect(screen.getByTestId("agent-migration-upgrade-banner")).toBeTruthy();
  fireEvent.click(screen.getByTestId("agent-migration-log-link"));
  expect(fixture.toMigrationLog).toHaveBeenCalledWith({ agent: AGENT_ID });
  expect(logEvents()).toEqual([["agent_migration_log_opened", { entry: "upgrade_banner" }]]);
});

test("a confirm whose move stopped being cancellable does not reopen by itself for a later move", () => {
  seedServer("pro");
  fixture.migration = notice();
  const { rerender } = renderSection();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Keep migrating" })).toBeTruthy();
  // Canceled elsewhere: the confirm goes away with no close.
  fixture.migration = notice({ state: "cancel_requested_pre_flip", revision: 4 });
  rerender(sectionTree());
  expect(screen.queryByRole("button", { name: "Keep migrating" })).toBeNull();
  // A new cancellable move: no confirm without a click, no second opening.
  fixture.migration = notice({ migrationRef: "mig_y", revision: 1 });
  rerender(sectionTree());
  expect(screen.queryByRole("button", { name: "Keep migrating" })).toBeNull();
  expect(cancelEvents()).toEqual([["agent_migration_cancel_dialog_opened", { hosted: false }]]);
});

test("a computer's log link records computer", () => {
  seedServer("pro");
  render(
    <TestIntlProvider>
      <ComputerMigrationLogLink machineId={SOURCE_ID} />
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByTestId("machine-migration-log-link"));
  expect(fixture.toMigrationLog).toHaveBeenCalledWith({ computer: SOURCE_ID });
  expect(logEvents()).toEqual([["agent_migration_log_opened", { entry: "computer" }]]);
});
