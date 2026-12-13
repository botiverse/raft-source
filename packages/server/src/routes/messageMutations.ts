import { DelegatedMessageError, retractDelegatedMessage } from "../services/delegatedMessageRetraction";
import type { Request, Response } from "express";
import type { MessageResourceActor } from "../services/messageResourceAccess";
import { beginMessageEdit, deleteMessage, hideMessageForUser, editMessage, MessageMutationError, MESSAGE_MUTATION_WINDOW_MS } from "../services/messageMutationService";
import { sendJsonServerError } from "./errorResponse";

export async function handleMessageMutation(req: Request, res: Response, actor: MessageResourceActor) {
  const ctx = {
    receivedAt: new Date(), messageId: String(req.params.messageId), io: req.app.get("io"), runtime: req.app.get("agentOrchestrator"),
    serverId: req.serverId!, actor,
  };
  try {
    if (req.method === "PUT") {
      res.set("Cache-Control", "no-store").json(await hideMessageForUser(ctx));
      return;
    }
    if (req.method === "GET") {
      res.set("Cache-Control", "no-store").json(await beginMessageEdit(ctx));
      return;
    }
    const result = req.method === "DELETE" ? await deleteMessage(ctx) : await editMessage(ctx, {
      content: typeof req.body?.content === "string" ? req.body.content : "",
      expectedRevision: typeof req.body?.expectedRevision === "string" || Number.isSafeInteger(req.body?.expectedRevision)
        ? String(req.body.expectedRevision) : "",
      requestId: typeof req.body?.requestId === "string" ? req.body.requestId : "",
    });
    if (req.method === "DELETE") req.app.get("agentOrchestrator")?.endWorkerWaitsForDeletedMessage?.(result.messageId);
    res.json({ ...result, mutationWindowMs: MESSAGE_MUTATION_WINDOW_MS });
  } catch (error) {
    if (error instanceof DelegatedMessageError) {
      res.status(error.status).json({ code: error.code, error: error.message });
      return;
    }
    if (error instanceof MessageMutationError) {
      if (error.status === 429) res.set("Retry-After", "60");
      res.status(error.status).json({ code: error.code, error: error.message,
        ...(error.code === "message_mutation_window_expired" ? { mutationWindowMs: MESSAGE_MUTATION_WINDOW_MS } : {}),
        ...(error.currentRevision ? { bodyRevision: error.currentRevision, content: error.content } : {}) });
      return;
    }
    sendJsonServerError(req, res, { error: "Could not change the message", logPrefix: "messages.mutate", err: error });
  }
}

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * RFC 077 PR 2b: the owner retracts a message their personal assistant sent as
 * them, at any age. The assistant is removed; its past messages stay
 * retractable by their owner (DELETE /api/servers/:id/assistant/delegated/:messageId).
 */
export async function handleDelegatedMessageRetraction(req: Request, res: Response) {
  const messageId = String(req.params.messageId);
  try {
    if (!UUID_RE.test(messageId)) throw new DelegatedMessageError(404, "message_not_found", "No message your assistant sent for you has this id.");
    const result = await retractDelegatedMessage({
      io: req.app.get("io"), runtime: req.app.get("agentOrchestrator"), serverId: req.serverId!, userId: req.userId!, messageId,
    });
    req.app.get("agentOrchestrator")?.endWorkerWaitsForDeletedMessage?.(result.messageId);
    res.json({ ...result, deletedBy: "owner", mutationWindowMs: MESSAGE_MUTATION_WINDOW_MS });
  } catch (error) {
    if (error instanceof DelegatedMessageError) {
      res.status(error.status).json({ code: error.code, error: error.message });
      return;
    }
    sendJsonServerError(req, res, { error: "Could not change the message", logPrefix: "messages.mutate", err: error });
  }
}
