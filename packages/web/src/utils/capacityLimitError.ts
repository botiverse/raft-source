import { AGENT_LIMIT_REACHED_CODE, HUMAN_SEAT_LIMIT_REACHED_CODE } from "@botiverse/raft-shared";

/** The listed codes of a refusal because the server has no room left: no seat for a human, or no room for an agent. */
const CAPACITY_LIMIT_CODES: ReadonlySet<unknown> = new Set([AGENT_LIMIT_REACHED_CODE, HUMAN_SEAT_LIMIT_REACHED_CODE]);

/**
 * Whether a create or invite refusal is the server's agent or seat limit, in
 * both shapes: its code (`agent_limit_reached`, `human_seat_limit_reached`;
 * planService CapacityLimitError), whatever the sentence says, or, from a
 * Server that sends no listed code, the sentence's "limit reached"
 * (`formatBillingCapacityLimitMessage`, "Seat limit reached (1/1 on Pro
 * plan)."). Create Agent, Create Assistant and Invite show it with a link to
 * the plans.
 */
export function isCapacityLimitRefusal(body: { code?: unknown; error?: unknown } | null | undefined): boolean {
  if (CAPACITY_LIMIT_CODES.has(body?.code)) return true;
  return typeof body?.error === "string" && isCapacityLimitSentence(body.error);
}

// refusal-ok: old-Server fallback, and today's catch-alls whose codes are not listed (agent_create_limit_reached, invite_limit_reached, join_link_limit_reached in routes/agents.ts, servers.ts).
function isCapacityLimitSentence(message: string): boolean {
  return message.includes("limit reached");
}
