// #proj-runtime:#128: live Raft workbench index carried on `agent:start` so a
// recycled session's `<active-state>` block names the agent's current assigned
// open tasks, unanswered action cards, and upcoming/overdue reminders without
// spending a round of status-checking tool calls.
import type {
  AgentApiActionListResponse,
  AgentStartActiveWorkbench,
  AgentStartActiveWorkbenchActionCard,
  AgentStartActiveWorkbenchReminder,
  AgentStartOpenTasks,
} from "@botiverse/raft-shared";

import * as reminderService from "../apps/reminder/service";
import { listAgentActionCards } from "./agentActionCardsRead";
import { listAgentResumeOpenTasks } from "./agentResumeOpenTasks";

export const AGENT_ACTIVE_WORKBENCH_ACTION_CARDS_LIMIT = 5;
export const AGENT_ACTIVE_WORKBENCH_REMINDERS_LIMIT = 5;
export const AGENT_ACTIVE_WORKBENCH_REMINDER_HORIZON_MS = 24 * 60 * 60_000;
/** Hard budget so a slow workbench read never delays `agent:start` dispatch. */
export const AGENT_ACTIVE_WORKBENCH_TIMEOUT_MS = 350;

export type AgentActiveWorkbenchReadOutcome = "read" | "empty" | "timed_out" | "error";

export function toAgentStartActiveWorkbenchActionCards(
  response: Pick<AgentApiActionListResponse, "cards" | "nextBefore">,
  limit = AGENT_ACTIVE_WORKBENCH_ACTION_CARDS_LIMIT,
): AgentStartActiveWorkbench["actionCards"] | undefined {
  const items: AgentStartActiveWorkbenchActionCard[] = [];
  for (const card of response.cards.slice(0, limit)) {
    if (!card.shortId || !card.type) continue;
    items.push({
      shortId: card.shortId,
      type: card.type,
      conversation: card.conversation ?? null,
      ...(card.waitsOn ? { waitsOn: card.waitsOn } : {}),
      createdAt: card.createdAt,
    });
  }
  if (items.length === 0) return undefined;
  const hasMore = response.cards.length > limit || Boolean(response.nextBefore);
  return { items, hasMore };
}

type ReminderProjectionRow = Pick<reminderService.ReminderRow, "id" | "title" | "fireAt" | "status">;

export function toAgentStartActiveWorkbenchReminders(
  rows: readonly ReminderProjectionRow[],
  nowMs: number,
  options?: { limit?: number; horizonMs?: number; queryHasMore?: boolean },
): AgentStartActiveWorkbench["reminders"] | undefined {
  const limit = options?.limit ?? AGENT_ACTIVE_WORKBENCH_REMINDERS_LIMIT;
  const horizonMs = options?.horizonMs ?? AGENT_ACTIVE_WORKBENCH_REMINDER_HORIZON_MS;
  const cutoffMs = nowMs + horizonMs;
  const upcoming: Array<{ fireAtMs: number; item: AgentStartActiveWorkbenchReminder }> = [];
  for (const row of rows) {
    if (row.status !== "scheduled" && row.status !== "fired") continue;
    const fireAtMs = row.fireAt.getTime();
    if (!Number.isFinite(fireAtMs) || fireAtMs > cutoffMs) continue;
    const overdue = row.status === "fired" || fireAtMs <= nowMs;
    upcoming.push({
      fireAtMs,
      item: {
        shortId: row.id.slice(0, 8),
        summary: row.title,
        fireAt: row.fireAt.toISOString(),
        ...(overdue ? { overdue: true } : {}),
      },
    });
  }
  if (upcoming.length === 0) return undefined;
  upcoming.sort((a, b) => a.fireAtMs - b.fireAtMs);
  const kept = upcoming.slice(0, limit).map((entry) => entry.item);
  const hasMore = Boolean(options?.queryHasMore) || upcoming.length > kept.length;
  return { items: kept, hasMore };
}

export function buildAgentStartActiveWorkbench(parts: {
  tasks?: AgentStartOpenTasks | null;
  actionCards?: AgentStartActiveWorkbench["actionCards"];
  reminders?: AgentStartActiveWorkbench["reminders"];
}): AgentStartActiveWorkbench | null {
  const workbench: AgentStartActiveWorkbench = {};
  if (parts.tasks && parts.tasks.tasks.length > 0) workbench.tasks = parts.tasks;
  if (parts.actionCards && parts.actionCards.items.length > 0) workbench.actionCards = parts.actionCards;
  if (parts.reminders && parts.reminders.items.length > 0) workbench.reminders = parts.reminders;
  return workbench.tasks || workbench.actionCards || workbench.reminders ? workbench : null;
}

/**
 * Read the agent's live Raft workbench (assigned open tasks, unanswered action
 * cards, upcoming/overdue reminders within 24h). Each source is SQL-bounded,
 * scoped to the agent's own visibility boundaries, and fail-open so a read
 * error on one surface never blocks `agent:start` or hides the others.
 */
export async function listAgentActiveWorkbench(
  agent: { id: string; serverId: string },
  options?: {
    /** Reuse openTasks already queried for an empty-wake start (avoids a duplicate DB read). */
    prefetchedOpenTasks?: { fetched: true; value: AgentStartOpenTasks | null };
    nowMs?: number;
  },
): Promise<AgentStartActiveWorkbench | null> {
  const nowMs = options?.nowMs ?? Date.now();
  const cutoff = new Date(nowMs + AGENT_ACTIVE_WORKBENCH_REMINDER_HORIZON_MS);
  const [tasks, actionCards, reminders] = await Promise.all([
    options?.prefetchedOpenTasks?.fetched
      ? Promise.resolve(options.prefetchedOpenTasks.value)
      : listAgentResumeOpenTasks(agent).catch(() => null),
    listAgentActionCards({
      serverId: agent.serverId,
      agentId: agent.id,
      limit: AGENT_ACTIVE_WORKBENCH_ACTION_CARDS_LIMIT,
      now: nowMs,
    })
      .then((res) => toAgentStartActiveWorkbenchActionCards(res))
      .catch(() => undefined),
    reminderService
      .listUpcomingAgentReminders({
        serverId: agent.serverId,
        ownerAgentId: agent.id,
        cutoff,
        limit: AGENT_ACTIVE_WORKBENCH_REMINDERS_LIMIT,
      })
      .then(({ rows, hasMore }) => toAgentStartActiveWorkbenchReminders(rows, nowMs, { queryHasMore: hasMore }))
      .catch(() => undefined),
  ]);
  return buildAgentStartActiveWorkbench({ tasks, actionCards, reminders });
}

/**
 * Race the workbench read against a short timeout so slow DB queries never
 * delay `agent:start`. When the timeout wins, returns `workbench: null` and
 * `outcome: "timed_out"` (late promise rejections are swallowed).
 */
export async function readAgentActiveWorkbenchWithTimeout(
  agent: { id: string; serverId: string },
  options?: {
    prefetchedOpenTasks?: { fetched: true; value: AgentStartOpenTasks | null };
    nowMs?: number;
    timeoutMs?: number;
    read?: () => Promise<AgentStartActiveWorkbench | null>;
  },
): Promise<{
  workbench: AgentStartActiveWorkbench | null;
  outcome: AgentActiveWorkbenchReadOutcome;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const timeoutMs = options?.timeoutMs ?? AGENT_ACTIVE_WORKBENCH_TIMEOUT_MS;
  const readPromise = (options?.read ? options.read() : listAgentActiveWorkbench(agent, options))
    .then(
      (workbench): { kind: "done"; workbench: AgentStartActiveWorkbench | null } => ({ kind: "done", workbench }),
      (): { kind: "error" } => ({ kind: "error" }),
    );
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<{ kind: "timed_out" }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timed_out" }), Math.max(0, timeoutMs));
    timer.unref?.();
  });
  try {
    const winner = await Promise.race([readPromise, timeoutPromise]);
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (winner.kind === "timed_out") {
      return { workbench: null, outcome: "timed_out", durationMs };
    }
    if (winner.kind === "error") {
      return { workbench: null, outcome: "error", durationMs };
    }
    return {
      workbench: winner.workbench,
      outcome: winner.workbench ? "read" : "empty",
      durationMs,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
