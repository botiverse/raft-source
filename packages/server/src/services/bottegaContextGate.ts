/**
 * #oar-raft:#82: a Bottega context size (runtimeConfig.context) is saved only
 * for an agent whose Computer advertises DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1.
 * An older Computer drops the field when it reads the config and runs the
 * agent at bottega's default size; nothing tells the person who chose one, so
 * the save says it instead.
 *
 * Only a new or changed size is checked. An unchanged stored size keeps
 * saving (the agent's other settings stay editable on any Computer), and so
 * does clearing it. Unlike Codex access, a size an older Computer drops is no
 * risk, so starting and moving the agent are not gated.
 */
import { DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1, runtimeConfigBottegaContext, type RuntimeConfig } from "@botiverse/raft-shared";
import type { RefusalInput } from "../lib/refusal";
import type { CodexAccessCapabilityReader } from "./codexAccessGate";

export const BOTTEGA_CONTEXT_UPGRADE_REQUIRED_REFUSAL: RefusalInput = {
  code: "bottega_context_upgrade_required",
  error: "Upgrade this Computer to choose a context size.",
};

export const BOTTEGA_CONTEXT_COMPUTER_UNREACHABLE_REFUSAL: RefusalInput = {
  code: "bottega_context_computer_unreachable",
  error: "Connect this Computer to Raft first: it has to confirm it can use this context size.",
};

/** The refusal for saving `next` on `machineId`, or null. */
export async function bottegaContextSaveRefusal(
  reader: CodexAccessCapabilityReader,
  machineId: string | null | undefined,
  next: RuntimeConfig,
  existing: RuntimeConfig | null,
): Promise<RefusalInput | null> {
  const context = runtimeConfigBottegaContext(next);
  if (context === undefined || context === runtimeConfigBottegaContext(existing)) return null;
  const capable = machineId ? await reader.machineCapabilityIfKnown(machineId, DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1) : null;
  if (capable === true) return null;
  return capable === false ? BOTTEGA_CONTEXT_UPGRADE_REQUIRED_REFUSAL : BOTTEGA_CONTEXT_COMPUTER_UNREACHABLE_REFUSAL;
}
