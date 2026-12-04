import type { AppAgentAccess, AppAgentTurnedOff } from "@botiverse/raft-shared";

/** The agent store's fields a row needs. */
export type AgentAccessAgent = {
  id: string;
  name: string;
  displayName: string | null;
  avatarUrl: string | null;
  createdAt: string;
  creatorType: "user" | "agent" | null;
  creatorId: string | null;
  creator: { name: string; displayName: string | null } | null;
};

/** A server member, for the name of who turned an agent off. */
export type AgentAccessMember = { userId: string; name: string; displayName: string | null };

/** An agent's own request to sign in to the App, waiting for a person (GET /integrations/overview, `pending`). */
export type AgentAccessRequest = { id: string; agentId: string; clientId: string; createdAt: string };

/** Who turned an agent off, as the row says it. */
export type TurnedOffBy =
  /** A person on this Server now, named (owners and admins only). */
  | { kind: "person"; name: string }
  /** An owner or admin, unnamed (what a member reads). */
  | { kind: "admin" }
  /** Nobody to name: a deleted account, someone no longer a member, or a member's view of anyone but an admin. */
  | { kind: "nobody" };

export type AgentAccessRow = {
  agentId: string;
  name: string;
  avatarUrl: string | null;
  /** Who made it: a name, `you`, or null when the agent store doesn't say. */
  creator: { kind: "you" } | { kind: "name"; name: string } | null;
  on: boolean;
  /** Turned off by a person (a block); absent for an agent that is simply not on. */
  turnedOff?: { at: string; by: TurnedOffBy };
  /** The agent's latest sign-in request waiting for a person. */
  pending?: AgentAccessRequest;
  /**
   * The viewer can't change it (switch or request): the server doesn't let them switch it
   * (`agentAccess.switchableAgentIds`), or an owner or admin turned it off and the viewer is its creator.
   */
  locked: boolean;
};

export type AgentAccessList = {
  /** Requests first, then the rest in the member list's order (oldest agent first). */
  rows: AgentAccessRow[];
  /** Of `rows`, how many are on. */
  onCount: number;
  /** Agents the viewer doesn't see (anyone but an owner or admin sees only the agents they may switch). */
  othersCount: number;
};

export type AgentAccessViewer = {
  userId: string | null;
  /** manageExternalAuth: every agent listed, and who turned one off. Which switches they may flip, the server says. */
  isAdmin: boolean;
};

function personName(person: { name: string; displayName: string | null }): string {
  return person.displayName?.trim() || person.name;
}

function turnedOffBy(entry: AppAgentTurnedOff, members: readonly AgentAccessMember[]): TurnedOffBy {
  if (entry.byUserId) {
    const member = members.find((candidate) => candidate.userId === entry.byUserId);
    // Not a member of this Server any more: no name, never an empty one.
    return member ? { kind: "person", name: personName(member) } : { kind: "nobody" };
  }
  return entry.byAdmin ? { kind: "admin" } : { kind: "nobody" };
}

/**
 * The "Who can use it" list of an installed App (#proj-apps:#102), as this viewer reads it: every
 * listed agent for an owner or admin, only the agents they may switch for anyone else. Which
 * switches the viewer may flip is the server's answer (`switchableAgentIds`, the rule its switch
 * route authorizes with), never worked out here; an older server that doesn't send it reads as
 * none (the server refuses the rest anyway). `overrides`
 * is a switch the viewer flipped whose answer the list hasn't read back yet. Rows keep the member
 * list's order whatever their switch says, so flipping one never moves it; an agent's sign-in
 * request puts it first until it is answered.
 */
export function buildAgentAccessList(input: {
  access: AppAgentAccess;
  agents: readonly AgentAccessAgent[];
  members: readonly AgentAccessMember[];
  requests: readonly AgentAccessRequest[];
  viewer: AgentAccessViewer;
  overrides?: ReadonlyMap<string, boolean>;
}): AgentAccessList {
  const { access, viewer } = input;
  const listed = new Set([...access.agentIds, ...access.exceptAgentIds]);
  const on = new Set(access.agentIds);
  const switchable = new Set(access.switchableAgentIds ?? []);
  const turnedOff = new Map((access.turnedOff ?? []).map((entry) => [entry.agentId, entry]));
  const latestRequest = new Map<string, AgentAccessRequest>();
  for (const request of input.requests) {
    if (!listed.has(request.agentId)) continue;
    const seen = latestRequest.get(request.agentId);
    if (!seen || seen.createdAt < request.createdAt) latestRequest.set(request.agentId, request);
  }
  const ordered = input.agents
    .filter((agent) => listed.has(agent.id))
    .sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1));
  const visible = ordered.filter((agent) => viewer.isAdmin || switchable.has(agent.id));
  const rows = visible.map((agent): AgentAccessRow => {
    const isOn = input.overrides?.get(agent.id) ?? on.has(agent.id);
    const block = turnedOff.get(agent.id);
    const by = block && !isOn ? turnedOffBy(block, input.members) : null;
    const mine = agent.creatorType === "user" && agent.creatorId !== null && agent.creatorId === viewer.userId;
    return {
      agentId: agent.id,
      name: personName(agent),
      avatarUrl: agent.avatarUrl,
      creator: mine ? { kind: "you" } : agent.creator ? { kind: "name", name: personName(agent.creator) } : null,
      on: isOn,
      ...(block && by ? { turnedOff: { at: block.at, by } } : {}),
      ...(latestRequest.has(agent.id) && !isOn ? { pending: latestRequest.get(agent.id)! } : {}),
      locked: !switchable.has(agent.id) || (!viewer.isAdmin && !isOn && block?.byAdmin === true),
    };
  });
  const asked = rows.filter((row) => row.pending);
  const rest = rows.filter((row) => !row.pending);
  return {
    rows: [...asked, ...rest],
    onCount: rows.filter((row) => row.on).length,
    othersCount: listed.size - visible.length,
  };
}

/** The search box's filter: by name, as the MCP account picker's. */
export function filterAgentAccessRows(rows: readonly AgentAccessRow[], query: string): AgentAccessRow[] {
  const needle = query.normalize("NFKC").trim().toLocaleLowerCase();
  if (!needle) return [...rows];
  return rows.filter((row) => row.name.normalize("NFKC").toLocaleLowerCase().includes(needle));
}
