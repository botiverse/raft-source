import { HistoryReadError, historyRefusalReason, type HistoryRefusalReason } from "../db/historyReplicaError";
import { auditHistoryCheckouts } from "../db/ambientTransaction";
import { safeAddTraceEvent } from "../tracing/semanticTrace";
import { sql } from "drizzle-orm";
import type { Request, RequestHandler } from "express";
import { historyPrimaryBorrows, recordHistoryDecision } from "../db/historyReplicaMetrics";
import type { HistoryFleetObservation, HistoryPrimarySnapshot } from "../db/historyReplicaAdmission";
import type { createHistoryReplicaPool } from "../db/historyReplicaPool";
import { isUnambiguousTarget } from "./auth";

const historyPath = /^\/api\/messages\/channel\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/?$/i;

export function isReplicaHistoryRequest(req: Pick<Request, "method" | "originalUrl">): boolean {
  return req.method === "GET" && isUnambiguousTarget(req.originalUrl) && historyPath.test(req.originalUrl.split("?")[0]!);
}

export function historyReplicaMiddleware(options: {
  pool: NonNullable<ReturnType<typeof createHistoryReplicaPool>>;
  taskId: string;
  primary: () => HistoryPrimarySnapshot;
  enforcementEnabled: () => boolean;
  fleet: () => Promise<HistoryFleetObservation | null>;
}): RequestHandler {
  return async (req, res, next) => {
    if (!isReplicaHistoryRequest(req)) return next();
    if (!options.enforcementEnabled() || !options.primary().fastFail) {
      recordHistoryDecision("normal", "normal", -1, -1, -1, null);
      return next();
    }

    return auditHistoryCheckouts(async audit => {
      const started = performance.now();
      const send = res.json;
      const originalOutput = { send: res.send, end: res.end, write: res.write,
        writeHead: res.writeHead, flushHeaders: res.flushHeaders };
      let rejectOutput = () => {};
      const blockOutput = () => {
        res.end = res.send = res.writeHead = () => { rejectOutput(); return res; };
        res.write = () => { rejectOutput(); return false; };
        res.flushHeaders = () => { rejectOutput(); };
      };
      const respond = (body: unknown) => {
        if (res.destroyed) return;
        Object.assign(res, originalOutput);
        res.json = send;
        try { send.call(res, body); }
        finally {
          // A handler resuming after its timeout may still try to send.
          res.json = () => res;
          blockOutput();
        }
      };
      let replayGapMs: number | null = null;
      let fleet: HistoryFleetObservation | null = null;
      const observe = (outcome: "replica" | "503", reason: HistoryRefusalReason | "eligible") => {
        const now = Date.now();
        const fresh = (at: number) => at <= now && now - at < 15_000;
        const count = (values: ReadonlyMap<string, number>) => [...values.values()].filter(fresh).length;
        recordHistoryDecision(outcome, reason, fleet ? count(fleet.healthyProbeAtMs) : -1,
          fleet ? count(fleet.unavailableProbeAtMs) : -1, fleet?.desiredCount ?? -1, replayGapMs, (performance.now() - started) / 1000);
      };
      try {
        // The web route admits user JWTs. Agent owner-actions have a separate
        // audit/write contract; until audited end to end they fail closed.
        if (req.headers.authorization?.startsWith("Bearer sk_")) throw new HistoryReadError("unsupported_credential");
        const body = await options.pool.read(options.taskId, options.primary, async () => (fleet = await options.fleet()), async tx => {
          // This route and its refusal paths terminate with JSON. Retain the body
          // until the transaction settles, including a failed query caught inside
          // a projection. PostgreSQL rejects SELECT 1 in an aborted transaction.
          const payload = await new Promise<unknown>((resolve, reject) => {
            const fail = (reason: HistoryRefusalReason) => {
              clearTimeout(timer);
              res.off("close", closed);
              reject(new HistoryReadError(reason));
            };
            const closed = () => fail("client_closed");
            rejectOutput = () => fail("read_failed");
            blockOutput();
            const timer = setTimeout(() => fail("timeout"), 5_000);
            timer.unref();
            res.once("close", closed);
            res.json = (value: unknown) => {
              clearTimeout(timer);
              res.off("close", closed);
              resolve(value);
              return res;
            };
            try { next(); } catch (error) { clearTimeout(timer); res.off("close", closed); reject(error); }
          });
          if (res.statusCode === 401) throw new HistoryReadError("auth_unavailable");
          if (res.statusCode >= 500) throw new HistoryReadError(historyRefusalReason(res.locals.historyReadError));
          await tx.execute(sql`SELECT 1`);
          return payload;
        }, ms => { replayGapMs = ms; });
        observe("replica", "eligible");
        res.setHeader("Cache-Control", "private, no-store");
        respond(body);
      } catch (error) {
        const reason = historyRefusalReason(error);
        observe("503", reason);
        if (res.destroyed || res.headersSent) return;
        res.setHeader("Retry-After", reason === "replica_conflict" ? "1" : "5");
        res.status(503);
        respond({ code: "primary_unavailable", reason, error: "Channel history temporarily unavailable" });
      } finally {
        rejectOutput = () => {};
        historyPrimaryBorrows.observe(audit.primaryBorrows);
        safeAddTraceEvent("db.history_replica.request", () => ({ primary_borrows: audit.primaryBorrows }));
      }
    });
  };
}
