// The profile's last-migration row (#wg-agent-migration task #22): a failed move between computers
// can be closed with its ×, which sends the ref and revision the row shows and then re-reads the
// status; a refusal says why and re-reads too. A completed move has no ×.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { LastMigration } from "../src/components/agentMigration/LastMigration";
import type { AgentMigrationNotice } from "../src/components/agentMigration/realtime";

const fixture = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));

const AGENT_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const REF = "mig_AAAAAAAAAAAAAAAAAAAAAA";

function notice(overrides: Partial<AgentMigrationNotice> = {}): AgentMigrationNotice {
  return {
    agentId: AGENT_ID,
    migrationRef: REF,
    state: "failed",
    revision: 7,
    targetKind: "computer",
    sourceMachineId: "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182",
    targetMachineId: "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293",
    failureReason: "MIGRATION_TRANSPORT_LOST",
    abortedAt: "2026-11-20T10:00:00.000Z",
    createdAt: "2026-11-20T09:50:00.000Z",
    updatedAt: "2026-11-20T10:00:00.000Z",
    dismissedAt: null,
    ...overrides,
  };
}

const onRefresh = vi.fn(async () => {});

function renderRow(value: AgentMigrationNotice) {
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <LastMigration notice={value} agentName="Atlas" machines={[]} onShowCancel={() => {}} onRefresh={onRefresh} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => cleanup());

test("closing a failed move sends the row's ref and revision, then re-reads the status", async () => {
  fixture.post.mockResolvedValue({ data: { migration: notice({ revision: 8, dismissedAt: "2026-11-22T00:00:00.000Z" }) } });
  renderRow(notice());
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  expect(fixture.post).toHaveBeenCalledWith(`/agents/${AGENT_ID}/migration/dismiss`, { migrationRef: REF, expectedRevision: 7 });
  expect(screen.queryByTestId("agent-last-migration-dismiss-error")).toBeNull();
});

test("a refused close says why and re-reads the status", async () => {
  fixture.post.mockRejectedValue({
    response: { status: 409, data: { code: "MIGRATION_SUPERSEDED", error: "This is no longer the agent's latest migration" } },
  });
  renderRow(notice());
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  const error = await screen.findByTestId("agent-last-migration-dismiss-error");
  expect(error.textContent).toContain("A newer migration started after this one.");
});

test("a completed move has no close button", () => {
  renderRow(notice({ state: "completed", completedAt: "2026-11-20T10:00:00.000Z", failureReason: null, abortedAt: null }));
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
});
