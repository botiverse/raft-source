// The figures of Members › Agents › Usage (#proj-o11y:#36 step 2): one
// answer of GET /api/servers/:serverId/agent-usage for every agent the reader
// may inspect, summed for the whole list and per agent with the agent panel's
// own helpers (agentUsage.ts), and the list's sort. Pure: no React, no store.

import type { AgentUsageResponse, AgentUsageRow } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages/en";
import {
  chartTokens,
  relativeChange,
  summarizeUsageRows,
  tokensPerTurn,
  usageContext,
  usageReported,
  usageSince,
  usageUnreportedReason,
} from "../agent/agentUsage";
import type { AgentUsageView, UsageFigures, UsageUnreportedReason } from "../agent/agentUsage";
import type { MemberGroup } from "./membersPageModel";

/** One agent's row of the usage view; null is "—" (not reported, or before its data starts). */
export interface AgentUsageListRow {
  /**
   * Not null: no turn of the agent has reported usage yet (the server's
   * `usage_reported`), and why (its `computer_reports_usage`): it hasn't run
   * since usage was recorded, its Computer is too old to send usage, or it
   * runs on no Computer; "unknown" from an older server that doesn't say.
   * Every figure is null.
   */
  noUsage: UsageUnreportedReason | null;
  /** New input + cache write + output, plus cache reads when asked. */
  tokens: number | null;
  /** The row's tokens as a share of all the listed agents' (the total's tokens). */
  share: number | null;
  perTurn: number | null;
  /** The latest context reading; null for a past day (it is the latest only) or when not reported. */
  context: { used: number; window: number } | null;
  /** Against the prior period, like with like (agentUsage.ts). */
  change: number | null;
  /** The range's days, oldest first, for the trend line: null before the data starts. */
  trend: (number | null)[];
}

/**
 * A row's note for each reason it has no usage, and its test id. An older
 * server's "unknown" reads "No usage yet", as before it told them apart.
 */
export const USAGE_NOTE: Record<UsageUnreportedReason, { labelId: MessageId; testId: string }> = {
  computer_too_old: { labelId: "members.usage.computerTooOld", testId: "members-usage-computer-too-old" },
  no_computer: { labelId: "members.usage.noComputer", testId: "members-usage-no-computer" },
  runtime_no_usage: { labelId: "members.usage.runtimeNoUsage", testId: "members-usage-runtime-no-usage" },
  not_run: { labelId: "members.usage.noUsageYet", testId: "members-usage-no-usage" },
  unknown: { labelId: "members.usage.noUsageYet", testId: "members-usage-no-usage" },
};

/** Some agents together: their figures from the earliest of their `since`. */
export interface UsageGroupFigures {
  total: UsageFigures;
  /** The total's tokens, as the rows count them. */
  totalTokens: number | null;
  /** Of them, the agents with usage in the shown period. */
  reporting: number;
  /** How many agents they are. */
  agents: number;
}

export interface MembersAgentUsage {
  /** The listed agents together, from the earliest of their `since`. */
  total: UsageFigures;
  /** The total's tokens, as the rows count them: what Share divides by, also while filtered. */
  totalTokens: number | null;
  /** Listed agents with usage in the shown period. */
  reporting: number;
  /** Listed agents the reader may inspect (the answer's agents in the list). */
  visible: number;
  rows: ReadonlyMap<string, AgentUsageListRow>;
  /** The agents the filter keeps, together (what the summary shows then); null with no filter. */
  selection: UsageGroupFigures | null;
}

/**
 * Some of the answer's agents together. The total starts at the earliest
 * `since` of them (never before the server's), so days before any of them
 * reported are "—" and the change compares like with like.
 */
function summarizeGroup(
  response: AgentUsageResponse,
  agentIds: ReadonlySet<string>,
  view: AgentUsageView,
  withCacheReads: boolean,
): UsageGroupFigures {
  const agents = response.agents.filter((agent) => agentIds.has(agent.agent_id));
  const rows = response.rows.filter((row) => agentIds.has(row.agent_id));
  const earliestAgentSince = agents.map((agent) => agent.since).filter((day): day is string => day !== null).sort()[0] ?? null;
  const since = [response.since, earliestAgentSince].filter((day): day is string => day !== null).sort().at(-1) ?? null;
  const total = summarizeUsageRows(response, rows, since, view, withCacheReads);
  const shownDays = new Set(view.day ? [view.day] : total.days.map((day) => day.day));
  return {
    total,
    totalTokens: total.noData ? null : chartTokens(total.sums, withCacheReads),
    reporting: new Set(rows.filter((row) => shownDays.has(row.day)).map((row) => row.agent_id)).size,
    agents: agents.length,
  };
}


/**
 * The usage view's figures over the agents the list shows (`listed`): the
 * answer may hold others the reader may inspect (an archived agent, one the
 * Members list leaves out), which count nowhere here. With a filter
 * (`selected`), its agents together too: Share stays of all listed agents.
 */
export function summarizeMembersUsage(
  response: AgentUsageResponse,
  listed: ReadonlySet<string>,
  view: AgentUsageView,
  withCacheReads: boolean,
  selected: ReadonlySet<string> | null = null,
): MembersAgentUsage {
  const agents = response.agents.filter((agent) => listed.has(agent.agent_id));
  const answered = new Set(agents.map((agent) => agent.agent_id));
  const whole = summarizeGroup(response, answered, view, withCacheReads);
  const rowsByAgent = new Map<string, AgentUsageRow[]>(agents.map((agent) => [agent.agent_id, []]));
  for (const row of response.rows) rowsByAgent.get(row.agent_id)?.push(row);
  // The context is the latest reading only: not shown for a past day.
  const pickedPast = view.day !== null && view.day !== response.to;

  const rows = new Map<string, AgentUsageListRow>();
  for (const { agent_id: agentId } of agents) {
    if (!usageReported(response, agentId)) {
      rows.set(agentId, { noUsage: usageUnreportedReason(response, agentId), tokens: null, share: null, perTurn: null, context: null, change: null, trend: whole.total.days.map(() => null) });
      continue;
    }
    const figures = summarizeUsageRows(response, rowsByAgent.get(agentId)!, usageSince(response, agentId), view, withCacheReads);
    const tokens = figures.noData ? null : chartTokens(figures.sums, withCacheReads);
    rows.set(agentId, {
      noUsage: null,
      tokens,
      share: tokens !== null && whole.totalTokens !== null && whole.totalTokens > 0 ? tokens / whole.totalTokens : null,
      perTurn: figures.noData ? null : tokensPerTurn(figures.sums),
      context: pickedPast ? null : usageContext(response, agentId),
      change: figures.noData ? null : relativeChange(figures.compared, figures.base),
      trend: figures.days.map((day) => (day.noData ? null : chartTokens(day.sums, withCacheReads) ?? 0)),
    });
  }
  const kept = selected ? new Set([...answered].filter((agentId) => selected.has(agentId))) : null;
  return {
    total: whole.total,
    totalTokens: whole.totalTokens,
    reporting: whole.reporting,
    visible: whole.agents,
    rows,
    selection: kept ? summarizeGroup(response, kept, view, withCacheReads) : null,
  };
}

export const USAGE_SORT_KEYS = ["name", "tokens", "share", "perTurn", "context", "change"] as const;
export type UsageSortKey = (typeof USAGE_SORT_KEYS)[number];
export interface UsageSort {
  key: UsageSortKey;
  direction: "ascending" | "descending";
}

export const DEFAULT_USAGE_SORT: UsageSort = { key: "tokens", direction: "descending" };

/** A column's first sort: names A–Z, numbers most first. */
export function firstUsageSort(key: UsageSortKey): UsageSort["direction"] {
  return key === "name" ? "ascending" : "descending";
}

function sortValue(row: AgentUsageListRow | undefined, key: Exclude<UsageSortKey, "name">): number | null {
  if (!row) return null;
  if (key === "tokens" || key === "share") return row.tokens;
  if (key === "perTurn") return row.perTurn;
  if (key === "context") return row.context ? row.context.used / row.context.window : null;
  return row.change;
}

/**
 * The entries in the sort's order. What is not known ("—") goes last either
 * way; ties keep their name order.
 */
function sortUsageEntries<T extends { id: string; name: string }>(
  entries: readonly T[],
  rows: ReadonlyMap<string, AgentUsageListRow>,
  sort: UsageSort,
  locale: string,
): T[] {
  const sign = sort.direction === "ascending" ? 1 : -1;
  const byName = (a: T, b: T) => a.name.localeCompare(b.name, locale, { sensitivity: "base" });
  return [...entries].sort((a, b) => {
    if (sort.key === "name") return sign * byName(a, b);
    const x = sortValue(rows.get(a.id), sort.key);
    const y = sortValue(rows.get(b.id), sort.key);
    if (x === null || y === null) return x === y ? byName(a, b) : x === null ? 1 : -1;
    return x === y ? byName(a, b) : sign * (x - y);
  });
}

/**
 * The page's groups as the usage view lists them: only the agents the server
 * answered for (and the filter keeps), each group sorted, an emptied group
 * left out, so a heading counts the rows it shows.
 */
export function usageGroups(
  groups: readonly MemberGroup[],
  rows: ReadonlyMap<string, AgentUsageListRow>,
  selected: ReadonlySet<string> | null,
  sort: UsageSort,
  locale: string,
): MemberGroup[] {
  return groups
    .map((group) => {
      const kept = group.entries.filter((entry) => rows.has(entry.id) && (!selected || selected.has(entry.id)));
      return { ...group, entries: sortUsageEntries(kept, rows, sort, locale) };
    })
    .filter((group) => group.entries.length > 0);
}
