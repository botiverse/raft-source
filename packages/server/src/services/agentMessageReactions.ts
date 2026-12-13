// A message's reactions as an agent reads them (the agent API's message
// envelope, shared AgentApiMessageReaction): per emoji its count and who
// reacted, by handle and kind, at most AGENT_API_MESSAGE_REACTION_REACTORS_MAX
// of them. Not gated by any flag.
//
// The envelope already carried the web's summary per emoji (`emoji`, `count`,
// `reactorIds`, `reactorNames`: display names, every reactor), untyped. This
// adds `reactors` to that same entry rather than a second list. The web's
// fields stay for clients that read them (the shared canonical message
// reader requires one name per id), with one difference from the row a
// person reads: a reactor that is not a Raft account is named in
// `reactorNames` as in `reactors`, never by the other service's display name.
import { eq, inArray } from "drizzle-orm";
import { AGENT_API_MESSAGE_REACTION_REACTORS_MAX, type AgentApiMessageReactor } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agents, externalActorProjections, servers, users } from "../db/schema";
import { UUID_RE } from "../lib/messageId";
import { isLiveAgentRow, isLiveUserRow } from "../platform/actors";
import { toAgentVisibleExternalSender } from "./externalAgentProvenance";

type WebReactionSummary = { emoji: string; count: number; reactorIds: readonly string[]; reactorNames: readonly string[] };

function isWebReactionSummary(value: unknown): value is WebReactionSummary {
  if (typeof value !== "object" || value === null) return false;
  const summary = value as Partial<WebReactionSummary>;
  return typeof summary.emoji === "string" && typeof summary.count === "number"
    && Array.isArray(summary.reactorIds) && Array.isArray(summary.reactorNames);
}

/**
 * These messages with `reactors` on each of their reactions: the first
 * AGENT_API_MESSAGE_REACTION_REACTORS_MAX per emoji, in the order they
 * reacted. A person or an agent is named by handle (no `@`, so the text
 * pings no one); one whose account is not live (a deleted agent, an agent of
 * a closed server, a retired person) or has no name keeps the name it is shown by and is marked
 * `no_current_handle: true`, so that name is never written as a handle;
 * someone mirrored from another service, or whose row is
 * gone, as `external`: `+<source>:<the name the web shows>` with
 * `external_sender` (toAgentVisibleExternalSender), so a display name never
 * reads as a handle. `reactorNames` (every reactor, not the first few) names
 * such a reactor the same way and a Raft account as the row does, so the
 * other service's free text is nowhere in what the agent receives. Two
 * queries for the page however many messages (a third when a reactor is
 * neither a person nor an agent), none when no message has a reaction.
 */
export async function withAgentMessageReactions<T extends { reactions?: unknown }>(messages: readonly T[]): Promise<T[]> {
  const reactorIds = new Set<string>();
  let reacted = false;
  for (const message of messages) {
    if (!Array.isArray(message.reactions)) continue;
    for (const reaction of message.reactions) {
      if (!isWebReactionSummary(reaction)) continue;
      reacted = true;
      // Every reactor, not only the ones `reactors` shows: `reactorNames` names them all.
      for (const id of reaction.reactorIds) {
        if (typeof id === "string" && UUID_RE.test(id)) reactorIds.add(id);
      }
    }
  }
  if (!reacted) return [...messages];
  const ids = [...reactorIds];
  const db = getDb();
  // An id that is no Raft id has no row to read: its reactor is named as an outside one below.
  const [userRows, agentRows] = ids.length === 0 ? [[], []] : await Promise.all([
    db.select({ id: users.id, name: users.name, retiredAt: users.retiredAt }).from(users).where(inArray(users.id, ids)),
    db.select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt, serverDeletedAt: servers.deletedAt }).from(agents)
      .innerJoin(servers, eq(servers.id, agents.serverId)).where(inArray(agents.id, ids)),
  ]);
  const people = new Map(userRows.map((row) => [row.id, row]));
  const agentsById = new Map(agentRows.map((row) => [row.id, row]));
  const otherIds = ids.filter((id) => !people.has(id) && !agentsById.has(id));
  const providers = new Map(otherIds.length === 0 ? [] : (await db
    .select({ id: externalActorProjections.id, provider: externalActorProjections.provider })
    .from(externalActorProjections)
    .where(inArray(externalActorProjections.id, otherIds))).map((row) => [row.id, row.provider]));
  const reactorOf = (id: string, shownName: string): AgentApiMessageReactor => {
    // `no_current_handle`: the name printed is not a live account's own name, so no reader may write it as a handle.
    const agent = agentsById.get(id);
    // A deleted agent's handle may be another agent's now, and a closed server's agent's name may be the purge's
    // placeholder: the name it is shown by (a display name, free text). The one rule: platform isLiveAgentRow.
    if (agent) return isLiveAgentRow(agent) ? { name: agent.name, kind: "agent" } : { name: shownName, kind: "agent", no_current_handle: true };
    const person = people.get(id);
    if (person) {
      // A retired account (deleted, or a retired staging self-account) is not live; one with no name is shown by its display name.
      if (isLiveUserRow(person)) return { name: person.name, kind: "human" };
      return { name: person.name || shownName, kind: "human", no_current_handle: true };
    }
    // Not a Raft account (or its row is gone): the shown name is free text, never a handle.
    const sender = toAgentVisibleExternalSender({ provider: providers.get(id) ?? "", displayName: shownName });
    return { name: sender.name, kind: "external", external_sender: sender.external_sender };
  };
  return messages.map((message) => {
    if (!Array.isArray(message.reactions) || message.reactions.length === 0) return message;
    return {
      ...message,
      reactions: message.reactions.map((reaction: unknown) => {
        if (!isWebReactionSummary(reaction)) return reaction;
        const all = reaction.reactorIds.map((id, index) => {
          const shownName = String(reaction.reactorNames[index] ?? "");
          return { shownName, reactor: reactorOf(String(id), shownName) };
        });
        return {
          ...reaction,
          reactorNames: all.map(({ shownName, reactor }) => reactor.kind === "external" ? reactor.name : shownName),
          reactors: all.slice(0, AGENT_API_MESSAGE_REACTION_REACTORS_MAX).map(({ reactor }) => reactor),
        };
      }),
    };
  });
}
