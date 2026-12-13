/**
 * The runner a confirmed card's route goes through: the stored request runs
 * through the Express app as the person who confirmed it (dispatchOwnerRoute),
 * or a test's stand-in. Request cards (RFC 085, preparedRequestCards.ts and
 * its commit and plan) run their routes here.
 */
import { randomUUID } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { runInOwnerDispatch } from "./ownerDispatchContext";
import { delegableRouteBackstopRule } from "./delegableRouteBackstop";
import { OWNER_DISPATCH_MARK, type OwnerDispatchMark } from "./ownerDispatchMark";

/** The methods a confirmed card's route is dispatched with: the writes a card may run. */
export type OwnerRouteMethod = "POST" | "PUT" | "PATCH" | "DELETE";

export type OwnerRouteRequest = { method: OwnerRouteMethod; path: string; body: Record<string, unknown> };

/**
 * The owner's own Confirm request, which the confirmed route runs as
 * (routes/actions.ts builds it from the live request). Only these headers are
 * carried over, never stored: the credential lives only as long as that
 * request. Nothing that changes trust or the client address (X-Forwarded-*,
 * CloudFront headers) is copied; the owner's address, as the rate limits read
 * it, is carried as `clientIp` and becomes the synthetic socket's address.
 */
export interface OwnerConfirmRequest {
  /** The Express app (`req.app`): the stored route goes through it like any request. */
  app: (req: IncomingMessage, res: ServerResponse) => void;
  headers: {
    authorization?: string;
    cookie?: string;
    origin?: string;
  };
  /** clientIpForRateLimit of the Confirm request. */
  clientIp: string;
}

export interface OwnerRouteAnswer {
  status: number;
  body: Record<string, unknown>;
  /** The dispatched request's id (the mark's, and its X-Request-Id); absent from a stand-in runner. */
  requestId?: string;
  /**
   * The route's step-up gate refused it for a second step (routes/secondFactor.ts set it on the dispatch mark).
   * Read this, never the body's `code`: a route that relays another answer, or refuses after it wrote, could carry
   * that code without the gate having refused (Tenny 296b02bc).
   */
  stepUpRequired?: boolean;
}

export type OwnerRouteDispatcher = (input: {
  ownerRequest: OwnerConfirmRequest;
  serverId: string;
  request: OwnerRouteRequest;
  cardMessageId: string;
  /** Sent as the request's Idempotency-Key, for a route that takes one (a request:prepare card: its id and attempt). */
  idempotencyKey?: string;
  /**
   * The dispatched request's own id (a fresh one when absent): on its mark,
   * as its X-Request-Id, and as the request id of every audit row the route
   * writes while it runs (ownerDispatchContext.ts), so the caller's own audit
   * event can name it.
   */
  requestId?: string;
}) => Promise<OwnerRouteAnswer>;

/**
 * 30 s: the routes in the confirm tier answer once they have validated and
 * committed (migrate provisions a transfer lease and records the migration;
 * the transfer itself runs afterwards on the computers), including when the
 * request is handed to the instance holding the computer. A route that takes
 * longer may still finish: the agent is told so.
 */
export const OWNER_DISPATCH_TIMEOUT_MS = 30_000;
export const OWNER_DISPATCH_TIMEOUT_CODE = "assistant_owner_action_timeout";
/** A dispatch the delegable backstop refuses: the code and sentence of preparedRequestCards' requestNotAvailable. */
export const OWNER_DISPATCH_REFUSED_CODE = "request_not_available";
const OWNER_DISPATCH_REFUSED_ERROR = "This request can't be confirmed from a card here any more. Nothing ran.";
/** What the agent can be told about a route's answer; more is cut and marked. */
export const OWNER_DISPATCH_MAX_RESPONSE_BYTES = 256 * 1024;

let dispatchTimeoutMs = OWNER_DISPATCH_TIMEOUT_MS;
let dispatchMaxBytes = OWNER_DISPATCH_MAX_RESPONSE_BYTES;
/** Tests only. */
export function setOwnerDispatchBoundsForTest(bounds: { timeoutMs?: number; maxBytes?: number } | null): void {
  dispatchTimeoutMs = bounds?.timeoutMs ?? OWNER_DISPATCH_TIMEOUT_MS;
  dispatchMaxBytes = bounds?.maxBytes ?? OWNER_DISPATCH_MAX_RESPONSE_BYTES;
}

/**
 * Runs the one stored request through the Express app as one more request, in
 * this process, marked (OWNER_DISPATCH_MARK). It carries only the Confirm
 * request's Authorization, Cookie and Origin (X-Server-Id is the card's own
 * server, never the request's): the owner's live
 * web session, which requireAuth verifies as for any request, so their session
 * scope (2FA recency, full-session checks) is what the route sees. Its socket
 * address is the owner's (clientIp), with no forwarding headers, so `req.ip`
 * and clientIpForRateLimit read the owner's address. Every middleware and the
 * route's unchanged handler run; a handler that hands the request to the
 * instance holding a computer forwards it with these headers. Bounded: an
 * answer after OWNER_DISPATCH_TIMEOUT_MS is a 504 ("may still finish"), and at
 * most OWNER_DISPATCH_MAX_RESPONSE_BYTES of the body are kept.
 */
export const dispatchOwnerRoute: OwnerRouteDispatcher = ({ ownerRequest, serverId, request, cardMessageId, idempotencyKey, requestId: givenRequestId }) => new Promise((resolve, reject) => {
  const requestId = givenRequestId ?? randomUUID();
  // The delegable backstop, here too (Tenny): a route of a class that never runs from a card
  // (credentials, sign-in and OAuth, MCP and connections, payment, ...) is refused before any request
  // is made, whoever called the dispatcher, not only behind the card prepare/commit checks. Answered
  // as a request card's backstop refusal (requestNotAvailable): a 4xx, so every caller records
  // "refused, nothing ran".
  const blocked = delegableRouteBackstopRule(`${request.method} ${request.path.split("?")[0]}`);
  if (blocked) {
    console.error("[owner-dispatch] the delegable backstop refused a dispatch", request.method, request.path, blocked.name);
    resolve({ status: 409, body: { error: OWNER_DISPATCH_REFUSED_ERROR, code: OWNER_DISPATCH_REFUSED_CODE }, requestId });
    return;
  }
  const payload = Buffer.from(JSON.stringify(request.body));
  const socket = new Socket();
  // Not connected: the owner's own address, so the rate limits count this against them.
  Object.defineProperty(socket, "remoteAddress", { value: ownerRequest.clientIp });
  const req = new IncomingMessage(socket);
  req.method = request.method;
  req.url = request.path;
  const headers: Record<string, string> = {
    host: "raft.internal",
    "content-type": "application/json",
    "content-length": String(payload.length),
    // Always the card's own server, never the Confirm request's header (Tenny 1ee69bd8).
    "x-server-id": serverId,
  };
  if (ownerRequest.headers.authorization) headers.authorization = ownerRequest.headers.authorization;
  if (ownerRequest.headers.cookie) headers.cookie = ownerRequest.headers.cookie;
  if (ownerRequest.headers.origin) headers.origin = ownerRequest.headers.origin;
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  // Ours, never the Confirm request's: what the route's own audit rows record.
  headers["x-request-id"] = requestId;
  req.headers = headers;
  req.rawHeaders = Object.entries(headers).flat();
  const mark: OwnerDispatchMark = { cardMessageId, requestId };
  (req as unknown as { [OWNER_DISPATCH_MARK]: OwnerDispatchMark })[OWNER_DISPATCH_MARK] = mark;
  req.push(payload);
  req.push(null);
  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  let kept = 0;
  let truncated = false;
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    resolve({
      status: 504,
      body: {
        error: `The route didn't answer within ${Math.round(dispatchTimeoutMs / 1000)} seconds; it may still finish, so check before trying again`,
        code: OWNER_DISPATCH_TIMEOUT_CODE,
      },
      requestId,
    });
  }, dispatchTimeoutMs);
  timer.unref?.();
  const keep = (buffer: Buffer) => {
    if (kept >= dispatchMaxBytes) { truncated = true; return; }
    const room = dispatchMaxBytes - kept;
    if (buffer.length > room) { truncated = true; chunks.push(buffer.subarray(0, room)); kept = dispatchMaxBytes; return; }
    chunks.push(buffer);
    kept += buffer.length;
  };
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    const text = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    if (truncated) {
      body = { error: `The route answered HTTP ${res.statusCode} with more than ${dispatchMaxBytes} bytes; the answer was cut`, truncated: true };
    } else {
      try {
        const parsed: unknown = text ? JSON.parse(text) : {};
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch { body = { error: text.slice(0, 500) }; }
    }
    resolve({ status: res.statusCode, body, requestId, ...(mark.stepUpRequired === true ? { stepUpRequired: true } : {}) });
  };
  const toBuffer = (chunk: unknown, encoding?: unknown) => typeof chunk === "string"
    ? Buffer.from(chunk, typeof encoding === "string" ? encoding as BufferEncoding : "utf8")
    : Buffer.from(chunk as Uint8Array);
  res.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
    if (chunk !== undefined && chunk !== null) keep(toBuffer(chunk, encoding));
    const done = typeof encoding === "function" ? encoding : cb;
    if (typeof done === "function") (done as () => void)();
    return true;
  }) as ServerResponse["write"];
  res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
    if (chunk !== undefined && chunk !== null && typeof chunk !== "function") keep(toBuffer(chunk, encoding));
    const done = [chunk, encoding, cb].find((value) => typeof value === "function");
    finish();
    if (typeof done === "function") (done as () => void)();
    res.emit("finish");
    return res;
  }) as ServerResponse["end"];
  try {
    // Everything the route runs (its audit writers included) knows the dispatch's request id.
    runInOwnerDispatch(requestId, () => ownerRequest.app(req, res));
  } catch (err) {
    if (!settled) { settled = true; clearTimeout(timer); reject(err); }
  }
});

let dispatcher: OwnerRouteDispatcher = dispatchOwnerRoute;
/** Tests only: what a confirmed card runs instead of the real route (an owner-action card's or a request:prepare card's). */
export function setOwnerRouteDispatcherForTest(next: OwnerRouteDispatcher | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("the owner route dispatcher hook is test-only");
  dispatcher = next ?? dispatchOwnerRoute;
}

/**
 * The one runner a confirmed card's route goes through: dispatchOwnerRoute,
 * or a test's stand-in. A request:prepare card (preparedRequestCards.ts) runs
 * its route through it as well; there is no second runner.
 */
export function ownerRouteDispatcher(): OwnerRouteDispatcher {
  return dispatcher;
}
