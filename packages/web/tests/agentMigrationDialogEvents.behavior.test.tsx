// Move to another computer (cindyz, 2026-11-22): the dialog records one agent_migration_dialog_opened
// (where from) and at most one agent_migration_dialog_closed with the targets it offered at that moment:
// `started` only after the migrate request succeeded, never a `dismissed` after it. No agent or computer id.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { AgentMigrationDialog } from "../src/components/agentMigration/AgentMigrationDialog";
import type { AgentMigrationDialogEntry } from "../src/analytics/agentMigrationDialog";
import type { Agent } from "../src/store/agentStore";
import type { Machine } from "../src/store/machineStore";

const fixture = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  trackEvent: vi.fn(),
}));
vi.mock("../src/api/client", () => ({ default: fixture.api }));
vi.mock("../src/analytics/track", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/analytics/track")>()),
  trackEvent: fixture.trackEvent,
  getProductEventServerId: () => "server-1",
}));

const AGENT_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const SOURCE_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const TARGET_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const OFFLINE_ID = "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829304";

const agent = { id: AGENT_ID, name: "atlas", displayName: "Atlas", runtime: "custom", machineId: SOURCE_ID, executionMode: "byoc" } as unknown as Agent;
const machine = (id: string, name: string, status: string) => ({ id, name, status, runtimes: ["custom"], isComputer: true }) as unknown as Machine;
const machines = [machine(SOURCE_ID, "Source", "online"), machine(TARGET_ID, "Target", "online"), machine(OFFLINE_ID, "Asleep", "offline")];

const onClose = vi.fn();
const onProRequired = vi.fn();
const onStarted = vi.fn(async () => {});

function dialog(entry: AgentMigrationDialogEntry, hostedAvailable: boolean) {
  return (
    <MemoryRouter>
      <TestIntlProvider>
        <AgentMigrationDialog
          entry={entry}
          agent={agent}
          machines={machines}
          sourceMachineId={SOURCE_ID}
          hostedAvailable={hostedAvailable}
          onClose={onClose}
          onProRequired={onProRequired}
          onStarted={onStarted}
        />
      </TestIntlProvider>
    </MemoryRouter>
  );
}

function renderDialog(entry: AgentMigrationDialogEntry = "agent_panel", hostedAvailable = false) {
  return render(dialog(entry, hostedAvailable));
}

/** One online target besides the source; the offline one is listed but not offered. */
const TARGETS = { target_count: 1, cloud_offered: false };

function sent(): Array<[string, Record<string, unknown>]> {
  return fixture.trackEvent.mock.calls
    .filter(([event]) => String(event).startsWith("agent_migration_dialog_"))
    .map(([event, properties]) => [event as string, properties as Record<string, unknown>]);
}

function submit() {
  fireEvent.submit(document.querySelector("form")!);
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.api.get.mockResolvedValue({ data: {} });
});
afterEach(() => cleanup());

test("opening records only where it opened from, with no ids", () => {
  renderDialog("computers_rack");
  expect(sent()).toEqual([["agent_migration_dialog_opened", { entry: "computers_rack" }]]);
  expect(fixture.trackEvent.mock.calls[0]![2]).toEqual({ serverId: "server-1" });
});

test("Cancel records one dismiss on the target choice", () => {
  renderDialog();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(sent().slice(1)).toEqual([["agent_migration_dialog_closed", { entry: "agent_panel", outcome: "dismissed", step: "choose_target", ...TARGETS }]]);
});

test("a started move records started after the request succeeded, and no dismiss after it", async () => {
  let resolvePost!: (value: unknown) => void;
  fixture.api.post.mockReturnValue(new Promise((resolve) => { resolvePost = resolve; }));
  renderDialog("action_card");
  submit();
  await waitFor(() => expect(fixture.api.post).toHaveBeenCalledWith(`/agents/${AGENT_ID}/migrate`, { targetComputer: TARGET_ID, preflight: "v1" }));
  // Clicked, not yet accepted: nothing about the close yet.
  expect(sent()).toHaveLength(1);
  resolvePost({ data: { migrationRef: "mig_x", state: "prep", sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID } });
  await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
  // The caller's close (or any later one) does not record a dismiss.
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(sent().slice(1)).toEqual([["agent_migration_dialog_closed", { entry: "action_card", outcome: "started", step: "choose_target", ...TARGETS }]]);
});

test("an agent placed at once records placed", async () => {
  fixture.api.post.mockResolvedValue({ data: { outcome: "placed_without_source", migrationRef: null, state: "completed", sourceMachineId: null, targetMachineId: TARGET_ID } });
  renderDialog();
  submit();
  await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
  expect(sent().slice(1)).toEqual([["agent_migration_dialog_closed", { entry: "agent_panel", outcome: "placed", step: "choose_target", ...TARGETS }]]);
});

test("a refused start, then Cancel, records one dismiss at the start error", async () => {
  fixture.api.post.mockRejectedValue({ response: { status: 409, data: { code: "TARGET_COMPUTER_OFFLINE", error: "offline" } } });
  renderDialog("retry");
  submit();
  await screen.findByRole("alert");
  expect(sent()).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(sent().slice(1)).toEqual([["agent_migration_dialog_closed", { entry: "retry", outcome: "dismissed", step: "start_error", ...TARGETS }]]);
});

test("the server saying Pro is required records pro_required, not a dismiss", async () => {
  fixture.api.post.mockRejectedValue({ response: { status: 402, data: { code: "MIGRATION_PRO_PLAN_REQUIRED", error: "Pro" } } });
  renderDialog("account_deletion");
  submit();
  await waitFor(() => expect(onProRequired).toHaveBeenCalledTimes(1));
  expect(sent().slice(1)).toEqual([["agent_migration_dialog_closed", { entry: "account_deletion", outcome: "pro_required", step: "choose_target", ...TARGETS }]]);
});

test("the cloud the caller's gate offers after opening is on the close, as the person saw it", () => {
  // useHostedMigrationAvailable starts false and turns true once its read answers.
  const { rerender } = renderDialog("account_deletion", false);
  rerender(dialog("account_deletion", true));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(sent()).toEqual([
    ["agent_migration_dialog_opened", { entry: "account_deletion" }],
    ["agent_migration_dialog_closed", { entry: "account_deletion", outcome: "dismissed", step: "choose_target", target_count: 1, cloud_offered: true }],
  ]);
});
