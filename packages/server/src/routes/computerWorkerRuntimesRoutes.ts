import type { Router } from "express";
import type { Server as SocketServer } from "socket.io";

import { refuse } from "../lib/refusal";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { setWorkerRuntimesTurnedOn, workerRuntimesForbiddenText } from "../services/computerSettingsService";

/** The machine list builder (routes/servers.ts), passed in so this module does not import its mounter. */
type BuildMachineList = (input: {
  serverId: string;
  userId: string;
  agentOrchestrator: AgentOrchestrator;
  app: { get(name: string): unknown };
  machineIds?: readonly string[];
}) => Promise<{ body: { machines: readonly unknown[] } }>;

/**
 * Worker v1 step 2 (1b, services/computerSettingsService.ts):
 * PUT /api/servers/:id/machines/:machineId/worker-runtimes `{ runtimes: string[] }`
 * turns on exactly these runtimes for Workers on the Computer (runtime ids;
 * an empty list turns every other runtime off) and answers the Computer as
 * GET /machines lists it (`workerRuntimes`). A person session only
 * (`/api/servers` never takes an agent credential). Who may: its Owner and
 * the server's owners and admins, or on a Public Computer any member who is
 * not a Guest (decideWorkerRuntimesChange).
 */
export function mountComputerWorkerRuntimesRoutes(serverRouter: Router, deps: { buildMachineList: BuildMachineList }): void {
  serverRouter.put("/:id/machines/:machineId/worker-runtimes", async (req, res) => {
    const runtimes = req.body && typeof req.body === "object" ? (req.body as { runtimes?: unknown }).runtimes : undefined;
    try {
      const result = await setWorkerRuntimesTurnedOn({
        serverId: req.params.id,
        machineId: req.params.machineId,
        actorType: "user",
        actorUserId: req.userId!,
        runtimes,
      });
      if (!result.ok) {
        if (result.code === "worker_runtimes_invalid") {
          refuse(res, 400, { code: result.code, error: "Send runtimes as a list of runtime ids, e.g. [\"codex\"]; an empty list turns every other runtime off." });
        } else if (result.code === "machine_not_found") {
          refuse(res, 404, { code: result.code, error: "That Computer is not in this server." });
        } else {
          refuse(res, 403, { code: result.code, error: workerRuntimesForbiddenText(result.ownerName) });
        }
        return;
      }
      if (result.changed) {
        // Every open Computer page and list of this server reloads it (the web's machine:updated reconcile).
        const io = req.app.get("io") as SocketServer | undefined;
        io?.to(`server:${req.params.id}`).emit("machine:updated", { serverId: req.params.id, machineId: req.params.machineId });
      }
      const { body } = await deps.buildMachineList({
        serverId: req.params.id,
        userId: req.userId!,
        agentOrchestrator: req.app.get("agentOrchestrator") as AgentOrchestrator,
        app: req.app,
        machineIds: [req.params.machineId],
      });
      res.json({ machine: body.machines[0] ?? null });
    } catch (err) {
      console.error("[computer-worker-runtimes] set failed:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Failed to change the runtimes Workers may use on this Computer" });
    }
  });
}
