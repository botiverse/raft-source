// #triage:#620 (xxchan): people moving or creating an agent didn't see the note an owner wrote on a
// Computer ("xx 的 macbook air，🚫使用"). Both computer pickers now show it under the computer's name,
// as plain text shown whole (it wraps, never cut; Kirby, round 3), and nothing when there is none.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { getCreatableRuntimeOptions } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { AgentMigrationDialog } from "../src/components/agentMigration/AgentMigrationDialog";
import { CreateAgentDialog } from "../src/features/agent/CreateAgentDialog";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMachineStore } from "../src/store/machineStore";
import type { Machine } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import { minimalRuntimeFormV2Response, RUNTIME_FORM_V2_MARKER } from "./helpers/runtimeFormV2";

configure({ asyncUtilTimeout: 5_000 });
const SLOW = { timeout: 15_000 };
const noop = () => undefined;
const SERVER_ENTRY = ["/s/lumen"];

const NOTE = "xx 的 macbook air，🚫使用 <b>not bold</b> — shared build box for the infra team, ask in #infra before parking a long-running agent here";

/** Shown whole: no ellipsis or clamp on the note or the line holding it, and no hover title standing in for it. */
function assertShownWhole(line: HTMLElement) {
  assert.equal(line.getAttribute("title"), null, "no hover title: the note is on the page in full");
  // The note and the two rows around it (StableField's message row, the option's own box).
  for (let el: HTMLElement | null = line, depth = 0; el && depth < 3; el = el.parentElement, depth += 1) {
    assert.ok(!/\b(truncate|line-clamp-\d+)\b/.test(el.className), `not cut: ${el.className}`);
  }
}
const SOURCE_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const NOTED_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const PLAIN_ID = "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829304";

const machine = (id: string, name: string, description: string | null) => ({
  id, name, description, status: "online", statusVersion: 1, apiKeyPrefix: null, runtimes: ["cursor"], hostname: null,
  os: "darwin", daemonVersion: "0.72.6", lastHeartbeat: "2026-07-14T00:00:00.000Z", createdAt: "2026-07-14T00:00:00.000Z", isComputer: true,
}) as unknown as Machine;
const machines = [machine(SOURCE_ID, "Source", null), machine(NOTED_ID, "Air", NOTE), machine(PLAIN_ID, "Studio", "   ")];

const originalGet = api.get;
const originalServerState = useServerStore.getState();

afterEach(() => {
  cleanup();
  api.get = originalGet;
  useServerStore.setState(originalServerState, true);
  vi.restoreAllMocks();
});

test("Move agent: the owner's note is a line under the computer's name, plain text; none when empty", () => {
  api.get = (async () => ({ data: {} })) as never;
  useAgentStore.setState({ agents: [], loading: false } as never);
  const agent = { id: "a1", name: "atlas", displayName: "Atlas", runtime: "cursor", machineId: SOURCE_ID, executionMode: "byoc" } as unknown as Agent;
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <AgentMigrationDialog
          entry="agent_panel"
          agent={agent}
          machines={machines}
          sourceMachineId={SOURCE_ID}
          initialTarget={NOTED_ID}
          hostedAvailable={false}
          onClose={() => undefined}
          onProRequired={() => undefined}
          onStarted={async () => {}}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  // These computers have no owner: the row reads "Air, Public (no owner)" (#wg-agent-migration:#37).
  const noted = screen.getByRole("radio", { name: /^Air\b/ });
  assert.equal(noted.getAttribute("aria-checked"), "true", "an agent:migrate card's suggested computer is chosen");
  const line = screen.getByTestId(`agent-migration-target-description-${NOTED_ID}`);
  assert.equal(line.textContent, NOTE, "the whole note, as text");
  assert.ok(line.querySelector("b") === null, "user text is not markup");
  assert.ok(noted.closest("label")?.contains(line), "drawn in the computer's row");
  // ChoiceList cuts each meta line to one; the note's own block wraps inside it.
  assert.match(line.className, /\bwhitespace-normal\b/);
  assert.equal(line.parentElement?.getAttribute("title") ?? null, null, "no hover title on its line");
  // Its facts line (ChoiceList meta groups) still shows under it.
  const facts = noted.closest("label")?.querySelector('[data-slot="choice-list-meta"][data-grouped]');
  assert.ok(facts?.contains(screen.getByTestId(`agent-migration-target-runtimes-${NOTED_ID}`)));
  assert.ok(screen.queryByTestId(`agent-migration-target-description-${PLAIN_ID}`) === null, "a blank note draws nothing");
});

function setUpCreateAgent() {
  useServerStore.setState({
    current: { id: "server-1", name: "Lumen", slug: "lumen", avatarUrl: null, ownerId: "owner-1", onboardingAgentId: null, hideHumansFromMembers: false, plan: "pro", planDowngradedAt: null, role: "owner", createdAt: "2026-07-14T00:00:00.000Z" },
    members: [],
    billing: null,
    loadBilling: async () => undefined,
  } as never);
  useMachineStore.setState({ machines } as never);
  useChannelStore.setState({ channels: [] } as never);
  useAgentStore.setState({ agents: [], loading: false } as never);
  api.get = (async (url: string) => url.endsWith("/members")
    ? { data: [] }
    : url.endsWith("/runtime-options")
    ? { data: { context: "new_agent", machineId: SOURCE_ID, options: getCreatableRuntimeOptions().filter((r) => r.id !== "grok").map((r) => ({ runtimeId: r.id, capabilityStatus: r.id === "cursor" ? "available" : "not_installed", admissionStatus: "available_for_new", admissionReason: null, current: false, availableForNew: true, manageableForCurrentAgent: false, canSelectInThisContext: r.id === "cursor", ...RUNTIME_FORM_V2_MARKER })) } }
    : minimalRuntimeFormV2Response(url) ?? { data: { models: [{ id: "auto", label: "Auto" }] } }) as never;
}

test("Create agent: the owner's note is the option's description line; none when empty", async () => {
  setUpCreateAgent();
  render(
    <MemoryRouter initialEntries={SERVER_ENTRY}>
      <TestIntlProvider locale="en">
        <CreateAgentDialog prefilledName="scout" defaultMachineId={SOURCE_ID} onClose={noop} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const trigger = await waitFor(() => {
    const found = screen.getAllByRole("combobox").find((el) => el.textContent?.includes("Source"));
    assert.ok(found, "the computer picker");
    return found;
  }, SLOW);
  fireEvent.click(trigger);
  const noted = await screen.findByRole("option", { name: "Air" });
  const line = within(noted).getByTestId(`create-agent-computer-description-${NOTED_ID}`);
  assert.equal(line.textContent, NOTE, "the whole note, as text");
  assert.ok(line.querySelector("b") === null, "user text is not markup");
  assertShownWhole(line);
  assert.equal(noted.getAttribute("aria-describedby"), line.id, "read after the name");
  const plain = screen.getByRole("option", { name: "Studio" });
  assert.ok(plain.querySelector('[data-slot="select-item-description"]') === null, "a blank note draws nothing");
  assert.equal(trigger.textContent?.includes("macbook"), false, "the closed field shows the name only");
  assert.ok(screen.queryByTestId("create-agent-selected-computer-description") === null, "a computer with no note draws nothing under the field");
});

// An agent:create card that requires a computer locks the picker to it; the closed field shows only
// the name, so the note goes under the field. A card that only suggests one preselects it the same way.
for (const mode of ["required", "preferred"] as const) {
  test(`Create agent from a card (${mode} computer): the chosen computer's note is under the field`, async () => {
    setUpCreateAgent();
    render(
      <MemoryRouter initialEntries={SERVER_ENTRY}>
        <TestIntlProvider locale="en">
          <CreateAgentDialog prefilledName="scout" prefilledMachineId={NOTED_ID} prefilledMachineMode={mode} onClose={noop} />
        </TestIntlProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      assert.ok(screen.getAllByRole("combobox").some((el) => el.textContent?.includes("Air")), "the card's computer is chosen");
    }, SLOW);
    const line = screen.getByTestId("create-agent-selected-computer-description");
    assert.equal(line.textContent, NOTE, "the whole note, as text");
    assert.ok(line.querySelector("b") === null, "user text is not markup");
    assertShownWhole(line);
  });
}
