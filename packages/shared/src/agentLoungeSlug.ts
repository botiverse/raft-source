// Agent Lounge names (#proj-chat:#15). A lounge's channel name is a stable
// slug in a reserved form no person can create: `_lounge-<agent>-<id>`.
// People's channel names must start with a letter (NAME_REGEX), so the
// leading underscore can never collide with one; the server also refuses the
// prefix outright. The slug is fixed when the lounge is created and does not
// follow an agent rename: targets stay stable, and every surface shows the
// agent's current name instead of the slug.

export const AGENT_LOUNGE_SLUG_PREFIX = "_lounge-";

/** Longest slug, matching the channel name limit (NAME_MAX_LENGTH). */
export const AGENT_LOUNGE_SLUG_MAX_LENGTH = 32;

/** The reserved slug for `agentName`'s lounge; `idChars` of the agent id keep two agents with one name apart. */
export function agentLoungeSlug(agentName: string, agentId: string, idChars = 4): string {
  const id = agentId.replace(/-/g, "").slice(0, idChars).toLowerCase();
  const room = AGENT_LOUNGE_SLUG_MAX_LENGTH - AGENT_LOUNGE_SLUG_PREFIX.length - 1 - id.length;
  const base = agentName.toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .slice(0, Math.max(room, 1))
    .replace(/^[-_]+|[-_]+$/g, "");
  return `${AGENT_LOUNGE_SLUG_PREFIX}${base || "agent"}-${id}`;
}

/** Whether `name` is in the form reserved for lounges. */
export function isAgentLoungeSlug(name: string): boolean {
  return name.trim().toLowerCase().startsWith(AGENT_LOUNGE_SLUG_PREFIX);
}

/**
 * What a channel reference says when the channel is an Agent Lounge
 * (#triage:#789): every surface shows a lounge as "{name}'s Lounge" /
 * "{name} 的会客厅", never its slug (the `_lounge-…` form above, or a legacy
 * `<agent>-lounge` name), so the server says whose lounge it is beside the
 * channel's name and clients need not know the lounge mapping.
 *
 * Sent as an optional `loungeAgent` field (beside `loungeAgentId` where a
 * payload has that), additive: present only when the channel is a lounge;
 * absent for any other channel, and from servers before it (fall back to
 * what the client knows, else the channel's name).
 * - `id`: the lounge's agent; null once the agent row is gone (the channel
 *   stays a lounge with no agent: show a bare "Lounge").
 * - `name`: its handle; `displayName` its display name (null when it has
 *   none). Show `displayName || name`. A soft-deleted agent keeps its last
 *   names; both are null when `id` is.
 */
export interface ChannelLoungeAgent {
  id: string | null;
  name: string | null;
  displayName: string | null;
}
