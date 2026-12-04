// v0 scope: human-facing reminder surface is read-only. Humans see pending
// reminders on the agent profile; agents own the write side entirely
// (schedule via MCP → /internal/agent/:id/reminders, cancel via MCP →
// /internal/agent/:id/reminders/:id). Creating or canceling on behalf of an
// agent from the human UI is deliberately out of scope until v1.
import { Router, type Router as RouterType } from "express";
import { isReminderStatus, type ReminderStatus } from "@botiverse/raft-shared";
import { listAppReminders } from "../apps/reminder/crud";
import * as reminderService from "../apps/reminder/service";
import * as agentService from "../services/agentService";
import { isAgentFindableBy } from "../services/agentMemberListPolicy";
import { canInspectAgentPrivateSurfaces } from "./agents";
import { sendJsonServerError } from "./errorResponse";
import { refuse } from "../lib/refusal";

export const reminderRouter: RouterType = Router();

function parseStatusParam(raw: unknown): ReminderStatus[] | null | "invalid" {
  if (raw == null) return null;
  const parts = String(raw).split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  // Use the shared type-guard to narrow each part — no `as ReminderStatus` cast.
  const validated: ReminderStatus[] = [];
  for (const p of parts) {
    if (!isReminderStatus(p)) return "invalid";
    validated.push(p);
  }
  return validated;
}

/**
 * Reminders are a private surface of their owner agent, so an unfiltered
 * listing may only show the owners the caller could also list one by one.
 * The rule is evaluated once per distinct owner, not per reminder.
 */
async function keepRemindersOfInspectableOwners<T extends { ownerAgentId: string }>(
  rows: T[],
  serverId: string,
  userId: string,
): Promise<T[]> {
  const inspectable = new Map<string, boolean>();
  for (const ownerAgentId of new Set(rows.map((row) => row.ownerAgentId))) {
    const agent = await agentService.getAgent(ownerAgentId);
    inspectable.set(
      ownerAgentId,
      agent !== null && agent.serverId === serverId
        && await canInspectAgentPrivateSurfaces(serverId, userId, agent),
    );
  }
  return rows.filter((row) => inspectable.get(row.ownerAgentId) === true);
}

// GET /api/reminders?ownerAgentId=...&status=scheduled,fired
reminderRouter.get("/", async (req, res) => {
  try {
    const ownerAgentId = typeof req.query.ownerAgentId === "string" ? req.query.ownerAgentId : undefined;
    const parsedStatus = parseStatusParam(req.query.status);
    if (parsedStatus === "invalid") {
      refuse(res, 400, { code: "invalid_request", error: "Invalid status value" });
      return;
    }

    if (ownerAgentId) {
      const agent = await agentService.getAgent(ownerAgentId);
      // Another person's personal assistant reads as an id no agent has (agentCredentials.ts, agents.ts).
      if (!agent || agent.serverId !== req.serverId || !isAgentFindableBy({ userId: req.userId }, agent)) {
        refuse(res, 404, { code: "agent_not_found", error: "Agent not found" });
        return;
      }
      if (!await canInspectAgentPrivateSurfaces(req.serverId!, req.userId!, agent)) {
        refuse(res, 403, { code: "forbidden", error: "Only this agent's creator or a server owner or admin can see its reminders." });
        return;
      }
    }

    const rows = await listAppReminders({
      serverId: req.serverId!,
      ownerAgentId,
      status: parsedStatus ?? undefined,
    });
    const visibleRows = ownerAgentId
      ? rows
      : await keepRemindersOfInspectableOwners(rows, req.serverId!, req.userId!);
    const reminders = await reminderService.toReminderSummaries(visibleRows, req.serverId!);
    res.json({ reminders });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to list reminders",
      logPrefix: "[reminders] list failed:",
      err,
    });
  }
});
