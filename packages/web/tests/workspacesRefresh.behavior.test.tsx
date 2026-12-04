import "./helpers/domSetup";

// #triage:#587 site 7: Computer details › Agent workspaces. The list is read by
// hand (a scan walks every workspace on the Computer), never on open. Refresh
// is an icon button beside the title on a desktop, absent on a phone (the
// page's pull reads it there). A press while a scan runs starts nothing; a
// failed scan says so with Retry and keeps the last list.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, test, vi } from "vitest";
import api from "../src/api/client";
import { WorkspacesSection } from "../src/features/computer/WorkspacesSection";
import { useMachineStore } from "../src/store/machineStore";
import type { MachineWorkspaceEntry } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { renderWithIntl } from "./helpers/intl";

const initialMachineState = useMachineStore.getState();
const initialServerState = useServerStore.getState();
const originalMatchMedia = window.matchMedia;

const server: Server = {
  id: "server-1", name: "Acme", avatarUrl: null, slug: "acme", ownerId: "user-owner",
  onboardingAgentId: null, hideHumansFromMembers: false, plan: "free", planDowngradedAt: null,
  role: "admin", createdAt: "2026-10-19T00:00:00.000Z",
};

const workspace = (name: string): MachineWorkspaceEntry => ({
  directoryName: name, agentName: name, agentStatus: "active", status: "active",
  totalSizeBytes: 1024, fileCount: 3, lastModified: "2026-11-20T00:00:00.000Z",
});

const PROMPT = "Select Refresh at the top right to read the workspace directories on this computer.";
const FAILED = "Couldn't read the workspaces on this computer.";

function setPhoneWidth(phone: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("max-width: 767px") ? phone : false,
      media: query, onchange: null,
      addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

// One deferred answer per scan, settled by the test.
let answers: Array<{ resolve: (rows: MachineWorkspaceEntry[]) => void; reject: (err: unknown) => void }>;
let get: ReturnType<typeof vi.spyOn>;
// Every scan is a person's Refresh, so it asks the Computer past its cached answer (#triage:#592).
const scans = () => get.mock.calls.filter(([url]) => String(url).endsWith("/machines/m1/workspaces?refresh=1")).length;
const refresh = () => screen.getByRole("button", { name: "Refresh workspaces" });

function renderSection() {
  return renderWithIntl(<WorkspacesSection machineId="m1" canManageMachines={false} />);
}

beforeEach(() => {
  setPhoneWidth(false);
  answers = [];
  useServerStore.setState({ current: server });
  get = vi.spyOn(api, "get").mockImplementation(() => new Promise((resolve, reject) => {
    answers.push({ resolve: (rows) => resolve({ data: rows } as never), reject });
  }) as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(window, "matchMedia", { writable: true, configurable: true, value: originalMatchMedia });
  useMachineStore.setState(initialMachineState, true);
  useServerStore.setState(initialServerState, true);
});

test("opening the section scans nothing and points at Refresh", () => {
  renderSection();
  assert.equal(scans(), 0);
  assert.ok(screen.getByText(PROMPT));
  assert.ok(refresh());
  assert.ok(screen.queryByRole("button", { name: /scan/i }) === null);
});

test("Refresh spins in place, a second press sends no second scan, the list replaces the prompt", async () => {
  renderSection();
  fireEvent.click(refresh());
  assert.equal(scans(), 1);
  assert.equal(refresh().getAttribute("aria-disabled"), "true");
  // The busy button ignores the press; the store's own guard is the next test.
  fireEvent.click(refresh());
  assert.equal(scans(), 1);
  assert.ok(screen.getByTestId("machine-workspaces-first-scan"));

  await act(async () => answers[0]!.resolve([workspace("Cindy")]));
  assert.ok(screen.getByText("Cindy"));
  assert.ok(screen.queryByText(PROMPT) === null);
  assert.notEqual(refresh().getAttribute("aria-disabled"), "true");
});

test("a concurrent scan from the store (the phone's pull) is not sent twice and waits on the first", async () => {
  const first = useMachineStore.getState().scanMachineWorkspaces("m1");
  let secondSettled = false;
  const second = useMachineStore.getState().scanMachineWorkspaces("m1").then(() => { secondSettled = true; });
  assert.equal(scans(), 1);
  await act(async () => {});
  assert.equal(secondSettled, false);
  await act(async () => answers[0]!.resolve([]));
  await Promise.all([first, second]);
  assert.equal(secondSettled, true);
});

test("a list read earlier is shown when the section opens again, with no scan", () => {
  useMachineStore.setState({ machineWorkspaces: { m1: [workspace("Cindy")] } });
  renderSection();
  assert.ok(screen.getByText("Cindy"));
  assert.ok(screen.queryByText(PROMPT) === null);
  assert.equal(scans(), 0);
});

test("a scan answer from a server the person has left is dropped", async () => {
  renderSection();
  fireEvent.click(refresh());
  act(() => useServerStore.setState({ current: { ...server, id: "server-2" } }));
  await act(async () => answers[0]!.resolve([workspace("Cindy")]));
  assert.ok(screen.queryByText("Cindy") === null);
});

test("when Retry succeeds focus moves to Refresh, not the page", async () => {
  renderSection();
  fireEvent.click(refresh());
  await act(async () => answers[0]!.reject(new Error("timeout")));
  const retry = screen.getByRole("button", { name: "Retry" });
  act(() => retry.focus());
  fireEvent.click(retry);
  await act(async () => answers[1]!.resolve([workspace("Cindy")]));
  assert.ok(screen.queryByTestId("machine-workspaces-error") === null);
  assert.equal(document.activeElement === refresh(), true);
});

test("a failed scan shows a warning with Retry and keeps the last list; Retry clears it", async () => {
  renderSection();
  fireEvent.click(refresh());
  await act(async () => answers[0]!.resolve([workspace("Cindy")]));

  fireEvent.click(refresh());
  await act(async () => answers[1]!.reject(new Error("timeout")));
  const banner = screen.getByTestId("machine-workspaces-error");
  assert.ok(banner.textContent?.includes(FAILED));
  assert.ok(screen.getByText("Cindy"));

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  assert.equal(scans(), 3);
  await act(async () => answers[2]!.resolve([workspace("Cindy"), workspace("Otter")]));
  assert.ok(screen.queryByTestId("machine-workspaces-error") === null);
  assert.ok(screen.getByText("Otter"));
});

test("a first scan that fails says so instead of showing nothing", async () => {
  renderSection();
  fireEvent.click(refresh());
  await act(async () => answers[0]!.reject(new Error("offline")));
  assert.ok(screen.getByTestId("machine-workspaces-error").textContent?.includes(FAILED));
  assert.ok(screen.queryByText(PROMPT) === null);
});

test("on a phone there is no Refresh button; the hint says to pull", () => {
  setPhoneWidth(true);
  renderSection();
  assert.ok(screen.queryByRole("button", { name: "Refresh workspaces" }) === null);
  assert.ok(screen.getByText("Pull down to read the workspace directories on this computer."));
  assert.equal(scans(), 0);
});

test("a workspace the Computer could not finish counting shows its size and count as lower bounds", async () => {
  renderSection();
  fireEvent.click(refresh());
  await act(async () => answers[0]!.resolve([{ ...workspace("Cindy"), partial: true }, workspace("Otter")]));
  assert.ok(screen.getByText("at least 3 files"));
  assert.ok(screen.getByText("at least 1.0 KB"));
  assert.equal(screen.getAllByText(/^at least /).length, 2);
  assert.ok(screen.getAllByText("3 files").length === 1);
});
