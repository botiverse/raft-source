/**
 * Task #113: a Codex access choice (runtimeConfig.codexAccess, Auto or this
 * Computer's Codex config) is stored, started and moved only where the
 * Computer advertises DAEMON_CAPABILITY_CODEX_ACCESS_V1. An older Computer
 * drops the field and runs Codex with full access; refusing is the point.
 * The start gate is in AgentOrchestrator (CodexAccessUpgradeRequiredError).
 *
 * The choice itself is rolled out per server by `codex_access_v0`
 * (CODEX_ACCESS_FEATURE_FLAG_KEY): off, the form hides it and a save that sets
 * or changes it is refused; starting and moving are not gated by the flag.
 */
import { DAEMON_CAPABILITY_CODEX_ACCESS_V1, runtimeConfigCodexAccess, type RuntimeConfig } from "@botiverse/raft-shared";
import type { RefusalInput } from "../lib/refusal";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { cachedServerFlagAnswers } from "./featureFlagReadCache";
import { CODEX_ACCESS_FEATURE_FLAG_KEY, evaluateFeatureFlag } from "./featureFlagService";

export const CODEX_ACCESS_UPGRADE_REQUIRED_MESSAGE = "Upgrade this Computer to use this Codex access choice.";

export const CODEX_ACCESS_UPGRADE_REQUIRED_REFUSAL: RefusalInput = {
  code: "codex_access_upgrade_required",
  error: CODEX_ACCESS_UPGRADE_REQUIRED_MESSAGE,
};

export const CODEX_ACCESS_COMPUTER_UNREACHABLE_REFUSAL: RefusalInput = {
  code: "codex_access_computer_unreachable",
  error: "Connect this Computer to Raft first: it has to confirm it can use this Codex access choice.",
};

export const CODEX_ACCESS_COMPUTER_REQUIRED_REFUSAL: RefusalInput = {
  code: "codex_access_computer_required",
  error: "Choose a Computer for this agent before choosing a Codex access mode.",
};

export const CODEX_ACCESS_UNAVAILABLE_REFUSAL: RefusalInput = {
  code: "codex_access_unavailable",
  error: "This Codex access choice isn't available on this server yet.",
};

/**
 * `codex_access_v0` for a server; a missing server, flag or failed read is off.
 * `cached` reads through the per-process flag cache (the form routes); a save
 * reads it fresh.
 */
export async function codexAccessEnabled(serverId: string | null | undefined, options: { cached?: boolean } = {}): Promise<boolean> {
  if (!serverId) return false;
  const evaluate = async () => (await evaluateFeatureFlag({ key: CODEX_ACCESS_FEATURE_FLAG_KEY, serverId })).enabled === true;
  try {
    if (!options.cached) return await evaluate();
    const [enabled] = await cachedServerFlagAnswers([serverId], CODEX_ACCESS_FEATURE_FLAG_KEY, async () => [await evaluate()]);
    return enabled === true;
  } catch (err) {
    console.error("[CodexAccess] flag evaluation failed; reading it as off", serializeErrorForLog(err));
    return false;
  }
}

export interface CodexAccessCapabilityReader {
  /** true / false as the Computer advertised it; null when no replica holds its connection. */
  machineCapabilityIfKnown(machineId: string, capability: string): Promise<boolean | null>;
}

/**
 * The refusal for saving `next` on `machineId`, or null. A Computer known to
 * lack the capability always refuses (a model-only edit included: the choice
 * could not run there). One that can't be reached refuses only a new or
 * changed choice, so an offline agent's other settings stay editable; its
 * start is gated again when the Computer is back.
 *
 * `flagEnabled` (codex_access_v0 for the agent's server) is asked only for a
 * new or changed choice: off, that save is refused (codex_access_unavailable);
 * an unchanged stored choice goes on to the capability checks.
 */
export async function codexAccessSaveRefusal(
  reader: CodexAccessCapabilityReader,
  machineId: string | null | undefined,
  next: RuntimeConfig,
  existing: RuntimeConfig | null,
  flagEnabled: () => Promise<boolean>,
): Promise<RefusalInput | null> {
  const access = runtimeConfigCodexAccess(next);
  if (!access) return null;
  if (access !== runtimeConfigCodexAccess(existing) && !await flagEnabled()) return CODEX_ACCESS_UNAVAILABLE_REFUSAL;
  if (!machineId) return CODEX_ACCESS_COMPUTER_REQUIRED_REFUSAL;
  const capable = await reader.machineCapabilityIfKnown(machineId, DAEMON_CAPABILITY_CODEX_ACCESS_V1);
  if (capable === true) return null;
  if (capable === false) return CODEX_ACCESS_UPGRADE_REQUIRED_REFUSAL;
  return access === runtimeConfigCodexAccess(existing) ? null : CODEX_ACCESS_COMPUTER_UNREACHABLE_REFUSAL;
}

/** The refusal for moving an agent with `config` onto `targetMachineId`, or null (fail closed: unknown refuses). */
export async function codexAccessMoveRefusal(
  reader: CodexAccessCapabilityReader | undefined,
  targetMachineId: string,
  config: RuntimeConfig,
): Promise<RefusalInput | null> {
  if (!runtimeConfigCodexAccess(config)) return null;
  const capable = reader ? await reader.machineCapabilityIfKnown(targetMachineId, DAEMON_CAPABILITY_CODEX_ACCESS_V1) : null;
  return capable === true ? null : CODEX_ACCESS_UPGRADE_REQUIRED_REFUSAL;
}
