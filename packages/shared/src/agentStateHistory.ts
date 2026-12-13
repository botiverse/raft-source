// Agent state history (#wg-rbac:#142, design #wg-rbac:f17fa92e, revised by
// artin #triage msg=3a6d34ff): one agent reads another agent's activity STATE
// and its time, and nothing else, when the reader agent's own server role is
// admin. The read and its log are on the Server
// (services/agentStateHistoryService.ts); this module holds what the Server,
// the CLI and the contract share.
//
// - The read returns `state` (online / thinking / working / error / offline)
//   and `at` per event. Never the event's free text or its trajectory.
// - One read covers at most AGENT_STATE_HISTORY_MAX_WINDOW_MS (24 hours).
// - Each reader may read AGENT_STATE_HISTORY_READS_PER_WINDOW times per
//   AGENT_STATE_HISTORY_RATE_WINDOW_SECONDS, whatever the target, so the read
//   cannot be used to poll another agent's presence.

import { z } from "zod";
import { lazySchema } from "./lazySchema";

/** The longest window one read covers: 24 hours. */
export const AGENT_STATE_HISTORY_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

/** At most this many state changes come back from one read, oldest first; `truncated` says more were left. */
export const AGENT_STATE_HISTORY_MAX_EVENTS = 1000;

/** Reads per reader agent in one rate window (all targets together). */
export const AGENT_STATE_HISTORY_READS_PER_WINDOW = 10;

/** The rate window: ten minutes. */
export const AGENT_STATE_HISTORY_RATE_WINDOW_SECONDS = 600;

/** The states an event may carry (agent_activity_events.activity). */
export const AGENT_STATE_HISTORY_STATES = ["online", "thinking", "working", "error", "offline"] as const;
export type AgentStateHistoryState = (typeof AGENT_STATE_HISTORY_STATES)[number];

/** The answer to a member (not admin) reader, an unknown agent, or one on another server: one body for all. */
export const AGENT_STATE_HISTORY_NOT_FOUND_CODE = "agent_not_found";
/** A window longer than 24 hours, `to` before `from`, or a time that is not one. */
export const AGENT_STATE_HISTORY_WINDOW_INVALID_CODE = "state_history_window_invalid";

export const agentApiAgentStateHistoryParamsSchema = lazySchema("agentApiAgentStateHistoryParamsSchema", () => z.object({
  name: z.string().trim().min(1).max(200)
    .describe("The target agent's handle, with or without the leading @."),
}).passthrough());

export const agentApiAgentStateHistoryQuerySchema = lazySchema("agentApiAgentStateHistoryQuerySchema", () => z.object({
  from: z.string().trim().min(1).max(64).optional()
    .describe("Start of the window (ISO 8601). Default: 24 hours before `to`."),
  to: z.string().trim().min(1).max(64).optional()
    .describe("End of the window (ISO 8601). Default: now. The window is at most 24 hours."),
}).passthrough());

export const agentApiAgentStateHistoryEventSchema = lazySchema("agentApiAgentStateHistoryEventSchema", () => z.object({
  state: z.enum(AGENT_STATE_HISTORY_STATES),
  at: z.string(),
}).strict());

export const agentApiAgentStateHistoryResponseSchema = lazySchema("agentApiAgentStateHistoryResponseSchema", () => z.object({
  agent: z.object({ name: z.string() }).strict(),
  from: z.string(),
  to: z.string(),
  /** Oldest first. */
  events: z.array(agentApiAgentStateHistoryEventSchema),
  /** More state changes were in the window after the last one returned: read again from its `at`. */
  truncated: z.boolean(),
}).strict());

export type AgentApiAgentStateHistoryParams = z.infer<typeof agentApiAgentStateHistoryParamsSchema>;
export type AgentApiAgentStateHistoryQuery = z.infer<typeof agentApiAgentStateHistoryQuerySchema>;
export type AgentApiAgentStateHistoryEvent = z.infer<typeof agentApiAgentStateHistoryEventSchema>;
export type AgentApiAgentStateHistoryResponse = z.infer<typeof agentApiAgentStateHistoryResponseSchema>;

export type AgentStateHistoryWindow = { ok: true; from: Date; to: Date } | { ok: false; error: string };

function parseTime(raw: string): Date | null {
  // ISO 8601 date-times only: Date.parse alone accepts forms like "1" or "May 2".
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/.test(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/**
 * The window a read asks for: `to` defaults to now, `from` to 24 hours
 * before `to`. Refused when a time is not an ISO 8601 date-time, `from` is
 * not before `to`, or the window is longer than 24 hours.
 */
export function resolveAgentStateHistoryWindow(input: { from?: string; to?: string }, now: Date): AgentStateHistoryWindow {
  const to = input.to === undefined ? now : parseTime(input.to);
  if (!to) return { ok: false, error: "`to` must be an ISO 8601 date-time, for example 2026-12-04T09:00:00Z." };
  const from = input.from === undefined ? new Date(to.getTime() - AGENT_STATE_HISTORY_MAX_WINDOW_MS) : parseTime(input.from);
  if (!from) return { ok: false, error: "`from` must be an ISO 8601 date-time, for example 2026-12-03T09:00:00Z." };
  if (from.getTime() >= to.getTime()) return { ok: false, error: "`from` must be before `to`." };
  if (to.getTime() - from.getTime() > AGENT_STATE_HISTORY_MAX_WINDOW_MS) {
    return { ok: false, error: "One read covers at most 24 hours: narrow the window and read again for the rest." };
  }
  return { ok: true, from, to };
}

// ── The read log, and the removed grants (people, /api/servers/:id/agent-state-history) ──
//
// The grant types below stay only until the web grant UI is removed (Scout's
// web PR): the Server answers GET /grants with an empty list and POST / DELETE
// with 410. Delete them with that PR.

/** How a grant ended: revoked by a person, or one of its agents was archived or deleted (which is also how an agent leaves its server). */
export const AGENT_STATE_READ_GRANT_END_REASONS = ["revoked", "agent_removed"] as const;
export type AgentStateReadGrantEndReason = (typeof AGENT_STATE_READ_GRANT_END_REASONS)[number];

export type AgentStateReadAgentRef = { id: string; name: string };

export interface AgentStateReadGrant {
  id: string;
  reader: AgentStateReadAgentRef;
  target: AgentStateReadAgentRef;
  /** Null once that person is no longer a member, or their account is gone. */
  grantedBy: { id: string; name: string } | null;
  grantedAt: string;
}

export interface AgentStateReadGrantList { grants: AgentStateReadGrant[] }
export interface AgentStateReadGrantCreated { grant: AgentStateReadGrant; created: boolean }
export interface AgentStateReadGrantRevoked { ok: true; revoked: boolean }

export interface AgentStateReadLogEntry {
  id: string;
  reader: AgentStateReadAgentRef;
  target: AgentStateReadAgentRef;
  from: string;
  to: string;
  eventCount: number;
  readAt: string;
}

/**
 * Where the next page of the read log starts: the last row's readAt and id.
 * Send them back as `before` and `beforeId`. Both, since reads can share a readAt.
 */
export interface AgentStateReadLogCursor { readAt: string; id: string }

export interface AgentStateReadLogList { reads: AgentStateReadLogEntry[]; nextBefore: AgentStateReadLogCursor | null }
