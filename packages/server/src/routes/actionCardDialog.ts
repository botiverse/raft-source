// A dialog opened from an action card writes through the regular API (POST
// /api/agents, /api/channels, /api/channels/:id/members[/batch]) and names its
// card with `actionCardMessageId`. Before anything is written, this person
// must be able to use that card, as on the card's own routes
// (routes/actions.ts cardInHistoryWindow): they can see it, and it is inside
// the plan's history window (actionCardsService.assertActionCardUsableByUser).

import type { Request, Response } from "express";
import { refuse } from "../lib/refusal";
import { UUID_RE } from "../lib/messageId";

/**
 * Throws the 404 (refuseUnusableActionCard answers it) when the request names
 * a card this person may not use. Nothing to check without a card. An id that
 * is no UUID names no card: the same NOT_FOUND.
 */
export async function assertActionCardDialogCardUsable(req: Request): Promise<void> {
  const messageId: unknown = req.body?.actionCardMessageId;
  if (typeof messageId !== "string") return;
  const { ActionCardUnusableError, assertActionCardUsableByUser } = await import("../services/actionCardsService");
  if (!UUID_RE.test(messageId)) throw new ActionCardUnusableError(404, "NOT_FOUND", "Card message not found");
  await assertActionCardUsableByUser({ messageId, serverId: req.serverId!, userId: req.userId! });
}

/** The 404 for a card this person may not use (NOT_FOUND or history_limited); false for any other error. */
export async function refuseUnusableActionCard(res: Response, err: unknown): Promise<boolean> {
  const { ActionCardUnusableError } = await import("../services/actionCardsService");
  if (!(err instanceof ActionCardUnusableError)) return false;
  refuse(res, 404, { code: err.code, error: err.message });
  return true;
}
