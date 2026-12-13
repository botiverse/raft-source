import type { NextFunction, Request, Response } from "express";
import { TASK_V2_USE_CREATE_ERROR_CODE } from "@botiverse/raft-shared";
import { oneLineValue } from "../lib/refusal";
import { requestTraceErrorCode, requestTraceReasonClassForStatus, setRequestTraceErrorCode } from "../middleware/requestObservability";

// Every 4xx an agent gets from /internal/agent-api is classified on the
// server.http.request span (error_code + reason_class), so "why do agents hit
// walls" can be counted (o11y trace gap T1). Codes and classes only: the
// body's free text (which can carry handles, channel names, ids) never goes on
// the span.

/** A body field that is a stable code: short, no spaces or punctuation beyond _ . : - */
const CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

/** Fallback when a 4xx body carries no code; counted so routes still missing one can be found. */
export const AGENT_API_UNCLASSIFIED_ERROR_CODE = "unclassified";

/** The stable code a 4xx body carries (`code`, `errorCode`, `error.code` or a bare `status`), lower-cased. */
export function agentApiErrorCodeFromBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const nested = b.error && typeof b.error === "object" ? (b.error as Record<string, unknown>).code : undefined;
  for (const candidate of [b.code, b.errorCode, nested, b.status]) {
    if (typeof candidate === "string" && CODE_PATTERN.test(candidate)) return candidate.toLowerCase();
  }
  return null;
}

/** Wraps res.json: on a 4xx, record the route's code (or the body's, or `unclassified`) and its class. */
export function agentApiErrorTrace(_req: Request, res: Response, next: NextFunction): void {
  const json = res.json.bind(res);
  res.json = ((body?: unknown) => {
    const reasonClass = requestTraceReasonClassForStatus(res.statusCode);
    if (reasonClass) {
      const code = requestTraceErrorCode(res) ?? agentApiErrorCodeFromBody(body) ?? AGENT_API_UNCLASSIFIED_ERROR_CODE;
      setRequestTraceErrorCode(res, code, reasonClass);
    }
    return json(body);
  }) as Response["json"];
  next();
}

/**
 * The sentence of a failed agent API answer, on one line (#wg-ax:#81; also
 * mounted on the legacy machine routes `/internal/agent/:id/*`, app.ts): the
 * CLI prints `error` (or `message`, where a route answers `{ code, message }`)
 * after `Error:` as it comes, so a line break inside a stored name or an App's
 * text in it would start a line of the agent's own. refuse() already sends
 * one line; this covers the answers that are written without it (a service
 * error's own status, a 5xx). Only a body whose sentence holds a break is
 * copied; every other answer goes out as it was. `suggestedNextAction` is not
 * touched: it may hold a command of Raft's on a later line, so each builder
 * folds the values it embeds (oneLineValue). For the same reason an answer
 * whose code is in OWN_LINES_SENTENCE_CODES goes out as written.
 */
export function agentApiErrorOneLine(_req: Request, res: Response, next: NextFunction): void {
  const json = res.json.bind(res);
  res.json = ((body?: unknown) => json(res.statusCode >= 400 ? errorBodyOneLine(body) : body)) as Response["json"];
  next();
}

/**
 * Codes whose sentence is Raft's own text on several lines, with a command on
 * a line of its own, written without refuse(). Folding it would put the
 * command in the middle of the sentence. A code is listed only when its one
 * builder folds every value it embeds, and has rows in
 * services/columnZeroRefusalGuard.test.ts that print it through this wrapper.
 * `task_v2_use_create`: services/taskV2UseCreate.ts (shared
 * formatTaskV2ConvertRefusal, formatTaskV2ClaimByMessageRefusal). The
 * exemption now applies only to a caller that does not declare
 * `column-zero@1`: a CLI from before that token prints only `error` for this
 * code, so the whole text still travels there for it. A caller that declares
 * the token is answered through refuse() in two parts (a one-line sentence,
 * the commands in `suggestedNextAction`; services/taskV2UseCreate.ts), and
 * its `error` has no break for this list to keep. The list is deleted when
 * the task routes get a minimum CLI version, and no second code is added to
 * it: a new several-line refusal is written in two parts from the start.
 */
export const OWN_LINES_SENTENCE_CODES: ReadonlySet<string> = new Set([TASK_V2_USE_CREATE_ERROR_CODE]);

/** `body` with its `error` and `message` sentences on one line; the same object when neither holds a break. */
export function errorBodyOneLine(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const code = (body as { code?: unknown }).code;
  if (typeof code === "string" && OWN_LINES_SENTENCE_CODES.has(code)) return body;
  const sentences = body as { error?: unknown; message?: unknown };
  const folded: { error?: string; message?: string } = {};
  for (const key of ["error", "message"] as const) {
    const value = sentences[key];
    if (typeof value !== "string") continue;
    const oneLine = oneLineValue(value);
    if (oneLine !== value) folded[key] = oneLine;
  }
  return Object.keys(folded).length > 0 ? { ...body, ...folded } : body;
}

/** The span code for a task status change the task service refused (its message is free text). */
export function taskStatusRejectionCode(message: string): string {
  if (message === "task not found") return "task_not_found";
  if (message.startsWith("resource receipt")) return "task_resource_receipt_required";
  if (message.startsWith("already ")) return "task_status_unchanged";
  if (message.startsWith("cannot transition")) return "task_status_transition_invalid";
  if (message.startsWith("task must be claimed")) return "task_not_claimed";
  if (message.includes("concurrently")) return "task_state_conflict";
  return "task_status_rejected";
}
