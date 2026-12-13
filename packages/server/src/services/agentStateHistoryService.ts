// Agent state history (#wg-rbac:#142; design #wg-rbac:f17fa92e, revised by
// artin #triage msg=3a6d34ff): one agent reads another agent's states and
// their times, and the read log people see.
//
// The rules:
// - The reader agent's OWN server role decides (server_agent_members, via
//   resolveActorContext): a reader whose role holds `editAgents` (admin) may
//   read any other live, ordinary agent of its server; a member reads none.
//   The reader's creator's role confers nothing. There are no per-pair grants
//   any more (agent_state_read_grants is no longer read or written).
// - Reader and target are live, ordinary agents of the same server (not a
//   personal assistant, not an App Bot, not archived, never another server's,
//   joint channels or not). No self-read.
// - The read selects `activity` and `created_at` of agent_activity_events and
//   nothing else: never `detail` or `entries`. At most 24 hours per read.
//   `activity` is a plain text column (the five states are a TypeScript enum,
//   not a database CHECK), so the select keeps only rows whose value is one
//   of AGENT_STATE_HISTORY_STATES: any other value is left out, never a 500.
//   A member reader, an unknown agent, one of another server or one not
//   eligible are one answer: not_found.
// - Every read is logged (agent_state_reads) in the read's own transaction,
//   so a read that could not be logged returns nothing. The target's creator
//   and the server's owners and admins read the log.
// - Each reader has AGENT_STATE_HISTORY_READS_PER_WINDOW reads per
//   AGENT_STATE_HISTORY_RATE_WINDOW_SECONDS, all targets together, counted
//   before anything else and always enforced.

import { and, asc, desc, eq, gte, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import {
  AGENT_STATE_HISTORY_MAX_EVENTS,
  AGENT_STATE_HISTORY_RATE_WINDOW_SECONDS,
  AGENT_STATE_HISTORY_READS_PER_WINDOW,
  AGENT_STATE_HISTORY_STATES,
  isAdminOrOwner,
  type AgentApiAgentStateHistoryResponse,
  type AgentStateHistoryState,
  type AgentStateReadLogCursor,
  type AgentStateReadLogEntry,
  type ServerRole,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentActivityEvents, agentStateReads, agents } from "../db/schema";
import { actorHasServerCapabilityInServer } from "../lib/actorPermissions";
import { agentKindOf } from "./agentMemberListPolicy";
import { createFixedWindowCounter } from "./fixedWindowRateLimit";

// ── The agents a read may name ──

type AgentFacts = {
  id: string;
  name: string;
  serverId: string;
  deletedAt: Date | null;
  creatorType: string | null;
  creatorId: string | null;
  assistantOwnerUserId: string | null;
  managedByAppInstallId: string | null;
};

const agentFactColumns = {
  id: agents.id,
  name: agents.name,
  serverId: agents.serverId,
  deletedAt: agents.deletedAt,
  creatorType: agents.creatorType,
  creatorId: agents.creatorId,
  assistantOwnerUserId: agents.assistantOwnerUserId,
  managedByAppInstallId: agents.managedByAppInstallId,
};

/** A live, ordinary agent of `serverId`: the only kind that reads or is read. */
function isEligibleAgent(agent: AgentFacts | undefined, serverId: string): agent is AgentFacts {
  return !!agent && agent.serverId === serverId && agent.deletedAt === null && agentKindOf(agent) === "ordinary";
}

/** `userId` created this agent (a person, not an agent, as creator). */
function isCreator(agent: Pick<AgentFacts, "creatorType" | "creatorId">, userId: string): boolean {
  return agent.creatorType === "user" && agent.creatorId === userId;
}

async function agentFacts(ids: readonly string[]): Promise<Map<string, AgentFacts>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await getDb().select(agentFactColumns).from(agents).where(inArray(agents.id, unique));
  return new Map(rows.map((row) => [row.id, row]));
}

function createdByUser(agentIdColumn: typeof agentStateReads.targetAgentId, userId: string): SQL {
  return sql`exists (select 1 from ${agents} where ${agents.id} = ${agentIdColumn} and ${agents.creatorType} = 'user' and ${agents.creatorId} = ${userId})`;
}

// ── The read ──

const readCounter = createFixedWindowCounter({ deadlineMs: 150 });

/** Spends one of the reader's state-history reads; refused past AGENT_STATE_HISTORY_READS_PER_WINDOW per window. */
export async function admitAgentStateHistoryRead(readerAgentId: string, nowMs = Date.now()) {
  return readCounter.admit(
    `slock:agent-state-history:reader:${readerAgentId}`,
    AGENT_STATE_HISTORY_READS_PER_WINDOW,
    AGENT_STATE_HISTORY_RATE_WINDOW_SECONDS,
    nowMs,
  );
}

/** Tests only: forget this process's read counts. */
export function __resetAgentStateHistoryReadCountsForTests(): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Agent state history read count reset is test-only");
  readCounter.clear();
}

export type ReadAgentStateHistoryResult =
  | { kind: "ok"; body: AgentApiAgentStateHistoryResponse }
  /** No such agent here, a reader without the admin role, or either agent not eligible: one answer. */
  | { kind: "not_found" };

/**
 * `readerAgentId` reads the state history of the agent named `targetName` on
 * `serverId` for [from, to). Logged in the same transaction.
 */
export async function readAgentStateHistory(input: {
  serverId: string;
  readerAgentId: string;
  targetName: string;
  from: Date;
  to: Date;
}): Promise<ReadAgentStateHistoryResult> {
  const db = getDb();
  const [target] = await db.select(agentFactColumns).from(agents)
    .where(and(eq(agents.serverId, input.serverId), eq(agents.name, input.targetName), isNull(agents.deletedAt)))
    .limit(1);
  if (!target || target.id === input.readerAgentId) return { kind: "not_found" };
  const reader = (await agentFacts([input.readerAgentId])).get(input.readerAgentId);
  if (!isEligibleAgent(reader, input.serverId) || !isEligibleAgent(target, input.serverId)) return { kind: "not_found" };

  return db.transaction(async (tx) => {
    // The reader's own server role, never its creator's: an admin agent
    // (`editAgents`, what lets a person inspect any agent) reads; a member does not.
    if (!await actorHasServerCapabilityInServer(input.serverId, "agent", reader.id, "editAgents", tx)) {
      return { kind: "not_found" as const };
    }

    // State and time only: these two columns are the whole select. Only the
    // five known states: the column has no CHECK, and the response allows no other.
    const rows = await tx.select({ activity: agentActivityEvents.activity, createdAt: agentActivityEvents.createdAt })
      .from(agentActivityEvents)
      .where(and(
        eq(agentActivityEvents.agentId, target.id),
        inArray(agentActivityEvents.activity, [...AGENT_STATE_HISTORY_STATES]),
        gte(agentActivityEvents.createdAt, input.from),
        lt(agentActivityEvents.createdAt, input.to),
      ))
      .orderBy(asc(agentActivityEvents.createdAt))
      .limit(AGENT_STATE_HISTORY_MAX_EVENTS + 1);
    const truncated = rows.length > AGENT_STATE_HISTORY_MAX_EVENTS;
    const events = rows.slice(0, AGENT_STATE_HISTORY_MAX_EVENTS).map((row) => ({
      state: row.activity as AgentStateHistoryState,
      at: row.createdAt.toISOString(),
    }));

    await tx.insert(agentStateReads).values({
      // Set here, not by the column default: a millisecond time, the precision
      // the read log's (readAt, id) cursor carries back.
      readAt: new Date(),
      serverId: input.serverId,
      readerAgentId: reader.id,
      targetAgentId: target.id,
      windowFrom: input.from,
      windowTo: input.to,
      eventCount: events.length,
    });

    return {
      kind: "ok" as const,
      body: { agent: { name: target.name }, from: input.from.toISOString(), to: input.to.toISOString(), events, truncated },
    };
  });
}

// ── The read log ──

export const AGENT_STATE_READ_LOG_DEFAULT_LIMIT = 50;
export const AGENT_STATE_READ_LOG_MAX_LIMIT = 200;

export type ListAgentStateReadsResult =
  | { kind: "ok"; reads: AgentStateReadLogEntry[]; nextBefore: AgentStateReadLogCursor | null }
  /** Neither an owner or admin nor the creator of the agent asked about. */
  | { kind: "forbidden" };

/**
 * The state-history reads on `serverId`, newest first. An owner or admin sees
 * every read (optionally of one target, `agentId`). Anyone else (not a Guest)
 * sees the reads of agents they created: with `agentId`, only if they created
 * that agent (else forbidden). `before`: a previous page's nextBefore, the
 * (readAt, id) of its last row, so rows sharing that readAt are not skipped.
 */
export async function listAgentStateReads(input: {
  serverId: string;
  userId: string;
  role: ServerRole;
  agentId?: string;
  before?: { readAt: Date; id: string };
  limit: number;
}): Promise<ListAgentStateReadsResult> {
  if (input.role === "guest") return { kind: "forbidden" };
  const admin = isAdminOrOwner(input.role);
  if (!admin && input.agentId) {
    const agent = (await agentFacts([input.agentId])).get(input.agentId);
    if (!agent || agent.serverId !== input.serverId || !isCreator(agent, input.userId)) return { kind: "forbidden" };
  }
  const conditions: SQL[] = [eq(agentStateReads.serverId, input.serverId)];
  if (input.agentId) conditions.push(eq(agentStateReads.targetAgentId, input.agentId));
  if (!admin) conditions.push(createdByUser(agentStateReads.targetAgentId, input.userId));
  if (input.before) {
    // The same order as the page: (readAt, id) descending.
    conditions.push(sql`(${agentStateReads.readAt}, ${agentStateReads.id}) < (${input.before.readAt.toISOString()}::timestamptz, ${input.before.id}::uuid)`);
  }
  const rows = await getDb().select().from(agentStateReads)
    .where(and(...conditions))
    .orderBy(desc(agentStateReads.readAt), desc(agentStateReads.id))
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  const facts = await agentFacts(page.flatMap((row) => [row.readerAgentId, row.targetAgentId]));
  return {
    kind: "ok",
    reads: page.map((row) => ({
      id: row.id,
      reader: { id: row.readerAgentId, name: facts.get(row.readerAgentId)?.name ?? "" },
      target: { id: row.targetAgentId, name: facts.get(row.targetAgentId)?.name ?? "" },
      from: row.windowFrom.toISOString(),
      to: row.windowTo.toISOString(),
      eventCount: row.eventCount,
      readAt: row.readAt.toISOString(),
    })),
    nextBefore: rows.length > input.limit
      ? { readAt: page[page.length - 1]!.readAt.toISOString(), id: page[page.length - 1]!.id }
      : null,
  };
}
