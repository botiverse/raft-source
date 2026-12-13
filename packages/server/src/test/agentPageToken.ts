import type { RaftToken } from "@botiverse/raft-shared";

import { agentPageUrlToken } from "../services/agentActionRequiredNoticeService";

/**
 * The agent's page as an owner notice takes it (`agentPage`), from the URL a
 * test names (`<origin>/s/<slug>/agent/<id>`): the token agentPageUrlToken
 * makes from that URL's parts. Its text is always the URL given; it is a
 * valid token (and the notice's `Agent page:` line one of Raft's own) only
 * for a slug and an agent id Raft forms. The origin is the URL's own, so this
 * cannot show a foreign origin being refused: call agentPageUrlToken for that.
 */
export function agentPageOf(agentUrl: string): RaftToken {
  const url = new URL(agentUrl);
  const [, , serverSlug = "", , agentId = ""] = url.pathname.split("/");
  return agentPageUrlToken({ appUrl: url.origin, serverSlug: decodeURIComponent(serverSlug), agentId, agentUrl });
}
