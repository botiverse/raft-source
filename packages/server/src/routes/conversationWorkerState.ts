/**
 * `GET /api/conversations/worker-state?channelId=&parentMessageId=|taskId=`
 * (Worker v1 observability, step 3b; docs/contracts/worker-events.md): the
 * conversation's Worker states as `conversation:worker:state` last pushed
 * them, one per agent (its channel's agents and the agents following its
 * threads), for a page opening the conversation or reconnecting. Only for a
 * viewer who reads the conversation; `worker_v1` off for the server: 404.
 * Nothing kept (or a Computer that stopped reporting 45 s ago): `{ states: [] }`.
 */
import { Router, type Router as RouterType } from "express";
import { asServerId, WORKER_V1_FEATURE_FLAG_KEY, type ConversationWorkerStateResponse } from "@botiverse/raft-shared";

import { refuse } from "../lib/refusal";
import { evaluateFeatureFlag } from "../services/featureFlagService";
import { canView } from "../services/visibilityService";
import { agentConversationStateKey } from "../services/workerConversationState";
import { agentsOfChannelTree } from "../services/workerEventsService";
import { workersCacheService } from "../services/workersCacheService";

export const conversationWorkerStateRouter: RouterType = Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = { code: "conversation_not_found", error: "Conversation not found" } as const;

conversationWorkerStateRouter.get("/worker-state", async (req, res) => {
  try {
    const one = (value: unknown) => (typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null);
    const channelId = one(req.query.channelId);
    const parentMessageId = req.query.parentMessageId === undefined ? null : one(req.query.parentMessageId);
    const taskId = req.query.taskId === undefined ? null : one(req.query.taskId);
    if (!channelId || (req.query.parentMessageId !== undefined && !parentMessageId) || (req.query.taskId !== undefined && !taskId) || (parentMessageId && taskId)) {
      refuse(res, 400, { code: "conversation_invalid", error: "Name one conversation: channelId, and parentMessageId or taskId" });
      return;
    }
    let on = false;
    try {
      on = (await evaluateFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, serverId: req.serverId! })).enabled === true;
    } catch {
      on = false;
    }
    if (!on) {
      refuse(res, 404, { code: "worker_v1_off", error: "Workers are not on for this server." });
      return;
    }
    // The viewer reads the conversation, or it is not there for them (no hint which).
    const [visible] = await canView({ type: "user", id: req.userId!, serverId: asServerId(req.serverId!) }, [{ kind: "conversation", channelId }]);
    if (!visible) {
      refuse(res, 404, NOT_FOUND);
      return;
    }
    res.set("Cache-Control", "private, no-store");
    // Every agent that may hold it: one key each, one batched read.
    const agentIds = await agentsOfChannelTree(channelId);
    const states = await workersCacheService.readConversationStates(agentIds.map((agentId) => agentConversationStateKey({ channelId, parentMessageId, taskId }, agentId)));
    res.json({ states: states.filter((state): state is NonNullable<typeof state> => state !== null && state.state !== "none") } satisfies ConversationWorkerStateResponse);
  } catch {
    res.status(500).json({ error: "Failed to load the conversation's Worker state" });
  }
});
