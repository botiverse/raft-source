import "../../../../tests/helpers/domSetup";

import assert from "node:assert/strict";
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { getRuntimeDisplayName } from "@botiverse/raft-shared";
import type { RuntimeSelectionOption } from "@botiverse/raft-shared";
import api from "../../../api/client";
import { AgentRuntimeConfigEditor } from "../AgentRuntimeConfigEditor";
import { useAgentStore } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import { useMachineStore } from "../../../store/machineStore";
import { useServerStore } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { minimalRuntimeFormV2, RUNTIME_FORM_V2_MARKER } from "../../../../tests/helpers/runtimeFormV2";

configure({ asyncUtilTimeout: 5_000 });

const originalGet = api.get;
const originalServerState = useServerStore.getState();
const originalAgentState = useAgentStore.getState();
const originalMachineState = useMachineStore.getState();
const originalAuthState = useAuthStore.getState();

const MACHINE_ID = "machine-offline-sdk";
const AGENT_ID = "agent-cursor-1";

function seedEnvironment(machineStatus: "online" | "offline", updateAgent: AgentRuntimeUpdateSpy) {
  useServerStore.setState({
    current: {
      id: "server-1",
      name: "Test Server",
      slug: "test-server",
      avatarUrl: null,
      ownerId: "owner-1",
      onboardingAgentId: null,
      hideHumansFromMembers: false,
      plan: "pro",
      planDowngradedAt: null,
      role: "owner",
      createdAt: "2026-07-14T00:00:00.000Z",
    },
    members: [],
  } as never);
  useAuthStore.setState({ user: { id: "owner-1", name: "owner", email: "owner@example.com" } } as never);
  useMachineStore.setState({
    loadStatus: "loaded",
    machines: [{
      id: MACHINE_ID,
      name: "linux-sdk-box",
      description: null,
      status: machineStatus,
      statusVersion: 1,
      apiKeyPrefix: null,
      // SDK-only Linux Computer: when offline (or missing CLI), `cursor` is absent from reported runtimes.
      runtimes: ["claude"],
      hostname: "linux-sdk-box",
      os: "linux",
      daemonVersion: "1.25.17",
      lastHeartbeat: "2026-07-14T00:00:00.000Z",
      createdAt: "2026-07-14T00:00:00.000Z",
    }],
  } as never);
  useAgentStore.setState({
    agents: [],
    loading: false,
    updateAgent,
  } as never);
  api.get = (async (url: string) => {
    if (url.endsWith(`/agents/${AGENT_ID}/runtime-form`)) {
      return { data: minimalRuntimeFormV2("cursor", { model: "composer-2" }) };
    }
    return { data: {} };
  }) as never;
}

type AgentRuntimeUpdateSpy = (
  id: string,
  fields: Record<string, unknown>,
  options?: { restartMode?: "restart" | "session" },
) => Promise<{ configApply?: string; configApplyNewSession?: boolean }>;

const cursorAgent: Agent = {
  id: AGENT_ID,
  serverId: "server-1",
  name: "cursor-worker",
  displayName: "Cursor Worker",
  status: "inactive",
  runtime: "cursor",
  model: "composer-2",
  executionMode: "byoc",
  machineId: MACHINE_ID,
} as unknown as Agent;

const offlineCursorRuntimeOptions: RuntimeSelectionOption[] = [
  {
    runtimeId: "cursor",
    capabilityStatus: "not_installed",
    admissionStatus: "available_for_new",
    admissionReason: null,
    current: true,
    availableForNew: true,
    manageableForCurrentAgent: true,
    canSelectInThisContext: true,
    ...RUNTIME_FORM_V2_MARKER,
  },
  {
    runtimeId: "claude",
    capabilityStatus: "available",
    admissionStatus: "available_for_new",
    admissionReason: null,
    current: false,
    availableForNew: true,
    manageableForCurrentAgent: false,
    canSelectInThisContext: true,
    ...RUNTIME_FORM_V2_MARKER,
  },
];

afterEach(() => {
  cleanup();
  api.get = originalGet;
  useServerStore.setState(originalServerState, true);
  useAgentStore.setState(originalAgentState, true);
  useMachineStore.setState(originalMachineState, true);
  useAuthStore.setState(originalAuthState, true);
});

test("#proj-runtime:#116: offline Computer shows plain current runtime name (never 'not installed') and keeps Save enabled", async () => {
  const saves: Array<{ id: string; fields: Record<string, unknown> }> = [];
  seedEnvironment("offline", async (id, fields) => {
    saves.push({ id, fields });
    return {};
  });

  render(
    <MemoryRouter initialEntries={["/s/test-server"]}>
      <TestIntlProvider locale="en">
        <AgentRuntimeConfigEditor
          agent={cursorAgent}
          runtimeOptions={{ options: offlineCursorRuntimeOptions, loading: false }}
          onClose={() => undefined}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );

  const modelInput = await screen.findByLabelText("Model");
  const trigger = screen.getByRole("combobox");
  const cursorName = getRuntimeDisplayName("cursor");
  assert.equal((trigger.textContent ?? "").trim(), cursorName);
  assert.equal((trigger.textContent ?? "").includes("not installed"), false);

  fireEvent.change(modelInput, { target: { value: "gpt-5.3-codex" } });
  const saveButton = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  await waitFor(() => {
    assert.equal(saveButton.disabled, false);
  });

  fireEvent.click(saveButton);
  await waitFor(() => {
    assert.equal(saves.length, 1);
  });
  assert.equal(saves[0]?.id, AGENT_ID);
});

test("#proj-runtime:#116: online Computer missing the CLI still reports 'not installed' on the current row while allowing config edits", async () => {
  seedEnvironment("online", async () => ({}));

  render(
    <MemoryRouter initialEntries={["/s/test-server"]}>
      <TestIntlProvider locale="en">
        <AgentRuntimeConfigEditor
          agent={cursorAgent}
          runtimeOptions={{ options: offlineCursorRuntimeOptions, loading: false }}
          onClose={() => undefined}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );

  const modelInput = await screen.findByLabelText("Model");
  const trigger = screen.getByRole("combobox");
  assert.equal((trigger.textContent ?? "").includes("(not installed)"), true);

  fireEvent.change(modelInput, { target: { value: "gpt-5.3-codex" } });
  const saveButton = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  await waitFor(() => {
    assert.equal(saveButton.disabled, false);
  });
});
