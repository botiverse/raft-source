import { Router, type Response, type Router as RouterType } from "express";
import {
  admitReadMutation,
  getReadMutationFrontier,
  isReadMutationFenceRefusal,
  ReadMutationBusyError,
  ReadMutationError,
  type ReadMutationPayload,
} from "../services/readMutationSequencer";
import { READ_SEQ_HEADER } from "@botiverse/raft-shared";
import { readSeqOfScopes } from "../services/channelService";
import { sendJsonServerError } from "./errorResponse";
import { refuse } from "../lib/refusal";
import { refuseReadMutationBusy } from "./readMutationInFlightCap";

export const readMutationRouter: RouterType = Router();

/** The read kinds whose ack carries the person's readSeq (Done and row_unread do not lower a badge by a read). */
const READ_SEQ_KINDS: ReadonlySet<string> = new Set(["row_read", "channel_read_all", "conversation_read_all", "global_read_all"]);

type ReadMutationRouteService = {
  admit: typeof admitReadMutation;
  frontier: typeof getReadMutationFrontier;
};

const defaultReadMutationRouteService: ReadMutationRouteService = {
  admit: admitReadMutation,
  frontier: getReadMutationFrontier,
};

function resolveService(req: { app: { get(name: string): unknown } }): ReadMutationRouteService {
  return (req.app.get("readMutationRouteService") as ReadMutationRouteService | undefined)
    ?? defaultReadMutationRouteService;
}

function parsePayload(body: unknown): { mutationId: string; mutation: ReadMutationPayload } {
  if (!body || typeof body !== "object") {
    throw new ReadMutationError("INVALID_MUTATION_PAYLOAD", "request body is required");
  }
  const record = body as Record<string, unknown>;
  if (typeof record.mutationId !== "string") {
    throw new ReadMutationError("INVALID_MUTATION_ID", "mutationId must be UUIDv4");
  }
  switch (record.kind) {
    case "row_read":
    case "row_unread":
      return {
        mutationId: record.mutationId,
        mutation: {
          kind: record.kind,
          scopeId: record.scopeId as string,
          throughSeq: record.throughSeq as number,
        },
      };
    case "channel_read_all":
      return {
        mutationId: record.mutationId,
        mutation: { kind: record.kind, scopeId: record.scopeId as string },
      };
    case "global_read_all":
      return { mutationId: record.mutationId, mutation: { kind: record.kind } };
    default:
      throw new ReadMutationError("INVALID_MUTATION_PAYLOAD", "unsupported read mutation kind");
  }
}

function sendReadMutationError(res: Response, error: unknown): boolean {
  if (isReadMutationFenceRefusal(error)) {
    // Task #93 line B: the admission fence refused after the request-level checks (membership removed or changed).
    refuse(res, 403, { code: "READ_MUTATION_FENCE_REFUSED", error: error.message });
    return true;
  }
  if (error instanceof ReadMutationBusyError) {
    refuseReadMutationBusy(res);
    return true;
  }
  if (!(error instanceof ReadMutationError)) return false;
  if (error.code === "MUTATION_ID_PAYLOAD_MISMATCH") {
    refuse(res, 409, { code: error.code, error: error.message });
    return true;
  }
  const status = error.code === "SCOPE_NOT_FOUND" ? 404 : 400;
  res.status(status).json({ error: error.message, code: error.code });
  return true;
}

readMutationRouter.post("/", async (req, res) => {
  try {
    const parsed = parsePayload(req.body);
    const receipt = await resolveService(req).admit({
      serverId: req.serverId!,
      principalId: req.userId!,
      mutationId: parsed.mutationId,
      mutation: parsed.mutation,
    });
    // A read's readSeq (badge contract §4) once its ack is known; Done and Mark as Unread set none.
    if (READ_SEQ_KINDS.has(parsed.mutation.kind)) {
      const scopes = (receipt.ack as { scopes?: unknown } | null)?.scopes;
      const readSeq = Array.isArray(scopes) ? readSeqOfScopes(scopes as Array<{ lastAppliedAuthoritySeq?: number }>) : undefined;
      if (readSeq !== undefined) res.setHeader(READ_SEQ_HEADER, String(readSeq));
    }
    res.status(receipt.outcome === "ADMITTED" ? 201 : 200).json(receipt);
  } catch (error) {
    if (sendReadMutationError(res, error)) return;
    sendJsonServerError(req, res, { error: "Failed to admit read mutation", code: "READ_MUTATION_ADMISSION_FAILED", logPrefix: "Failed to admit read mutation:", err: error });
  }
});

readMutationRouter.get("/frontier", async (req, res) => {
  try {
    const parseInteger = (value: unknown, field: string): number | undefined => {
      if (value == null || value === "") return undefined;
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new ReadMutationError("INVALID_MUTATION_PAYLOAD", `${field} must be a non-negative integer`);
      }
      return parsed;
    };
    const scopeValues = req.query.scopeIds == null
      ? []
      : Array.isArray(req.query.scopeIds)
        ? req.query.scopeIds
        : String(req.query.scopeIds).split(",");
    const frontier = await resolveService(req).frontier({
      serverId: req.serverId!,
      principalId: req.userId!,
      mutationId: typeof req.query.mutationId === "string" ? req.query.mutationId : undefined,
      limit: parseInteger(req.query.limit, "limit"),
      afterAuthoritySeq: parseInteger(req.query.afterAuthoritySeq, "afterAuthoritySeq"),
      snapshotUpperAuthoritySeq: parseInteger(req.query.snapshotUpperAuthoritySeq, "snapshotUpperAuthoritySeq"),
      scopeIds: scopeValues.map(String).filter(Boolean),
    });
    res.json(frontier);
  } catch (error) {
    if (sendReadMutationError(res, error)) return;
    console.error("Failed to load read mutation frontier:", error);
    // A frontier failure is an explicit error, never an empty/no-effect state.
    res.status(503).json({
      error: "Read mutation frontier is temporarily unavailable",
      code: "READ_MUTATION_FRONTIER_UNAVAILABLE",
    });
  }
});
