// The Move dialog's list of target computers.
//
// #wg-agent-migration:#30: an agent was moved to a Computer with 1.8 GiB free of
// 228 GiB and could not work there. The move dialog's picker now warns on a
// target low on disk (isMachineDiskLow, the rule behind the Computers rack's
// "Low disk" chip), in place of its "Disk N% used"; the row can still be chosen.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import api from "../src/api/client";
import { AgentMigrationDialog } from "../src/components/agentMigration/AgentMigrationDialog";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import type { Machine } from "../src/store/machineStore";
import { useAuthStore } from "../src/store/authStore";
import { useMachineStore } from "../src/store/machineStore";
import { targetSortPreference } from "../src/components/agentMigration/targetOrder";
import { TargetRuntimeMarks } from "../src/components/agentMigration/TargetListControls";

const GIB = 1024 ** 3;
const SOURCE_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const LOW_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const ROOMY_ID = "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829304";

const machine = (id: string, name: string, diskStatus: { availableBytes: number; totalBytes: number } | null) => ({
  id, name, description: null, status: "online", statusVersion: 1, apiKeyPrefix: null, runtimes: ["cursor"], hostname: null,
  os: "darwin", daemonVersion: "0.72.6", lastHeartbeat: "2026-07-14T00:00:00.000Z", createdAt: "2026-07-14T00:00:00.000Z", isComputer: true,
  diskStatus,
}) as unknown as Machine;

const originalGet = api.get;

/** A row's facts line: ChoiceList's meta line in groups, the runtime marks its first group. */
function factsLine(id: string): HTMLElement {
  const line = screen.getByTestId(`agent-migration-target-runtimes-${id}`).closest<HTMLElement>('[data-slot="choice-list-meta"][data-grouped]');
  assert.ok(line, "the marks are on a meta line in groups");
  return line;
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  targetSortPreference.resetForTests();
  useAuthStore.setState({ user: null } as never);
  useMachineStore.setState({ computerOfflineObservedAt: {} } as never);
  api.get = originalGet;
  vi.restoreAllMocks();
});

test("Move agent: a low-disk target warns with its free space but stays selectable; a roomy one shows its disk use", () => {
  api.get = (async () => ({ data: {} })) as never;
  useAgentStore.setState({ agents: [], loading: false } as never);
  const agent = { id: "a1", name: "atlas", displayName: "Atlas", runtime: "cursor", machineId: SOURCE_ID, executionMode: "byoc" } as unknown as Agent;
  const machines = [
    machine(SOURCE_ID, "Source", null),
    machine(LOW_ID, "Amidadada", { availableBytes: Math.round(1.8 * GIB), totalBytes: 228 * GIB }),
    machine(ROOMY_ID, "KopiC", { availableBytes: 234 * GIB, totalBytes: 460 * GIB }),
  ];
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <AgentMigrationDialog
          entry="agent_panel"
          agent={agent}
          machines={machines}
          sourceMachineId={SOURCE_ID}
          initialTarget={LOW_ID}
          hostedAvailable={false}
          onClose={() => undefined}
          onProRequired={() => undefined}
          onStarted={async () => {}}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const warning = screen.getByTestId(`agent-migration-target-disk-low-${LOW_ID}`);
  assert.match(warning.textContent ?? "", /^Low disk: 1\.\d+ GB free$/);
  assert.match(warning.className, /\btext-warning-strong\b/);
  const lowInfo = factsLine(LOW_ID);
  assert.ok(lowInfo.contains(warning), "on the row's info line");
  assert.doesNotMatch(lowInfo.textContent ?? "", /Disk \d+% used/, "the warning takes the place of the disk use");
  const low = screen.getByRole("radio", { name: /^Amidadada\b/ });
  assert.equal(low.getAttribute("aria-checked"), "true");
  assert.notEqual(low.getAttribute("aria-disabled"), "true", "a warning, not a disabled row");

  assert.ok(screen.queryByTestId(`agent-migration-target-disk-low-${ROOMY_ID}`) === null, "no warning on a roomy target");
  assert.match(factsLine(ROOMY_ID).textContent ?? "", /Disk 49% used/);
});

// #wg-agent-migration:#33 (Artea approved v7) and #36: Olive moves Kirby
// (Claude Code). Her computers, other people's, and the Server's answer per
// target: olive-old offline, remy-mini without Claude Code, miles-dev with
// Claude Code signed out (a warning: it can still be chosen), qa-codex with
// Codex only (hidden by the default runtime filter).
const OLIVE = "user-olive";
const KIRBY = { id: "agent-kirby", name: "kirby", displayName: "Kirby", runtime: "claude", machineId: "src", executionMode: "byoc" } as unknown as Agent;
const person = (id: string, displayName: string) => ({ type: "human", id, name: displayName.toLowerCase(), displayName, avatarUrl: null });
const computer = (id: string, owner: string | null, over: Partial<Machine> = {}) => ({
  id, name: id, description: null, status: "online", statusVersion: 1, apiKeyPrefix: null, runtimes: ["claude"], hostname: null,
  os: "linux", daemonVersion: "0.72.6", lastHeartbeat: new Date(Date.now() - 2 * 3_600_000).toISOString(), createdAt: "2026-07-14T00:00:00.000Z",
  isComputer: true, ownerUserId: owner ? `user-${owner.toLowerCase()}` : OLIVE, owner: owner ? person(`user-${owner.toLowerCase()}`, owner) : null,
  diskStatus: null, ...over,
}) as unknown as Machine;
const FLEET = [
  computer("src", null),
  computer("olive-studio", null),
  computer("olive-pi", null),
  computer("olive-old", null, { status: "offline" }),
  computer("lab-gpu", "Remy"),
  computer("miles-dev", "Miles"),
  computer("remy-mini", "Remy", { runtimes: [] }),
  computer("qa-codex", "Noel", { runtimes: ["codex"] }),
];
// Agents already on each computer (Fewest agents and Recommended read them).
const agentsOn = (counts: [string, number][]) => counts.flatMap(([machineId, count]) =>
  Array.from({ length: count }, (_, index) => ({ id: `${machineId}-${index}`, machineId, deletedAt: null })));
const AGENTS = agentsOn([["olive-studio", 1], ["olive-pi", 3], ["lab-gpu", 0], ["miles-dev", 2]]);
const ANSWER = {
  targets: [
    { machineId: "olive-studio", eligibility: { ok: true, reasons: [] } },
    { machineId: "olive-pi", eligibility: { ok: true, reasons: [] } },
    { machineId: "olive-old", eligibility: { ok: false, reasons: [{ code: "TARGET_COMPUTER_OFFLINE", blocking: true, owner: { kind: "self" } }] } },
    { machineId: "lab-gpu", eligibility: { ok: true, reasons: [] } },
    { machineId: "miles-dev", eligibility: { ok: true, reasons: [{ code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "signed_out", owner: { kind: "machineOwner", userId: "user-miles", name: "Miles" } }] } },
    { machineId: "remy-mini", eligibility: { ok: false, reasons: [{ code: "COMPUTER_CAPABILITY_INSUFFICIENT", blocking: true, detail: "runtime_missing", owner: { kind: "machineOwner", userId: "user-remy", name: "Remy" } }] } },
    { machineId: "qa-codex", eligibility: { ok: false, reasons: [{ code: "COMPUTER_CAPABILITY_INSUFFICIENT", blocking: true, detail: "runtime_missing", owner: { kind: "machineOwner", userId: "user-noel", name: "Noel" } }] } },
  ],
};

/** null: the endpoint answers 404 (a Server without it). */
function renderFleet(answer: unknown, { machines = FLEET, initialTarget, agent = KIRBY }: { machines?: Machine[]; initialTarget?: string; agent?: Agent } = {}) {
  api.get = (async (url: string) => {
    if (url === `/agents/${agent.id}/migration-targets`) {
      if (answer === null) throw Object.assign(new Error("Not found"), { response: { status: 404 } });
      return { data: answer };
    }
    return { data: {} };
  }) as never;
  useAuthStore.setState({ user: { id: OLIVE, name: "olive", displayName: "Olive" } } as never);
  useAgentStore.setState({ agents: AGENTS, loading: false } as never);
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <AgentMigrationDialog
          entry="agent_panel"
          agent={agent}
          machines={machines}
          sourceMachineId="src"
          hostedAvailable={false}
          initialTarget={initialTarget}
          onClose={() => undefined}
          onProRequired={() => undefined}
          onStarted={async () => {}}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

/** The list as read: each group's heading, then its rows' names (the radio's name, owner and tags included). */
function listed(): string[] {
  const list = screen.getByTestId("agent-migration-target-list");
  return [...list.querySelectorAll("[data-slot=choice-list-heading], [role=radio]")].map((element) =>
    element.getAttribute("role") === "radio"
      ? document.getElementById(element.getAttribute("aria-labelledby")!)!.textContent!.split(", ")[0]!
      : `# ${element.textContent}`);
}
const checked = () => document.getElementById(document.querySelector("[role=radio][aria-checked=true]")?.getAttribute("aria-labelledby") ?? "")?.textContent?.split(", ")[0];
const settled = () => waitFor(() => assert.ok(screen.queryByText("Can't move here")));

test("Move agent: groups mine, others, then Can't move here; the Server's reasons say the step and who can take it", async () => {
  renderFleet(ANSWER);
  await settled();
  assert.deepEqual(listed(), [
    "# Your computers", "olive-studio", "olive-pi",
    "# Other people's computers", "lab-gpu", "miles-dev",
    "# Can't move here", "olive-old", "remy-mini",
  ], "Recommended: fewest agents first; the signed-out one after the ready ones; qa-codex hidden by the runtime filter");
  assert.equal(screen.getByTestId("agent-migration-target-reason-olive-old").textContent, "Offline · last seen 2 hours ago");
  assert.equal(screen.getByTestId("agent-migration-target-reason-remy-mini").textContent, "Claude Code isn't installed · Remy can install it");
  assert.equal(screen.getByRole("radio", { name: "olive-old" }).getAttribute("aria-disabled"), "true");
  const warning = screen.getByTestId("agent-migration-target-warning-miles-dev");
  assert.equal(warning.textContent, "Claude Code signed out · Miles can sign in");
  assert.match(warning.className, /\btext-warning-strong\b/);
  const milesDev = screen.getByRole("radio", { name: /^miles-dev,\s?Miles$/ });
  assert.notEqual(milesDev.getAttribute("aria-disabled"), "true", "a warning, not a refusal");
  assert.equal(checked(), "olive-studio", "the first row that can be chosen");
  assert.equal(screen.getByTestId("agent-migration-target-order-caption").textContent, "Recommended: usage left first, then fewest agents.");
});

test("Move agent: once the list has settled, the default holds when the order changes", async () => {
  renderFleet(ANSWER);
  await settled();
  await waitFor(() => assert.equal(checked(), "olive-studio"));
  act(() => useAgentStore.setState({ agents: agentsOn([["olive-studio", 5], ["olive-pi", 3]]) } as never));
  assert.deepEqual(listed().slice(0, 3), ["# Your computers", "olive-pi", "olive-studio"], "olive-studio now has more agents");
  assert.equal(checked(), "olive-studio", "the choice didn't move to the new first row");
});

test("Move agent: without the Server's answer (404), offline and runtime-less computers are dimmed in place, no Can't move here", async () => {
  renderFleet(null);
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: "olive-pi" })));
  assert.ok(screen.queryByText("Can't move here") === null);
  assert.ok(document.querySelector("[data-testid^=agent-migration-target-warning-]") === null, "no warnings without the Server");
  assert.deepEqual(listed(), [
    "# Your computers", "olive-studio", "olive-pi", "olive-old",
    "# Other people's computers", "lab-gpu", "miles-dev", "remy-mini",
  ]);
  assert.equal(screen.getByRole("radio", { name: "olive-old" }).getAttribute("aria-disabled"), "true");
  assert.equal(screen.getByRole("radio", { name: /^remy-mini,\s?Remy$/ }).getAttribute("aria-disabled"), "true", "a move keeps Claude Code: it can't go here");
  assert.equal(screen.getByTestId("agent-migration-target-reason-remy-mini").textContent, "Claude Code isn't installed");
  assert.ok(screen.queryByTestId("agent-migration-target-reason-olive-old") === null, "offline says so in its info line, as before");
});

test("Move agent: a Try Again target that can't be chosen, or that the filter hides, gives way to the first that can", async () => {
  renderFleet(ANSWER, { initialTarget: "olive-old" });
  await settled();
  await waitFor(() => assert.equal(checked(), "olive-studio"));
  cleanup();
  renderFleet(ANSWER, { initialTarget: "qa-codex" });
  await settled();
  await waitFor(() => assert.equal(checked(), "olive-studio"));
});

test("Move agent: the sort menu reorders each group, is remembered, keeps the choice, and marks a sort that isn't Recommended", async () => {
  renderFleet(ANSWER);
  await settled();
  await waitFor(() => assert.equal(checked(), "olive-studio"));
  const trigger = screen.getByTestId("agent-migration-target-sort");
  assert.equal(trigger.getAttribute("aria-label"), "Sort: Recommended");
  assert.equal(trigger.hasAttribute("data-has-value"), false);
  fireEvent.click(trigger);
  const menu = await screen.findByTestId("agent-migration-target-sort-menu");
  assert.deepEqual(within(menu).getAllByRole("menuitemradio").map((item) => item.textContent), ["Recommended", "Most usage", "Fewest agents", "Name"]);
  assert.ok(within(menu).getByText("Show first"));
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Name" }));
  await waitFor(() => assert.equal(screen.getByTestId("agent-migration-target-sort").getAttribute("aria-label"), "Sort: Name"));
  assert.deepEqual(listed().slice(0, 6), ["# Your computers", "olive-pi", "olive-studio", "# Other people's computers", "lab-gpu", "miles-dev"]);
  assert.equal(checked(), "olive-studio", "a new order keeps the choice, though another row now leads");
  assert.equal(window.localStorage.getItem("raft_move_target_sort"), "name");
  assert.equal(screen.getByTestId("agent-migration-target-sort").hasAttribute("data-has-value"), true);
  assert.ok(screen.queryByTestId("agent-migration-target-order-caption") === null, "the caption is Recommended's alone");
});

test("Move agent: the remembered sort is the one the list opens with", async () => {
  window.localStorage.setItem("raft_move_target_sort", "agents");
  renderFleet(ANSWER);
  await settled();
  assert.equal(screen.getByTestId("agent-migration-target-sort").getAttribute("aria-label"), "Sort: Fewest agents");
  assert.ok(screen.queryByTestId("agent-migration-target-order-caption") === null);
  assert.deepEqual(listed().slice(0, 3), ["# Your computers", "olive-studio", "olive-pi"]);
});

test("Move agent: the runtime filter defaults to the agent's runtime, adds others, keeps one, and clears", async () => {
  renderFleet(ANSWER);
  await settled();
  assert.ok(screen.queryByRole("radio", { name: /^qa-codex/ }) === null, "Codex only: hidden by default");
  assert.ok(screen.queryByTestId("agent-migration-target-runtime-clear") === null);
  const trigger = screen.getByTestId("agent-migration-target-runtime-filter");
  assert.equal(trigger.getAttribute("aria-label"), "Runtime: Claude Code");
  fireEvent.click(trigger);
  const menu = await screen.findByTestId("agent-migration-target-runtime-menu");
  assert.ok(within(menu).getByText("Only computers with"));
  const claude = within(menu).getByTestId("agent-migration-target-runtime-claude");
  assert.equal(claude.getAttribute("aria-checked"), "true");
  assert.equal(claude.textContent, "Claude Code, Kirby uses, 5", "read as name, tag, count");
  assert.equal(claude.getAttribute("aria-disabled"), "true", "the last one chosen can't be unticked");
  fireEvent.click(within(menu).getByTestId("agent-migration-target-runtime-codex"));
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: /^qa-codex/ })));
  assert.equal(screen.getByTestId("agent-migration-target-runtime-filter").getAttribute("aria-label"), "Runtime: Claude Code and Codex CLI");
  assert.equal(screen.getByTestId("agent-migration-target-runtime-filter").hasAttribute("data-has-value"), true);
  assert.ok(within(menu).getByTestId("agent-migration-target-runtime-claude").getAttribute("aria-disabled") === null, "two chosen: either can go");
  fireEvent.click(within(menu).getByTestId("agent-migration-target-runtime-claude"));
  await waitFor(() => assert.equal(screen.getByTestId("agent-migration-target-runtime-filter").getAttribute("aria-label"), "Runtime: Codex CLI"));
  assert.ok(screen.queryByRole("radio", { name: "olive-pi" }) === null);
  fireEvent.click(screen.getByTestId("agent-migration-target-runtime-clear"));
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: "olive-pi" })));
  assert.ok(screen.queryByRole("radio", { name: /^qa-codex/ }) === null);
  assert.ok(screen.queryByTestId("agent-migration-target-runtime-clear") === null);
});

test("Move agent: when the default filter leaves no rows, the toolbar stays and Show all ticks every runtime; rows that can't be chosen say why themselves", async () => {
  renderFleet(null, { machines: [computer("src", null), computer("codex-box", null, { runtimes: ["codex"] }), computer("codex-lab", "Noel", { runtimes: ["codex"] })] });
  const note = await screen.findByTestId("agent-migration-target-filter-empty");
  assert.equal(note.textContent, "No computers with these runtimesShow all");
  assert.equal(screen.getAllByRole("searchbox").length, 1, "the search box keeps its place");
  assert.ok(screen.getByTestId("agent-migration-target-sort"));
  fireEvent.click(screen.getByTestId("agent-migration-target-runtime-show-all"));
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: "codex-box" })));
  assert.equal(screen.getByRole("radio", { name: "codex-box" }).getAttribute("aria-disabled"), "true", "Kirby keeps Claude Code: it can't go there");
  assert.equal(screen.getByTestId("agent-migration-target-reason-codex-box").textContent, "Claude Code isn't installed");
  assert.ok(screen.queryByTestId("agent-migration-target-filter-empty") === null, "rows that can't be chosen: their own lines say why");
  fireEvent.click(screen.getByTestId("agent-migration-target-runtime-clear"));
  await waitFor(() => assert.ok(screen.queryByRole("radio", { name: "codex-box" }) === null));
  assert.ok(screen.getByTestId("agent-migration-target-filter-empty"));
});

test("Move agent: a computer the Server's answer doesn't list is judged here, like one without an answer", async () => {
  renderFleet(ANSWER, { machines: [...FLEET, computer("lab-new", "Remy", { runtimes: [] })] });
  await settled();
  assert.equal(screen.getByRole("radio", { name: /^lab-new,\s?Remy$/ }).getAttribute("aria-disabled"), "true");
  assert.equal(screen.getByTestId("agent-migration-target-reason-lab-new").textContent, "Claude Code isn't installed");
  assert.deepEqual(listed().slice(3, 7), ["# Other people's computers", "lab-gpu", "miles-dev", "lab-new"], "dimmed in its own group, not under Can't move here");
});

test("Move agent: the default is the first ready row; a row the Server only warns about is passed over", async () => {
  const signedOut = { code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "signed_out", owner: { kind: "self" } };
  const warned = { targets: ANSWER.targets.map((target) => (target.machineId.startsWith("olive-") && target.machineId !== "olive-old"
    ? { ...target, eligibility: { ok: true, reasons: [signedOut] } }
    : target)) };
  renderFleet(warned);
  await settled();
  assert.deepEqual(listed().slice(0, 3), ["# Your computers", "olive-studio", "olive-pi"]);
  await waitFor(() => assert.equal(checked(), "lab-gpu"));
});

test("Move agent: an offline row's last seen is when this tab saw it go offline, as in its details", async () => {
  useMachineStore.setState({ computerOfflineObservedAt: { "olive-old": Date.now() - 5 * 60_000 } } as never);
  renderFleet(ANSWER);
  await settled();
  assert.equal(screen.getByTestId("agent-migration-target-reason-olive-old").textContent, "Offline · last seen 5 minutes ago");
});

// #proj-runtime:#124 Phase 3: `pi` ("Pi") and `pi-sdk` ("Pi (Legacy SDK)") have distinct names;
// a `pi-sdk` agent defaults to its own filter entry and still matches legacy `pi` computers.
test("Move agent: pi-sdk is marked as the agent's Pi (Legacy SDK) filter and shows computers with pi-sdk or legacy pi", async () => {
  const piAgent = { ...KIRBY, runtime: "pi-sdk" } as unknown as Agent;
  const machines = [
    computer("src", null),
    computer("pi-cli", null, { runtimes: ["pi"] }),
    computer("pi-both", null, { runtimes: ["pi", "pi-sdk", "codex"] }),
    computer("pi-sdk-box", "Remy", { runtimes: ["pi-sdk"] }),
    computer("claude-box", "Miles", { runtimes: ["claude"] }),
  ];
  api.get = (async () => { throw Object.assign(new Error("Not found"), { response: { status: 404 } }); }) as never;
  useAuthStore.setState({ user: { id: OLIVE, name: "olive", displayName: "Olive" } } as never);
  useAgentStore.setState({ agents: [], loading: false } as never);
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <AgentMigrationDialog entry="agent_panel" agent={piAgent} machines={machines} sourceMachineId="src" hostedAvailable
          onClose={() => undefined} onProRequired={() => undefined} onStarted={async () => {}} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: "pi-cli" })));
  assert.ok(screen.getByRole("radio", { name: "pi-both" }));
  assert.ok(screen.getByRole("radio", { name: /^pi-sdk-box/ }));
  assert.ok(screen.queryByRole("radio", { name: /^claude-box/ }) === null, "the default filter, Pi (Legacy SDK), hides Claude Code only");
  assert.ok(screen.getByRole("radio", { name: "Cloud" }), "the default filter keeps the agent's runtime: the cloud is offered");
  fireEvent.click(screen.getByTestId("agent-migration-target-runtime-filter"));
  const menu = await screen.findByTestId("agent-migration-target-runtime-menu");
  const items = within(menu).getAllByRole("menuitemcheckbox");
  assert.deepEqual(
    items.map((item) => item.textContent),
    ["Pi (Legacy SDK), Kirby uses, 3", "Pi, 2", "Claude Code, 1", "Codex CLI, 1"],
    "distinct Pi (Legacy SDK) and Pi entries, with Pi (Legacy SDK) matching all three compatible computers",
  );
  assert.equal(items[0]!.getAttribute("aria-checked"), "true");
  assert.equal(menu.getAttribute("aria-label"), "Only computers with", "the menu is named by its heading");
});

// #wg-agent-migration:#37: at 390px six runtime marks squeezed the search to "Searcl".
test("Move agent: the runtime filter shows two marks then +N, and its name lists every chosen runtime", async () => {
  const runtimes = ["claude", "codex", "pi", "kimi-sdk", "builtin", "grok"];
  renderFleet(null, { machines: [computer("src", null), computer("everything", null, { runtimes })] });
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: "everything" })));
  fireEvent.click(screen.getByTestId("agent-migration-target-runtime-filter"));
  const menu = await screen.findByTestId("agent-migration-target-runtime-menu");
  for (const runtime of runtimes.slice(1)) fireEvent.click(within(menu).getByTestId(`agent-migration-target-runtime-${runtime}`));
  const trigger = screen.getByTestId("agent-migration-target-runtime-filter");
  await waitFor(() => assert.equal(screen.getByTestId("agent-migration-target-runtime-more").textContent, "+4"));
  assert.equal(trigger.querySelectorAll("[data-testid=agent-migration-target-runtime-more]").length, 1);
  assert.equal(trigger.childElementCount, 3, "two marks and +4");
  assert.equal(trigger.getAttribute("aria-label"), "Runtime: Claude Code, Built-in Pi, Codex CLI, Grok Build, Kimi Code, and Pi");
  fireEvent.click(within(menu).getByTestId("agent-migration-target-runtime-grok"));
  fireEvent.click(within(menu).getByTestId("agent-migration-target-runtime-pi"));
  fireEvent.click(within(menu).getByTestId("agent-migration-target-runtime-kimi-sdk"));
  fireEvent.click(within(menu).getByTestId("agent-migration-target-runtime-builtin"));
  await waitFor(() => assert.ok(screen.queryByTestId("agent-migration-target-runtime-more") === null, "two chosen: both marks, no +N"));
  assert.equal(screen.getByTestId("agent-migration-target-runtime-filter").getAttribute("aria-label"), "Runtime: Claude Code and Codex CLI");
});

// #wg-agent-migration:b008a57f (Artea): a row drew Pi three times and Kimi twice.
test("Move agent: a row draws each runtime mark once; its name still lists every runtime", async () => {
  const runtimes = ["claude", "pi", "kimi", "pi-sdk", "builtin", "kimi-sdk"];
  renderFleet(null, { machines: [computer("src", null), computer("variants", null, { runtimes })] });
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: "variants" })));
  const marks = screen.getByTestId("agent-migration-target-runtimes-variants");
  assert.deepEqual(
    [...marks.querySelectorAll("[data-runtime-mark]")].map((mark) => mark.getAttribute("data-runtime-mark")),
    ["claude", "pi", "kimi-sdk"],
    "Claude, then one Pi for pi and builtin, one Kimi, in first-seen order (deprecated kimi and pi-sdk are left out, #proj-mobile:12a5218b)",
  );
  assert.equal(marks.getAttribute("aria-label")?.split(", ").length, 4, "every runtime drawn is still named");
});

// #proj-mobile:#533 (artin: "展示一排是不是太挤了"): the marks and the info are
// two groups of one wrapping line, so the info moves whole under the marks
// rather than being cut. #proj-mobile:2786f208 (artin: "没展示完全"): every mark
// is drawn, with no "+N", since a phone has no hover to name the rest.
test("Move agent: a row draws every runtime mark with no +N, names every runtime, and keeps its info one group after the marks", async () => {
  // pi-sdk, copilot and gemini are deprecated: neither drawn nor named.
  const runtimes = ["claude", "codex", "antigravity", "copilot", "pi", "pi-sdk", "kimi-sdk", "gemini", "grok", "opencode"];
  renderFleet(null, {
    machines: [
      computer("src", null),
      computer("seven", null, { runtimes, diskStatus: { availableBytes: 51 * GIB, totalBytes: 100 * GIB } } as Partial<Machine>),
      computer("two", null, { runtimes: ["claude", "codex"], diskStatus: { availableBytes: 51 * GIB, totalBytes: 100 * GIB } } as Partial<Machine>),
    ],
  });
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: "seven" })));
  const marks = screen.getByTestId("agent-migration-target-runtimes-seven");
  assert.deepEqual(
    [...marks.querySelectorAll("[data-runtime-mark]")].map((mark) => mark.getAttribute("data-runtime-mark")),
    ["claude", "codex", "antigravity", "pi", "kimi-sdk", "grok", "opencode"],
    "all seven marks",
  );
  assert.ok(!/\+\d/.test(marks.textContent ?? ""), "no +N");
  // jsdom has no layout: this pins the class. It wraps because ChoiceList's meta group is `flex min-w-0`
  // and only its facts are nowrap, so the marks span shrinks to the row and breaks between marks.
  assert.ok(marks.className.includes("flex-wrap"), "the marks wrap between two marks");
  assert.equal(marks.getAttribute("role"), "img");
  assert.equal(
    marks.getAttribute("aria-label"),
    "Claude Code, Codex CLI, Antigravity CLI, Pi, Kimi Code, Grok Build, OpenCode",
    "every runtime drawn is named; deprecated ones are not",
  );
  assert.equal(screen.getByTestId("agent-migration-target-runtimes-two").querySelectorAll("[data-runtime-mark]").length, 2);

  const line = factsLine("seven");
  const groups = [...line.querySelectorAll('[data-slot="choice-list-meta-group"]')];
  assert.equal(groups.length, 2, "two groups: the marks, then the info");
  assert.ok(groups[0]!.contains(marks));
  const facts = [...groups[1]!.querySelectorAll('[data-slot="choice-list-meta-fact"]')];
  assert.ok(facts.length >= 2, "the info is one group of its own, after the marks, a fact each");
  assert.match(facts.at(-1)!.textContent ?? "", /^Disk 49% used$/, "each fact is its own, not one string cut at \" · \"");
  assert.ok(!groups[1]!.contains(marks));
});

// #proj-mobile:12a5218b (artin): a deprecated runtime gets no mark, except the
// moving agent's own, which the move keeps.
test("Move agent: a row leaves out deprecated runtimes but keeps the agent's own", async () => {
  const kimiAgent = { ...KIRBY, id: "agent-kimi", runtime: "kimi" } as Agent;
  renderFleet(null, {
    agent: kimiAgent,
    machines: [computer("src", null), computer("legacy", null, { runtimes: ["copilot", "kimi", "gemini", "pi-sdk", "claude"] })],
  });
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: "legacy" })));
  const marks = screen.getByTestId("agent-migration-target-runtimes-legacy");
  assert.deepEqual([...marks.querySelectorAll("[data-runtime-mark]")].map((mark) => mark.getAttribute("data-runtime-mark")), ["kimi", "claude"]);
  assert.equal(marks.getAttribute("aria-label"), "Kimi CLI, Claude Code");
});

test("Move agent: a merged mark is struck only when none of its runtimes can run; runtimes with no mark keep a terminal each", () => {
  render(
    <TestIntlProvider>
      <TargetRuntimeMarks testId="marks" runtimes={[
        { runtime: "pi", signedOut: true },
        { runtime: "pi-sdk", signedOut: false },
        { runtime: "kimi", signedOut: true },
        { runtime: "kimi-sdk", signedOut: true },
        { runtime: "copilot", signedOut: true },
        { runtime: "bottega", signedOut: false },
      ]} />
    </TestIntlProvider>,
  );
  const marks = [...screen.getByTestId("marks").children];
  assert.deepEqual(marks.map((mark) => mark.querySelector("[data-runtime-mark]")?.getAttribute("data-runtime-mark")), ["pi", "kimi", "copilot", "bottega"]);
  assert.deepEqual(marks.map((mark) => mark.hasAttribute("data-signed-out")), [false, true, true, false], "Pi runs through pi-sdk; both Kimi runtimes are signed out; copilot and bottega each keep their own");
});

// #wg-agent-migration:#37 (InNOut on staging): a Public Computer showed its creator as its owner.
test("Move agent: a Computer with no owner says Public (no owner), never its creator, grouped as the Computers page groups it", async () => {
  const olive = person(OLIVE, "Olive");
  const tao = person("user-tao", "Tao");
  renderFleet(null, {
    machines: [
      computer("src", null),
      computer("olive-studio", null),
      computer("shared-ci", null, { ownerUserId: null, owner: null, creator: tao, userId: "user-tao" } as Partial<Machine>),
      computer("olive-attached", null, { ownerUserId: null, owner: null, creator: olive, userId: OLIVE, computerAttachedByCurrentUser: true } as Partial<Machine>),
      computer("lab-gpu", "Remy", { creator: tao } as Partial<Machine>),
    ],
  });
  await waitFor(() => assert.ok(screen.getByRole("radio", { name: "olive-studio" })));
  assert.deepEqual(listed(), [
    "# Your computers", "olive-attached", "olive-studio",
    "# Other people's computers", "lab-gpu", "shared-ci",
  ], "isMyComputer, as the Computers page: one the viewer attached is theirs, a Public one someone else attached is not");
  assert.equal(screen.getByTestId("agent-migration-target-owner-shared-ci").textContent, "Public (no owner)");
  assert.equal(screen.getByTestId("agent-migration-target-owner-olive-attached").textContent, "Public (no owner)");
  assert.equal(screen.getByTestId("agent-migration-target-owner-lab-gpu").textContent, "Remy", "an owner's name, not the creator's");
  assert.ok(screen.queryByTestId("agent-migration-target-owner-olive-studio") === null, "the viewer's own: no name");
});

test("Move agent: the checked computer is brought into view after the list loads and re-sorts, until the person scrolls", async () => {
  const scrolledTo: string[] = [];
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function scrollIntoView(this: HTMLElement) {
    const name = document.getElementById(this.getAttribute("aria-labelledby") ?? "")?.textContent?.split(", ")[0];
    if (name) scrolledTo.push(name);
  };
  try {
    renderFleet(ANSWER, { initialTarget: "miles-dev" });
    await settled();
    await waitFor(() => assert.equal(scrolledTo.at(-1), "miles-dev", "the row didn't exist when the dialog opened; it is centered once it does"));
    const before = scrolledTo.length;
    act(() => useAgentStore.setState({ agents: agentsOn([["olive-studio", 5], ["olive-pi", 3]]) } as never));
    assert.ok(scrolledTo.length > before, "a re-sort brings it back into view");
    fireEvent.wheel(screen.getByTestId("agent-migration-target-list"));
    const touched = scrolledTo.length;
    act(() => useAgentStore.setState({ agents: agentsOn([["olive-studio", 1], ["olive-pi", 3]]) } as never));
    assert.equal(scrolledTo.length, touched, "after the person scrolls, the list stays where they put it");
  } finally {
    HTMLElement.prototype.scrollIntoView = original;
  }
});
