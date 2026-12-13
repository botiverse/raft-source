import { getRuntimeDisplayName, RUNTIMES } from "@botiverse/raft-shared";
import { createLocalViewPreference } from "../../store/localViewPreference";

/**
 * #wg-agent-migration:#33 (Artea approved v7, 2026-11-30): how the Move
 * dialog orders the computers inside each group. `recommended` (the default):
 * computers with usage left on the agent's runtime first (used up last), then
 * the fewest agents, then the name; a computer that only warns (its runtime
 * signed out) after the ready ones. Most usage: the most left first. In both,
 * a computer whose usage this viewer can't read comes after those with some
 * left and before the used-up ones. The others are one key each, ties broken
 * by the fewest agents and the name.
 */
export const TARGET_SORTS = ["recommended", "usage", "agents", "name"] as const;
export type TargetSort = (typeof TARGET_SORTS)[number];

/** The person's choice, kept in this browser (raft_move_target_sort). */
export const targetSortPreference = createLocalViewPreference<TargetSort>({
  storageKey: "raft_move_target_sort",
  values: TARGET_SORTS,
  fallback: "recommended",
});

/**
 * The groups of the list, in their order: the viewer's computers (This device
 * first, whatever the sort), other people's, the cloud, then the targets the
 * Server would refuse, always last whatever the sort.
 */
export type TargetGroup = "mine" | "others" | "cloud" | "cantMove";
export const TARGET_GROUPS: readonly TargetGroup[] = ["mine", "others", "cloud", "cantMove"];

/** How ready a target is, inside its group: ready, a warning only, or not choosable (an offline row before the Server says why). */
export type TargetReadiness = "ready" | "warning" | "unavailable";

/** What the order reads of a target. */
export interface TargetOrderFields {
  name: string;
  readiness: TargetReadiness;
  /** What the agent's runtime account has left there, 0 to 1; null: not known. */
  usageLeft: number | null;
  /** Agents already on it; null: not known yet. */
  agentCount: number | null;
  /** This device (Raft Desktop runs on it): first in its group under every sort, unless it can't be chosen. */
  thisDevice?: boolean;
}

const byName = (a: TargetOrderFields, b: TargetOrderFields) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });

/** Usage left as a rank: some left (0), not known (1), used up (2). */
function usageTier(usageLeft: number | null): number {
  if (usageLeft === null) return 1;
  return usageLeft > 0 ? 0 : 2;
}

/** A missing number sorts after every known one. */
const known = (value: number | null, missing: number) => (value === null ? missing : value);
const byAgents = (a: TargetOrderFields, b: TargetOrderFields) => known(a.agentCount, Infinity) - known(b.agentCount, Infinity);
const READINESS_RANK: Record<TargetReadiness, number> = { ready: 0, warning: 1, unavailable: 2 };

const pinned = (target: TargetOrderFields) => Boolean(target.thisDevice) && target.readiness !== "unavailable";

export function compareTargets(sort: TargetSort, a: TargetOrderFields, b: TargetOrderFields): number {
  // This device leads its group (v7: the computer people sit at); a row that can't be chosen ends it.
  const first = Number(pinned(b)) - Number(pinned(a));
  if (first) return first;
  const unavailable = Number(a.readiness === "unavailable") - Number(b.readiness === "unavailable");
  if (unavailable) return unavailable;
  switch (sort) {
    case "recommended":
      return READINESS_RANK[a.readiness] - READINESS_RANK[b.readiness]
        || usageTier(a.usageLeft) - usageTier(b.usageLeft)
        || byAgents(a, b)
        || byName(a, b);
    case "usage":
      return usageTier(a.usageLeft) - usageTier(b.usageLeft)
        || known(b.usageLeft, 0) - known(a.usageLeft, 0)
        || byAgents(a, b)
        || byName(a, b);
    case "agents":
      return byAgents(a, b) || byName(a, b);
    case "name":
      return byName(a, b);
  }
}

export function orderTargets<T extends TargetOrderFields>(targets: readonly T[], sort: TargetSort): T[] {
  return [...targets].sort((a, b) => compareTargets(sort, a, b));
}

/**
 * The runtime filter ("Only computers with"): a computer that can run one of
 * the chosen runtimes, by the same rule as whether it can take the agent
 * (targetRunsRuntime). One with no runtime at all stays: setting one up is a
 * step of its own, which its reason line says. `chosen` are runtime ids
 * (runtimeFilterIds turns the filter's entries into them).
 */
export function targetHasRuntime(runtimes: readonly string[], chosen: readonly string[]): boolean {
  return runtimes.length === 0 || chosen.some((runtime) => targetRunsRuntime(runtimes, runtime));
}

/**
 * The filter's key for a runtime id: runtimes that share a catalog display
 * name collapse into one entry (the catalog's first id with that display
 * name), while runtimes with distinct names (such as `pi` "Pi" vs deprecated
 * `pi-sdk` "Pi (Legacy SDK)") stay distinct; an id the catalog doesn't know
 * is its own key.
 */
export function runtimeFilterKey(runtime: string): string {
  const name = getRuntimeDisplayName(runtime);
  return RUNTIMES.find((entry) => entry.displayName === name)?.id ?? runtime;
}

/** One entry of the runtime filter: its key, the runtime ids it stands for, and how many targets have any of them. */
export interface TargetRuntimeChoice {
  /** runtimeFilterKey of its ids: what the filter's value holds. */
  runtime: string;
  /** The runtime ids under this one name that the agent or a target has. */
  runtimes: readonly string[];
  count: number;
}

/**
 * The entries the filter offers: the agent's runtime first, then the others
 * the target computers have, the most common first. Each counts the targets
 * that have any of its runtimes (one computer with both `pi` and `pi-sdk`
 * counts once).
 */
export function targetRuntimeChoices(
  agentRuntime: string,
  computers: readonly { runtimes: readonly string[] }[],
): TargetRuntimeChoice[] {
  const byKey = new Map<string, Set<string>>();
  const add = (runtime: string) => {
    const key = runtimeFilterKey(runtime);
    const ids = byKey.get(key) ?? new Set<string>();
    ids.add(runtime);
    byKey.set(key, ids);
  };
  add(agentRuntime);
  for (const computer of computers) for (const runtime of computer.runtimes) add(runtime);
  // Counted by the filter's own rule, so a count is the rows ticking it adds.
  const [agent, ...rest] = [...byKey].map(([runtime, ids]) => {
    const runtimes = [...ids].sort();
    return {
      runtime,
      runtimes,
      count: computers.filter((computer) => targetHasRuntimeOf(computer.runtimes, runtimes)).length,
    };
  });
  rest.sort((a, b) => b.count - a.count || a.runtime.localeCompare(b.runtime));
  return [agent!, ...rest];
}

/** A computer that can run one of these runtime ids (no exception for a computer with none, unlike the filter). */
function targetHasRuntimeOf(runtimes: readonly string[], ids: readonly string[]): boolean {
  return ids.some((id) => targetRunsRuntime(runtimes, id));
}

/** The runtime ids the filter's chosen entries stand for. */
export function runtimeFilterIds(choices: readonly TargetRuntimeChoice[], chosen: readonly string[]): string[] {
  return choices.filter((choice) => chosen.includes(choice.runtime)).flatMap((choice) => choice.runtimes);
}

/**
 * Whether a computer can run the agent's runtime at all, as far as its
 * reported runtimes say (the Server's computerSupportsRuntimeForServer):
 * a move keeps the agent's runtime, so one without it can't take the agent.
 * Cursor can come from the Server instead (OAR), and a Pi agent runs where
 * `pi` is, so neither is ruled out here.
 */
export function targetRunsRuntime(runtimes: readonly string[], runtime: string): boolean {
  if (runtime === "cursor") return true;
  if (runtime === "pi-sdk" && runtimes.includes("pi")) return true;
  return runtimes.includes(runtime);
}
