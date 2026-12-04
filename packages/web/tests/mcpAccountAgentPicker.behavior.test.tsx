// The MCP App account agent picker (RFC 087 §7.2; design p:comp-picker, edit-notion, m-edit-notion):
// a shared account's "All agents" switch hides the list (Q7); each row says in words what it uses now
// and what choosing it does (R34); a personal edit can't choose an Agent the App is off for; an Agent
// in an external channel is marked (D8); search filters by name; the summary names who moves and who
// needs the App turned on.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { McpAccountAgentPicker } from "../src/components/settings/mcpApps/McpAccountAgentPicker";
import { mcpPickerAgents, mcpPickerSummary } from "../src/components/settings/mcpApps/mcpAccountAgentRows";
import type { McpPickerAccount, McpPickerAgent, McpPickerSummary, McpPickerValue } from "../src/components/settings/mcpApps/mcpAccountAgentRows";
import type { McpAppAccountAgent } from "../src/components/settings/mcpApps/mcpAppApi";

const THIS_ID = "c-this";
const PERSONAL: McpPickerAccount = { kind: "personal", connectionId: THIS_ID };
const SHARED: McpPickerAccount = { kind: "shared", connectionId: THIS_ID };

function row(agentId: string, overrides: Partial<McpAppAccountAgent> = {}): McpAppAccountAgent {
  return { agentId, inExternalChannels: false, appExplicitlyOff: false, appEnabled: true, personalAccount: null, sharedPin: null, ...overrides };
}

const STORE = [
  { id: "atlas", name: "atlas", displayName: "Atlas", description: "Engineering agent" },
  { id: "penny", name: "penny", displayName: "Penny", description: "Bob's personal agent" },
  { id: "scout", name: "scout", displayName: "Scout", description: "Support and triage" },
  { id: "juno", name: "juno", displayName: "Juno", description: null },
];

const changes = vi.fn<(value: McpPickerValue, summary: McpPickerSummary) => void>();

function Harness({ account, agents, initial }: { account: McpPickerAccount; agents: McpPickerAgent[]; initial: McpPickerValue }) {
  const [value, setValue] = useState(initial);
  return (
    <McpAccountAgentPicker
      account={account}
      agents={agents}
      value={value}
      onChange={(next, summary) => { setValue(next); changes(next, summary); }}
    />
  );
}

function renderPicker(account: McpPickerAccount, rows: McpAppAccountAgent[], initial: McpPickerValue = { allAgents: false, agentIds: [] }) {
  render(<TestIntlProvider><Harness account={account} agents={mcpPickerAgents(rows, STORE)} initial={initial} /></TestIntlProvider>);
}

function rowOf(agentId: string) {
  return within(screen.getByTestId(`mcp-account-picker-row-${agentId}`));
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

test("a shared account's All agents switch hides the list and chooses every agent, naming none", () => {
  renderPicker(SHARED, [row("atlas"), row("scout")], { allAgents: false, agentIds: ["atlas"] });
  expect(screen.getByRole("checkbox", { name: "Atlas" })).toBeTruthy();
  fireEvent.click(screen.getByRole("switch"));
  expect(changes).toHaveBeenLastCalledWith({ allAgents: true, agentIds: [] }, { moved: [], needsEnable: [] });
  expect(screen.queryByTestId("mcp-account-picker-list")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByText("Agents created later get it too")).toBeTruthy();
});

test("a personal account has no All agents switch", () => {
  renderPicker(PERSONAL, [row("atlas")]);
  expect(screen.queryByRole("switch")).toBeNull();
});

test("in a personal edit, an agent on someone else's account says so, and ticking it moves it", () => {
  renderPicker(PERSONAL, [
    row("atlas"),
    row("penny", { personalAccount: { isViewer: false, ownerUserId: "u-bob", ownerDisplayName: "Bob", connectionId: undefined } }),
  ]);
  expect(rowOf("penny").getByText("Uses Bob's account")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "Penny" }));
  const [value, summary] = changes.mock.lastCall!;
  expect(value).toEqual({ allAgents: false, agentIds: ["penny"] });
  expect(summary.moved.map((agent) => agent.agentId)).toEqual(["penny"]);
});

test("in a personal edit, an agent the App is off for can't be chosen, and the row says why", () => {
  renderPicker(PERSONAL, [row("scout", { appExplicitlyOff: true, appEnabled: false })]);
  const box = screen.getByRole("checkbox", { name: "Scout" });
  expect(box.getAttribute("aria-disabled") === "true" || box.hasAttribute("data-disabled")).toBe(true);
  expect(rowOf("scout").getByText("The App is turned off for this agent")).toBeTruthy();
  fireEvent.click(box);
  expect(changes).not.toHaveBeenCalled();
});

test("in a personal edit, an agent already given this account can be unticked after the App was turned off for it", () => {
  renderPicker(PERSONAL, [row("scout", { appExplicitlyOff: true, appEnabled: false, personalAccount: { isViewer: true, ownerUserId: "u-me", ownerDisplayName: "Me", connectionId: THIS_ID } })], { allAgents: false, agentIds: ["scout"] });
  const box = screen.getByRole("checkbox", { name: "Scout" });
  expect(box.getAttribute("aria-disabled") === "true" || box.hasAttribute("data-disabled")).toBe(false);
  fireEvent.click(box);
  expect(changes).toHaveBeenLastCalledWith({ allAgents: false, agentIds: [] }, expect.anything());
});

test("a locked row says its state only, not what saving does", () => {
  renderPicker(SHARED, [row("penny", { appExplicitlyOff: true, appEnabled: false, personalAccount: { isViewer: false, ownerUserId: "u-bob", ownerDisplayName: "Bob" } })]);
  expect(rowOf("penny").getByText("The App is turned off for this agent")).toBeTruthy();
  expect(rowOf("penny").queryByText(/saving turns it on/)).toBeNull();
});

test("in a shared edit, an agent whose own account takes priority is read-only and half-checked, saying whose", () => {
  renderPicker(SHARED, [row("penny", { personalAccount: { isViewer: false, ownerUserId: "u-bob", ownerDisplayName: "Bob" } })]);
  const box = screen.getByRole("checkbox", { name: "Penny" });
  expect(box.getAttribute("aria-checked")).toBe("mixed");
  expect(box.getAttribute("aria-disabled") === "true" || box.hasAttribute("data-disabled")).toBe(true);
  expect(rowOf("penny").getByText("Bob's own account takes priority")).toBeTruthy();
  fireEvent.click(box);
  expect(changes).not.toHaveBeenCalled();
});

test("in a shared edit, such an agent already pinned here stays checked and can be unpinned", () => {
  renderPicker(SHARED, [row("penny", { personalAccount: { isViewer: false, ownerUserId: "u-bob", ownerDisplayName: "Bob" } })], { allAgents: false, agentIds: ["penny"] });
  const box = screen.getByRole("checkbox", { name: "Penny" });
  expect(box.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(box);
  expect(changes).toHaveBeenLastCalledWith({ allAgents: false, agentIds: [] }, { moved: [], needsEnable: [] });
});

test("in a shared edit, an agent pinned to another shared account is half-checked and ticking moves it", () => {
  renderPicker(SHARED, [row("scout", { sharedPin: { connectionId: "c-ops", name: "Ops", label: "ops@acme.com" } })]);
  const box = screen.getByRole("checkbox", { name: "Scout" });
  expect(box.getAttribute("aria-checked")).toBe("mixed");
  fireEvent.click(box);
  expect(changes.mock.lastCall![1].moved.map((agent) => agent.agentId)).toEqual(["scout"]);
});

test("in a shared edit, an agent the App is off for can be chosen; the row says saving turns it on", () => {
  renderPicker(SHARED, [row("scout", { appExplicitlyOff: true, appEnabled: false })]);
  expect(rowOf("scout").getByText("The App is turned off for this agent; saving turns it on")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "Scout" }));
  expect(changes.mock.lastCall![1].needsEnable.map((agent) => agent.agentId)).toEqual(["scout"]);
});

test("in a shared edit, a signed-out own account doesn't lock the row, and says the agent can't use the App until then (no shared fallback)", () => {
  renderPicker(SHARED, [row("penny", {
    personalAccount: { isViewer: false, ownerUserId: "u-bob", ownerDisplayName: "Bob", usable: false },
    sharedPin: { connectionId: "c-ops", name: "Ops", label: "ops@acme.com" },
  })]);
  const box = screen.getByRole("checkbox", { name: "Penny" });
  expect(box.getAttribute("aria-checked")).toBe("mixed");
  expect(rowOf("penny").getByText("Bob's account is signed out; this agent can't use the App until they sign in again")).toBeTruthy();
  expect(rowOf("penny").queryByText("Uses ops@acme.com")).toBeNull();
  expect(rowOf("penny").queryByText("Bob's own account takes priority")).toBeNull();
  fireEvent.click(box);
  expect(changes.mock.lastCall![0]).toEqual({ allAgents: false, agentIds: ["penny"] });
});

test("in a personal edit, someone else's broken account says saving switches it, and ticking moves it", () => {
  renderPicker(PERSONAL, [row("penny", { personalAccount: { isViewer: false, ownerUserId: "u-bob", ownerDisplayName: "Bob", usable: false } })]);
  expect(rowOf("penny").getByText("Bob's account no longer works; saving switches it to yours")).toBeTruthy();
  expect(rowOf("penny").queryByText("Uses Bob's account")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Penny" }));
  expect(changes.mock.lastCall![1].moved.map((agent) => agent.agentId)).toEqual(["penny"]);
});

test("an agent in an external channel is marked", () => {
  renderPicker(PERSONAL, [row("atlas", { inExternalChannels: true }), row("scout")]);
  expect(rowOf("atlas").getByText("In external channels")).toBeTruthy();
  expect(rowOf("scout").queryByText("In external channels")).toBeNull();
});

test("from nine agents, search filters the list by name", () => {
  const rows = ["atlas", "penny", "scout", "juno", "a5", "a6", "a7", "a8", "a9"].map((id) => row(id));
  renderPicker(PERSONAL, rows);
  fireEvent.change(screen.getByRole("searchbox", { name: "Search agents by name" }), { target: { value: "pen" } });
  expect(screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"))).toEqual(["Penny"]);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz" } });
  expect(screen.getByText("No agents match")).toBeTruthy();
});

test("no search under nine agents", () => {
  renderPicker(PERSONAL, [row("atlas"), row("scout")]);
  expect(screen.queryByRole("searchbox")).toBeNull();
});

test("the summary names the chosen agents without the App (shared) and those leaving another shared pin", () => {
  renderPicker(SHARED, [
    row("atlas", { appEnabled: false }),
    row("scout", { sharedPin: { connectionId: "c-ops", name: "Ops", label: "ops@acme.com" } }),
    row("juno"),
  ]);
  expect(rowOf("atlas").getByText("Doesn't have this App yet; saving turns it on")).toBeTruthy();
  expect(rowOf("scout").getByText("Uses ops@acme.com")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Scout" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Juno" }));
  const [value, summary] = changes.mock.lastCall!;
  expect(value).toEqual({ allAgents: false, agentIds: ["atlas", "scout", "juno"] });
  expect(summary.needsEnable.map((agent) => agent.agentId)).toEqual(["atlas"]);
  expect(summary.moved.map((agent) => agent.agentId)).toEqual(["scout"]);
});

test("a personal edit never asks to turn the App on", () => {
  const agents = mcpPickerAgents([row("atlas", { appEnabled: false })], STORE);
  expect(mcpPickerSummary(PERSONAL, agents, { allAgents: false, agentIds: ["atlas"] }).needsEnable).toEqual([]);
});
