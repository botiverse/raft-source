import type { TaskAssignmentNoticeParty } from "@botiverse/raft-shared";

import { useAgentStore } from "../../store/agentStore";
import type { Agent } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { useActorFallback } from "../../store/localTables/useActorFallback";
import { useServerStore } from "../../store/serverStore";
import type { ServerMember } from "../../store/serverStore";

/** Who a party of an assignment line is, as the timeline shows people. */
export interface TaskPartyIdentity {
  /** The name people read (display name first). */
  name: string;
  avatarUrl: string | null;
  /** This server's agent, when the party is one. */
  agent: Agent | null;
  /** This server's member, when the party is one. */
  member: ServerMember | null;
  /** On a joint surface, the server of a party known only from the actors table. */
  homeServerId: string | null;
}

/**
 * A party's avatar and the name people read, from the server's people and
 * agents; the line's own names as a fallback. On a joint surface a party from
 * the other server is on neither list, so, as a message sender's face does,
 * it falls back to the actors table (`/actors/resolve`).
 */
export function useTaskPartyIdentity(party: TaskAssignmentNoticeParty | null, jointSurface: boolean): TaskPartyIdentity {
  const agent = useAgentStore((s) => (party?.type === "agent" ? s.agents.find((a) => a.id === party.id) ?? null : null));
  const member = useServerStore((s) => (party?.type === "user" ? s.members.find((m) => m.userId === party.id) ?? null : null));
  const me = useAuthStore((s) => (party?.type === "user" && s.user?.id === party.id ? s.user : null));
  const local = agent ?? member ?? me;
  const actor = useActorFallback(
    jointSurface && party && !local && party.id
      ? { kind: party.type === "agent" ? "agent" : "human", id: party.id }
      : null,
  );
  const known = local ?? actor;
  return {
    name: known?.displayName || known?.name || party?.displayName || party?.name || "",
    avatarUrl: known?.avatarUrl ?? null,
    agent,
    member,
    homeServerId: actor?.homeServerId ?? null,
  };
}
