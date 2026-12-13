// #wg-agent-migration:#26: after a move over the size limit, the dialog offers
// "Don't move these paths": the largest paths the failed move measured, plus typed
// ones. The chosen paths go on the start as `leaveOut`; MEMORY.md and notes/
// are refused in place; Enter in the path box adds it and never starts the move.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { AgentMigrationDialog } from "../src/components/agentMigration/AgentMigrationDialog";
import { migrationLeaveOutCandidates } from "../src/components/agentMigration/leaveOut";
import type { LeaveOutCandidate } from "../src/components/agentMigration/leaveOut";
import type { AgentMigrationNotice } from "../src/components/agentMigration/realtime";
import type { Agent } from "../src/store/agentStore";
import type { Machine } from "../src/store/machineStore";

const fixture = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn(), patch: vi.fn() },
}));
vi.mock("../src/api/client", () => ({ default: fixture.api }));

const AGENT_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const SOURCE_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const TARGET_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const GIB = 1024 ** 3;

const agent = { id: AGENT_ID, name: "kirby", displayName: "Kirby", runtime: "custom", machineId: SOURCE_ID, executionMode: "byoc" } as unknown as Agent;
const machine = (id: string, name: string) => ({ id, name, status: "online", runtimes: ["custom"], isComputer: true }) as unknown as Machine;
const machines = [machine(SOURCE_ID, "homura"), machine(TARGET_ID, "hetzner-ex63-3")];

const TOO_BIG = "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=10737418241:maxBytes=10737418240"
  + `:topEntries=work%2F,${Math.round(4.3 * GIB)};wt-appshell%2F,${Math.round(0.7 * GIB)};other%2F,${Math.round(0.6 * GIB)}`;

function failedNotice(over: Partial<AgentMigrationNotice> = {}): AgentMigrationNotice {
  return {
    agentId: AGENT_ID,
    migrationRef: "mig_x",
    state: "failed",
    revision: 3,
    sourceMachineId: SOURCE_ID,
    targetKind: "computer",
    targetMachineId: TARGET_ID,
    failureReason: "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE",
    abortReason: null,
    transportErrorCode: "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE",
    transportErrorMessage: TOO_BIG,
    flippedAt: null,
    createdAt: "2026-11-26T09:00:00Z",
    updatedAt: "2026-11-26T09:30:00Z",
    ...over,
  } as AgentMigrationNotice;
}

function renderDialog(candidates: readonly LeaveOutCandidate[] | null) {
  return render(
    <MemoryRouter>
      <TestIntlProvider>
        <AgentMigrationDialog
          entry="retry"
          agent={agent}
          machines={machines}
          sourceMachineId={SOURCE_ID}
          initialTarget={TARGET_ID}
          leaveOutCandidates={candidates}
          onClose={vi.fn()}
          onProRequired={vi.fn()}
          onStarted={vi.fn(async () => {})}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.api.get.mockResolvedValue({ data: {} });
  fixture.api.post.mockResolvedValue({ data: { migrationRef: "mig_y", state: "prep", sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID } });
});
afterEach(() => cleanup());

test("the candidates are the failed move's largest paths, without the unnamed rest", () => {
  expect(migrationLeaveOutCandidates(failedNotice(), SOURCE_ID)).toEqual([
    { path: "work/", sizeBytes: Math.round(4.3 * GIB) },
    { path: "wt-appshell/", sizeBytes: Math.round(0.7 * GIB) },
  ]);
});

test("not offered for another failure, a move from another computer, or a move to the cloud", () => {
  expect(migrationLeaveOutCandidates(failedNotice({ transportErrorCode: "MIGRATION_TRANSPORT_LOST", failureReason: "MIGRATION_TRANSPORT_LOST", transportErrorMessage: "reset" }), SOURCE_ID)).toBeNull();
  expect(migrationLeaveOutCandidates(failedNotice(), TARGET_ID)).toBeNull();
  expect(migrationLeaveOutCandidates(failedNotice({ targetKind: "hosted", targetMachineId: null }), SOURCE_ID)).toBeNull();
  expect(migrationLeaveOutCandidates(failedNotice({ state: "completed" }), SOURCE_ID)).toBeNull();
  expect(migrationLeaveOutCandidates(null, SOURCE_ID)).toBeNull();
});

test("notes/ and MEMORY.md are never offered", () => {
  const raw = `MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=2:maxBytes=1:topEntries=notes%2F,${9 * GIB};MEMORY.md,${GIB};work%2F,${GIB}`;
  expect(migrationLeaveOutCandidates(failedNotice({ transportErrorMessage: raw }), SOURCE_ID)?.map((c) => c.path)).toEqual(["work/"]);
});

test("the dialog shows no picker without candidates", () => {
  renderDialog(null);
  expect(screen.queryByTestId("agent-migration-leave-out")).toBeNull();
});

test("picked and typed paths are sent as leaveOut; Enter adds a path without starting the move", async () => {
  renderDialog(migrationLeaveOutCandidates(failedNotice(), SOURCE_ID));
  expect(screen.getByText("4.3 GiB before compression")).toBeTruthy();
  // A standing rule, and where what is left out stays: the source computer's 7-day migration backup.
  const description = screen.getByText(/raftbackupignore\.user/).textContent ?? "";
  expect(description).toContain("every later one");
  expect(description).toContain("stay on homura in the migration backup for 7 days");
  fireEvent.click(screen.getByRole("checkbox", { name: "work/" }));
  const input = screen.getByTestId("agent-migration-leave-out-input");
  fireEvent.change(input, { target: { value: "**/drizzle" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(fixture.api.post).not.toHaveBeenCalled();
  expect((screen.getByRole("checkbox", { name: "**/drizzle" }) as HTMLElement).getAttribute("aria-checked")).toBe("true");
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() => expect(fixture.api.post).toHaveBeenCalledWith(`/agents/${AGENT_ID}/migrate`, {
    targetComputer: TARGET_ID,
    preflight: "v1",
    leaveOut: ["work/", "**/drizzle"],
  }));
});

test("MEMORY.md and notes/ are refused in place; nothing picked sends no leaveOut", async () => {
  renderDialog([]);
  const input = screen.getByTestId("agent-migration-leave-out-input");
  fireEvent.change(input, { target: { value: "notes/" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(screen.getByTestId("agent-migration-leave-out-error").textContent).toContain("always move");
  fireEvent.change(input, { target: { value: "wt-*/" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(screen.getByTestId("agent-migration-leave-out-error").textContent).toContain("inside the workspace");
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() => expect(fixture.api.post).toHaveBeenCalledWith(`/agents/${AGENT_ID}/migrate`, { targetComputer: TARGET_ID, preflight: "v1" }));
});
