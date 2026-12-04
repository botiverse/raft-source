import "../../../../tests/helpers/domSetup";

import assert from "node:assert/strict";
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
