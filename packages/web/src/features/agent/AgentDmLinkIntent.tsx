import { useEffect, useRef } from "react";
import { matchPath, useLocation, useNavigate } from "react-router-dom";
import { useProfileOpensInMembers } from "../members/useMembersProfileRedirect";
import { isAgentInMemberLists, useAgentStore } from "../../store/agentStore";
import type { Agent } from "../../store/agentStore";
import { useChannelStore } from "../../store/channelStore";
import { useProfileStore } from "../../store/profileStore";
import { useServerStore } from "../../store/serverStore";
import { useThreadStore } from "../../store/threadStore";

type AgentLinkTarget = { slug: string; agentId: string; form: "path" | "activity" | "members" };

/** The agent profile an address shows: /s/<slug>/agent/<id>[/activity], or the Members page's `profile=agent:<id>`. */
function agentLinkTarget(pathname: string, query: URLSearchParams): AgentLinkTarget | null {
  const activity = matchPath("/s/:slug/agent/:agentId/activity", pathname);
  if (activity?.params.slug && activity.params.agentId) {
    return { slug: activity.params.slug, agentId: activity.params.agentId, form: "activity" };
  }
  const path = matchPath("/s/:slug/agent/:agentId", pathname);
  if (path?.params.slug && path.params.agentId) return { slug: path.params.slug, agentId: path.params.agentId, form: "path" };
  const members = matchPath("/s/:slug/members", pathname);
  const profile = query.get("profile");
  if (members?.params.slug && profile?.startsWith("agent:") && profile.length > "agent:".length) {
    return { slug: members.params.slug, agentId: profile.slice("agent:".length), form: "members" };
  }
  return null;
}

/**
 * Whom the link may open a DM with: whom the profile's Message button is
 * offered for (AgentDetailPanel: not archived, an agent of this Server, not a
 * channel-summary projection), and a chat recipient of the member lists (no
 * personal assistant, removed App Bot or RaftBench service).
 */
function canMessageFromLink(agent: Agent | undefined, serverId: string): agent is Agent {
  if (!agent || agent.deletedAt) return false;
  if (agent.serverId && agent.serverId !== serverId) return false;
  if (agent.profileProjection === "channel_summary") return false;
  return isAgentInMemberLists(agent) && !agent.raftbenchService;
}

/**
 * Link intent, as SendPromptLinkIntent: `?intent=dm` on an agent's profile
 * (/s/<slug>/agent/<id>, Stamp's Message button, #proj-stamp:#274) opens the
 * DM with that agent, as the profile's Message button does: the DM already
 * there, or a new one (channelStore.openDM), in place of the profile. On a
 * wide screen the profile moves to the Members page first
 * (useMembersProfileRedirect, which keeps the query), so the intent is read
 * from either address, after the move (/agent/<id>/activity too, which
 * shows the Message button only there). `intent` is removed at once, so a
 * reload or Back doesn't repeat it; an agent the link can't open a DM with
 * (not in this Server's list, archived, not a recipient), or an openDM that
 * fails, leaves the profile as it is. Nothing is sent.
 */
export function AgentDmLinkIntent() {
  const location = useLocation();
  const navigate = useNavigate();
  const server = useServerStore((state) => state.current);
  const toMembers = useProfileOpensInMembers();
  // Decide on the first agent list (cold start from a link), not an empty one.
  const agentsLoading = useAgentStore((state) => state.loading);
  const pending = useRef<{ serverId: string; slug: string; agentId: string } | null>(null);
  const opening = useRef(false);
  // Where we are when openDM answers.
  const latestLocation = useRef(location);
  useEffect(() => {
    latestLocation.current = location;
  }, [location]);

  useEffect(() => {
    const query = new URLSearchParams(location.search);
    const target = agentLinkTarget(location.pathname, query);
    if (query.get("intent") === "dm" && target && server?.id && server.slug === target.slug
      // The move to the Members page carries the query: read it there, once.
      && !(target.form !== "members" && toMembers)) {
      query.delete("intent");
      navigate({ pathname: location.pathname, search: query.toString(), hash: location.hash }, { replace: true, state: location.state });
      // /agent/<id>/activity left in place is the activity log alone (the host app's Activity tab, a phone):
      // no Message button there, nor a DM from the link.
      pending.current = target.form === "activity"
        ? null
        : { serverId: server.id, slug: server.slug, agentId: target.agentId };
    }
    const intent = pending.current;
    if (!intent || agentsLoading) return;
    pending.current = null;
    if (opening.current) return; // one at a time: the same link again while its DM opens
    // Still on that agent's profile in that Server: someone who has moved on is left where they are.
    const stillThere = (at: typeof location) => {
      const shown = agentLinkTarget(at.pathname, new URLSearchParams(at.search));
      return useServerStore.getState().current?.id === intent.serverId && shown?.agentId === intent.agentId;
    };
    if (!stillThere(location)) return;
    const agent = useAgentStore.getState().agents.find((a) => a.id === intent.agentId);
    if (!canMessageFromLink(agent, intent.serverId)) return;
    const openIt = (dmId: string) => {
      if (!stillThere(latestLocation.current)) return;
      useProfileStore.getState().closeProfile();
      useThreadStore.getState().closeThread();
      navigate(`/s/${intent.slug}/dm/${dmId}`, { replace: true });
    };
    const existing = useChannelStore.getState().dmChannels.find((c) => c.peerId === agent.id);
    if (existing) {
      openIt(existing.id);
      return;
    }
    opening.current = true;
    useChannelStore.getState().openDM(agent.id).then(
      (dm) => openIt(dm.id),
      () => {}, // stays on the profile, as the Message button does
    ).finally(() => {
      opening.current = false;
    });
  }, [agentsLoading, location, navigate, server?.id, server?.slug, toMembers]);

  return null;
}
