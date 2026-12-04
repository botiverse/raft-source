import type { Router } from "express";
import { COMPUTER_HANDOVER_MIN_COMPUTER_VERSION } from "@botiverse/raft-shared";

import { refuse } from "../lib/refusal";
import {
  cancelComputerHandover,
  designateComputerHandover,
  getComputerHandoverState,
  notifyComputerHandoverCanceled,
  notifyComputerHandoverDesignated,
} from "../services/computerHandoverService";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ERRORS = {
  computer_not_found: "That Computer is not in this server.",
  handover_not_found: "This Computer has no pending handover.",
  handover_forbidden: "Only the person who attached this Computer, or a server owner or admin, can hand it over; its designee can also decline.",
  computer_upgrade_required: `Upgrade this Computer first: handing it over needs Raft Computer ${COMPUTER_HANDOVER_MIN_COMPUTER_VERSION} or later.`,
  computer_changed: "This Computer was attached by someone else while you were handing it over. Look at it again and retry.",
  computer_has_no_attacher: "This Computer isn't attached by anyone, so there is no one to hand it over from. Delete it, or set it up again.",
  handover_designee_is_attacher: "This Computer is already attached by that person.",
  handover_designee_ineligible: "Hand it over to a person in this server who can add Computers here (an owner or admin), not a Guest.",
} as const;

/**
 * Hand over a Computer (#599 PR B, services/computerHandoverService.ts), a
 * person's web session only (`/api/servers` takes no device session and no
 * agent credential):
 * - GET    /api/servers/:id/machines/:machineId/handover → ComputerHandoverState
 * - POST   …/handover `{ toUserId }` → designate (201, the new state)
 * - DELETE …/handover → cancel, or decline as its designee (the new state)
 */
export function mountComputerHandoverRoutes(serverRouter: Router): void {
  serverRouter.get("/:id/machines/:machineId/handover", async (req, res) => {
    try {
      const state = await getComputerHandoverState(req.params.id, req.params.machineId, req.userId!);
      if (!state) {
        refuse(res, 404, { code: "computer_not_found", error: ERRORS.computer_not_found });
        return;
      }
      res.set("Cache-Control", "private, no-store");
      res.json(state);
    } catch (err) {
      console.error("[computer-handover] read failed:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Failed to read the Computer's handover" });
    }
  });

  serverRouter.post("/:id/machines/:machineId/handover", async (req, res) => {
    const toUserId = (req.body as { toUserId?: unknown } | undefined)?.toUserId;
    if (typeof toUserId !== "string" || !UUID_RE.test(toUserId)) {
      refuse(res, 400, { code: "handover_invalid", error: "Send toUserId as the id of the person to hand the Computer over to." });
      return;
    }
    try {
      const result = await designateComputerHandover({
        serverId: req.params.id,
        machineId: req.params.machineId,
        actorUserId: req.userId!,
        toUserId: toUserId.toLowerCase(),
      });
      if (!result.ok) {
        // The minimum version is in the sentence (and in the GET state): a refusal carries no other data.
        refuse(res, result.status, { code: result.code, error: ERRORS[result.code] });
        return;
      }
      await notifyComputerHandoverDesignated({
        serverId: req.params.id,
        computerName: result.computerName,
        handover: result.handover,
        superseded: result.superseded,
      });
      res.status(201).json(await getComputerHandoverState(req.params.id, req.params.machineId, req.userId!));
    } catch (err) {
      console.error("[computer-handover] designate failed:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Failed to hand over the Computer" });
    }
  });

  serverRouter.delete("/:id/machines/:machineId/handover", async (req, res) => {
    try {
      const result = await cancelComputerHandover({ serverId: req.params.id, machineId: req.params.machineId, actorUserId: req.userId! });
      if (!result.ok) {
        refuse(res, result.status, { code: result.code, error: ERRORS[result.code] });
        return;
      }
      await notifyComputerHandoverCanceled({
        serverId: req.params.id,
        computerName: result.computerName,
        handover: result.handover,
        actorUserId: req.userId!,
        declined: result.by === "designee",
      });
      res.json(await getComputerHandoverState(req.params.id, req.params.machineId, req.userId!));
    } catch (err) {
      console.error("[computer-handover] cancel failed:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Failed to cancel the Computer's handover" });
    }
  });
}
