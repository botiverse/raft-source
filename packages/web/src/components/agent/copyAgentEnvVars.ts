import { isControlledRuntimeEnvKey } from "@botiverse/raft-shared";
import type { ServerCapabilities } from "@botiverse/raft-shared";
import type { Agent } from "../../store/agentStore";
import { canEditAgentRuntimeConfig } from "../../utils/agentVisibility";
import { hydrateRuntimeConfigForm } from "../../utils/runtimeConfigForm";

export interface CopyableEnvVarEntry {
  key: string;
  value: string;
}

export interface CopyableAgentEnvVars {
  agentId: string;
  name: string;
  avatarUrl: string | null;
  entries: CopyableEnvVarEntry[];
}

export interface MergedCopiedEnvVars {
  next: CopyableEnvVarEntry[];
  addedCount: number;
  keptKeys: string[];
}

/** Raft's internal onboarding marker stored in envVars; never offered as a user variable. */
const INTERNAL_ENV_VAR_KEYS = new Set(["SLOCK_ONBOARDING_MEMORY_SEED"]);

/**
 * #proj-runtime:#99: other agents on the same Computer that the viewer can
 * already edit (`canEditAgentRuntimeConfig`) and that have at least one
 * user-defined env var valid for `targetRuntimeId`.
 *
 * Uses `hydrateRuntimeConfigForm(agent).envVars` (the Advanced env vars only,
 * never provider-mirrored fields) and silently drops internal markers plus keys
 * controlled by `targetRuntimeId` (which the server rejects on save). No extra
 * web-side secret rules: what the viewer can already read on the source agent
 * copies verbatim (#proj-runtime:60466d76 msg 74e6a975).
 */
export function copyableSameComputerEnvVarAgents({
  agents,
  machineId,
  targetRuntimeId,
  excludeAgentId,
  currentUserId,
  capabilities,
}: {
  agents: readonly Agent[];
  machineId: string | null | undefined;
  targetRuntimeId: string;
  excludeAgentId?: string;
  currentUserId: string | undefined;
  capabilities: Pick<ServerCapabilities, "editAgents">;
}): CopyableAgentEnvVars[] {
  if (!machineId) return [];
  const result: CopyableAgentEnvVars[] = [];
  for (const agent of agents) {
    if (agent.machineId !== machineId) continue;
    if (excludeAgentId && agent.id === excludeAgentId) continue;
    if (!canEditAgentRuntimeConfig(agent, currentUserId, capabilities, {
      isBoundedPublicProjection: agent.profileProjection === "channel_summary",
    })) continue;

    const rawEnv = hydrateRuntimeConfigForm({
      runtime: agent.runtime,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      envVars: agent.envVars,
      runtimeConfig: agent.runtimeConfig,
    }).envVars;
    if (!rawEnv) continue;

    const entries: CopyableEnvVarEntry[] = [];
    const seenKeys = new Set<string>();
    for (const [rawKey, value] of Object.entries(rawEnv)) {
      const key = rawKey.trim();
      if (!key) continue;
      const upper = key.toUpperCase();
      if (INTERNAL_ENV_VAR_KEYS.has(upper)) continue;
      if (targetRuntimeId && isControlledRuntimeEnvKey(targetRuntimeId, key)) continue;
      if (seenKeys.has(upper)) continue;
      seenKeys.add(upper);
      entries.push({ key, value });
    }
    if (entries.length === 0) continue;

    result.push({
      agentId: agent.id,
      name: agent.displayName?.trim() || agent.name,
      avatarUrl: agent.avatarUrl ?? null,
      entries,
    });
  }
  result.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return result;
}

/**
 * Append copied env vars without overwriting existing keys (case-insensitive).
 * Any completely blank placeholder row (`key === "" && value === ""`) is
 * removed when new rows are added so clicking "+ Add variable" then copying
 * does not leave an empty row above the copied ones.
 */
export function mergeCopiedEnvVars(
  current: readonly CopyableEnvVarEntry[],
  source: readonly CopyableEnvVarEntry[],
): MergedCopiedEnvVars {
  const existingKeys = new Map<string, string>();
  for (const entry of current) {
    const key = entry.key.trim();
    if (!key) continue;
    const upper = key.toUpperCase();
    if (!existingKeys.has(upper)) existingKeys.set(upper, key);
  }

  const toAdd: CopyableEnvVarEntry[] = [];
  const keptKeys: string[] = [];
  const seenSourceKeys = new Set<string>();
  for (const entry of source) {
    const key = entry.key.trim();
    if (!key) continue;
    const upper = key.toUpperCase();
    if (seenSourceKeys.has(upper)) continue;
    seenSourceKeys.add(upper);
    const existing = existingKeys.get(upper);
    if (existing !== undefined) {
      keptKeys.push(existing);
      continue;
    }
    toAdd.push({ key, value: entry.value });
  }

  if (toAdd.length === 0) {
    return { next: [...current], addedCount: 0, keptKeys };
  }

  const base = current.filter((entry) => entry.key.trim() !== "" || entry.value !== "");
  return {
    next: [...base, ...toAdd],
    addedCount: toAdd.length,
    keptKeys,
  };
}
