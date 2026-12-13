/**
 * Agent state-history read log (#wg-rbac:#142; services/agentStateHistoryService.ts),
 * mounted at /api/servers/:id/agent-state-history behind requireServerMatchesParam
 * (which refuses a non-member before this router runs). A human session only:
 * an agent credential never reaches these routes (requireAuth answers it).
 *
 *   GET    /reads               the read log: all for an owner or admin; the
 *                               reads of agents they created for anyone else
 *                               (newest first; next page: ?before=&beforeId= from nextBefore)
 *
 * Per-pair grants are gone: the reader agent's own server role decides a read
 * (artin, #triage msg=3a6d34ff). Until the web grant UI is removed (Scout's
 * web PR), GET /grants answers an empty list and POST / DELETE answer 410
 * `state_history_grants_removed`; all three go with that PR.
 *
 * Guests get 403 everywhere.
 */
import { Router, type Request, type Response, type Router as RouterType } from "express";
import {
  type AgentStateReadGrantList,
  type AgentStateReadLogList,
  type ServerRole,
} from "@botiverse/raft-shared";
import { getActorServerRoleInServer } from "../lib/actorPermissions";
import { refuse } from "../lib/refusal";
import { UUID_RE } from "../lib/messageId";
import {
  AGENT_STATE_READ_LOG_DEFAULT_LIMIT,
  AGENT_STATE_READ_LOG_MAX_LIMIT,
  listAgentStateReads,
} from "../services/agentStateHistoryService";
import { sendJsonServerError } from "./errorResponse";

export const agentStateHistoryRouter: RouterType = Router({ mergeParams: true });

function routeParam(req: Request, name: string): string {
  const value = (req.params as Record<string, string | string[] | undefined>)[name];
  return typeof value === "string" ? value : "";
}

function queryString(req: Request, name: string): string | undefined {
  const value = req.query[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The caller's server and role, or null after answering: Guests and non-members are refused. */
async function caller(req: Request, res: Response): Promise<{ serverId: string; role: ServerRole } | null> {
  const serverId = routeParam(req, "id");
  const role = serverId ? await getActorServerRoleInServer(serverId, "user", req.userId!) : null;
  if (!role || role === "guest") {
    refuse(res, 403, { code: "state_history_forbidden", error: "Guests and people outside this server can't see the agent state-history read log." });
    return null;
  }
  return { serverId, role };
}

function optionalAgentId(req: Request, res: Response): { ok: true; agentId?: string } | { ok: false } {
  const agentId = queryString(req, "agentId");
  if (agentId !== undefined && !UUID_RE.test(agentId)) {
    refuse(res, 400, { code: "invalid_agent_id", error: "The agentId query must be the id of an agent on this server." });
    return { ok: false };
  }
  return { ok: true, ...(agentId ? { agentId } : {}) };
}

// Removed with the web grant UI (Scout's web PR): no grants exist any more,
// so the page that still lists them shows none.
agentStateHistoryRouter.get("/grants", async (req, res) => {
  try {
    const who = await caller(req, res);
    if (!who) return;
    const filter = optionalAgentId(req, res);
    if (!filter.ok) return;
    res.setHeader("Cache-Control", "no-store");
    res.json({ grants: [] } satisfies AgentStateReadGrantList);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to list the state-history grants", logPrefix: "[agent-state-history] list grants error:", err });
  }
});

function grantsRemoved(res: Response): void {
  refuse(res, 410, {
    code: "state_history_grants_removed",
    error: "State-history grants were removed: an agent with the admin role on this server can read other agents' state history, and a member agent can't. Change the agent's server role instead.",
  });
}

// Removed with the web grant UI (Scout's web PR).
agentStateHistoryRouter.post("/grants", (_req, res) => grantsRemoved(res));
agentStateHistoryRouter.delete("/grants/:grantId", (_req, res) => grantsRemoved(res));

agentStateHistoryRouter.get("/reads", async (req, res) => {
  try {
    const who = await caller(req, res);
    if (!who) return;
    const filter = optionalAgentId(req, res);
    if (!filter.ok) return;
    const rawLimit = queryString(req, "limit");
    const limit = rawLimit === undefined ? AGENT_STATE_READ_LOG_DEFAULT_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > AGENT_STATE_READ_LOG_MAX_LIMIT) {
      refuse(res, 400, { code: "invalid_limit", error: `limit must be a whole number from 1 to ${AGENT_STATE_READ_LOG_MAX_LIMIT}.` });
      return;
    }
    const rawBefore = queryString(req, "before");
    const rawBeforeId = queryString(req, "beforeId");
    let before: { readAt: Date; id: string } | undefined;
    if (rawBefore !== undefined || rawBeforeId !== undefined) {
      const readAt = rawBefore === undefined ? undefined : new Date(rawBefore);
      if (!readAt || !Number.isFinite(readAt.getTime()) || rawBeforeId === undefined || !UUID_RE.test(rawBeforeId)) {
        refuse(res, 400, { code: "invalid_before", error: "before and beforeId go together: a previous page's nextBefore.readAt and nextBefore.id." });
        return;
      }
      before = { readAt, id: rawBeforeId };
    }
    const result = await listAgentStateReads({ serverId: who.serverId, userId: req.userId!, role: who.role, agentId: filter.agentId, before, limit });
    if (result.kind === "forbidden") {
      refuse(res, 403, { code: "state_history_reads_forbidden", error: "Only server owners and admins, or the agent's creator, can see who read its state history." });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ reads: result.reads, nextBefore: result.nextBefore } satisfies AgentStateReadLogList);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to list the state-history reads", logPrefix: "[agent-state-history] list reads error:", err });
  }
});
