import "../../../../tests/helpers/domSetup";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { getCreatableRuntimeOptions } from "@botiverse/raft-shared";
import api from "../../../api/client";
import { CreateAgentDialog } from "../CreateAgentDialog";
import { useAgentStore } from "../../../store/agentStore";
import { useChannelStore } from "../../../store/channelStore";
import { useMachineStore } from "../../../store/machineStore";
import { useServerStore } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { minimalRuntimeFormV2Response, RUNTIME_FORM_V2_MARKER } from "../../../../tests/helpers/runtimeFormV2";

/**
 * A Create agent card's suggestedEnvVars: the dialog shows them open (not
 * under Advanced), every name and value, labelled as the sending agent's
 * proposal; the person edits or removes each, and what is left is what the
 * create request sends.
 */

const originalGet = api.get;
const originalPost = api.post;
const originalServerState = useServerStore.getState();

afterEach(() => {
  cleanup();
  api.get = originalGet;
  api.post = originalPost;
  useServerStore.setState(originalServerState, true);
});

/** Create Agent is a heavy dialog: on a cold, loaded CI runner one step can take several seconds. */
const SLOW = { timeout: 15_000 };

type Post = { url: string; body?: Record<string, unknown> };

function seed(): Post[] {
  useServerStore.setState({
    current: { id: "server-1", name: "Lumen Studio", slug: "lumen", avatarUrl: null, ownerId: "owner-1", onboardingAgentId: null, hideHumansFromMembers: false, plan: "pro", planDowngradedAt: null, role: "owner", createdAt: "2026-07-14T00:00:00.000Z" },
    members: [],
    billing: null,
    loadBilling: async () => undefined,
  } as never);
  useMachineStore.setState({
    machines: [{ id: "machine-1", name: "Mac", description: null, status: "online", statusVersion: 1, apiKeyPrefix: null, runtimes: ["cursor"], hostname: "mac.local", os: "darwin", daemonVersion: "0.72.6", lastHeartbeat: "2026-07-14T00:00:00.000Z", createdAt: "2026-07-14T00:00:00.000Z" }],
  } as never);
  useChannelStore.setState({ channels: [] } as never);
  useAgentStore.setState({ agents: [], loading: false } as never);
  api.get = (async (url: string) => url.endsWith("/runtime-options")
    ? { data: { context: "new_agent", machineId: "machine-1", options: getCreatableRuntimeOptions().filter((r) => r.id !== "grok").map((r) => ({ runtimeId: r.id, capabilityStatus: r.id === "cursor" ? "available" : "not_installed", admissionStatus: "available_for_new", admissionReason: null, current: false, availableForNew: true, manageableForCurrentAgent: false, canSelectInThisContext: r.id === "cursor", ...RUNTIME_FORM_V2_MARKER })) } }
    : minimalRuntimeFormV2Response(url) ?? { data: { models: [{ id: "auto", label: "Auto" }] } }) as never;
  const posts: Post[] = [];
  api.post = (async (url: string, body?: Record<string, unknown>) => {
    posts.push({ url, body });
    return { data: url === "/agents" ? { id: "agent-1", name: "scout" } : {} };
  }) as never;
  return posts;
}

function renderDialog(props: { prefilledEnvVars?: Record<string, string>; prefilledEnvVarsProposer?: string }) {
  render(
    <MemoryRouter initialEntries={["/s/lumen"]}>
      <TestIntlProvider locale="en">
        <CreateAgentDialog prefilledName="scout" onClose={() => undefined} fromActionCard {...props} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

const createButton = () => screen.getAllByRole("button").find((el) => (el.textContent ?? "").trim() === "Create");
const inputs = (section: HTMLElement) => within(section).getAllByRole("textbox") as HTMLInputElement[];

async function submitAndGetEnvVars(posts: Post[]) {
  const create = await waitFor(() => {
    const button = createButton();
    assert.ok(button && !(button as HTMLButtonElement).disabled, "Create is enabled");
    return button;
  }, SLOW);
  fireEvent.click(create);
  const post = await waitFor(() => {
    const found = posts.find((candidate) => candidate.url === "/agents");
    assert.ok(found);
    return found;
  }, SLOW);
  assert.equal(post.body?.envVars, undefined, "nothing outside the form values");
  return (post.body?.formValues as Record<string, unknown>).envVars;
}

test("the card's variables are shown open, labelled as the agent's, and what the person keeps is sent", async () => {
  const posts = seed();
  renderDialog({ prefilledEnvVars: { TEAM: "growth", LOG_LEVEL: "debug", REGION: "eu" }, prefilledEnvVarsProposer: "Scout" });

  const section = await waitFor(() => screen.getByTestId("create-agent-proposed-env-vars"), SLOW);
  assert.match(section.textContent ?? "", /Environment variables/);
  assert.match(section.textContent ?? "", /Proposed by Scout\. Check each name and value/);
  assert.deepEqual(inputs(section).map((input) => input.value), ["TEAM", "growth", "LOG_LEVEL", "debug", "REGION", "eu"]);

  // Edit one value, remove another.
  fireEvent.change(inputs(section)[1]!, { target: { value: "platform" } });
  fireEvent.click(within(section).getAllByRole("button", { name: /remove/i })[2]!);
  assert.deepEqual(inputs(section).map((input) => input.value), ["TEAM", "platform", "LOG_LEVEL", "debug"]);

  assert.deepEqual(await submitAndGetEnvVars(posts), { TEAM: "platform", LOG_LEVEL: "debug" });
});

test("a proposed config directory is shown unticked with a warning naming the agent, and sent only once ticked", async () => {
  let posts = seed();
  renderDialog({ prefilledEnvVars: { CODEX_HOME: "/Users/x/.codex", TEAM: "growth" }, prefilledEnvVarsProposer: "Scout" });
  let row = await waitFor(() => screen.getByTestId("create-agent-proposed-config-dir"), SLOW);
  assert.match(row.textContent ?? "", /CODEX_HOME/);
  assert.match(row.textContent ?? "", /Scout proposes this config directory.*runs on this Computer as the new agent.*only if you tick it/);
  assert.equal((within(row).getByRole("textbox") as HTMLInputElement).value, "/Users/x/.codex");
  assert.equal(within(row).getByRole("checkbox").getAttribute("aria-checked"), "false");
  assert.deepEqual(await submitAndGetEnvVars(posts), { TEAM: "growth" }, "unticked: not sent");
  cleanup();

  posts = seed();
  renderDialog({ prefilledEnvVars: { CODEX_HOME: "/Users/x/.codex", TEAM: "growth" }, prefilledEnvVarsProposer: "Scout" });
  row = await waitFor(() => screen.getByTestId("create-agent-proposed-config-dir"), SLOW);
  fireEvent.change(within(row).getByRole("textbox"), { target: { value: "/Users/x/.codex-work" } });
  fireEvent.click(within(row).getByRole("checkbox"));
  assert.deepEqual(await submitAndGetEnvVars(posts), { TEAM: "growth", CODEX_HOME: "/Users/x/.codex-work" });
});

test("without a known proposer the label still says the card's agent proposed them; no card variables, no section", async () => {
  seed();
  renderDialog({ prefilledEnvVars: { TEAM: "growth" } });
  const section = await waitFor(() => screen.getByTestId("create-agent-proposed-env-vars"), SLOW);
  assert.match(section.textContent ?? "", /Proposed by the agent that sent this card/);
  cleanup();

  seed();
  renderDialog({});
  await waitFor(() => assert.ok(createButton()), SLOW);
  assert.ok(screen.queryByTestId("create-agent-proposed-env-vars") === null, "no section without card variables");
});

/**
 * A Create agent card's suggestedModel / suggestedEffort (#triage:#822): the
 * dialog starts on them where the chosen Computer + runtime offer them, and
 * drops them once the person picks another Computer or runtime (that
 * combination gets its own defaults, never the carried-over suggestion).
 * Codex's and Claude's real create forms (runtime-form fixtures).
 */

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../../../../runtime-form/fixtures/${name}`, import.meta.url), "utf8")) as unknown;
const FORMS: Record<string, { form: string; sources: Record<string, string> }> = {
  codex: {
    form: "codex.form.v3.json",
    sources: { model: "codex.option-source.model.v3.json", reasoningEffort: "codex.option-source.reasoning-effort.v3.json", speed: "codex.option-source.speed.v3.json", codexAccess: "codex.option-source.codex-access.v3.json" },
  },
  claude: {
    form: "claude.form.v3.json",
    sources: { model: "claude.option-source.model.v3.json", reasoningEffort: "claude.option-source.reasoning-effort.v3.json", provider: "claude.option-source.provider.v3.json", authType: "claude.option-source.auth-type.v3.json" },
  },
};

function machine(id: string, name: string, status = "online") {
  return { id, name, description: null, status, statusVersion: 1, apiKeyPrefix: null, runtimes: ["codex", "claude"], hostname: `${id}.local`, os: "darwin", daemonVersion: "0.72.6", lastHeartbeat: "2026-07-14T00:00:00.000Z", createdAt: "2026-07-14T00:00:00.000Z" };
}

function seedSuggestion(): Post[] {
  useServerStore.setState({
    current: { id: "server-1", name: "Lumen Studio", slug: "lumen", avatarUrl: null, ownerId: "owner-1", onboardingAgentId: null, hideHumansFromMembers: false, plan: "pro", planDowngradedAt: null, role: "owner", createdAt: "2026-07-14T00:00:00.000Z" },
    members: [],
    billing: null,
    loadBilling: async () => undefined,
  } as never);
  useMachineStore.setState({ machines: [machine("machine-1", "Mac"), machine("machine-2", "Studio"), machine("machine-3", "Laptop", "offline")] } as never);
  useChannelStore.setState({ channels: [] } as never);
  useAgentStore.setState({ agents: [], loading: false } as never);
  api.get = (async (url: string) => {
    if (url.endsWith("/runtime-options")) {
      return { data: { context: "new_agent", machineId: "machine-1", options: ["codex", "claude"].map((runtimeId) => ({ runtimeId, capabilityStatus: "available", admissionStatus: "available_for_new", admissionReason: null, current: false, availableForNew: true, manageableForCurrentAgent: false, canSelectInThisContext: true, ...RUNTIME_FORM_V2_MARKER })) } };
    }
    const source = /\/runtime-forms\/v2\/([^/?]+)\/option-sources\/([^/?]+)/.exec(url);
    if (source) return { data: fixture(FORMS[source[1]!]!.sources[source[2]!]!) };
    const form = /\/runtime-forms\/v2\/([^/?]+)$/.exec(url);
    if (form) return { data: fixture(FORMS[form[1]!]!.form) };
    return { data: {} };
  }) as never;
  const posts: Post[] = [];
  api.post = (async (url: string, body?: Record<string, unknown>) => {
    posts.push({ url, body });
    return { data: url === "/agents" ? { id: "agent-1", name: "scout" } : {} };
  }) as never;
  return posts;
}

/** `prefilledMachineId`: the card's Computer; an offline one leaves the Computer picker empty. */
function renderSuggestion(prefilledMachineId = "machine-1") {
  render(
    <MemoryRouter initialEntries={["/s/lumen"]}>
      <TestIntlProvider locale="en">
        <CreateAgentDialog
          prefilledName="scout"
          prefilledMachineId={prefilledMachineId}
          prefilledMachineMode="preferred"
          prefilledRuntime="codex"
          prefilledModel="gpt-7-preview"
          prefilledReasoningEffort="max"
          onClose={() => undefined}
          fromActionCard
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

/** A picker by what it shows: a select's text, or a model/effort combobox input's value. */
const combobox = (text: string) => screen.getAllByRole("combobox").find((el) => el.textContent?.includes(text) || (el as HTMLInputElement).value === text);

async function choose(current: string, option: string) {
  const trigger = await waitFor(() => {
    const found = combobox(current);
    assert.ok(found, `a picker showing ${current}`);
    return found;
  }, SLOW);
  if (trigger instanceof HTMLInputElement) {
    // A model / effort combobox opens from its input.
    fireEvent.focus(trigger);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
  } else fireEvent.click(trigger);
  const item = await screen.findByRole("option", { name: new RegExp(`^${option}`) }, SLOW);
  fireEvent.pointerDown(item, { button: 0, pointerType: "mouse" });
  fireEvent.mouseDown(item, { button: 0 });
  fireEvent.pointerUp(item, { button: 0, pointerType: "mouse" });
  fireEvent.mouseUp(item, { button: 0 });
  fireEvent.click(item, { button: 0 });
}

async function submittedModel(posts: Post[]) {
  const create = await waitFor(() => {
    const button = createButton();
    assert.ok(button && !(button as HTMLButtonElement).disabled, "Create is enabled");
    return button;
  }, SLOW);
  fireEvent.click(create);
  const post = await waitFor(() => {
    const found = posts.find((candidate) => candidate.url === "/agents");
    assert.ok(found);
    return found;
  }, SLOW);
  const values = post.body?.formValues as Record<string, unknown>;
  return { runtime: post.body?.runtime, model: values.model, reasoningEffort: values.reasoningEffort };
}

test("the card's model and effort are preselected where the Computer and runtime offer them", async () => {
  const posts = seedSuggestion();
  renderSuggestion();
  await waitFor(() => assert.ok(combobox("GPT-7 Preview"), "the suggested model is shown"), SLOW);
  assert.ok(combobox("Max"), "and its suggested effort");
  assert.deepEqual(await submittedModel(posts), { runtime: "codex", model: "gpt-7-preview", reasoningEffort: "max" });
});

test("picking another Computer drops the suggestion: its own defaults, also back on the same runtime", async () => {
  const posts = seedSuggestion();
  renderSuggestion();
  await waitFor(() => assert.ok(combobox("GPT-7 Preview")), SLOW);
  await choose("Mac", "Studio");
  await waitFor(() => assert.ok(combobox("GPT-5.6 Sol"), "the default model"), SLOW);
  assert.deepEqual(await submittedModel(posts), { runtime: "codex", model: "gpt-5.6-sol", reasoningEffort: "medium" });
});

test("picking another runtime drops the suggestion, and coming back to it does not restore it", async () => {
  const posts = seedSuggestion();
  renderSuggestion();
  await waitFor(() => assert.ok(combobox("GPT-7 Preview")), SLOW);
  await choose("Codex CLI", "Claude Code");
  await waitFor(() => assert.ok(combobox("Claude Opus")), SLOW);
  await choose("Claude Code", "Codex CLI");
  await waitFor(() => assert.ok(combobox("GPT-5.6 Sol"), "the default model"), SLOW);
  assert.deepEqual(await submittedModel(posts), { runtime: "codex", model: "gpt-5.6-sol", reasoningEffort: "medium" });
});

test("a runtime edit made while the suggestion showed keeps the person's change, not the suggestion, on coming back", async () => {
  const posts = seedSuggestion();
  renderSuggestion();
  await waitFor(() => assert.ok(combobox("GPT-7 Preview")), SLOW);
  await choose("Max", "Low");
  await waitFor(() => assert.ok(combobox("Low"), "the person's effort"), SLOW);
  await choose("Codex CLI", "Claude Code");
  await waitFor(() => assert.ok(combobox("Claude Opus")), SLOW);
  await choose("Claude Code", "Codex CLI");
  await waitFor(() => assert.ok(combobox("GPT-5.6 Sol"), "the default model, not the suggested one"), SLOW);
  assert.deepEqual(await submittedModel(posts), { runtime: "codex", model: "gpt-5.6-sol", reasoningEffort: "low" });
});

test("the same after Computer A -> B -> A", async () => {
  const posts = seedSuggestion();
  renderSuggestion();
  await waitFor(() => assert.ok(combobox("GPT-7 Preview")), SLOW);
  await choose("Max", "Low");
  await waitFor(() => assert.ok(combobox("Low"), "the person's effort"), SLOW);
  await choose("Mac", "Studio");
  await waitFor(() => assert.ok(combobox("GPT-5.6 Sol")), SLOW);
  await choose("Studio", "Mac");
  await waitFor(() => assert.ok(combobox("Mac") && combobox("GPT-5.6 Sol"), "back on Mac, the default model"), SLOW);
  assert.deepEqual(await submittedModel(posts), { runtime: "codex", model: "gpt-5.6-sol", reasoningEffort: "low" });
});

test("a first pick from an empty Computer picker keeps the suggestion", async () => {
  const posts = seedSuggestion();
  renderSuggestion("machine-3");
  await choose("Select...", "Mac");
  await waitFor(() => assert.ok(combobox("GPT-7 Preview"), "the suggested model"), SLOW);
  assert.deepEqual(await submittedModel(posts), { runtime: "codex", model: "gpt-7-preview", reasoningEffort: "max" });
});
