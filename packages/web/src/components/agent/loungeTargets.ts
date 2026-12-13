/**
 * An agent's Lounge as a place to find and pick, derived from the agent, not
 * from the Lounges this client happens to hold. Wherever a person finds an
 * agent by searching (Forward, ⌘K), its Lounge sits right after it (the
 * private chat first), whether the Lounge was ever opened here or even made
 * yet: picking one this client doesn't hold opens it first (POST
 * /agents/:id/lounge makes it the first time), then uses the real channel.
 */
import { useCallback } from "react";
import { AGENT_LOUNGE_SLUG_PREFIX, agentLoungeSlug, isAgentLoungeSlug } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";
import { useAgentStore } from "../../store/agentStore";
import { useChannelStore } from "../../store/channelStore";
import type { Channel } from "../../store/channelStore";
import type { DmlessLounge } from "../../store/agentLoungeRequests";
import { findAgentLoungeSummary } from "../../store/storedChannel";
import { showToast } from "../toastBridge";
import { agentOffersLounge, useAgentLoungeEnabled } from "./agentLounge";

/** An agent's Lounge as far as this client knows it. */
export interface AgentLoungeTarget {
  agentId: string;
  /** The Lounge's row when this client holds it (`loungeChannels`); null: resolve it on pick (resolveAgentLounge). */
  channel: Channel | null;
  /** Its id when known (its row, or what the DM list said of it); null: not known to exist yet. */
  channelId: string | null;
}

/** What the stores know of `agentId`'s Lounge. */
export function agentLoungeTarget(
  state: { loungeChannels: Channel[]; dmChannels: Channel[]; dmlessLounges?: DmlessLounge[] },
  agentId: string,
): AgentLoungeTarget {
  const channel = state.loungeChannels.find((lounge) => lounge.loungeAgentId === agentId) ?? null;
  return { agentId, channel, channelId: channel?.id ?? findAgentLoungeSummary(state, agentId)?.channelId ?? null };
}

/**
 * The Lounge of an agent found by search, or null where it has none to offer:
 * Lounges off here (or a Guest), an agent this client doesn't have, a
 * deleted one or a personal assistant (agentOffersLounge).
 */
export function useAgentLoungeTargetLookup(): (agentId: string) => AgentLoungeTarget | null {
  const enabled = useAgentLoungeEnabled();
  const agents = useAgentStore((s) => s.agents);
  const loungeChannels = useChannelStore((s) => s.loungeChannels);
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const dmlessLounges = useChannelStore((s) => s.dmlessLounges);
  return useCallback((agentId: string) => {
    if (!enabled) return null;
    const agent = agents.find((candidate) => candidate.id === agentId);
    if (!agent || !agentOffersLounge(agent)) return null;
    return agentLoungeTarget({ loungeChannels, dmChannels, dmlessLounges }, agentId);
  }, [agents, dmChannels, dmlessLounges, enabled, loungeChannels]);
}

/**
 * The agent's Lounge channel, opened (and made, the first time) through
 * openLounge, which keeps it in the store. A failure says so in a toast and
 * answers null.
 */
export async function resolveAgentLounge(agentId: string, formatMessage: IntlShape["formatMessage"]): Promise<Channel | null> {
  try {
    return (await useChannelStore.getState().openLounge(agentId)).channel;
  } catch {
    showToast({ title: formatMessage({ id: "agent.lounge.openFailed" }), type: "error" });
    return null;
  }
}

/**
 * What a Lounge's reserved channel name (`_lounge-<agent>-<id prefix>`,
 * raft-shared agentLoungeSlug) says of its agent, for a Lounge known only by
 * that name (a task's channel this client never loaded): the agent it names,
 * when `agents` has exactly one it can be (its slug, or its id starting with
 * the slug's id part), and the name the slug was made from. Null for a name
 * that isn't a Lounge's.
 */
export function loungeSlugAgent(
  slug: string,
  agents: readonly { id: string; name: string }[],
): { agentId: string | null; slugName: string | null } | null {
  if (!isAgentLoungeSlug(slug)) return null;
  const rest = slug.trim().toLowerCase().slice(AGENT_LOUNGE_SLUG_PREFIX.length);
  const dash = rest.lastIndexOf("-");
  const idPart = dash >= 0 ? rest.slice(dash + 1) : "";
  const slugName = dash > 0 ? rest.slice(0, dash) : null;
  const exact = agents.filter((agent) => agentLoungeSlug(agent.name, agent.id, Math.max(idPart.length, 1)) === slug.trim().toLowerCase());
  const byId = idPart ? agents.filter((agent) => agent.id.replace(/-/g, "").toLowerCase().startsWith(idPart)) : [];
  const match = exact.length === 1 ? exact[0] : byId.length === 1 ? byId[0] : undefined;
  return { agentId: match?.id ?? null, slugName: slugName || null };
}
