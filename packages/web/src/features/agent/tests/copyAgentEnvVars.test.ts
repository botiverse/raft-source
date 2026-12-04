import assert from "node:assert/strict";
import { EXTERNAL_AGENT_RUNTIME_ID } from "@botiverse/raft-shared";
import type { Agent } from "../../../store/agentStore";
import { copyableSameComputerEnvVarAgents, mergeCopiedEnvVars } from "../../../components/agent/copyAgentEnvVars";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    name: "atlas",
    displayName: "Atlas",
    avatarUrl: "pixel:atlas",
    description: null,
    status: "active",
    model: "gpt-5.6-sol",
    runtime: "codex",
    serverRole: "member",
    reasoningEffort: null,
    executionMode: "byoc",
    envVars: null,
    runtimeConfig: null,
    machineId: "machine-1",
    creatorType: "user",
    creatorId: "user-1",
    creator: null,
    createdAgents: [],
    deletedAt: null,
    createdAt: "2026-11-24T00:00:00.000Z",
    ...overrides,
  };
}

test("copyableSameComputerEnvVarAgents lists only editable agents on the same Computer with valid user env vars", () => {
  const agents: Agent[] = [
    makeAgent({
      id: "self",
      name: "self",
      displayName: "Self",
      runtimeConfig: {
        version: 1,
        runtime: "codex",
        model: { kind: "preset", id: "gpt-5.6-sol" },
        mode: { kind: "default" },
        reasoningEffort: null,
        envVars: { HTTP_PROXY: "http://proxy:8080" },
      },
    }),
    makeAgent({
      id: "atlas",
      name: "atlas",
      displayName: "Atlas",
      runtimeConfig: {
        version: 1,
        runtime: "codex",
        model: { kind: "preset", id: "gpt-5.6-sol" },
        mode: { kind: "default" },
        reasoningEffort: null,
        envVars: {
          HTTP_PROXY: "http://proxy.corp.internal:8080",
          CODEX_HOME: "/Users/mia/.codex-work",
          OPENAI_API_KEY: "sk-user-entered-key",
          SLOCK_ONBOARDING_MEMORY_SEED: "first-cindy",
        },
      },
    }),
    makeAgent({
      id: "other-machine",
      name: "remote",
      displayName: "Remote",
      machineId: "machine-2",
      envVars: { HTTP_PROXY: "http://other:8080" },
    }),
    makeAgent({
      id: "other-owner",
      name: "stranger",
      displayName: "Stranger",
      creatorId: "user-2",
      envVars: { HTTP_PROXY: "http://stranger:8080" },
    }),
    makeAgent({
      id: "deleted",
      name: "gone",
      displayName: "Gone",
      deletedAt: "2026-11-24T01:00:00.000Z",
      envVars: { HTTP_PROXY: "http://gone:8080" },
    }),
    makeAgent({
      id: "external",
      name: "ext",
      displayName: "External",
      external: true,
      envVars: { HTTP_PROXY: "http://ext:8080" },
    }),
    makeAgent({
      id: "app-bot",
      name: "bot",
      displayName: "Bot",
      managedByAppInstallId: "install-1",
      envVars: { HTTP_PROXY: "http://bot:8080" },
    }),
    makeAgent({
      id: "seed-only",
      name: "cindy",
      displayName: "Cindy",
      envVars: { SLOCK_ONBOARDING_MEMORY_SEED: "first-cindy" },
    }),
    makeAgent({
      id: "external-runtime",
      name: "ext-runtime-bot",
      displayName: "External Runtime Bot",
      runtime: EXTERNAL_AGENT_RUNTIME_ID,
      envVars: { HTTP_PROXY: "http://external-runtime:8080" },
    }),
    makeAgent({
      id: "bounded-summary",
      name: "summary-only",
      displayName: "Summary Only",
      profileProjection: "channel_summary",
      envVars: { HTTP_PROXY: "http://summary:8080" },
    }),
    makeAgent({
      id: "bolt",
      name: "bolt",
      displayName: "Bolt",
      envVars: {
        ANTHROPIC_BASE_URL: "https://relay.example.com",
        PLAYWRIGHT_BROWSERS_PATH: "/opt/pw",
        " playwright_browsers_path ": "/opt/pw-dup",
      },
    }),
  ];

  // Member who created self, atlas, bolt (cannot edit user-2's stranger).
  const forClaude = copyableSameComputerEnvVarAgents({
    agents,
    machineId: "machine-1",
    targetRuntimeId: "claude",
    excludeAgentId: "self",
    currentUserId: "user-1",
    capabilities: { editAgents: false },
  });

  assert.deepEqual(
    forClaude.map((candidate) => ({
      id: candidate.agentId,
      name: candidate.name,
      keys: candidate.entries.map((entry) => entry.key),
    })),
    [
      {
        id: "atlas",
        name: "Atlas",
        // No frontend secret filtering (#proj-runtime:60466d76 msg 74e6a975): OPENAI_API_KEY stays; internal seed dropped.
        keys: ["HTTP_PROXY", "CODEX_HOME", "OPENAI_API_KEY"],
      },
      {
        id: "bolt",
        name: "Bolt",
        // ANTHROPIC_BASE_URL is controlled for Claude so it is dropped; PLAYWRIGHT_BROWSERS_PATH stays.
        keys: ["PLAYWRIGHT_BROWSERS_PATH"],
      },
    ],
  );

  // Admin (editAgents: true) also sees user-2's agent on the same Computer.
  const forAdminOnCodex = copyableSameComputerEnvVarAgents({
    agents,
    machineId: "machine-1",
    targetRuntimeId: "codex",
    excludeAgentId: "self",
    currentUserId: "user-1",
    capabilities: { editAgents: true },
  });
  assert.deepEqual(
    forAdminOnCodex.map((candidate) => candidate.agentId),
    ["atlas", "bolt", "other-owner"],
  );
  // On Codex, ANTHROPIC_BASE_URL is not controlled by Codex, so Bolt keeps it.
  assert.deepEqual(
    forAdminOnCodex.find((candidate) => candidate.agentId === "bolt")?.entries.map((entry) => entry.key),
    ["ANTHROPIC_BASE_URL", "PLAYWRIGHT_BROWSERS_PATH"],
  );
});

test("mergeCopiedEnvVars appends without overwriting existing keys (case-insensitive) and removes untouched blank rows", () => {
  const merged = mergeCopiedEnvVars(
    [
      { key: "LOG_LEVEL", value: "debug" },
      { key: "", value: "" },
    ],
    [
      { key: "log_level", value: "info" },
      { key: "LOG_LEVEL", value: "warn" },
      { key: "HTTP_PROXY", value: "http://proxy:8080" },
      { key: "http_proxy", value: "http://duplicate-ignored:8080" },
      { key: "CODEX_HOME", value: "/Users/mia/.codex-work" },
    ],
  );
  assert.deepEqual(merged, {
    next: [
      { key: "LOG_LEVEL", value: "debug" },
      { key: "HTTP_PROXY", value: "http://proxy:8080" },
      { key: "CODEX_HOME", value: "/Users/mia/.codex-work" },
    ],
    addedCount: 2,
    keptKeys: ["LOG_LEVEL"],
  });

  // When every source key already exists, nothing is added and existing rows stay intact.
  const repeat = mergeCopiedEnvVars(merged.next, [
    { key: "HTTP_PROXY", value: "http://other:9090" },
    { key: "CODEX_HOME", value: "/other" },
  ]);
  assert.deepEqual(repeat, {
    next: merged.next,
    addedCount: 0,
    keptKeys: ["HTTP_PROXY", "CODEX_HOME"],
  });
});
