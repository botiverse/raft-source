/**
 * Raft-internal voice dictation HTTP & WebSocket edge adapters (#wg-live:#67):
 * - `GET /api/voice/live/health`: unauthenticated codec/readiness probe required by
 *   shipped Android (`1.36.0`) and iOS clients to detect `codecs: ["pcm16", "opus"]`.
 * - `GET /api/voice/live/v1/stream`: raw WebSocket upgrade mounted BEFORE Socket.IO
 *   (and automatically shared with the Global Accelerator listener via `gaIngressListener.ts`),
 *   running `core.prepareStream()` before 101 so invalid/replayed/busy requests reject with
 *   clean HTTP status codes and never hold an upgraded socket.
 */
import http from "node:http";
import type { Duplex } from "node:stream";
import {
  Router,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { ClientSocket, LiveCore, LiveHealth, StreamInit } from "@holtjs/live/server/core";
import { requestIngress, upgradeIngressRequest } from "../lib/requestIngress";
import { voiceLiveEventsTotal } from "../metrics";
import { isDraining } from "../services/drainState";
import { normalizeViewerCountry } from "../services/voiceDictationAccelRouting";
import { recordDictationSessionOwner } from "../services/voiceFeedbackService";
import { VOICE_LIVE_STREAM_PATH } from "../services/voiceLive/config";
import { getRaftVoiceLiveCore } from "../services/voiceLive/core";
import { newVoiceLiveTraceId } from "../services/voiceLive/summary";

export const VOICE_LIVE_WS_MAX_PAYLOAD_BYTES = 256 * 1024;
export const VOICE_LIVE_PRE_UPGRADE_TIMEOUT_MS = 10_000;
/**
 * Maximum concurrent `POST /api/voice/live/v1/dictate` requests allowed to buffer
 * or transcribe in a single server process (16 × 6 MiB PCM16 <= 96 MiB worst-case heap).
 */
export const VOICE_LIVE_DICTATE_MAX_IN_FLIGHT = 16;
/** Maximum concurrent in-flight HTTP dictate uploads per permit (`jti`). */
export const VOICE_LIVE_DICTATE_MAX_IN_FLIGHT_PER_PERMIT = 1;
/** Maximum concurrent in-flight HTTP dictate uploads per user (`sub`). */
export const VOICE_LIVE_DICTATE_MAX_IN_FLIGHT_PER_SUB = 2;
/** Maximum wall-clock duration allowed to stream an authenticated HTTP dictate audio body. */
export const VOICE_LIVE_DICTATE_BODY_READ_TIMEOUT_MS = 30_000;
const TRACE_ID_RE = /^[0-9a-f]{16,32}$/i;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i;

const UNCONFIGURED_HEALTH: LiveHealth = {
  ok: false,
  codecs: ["pcm16", "opus"],
  streams: [],
  dictation: [2],
};

function firstHeader(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === "string") return value[0];
  return null;
}

/**
 * Extract a lowercased trace ID from either a W3C `traceparent` value
 * (`00-<32hex>-<16hex>-<2hex>`, used by Web/Desktop/Mobile `?tp=` and `traceparent`)
 * or a raw 16–32 hex trace ID (`x-trace-id`). Rejects all-zero IDs.
 */
export function sanitizeTraceId(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  const tp = TRACEPARENT_RE.exec(trimmed);
  if (tp) {
    const traceId = tp[1];
    const spanId = tp[2];
    if (!traceId || !spanId || /^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
    return traceId.toLowerCase();
  }
  if (!TRACE_ID_RE.test(trimmed) || /^0+$/.test(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

function firstValidTraceId(...candidates: Array<string | null | undefined>): string | undefined {
  for (const candidate of candidates) {
    const parsed = sanitizeTraceId(candidate);
    if (parsed) return parsed;
  }
  return undefined;
}

function writeHttpUpgradeResponse(
  socket: Duplex,
  status: number,
  headers: Record<string, string>,
  body: string,
): void {
  if (socket.destroyed || !socket.writable) return;
  const reason = http.STATUS_CODES[status] || "Error";
  const bodyBuf = Buffer.from(body, "utf8");
  const lines = [`HTTP/1.1 ${status} ${reason}`];
  for (const [k, v] of Object.entries(headers)) {
    const cleanKey = k.replace(/[\r\n:]+/g, "");
    const cleanVal = v.replace(/[\r\n]+/g, "");
    if (cleanKey) lines.push(`${cleanKey}: ${cleanVal}`);
  }
  lines.push(`Content-Length: ${bodyBuf.byteLength}`);
  lines.push("Connection: close");
  try {
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    socket.end(bodyBuf);
  } catch {
    socket.destroy();
  }
}

function writeHttpUpgradeJsonError(socket: Duplex, status: number, code: string, message: string): void {
  writeHttpUpgradeResponse(
    socket,
    status,
    {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
    JSON.stringify({ error: { code, message } }),
  );
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  // Pass Buffer directly (it is a Uint8Array with its own byteOffset/byteLength):
  // NEVER pass buf.buffer, which may be a shared 8 KiB Node Buffer slab.
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return Buffer.from(String(data), "utf8");
}

export interface WrapNodeWebSocketOptions {
  /** Optional synchronous observer invoked on outbound server text frames before `ws.send()`. */
  onServerTextFrame?: (data: string) => void;
}

/** Adapt a Node `ws` WebSocket to `@holtjs/live/server/core`'s `ClientSocket` contract. */
export function wrapNodeWebSocket(
  ws: WebSocket,
  options: WrapNodeWebSocketOptions = {},
): ClientSocket {
  const { onServerTextFrame } = options;
  ws.on("error", () => {
    // Handled via close/send paths; never emit uncaught socket error events.
  });

  return {
    send(data: string | Uint8Array): void {
      if (ws.readyState !== WebSocket.OPEN) {
        throw new Error("client socket is not open");
      }
      if (onServerTextFrame && typeof data === "string") {
        try {
          onServerTextFrame(data);
        } catch {
          // Observer hooks must never fail or delay outbound live stream frames.
        }
      }
      ws.send(data, (err) => {
        if (err) {
          try {
            ws.terminate();
          } catch {
            // Already closed.
          }
        }
      });
    },
    close(code?: number, reason?: string): void {
      if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) return;
      try {
        ws.close(code, reason);
      } catch {
        try {
          ws.terminate();
        } catch {
          // Already closed.
        }
      }
    },
    onMessage(cb: (data: string | Uint8Array) => void): void {
      ws.on("message", (raw: RawData, isBinary: boolean) => {
        if (isBinary) {
          cb(rawDataToUint8Array(raw));
        } else {
          cb(rawDataToString(raw));
        }
      });
    },
    onClose(cb: (code: number, reason: string) => void): void {
      ws.on("close", (code: number, reason: Buffer) => {
        cb(code, Buffer.isBuffer(reason) ? reason.toString("utf8") : String(reason ?? ""));
      });
    },
  };
}

export interface CreateVoiceLiveHealthRouterOptions {
  getCore?: () => LiveCore | null;
}

/**
 * Unauthenticated health & capability probe router mounted at `/api/voice/live`.
 * Serves `GET /api/voice/live/health` with `{ ok, codecs, streams, dictation }`.
 */
export function createVoiceLiveHealthRouter(options: CreateVoiceLiveHealthRouterOptions = {}): Router {
  const getCore = options.getCore ?? getRaftVoiceLiveCore;
  const router = Router();

  router.get("/health", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const core = getCore();
    if (!core) {
      res.status(503).json(UNCONFIGURED_HEALTH);
      return;
    }
    const health = core.health();
    const draining = isDraining() || core.stats().draining;
    if (draining) {
      res.status(503).json({ ...health, ok: false });
      return;
    }
    res.status(health.ok ? 200 : 503).json(health);
  });

  // Terminate unmatched methods/subpaths under `/api/voice/live` here so they
  // never fall through to the session-authenticated `/api/voice` mount.
  router.use((_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    // refusal-ok: @holtjs/live wire error envelope ({ error: { code, message } })
    res.status(404).json({
      error: {
        code: "E_NOT_FOUND",
        message: "Voice live route not found.",
      },
    });
  });

  return router;
}

type BoundedBodyReadResult =
  | { kind: "ok"; body: Buffer }
  | { kind: "too_large" }
  | { kind: "timeout" }
  | { kind: "aborted" };

function parseDeclaredContentLength(req: Request): number | null {
  const raw = firstHeader(req.headers["content-length"])?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : Number.POSITIVE_INFINITY;
}

/**
 * Stream raw request body up to exact `maxBytes` (supplied by `core.precheckDictate`),
 * aborting immediately on overflow, client disconnect, or slowloris timeout without
 * ever buffering beyond `maxBytes`.
 */
function readRequestBodyBounded(
  req: Request,
  maxBytes: number,
  timeoutMs: number,
): Promise<BoundedBodyReadResult> {
  const declared = parseDeclaredContentLength(req);
  if (declared !== null && declared > maxBytes) {
    return Promise.resolve({ kind: "too_large" });
  }
  if (req.readableEnded) {
    const existing = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (existing.byteLength > maxBytes) return Promise.resolve({ kind: "too_large" });
    return Promise.resolve({ kind: "ok", body: existing });
  }

  return new Promise<BoundedBodyReadResult>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onAbort);
      req.off("error", onAbort);
      req.off("close", onClose);
    };

    const finish = (result: BoundedBodyReadResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        req.pause();
        finish({ kind: "too_large" });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      finish({ kind: "ok", body: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total) });
    };

    const onAbort = (): void => {
      finish({ kind: "aborted" });
    };

    const onClose = (): void => {
      if (!req.readableEnded) finish({ kind: "aborted" });
    };

    timer = setTimeout(() => {
      req.pause();
      finish({ kind: "timeout" });
    }, timeoutMs);

    req.on("data", onData);
    req.once("end", onEnd);
    req.once("aborted", onAbort);
    req.once("error", onAbort);
    req.once("close", onClose);
  });
}

function sendCoreResponse(
  res: Response,
  response: { status: number; headers: Record<string, string>; body: string },
  options: { closeConnection?: boolean } = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  for (const [k, v] of Object.entries(response.headers)) {
    res.setHeader(k, v);
  }
  if (options.closeConnection) {
    res.setHeader("Connection", "close");
  }
  res.status(response.status).send(response.body);
}

export interface CreateVoiceLiveDictateHandlerOptions {
  getCore?: () => LiveCore | null;
  /** Maximum concurrent requests allowed to buffer/transcribe in-process (default 16). */
  maxInFlight?: number;
  /** Maximum concurrent in-flight uploads allowed for a single permit jti (default 1). */
  maxInFlightPerPermit?: number;
  /** Maximum concurrent in-flight uploads allowed for a single user `sub` (default 2). */
  maxInFlightPerSub?: number;
  /** Maximum wall-clock time allowed to stream the audio body after precheck passes (default 30 s). */
  bodyReadTimeoutMs?: number;
}

/**
 * Permit-authenticated HTTP dictation fallback (`POST /api/voice/live/v1/dictate`, #wg-live:#67).
 * Mounted BEFORE `express.json()` and AFTER `cors(webCorsOptions())`:
 * 1. Verifies config/drain and runs `core.precheckDictate()` (Ed25519 permit signature, mode,
 *    origin, expiry, upstream readiness, Content-Type) BEFORE reading a single body byte.
 * 2. Enforces in-process concurrency caps — global (`maxInFlight`, default 16), per-permit
 *    (`maxInFlightPerPermit`, default 1), and per-user (`maxInFlightPerSub`, default 2) —
 *    synchronously BEFORE reading the body so neither valid bursts nor a single caller holding
 *    one or more unspent permits can starve other uploads (`503 E_BUSY` on overflow).
 * 3. Streams at most `pre.maxBytes` (2.5 MiB Opus / 6 MiB PCM16) with a read timeout, rejecting
 *    oversized bodies immediately with `413 E_TOO_LARGE`, then calls `core.dictate()`.
 */
export function createVoiceLiveDictateHandler(options: CreateVoiceLiveDictateHandlerOptions = {}): RequestHandler {
  const getCore = options.getCore ?? getRaftVoiceLiveCore;
  const maxInFlight = Math.max(1, Math.floor(options.maxInFlight ?? VOICE_LIVE_DICTATE_MAX_IN_FLIGHT));
  const maxInFlightPerPermit = Math.max(
    1,
    Math.floor(options.maxInFlightPerPermit ?? VOICE_LIVE_DICTATE_MAX_IN_FLIGHT_PER_PERMIT),
  );
  const maxInFlightPerSub = Math.max(
    1,
    Math.floor(options.maxInFlightPerSub ?? VOICE_LIVE_DICTATE_MAX_IN_FLIGHT_PER_SUB),
  );
  const bodyReadTimeoutMs = Math.max(50, Math.floor(options.bodyReadTimeoutMs ?? VOICE_LIVE_DICTATE_BODY_READ_TIMEOUT_MS));
  let inFlight = 0;
  const inFlightByPermit = new Map<string, number>();
  const inFlightBySub = new Map<string, number>();

  return (req: Request, res: Response, next) => {
    const core = getCore();
    if (!core) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Connection", "close");
      res.status(503).json({
        error: {
          code: "E_NOT_CONFIGURED",
          message: "no speech-to-text upstream configured",
        },
      });
      return;
    }
    if (isDraining()) {
      try {
        voiceLiveEventsTotal.labels("refused", "draining").inc();
      } catch {
        // Never disrupt drain refusal path.
      }
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Connection", "close");
      res.status(503).json({
        error: {
          code: "E_UNAVAILABLE",
          message: "server is restarting",
        },
      });
      return;
    }

    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      headers[k] = firstHeader(v) ?? undefined;
    }
    const ingressInfo = requestIngress(req);
    const traceId = firstValidTraceId(
      firstHeader(req.headers.traceparent),
      firstHeader(req.headers["x-trace-id"]),
    );
    const origin = firstHeader(req.headers.origin);
    const meta = {
      ingress: ingressInfo.ingress,
      ...(ingressInfo.country ? { country: ingressInfo.country } : {}),
      ...(traceId ? { traceId } : {}),
    };

    const run = async (): Promise<void> => {
      // 1. Header-only cryptographic precheck (zero body bytes buffered, zero slots held).
      const pre = await core.precheckDictate({ headers, origin, meta });
      if (!pre.ok) {
        sendCoreResponse(res, pre.response, { closeConnection: true });
        return;
      }

      // 2. Bounded in-process concurrency caps (global, per-permit, per-sub) before buffering any audio bytes.
      //    Checked and incremented synchronously with no await in between so concurrent requests cannot race.
      const permitInFlight = inFlightByPermit.get(pre.permitId) ?? 0;
      const subInFlight = inFlightBySub.get(pre.sub) ?? 0;
      if (
        inFlight >= maxInFlight
        || permitInFlight >= maxInFlightPerPermit
        || subInFlight >= maxInFlightPerSub
      ) {
        try {
          voiceLiveEventsTotal.labels("refused", "busy").inc();
        } catch {
          // Telemetry must not disrupt overload refusal path.
        }
        if (!res.writableEnded && !res.destroyed) {
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("Connection", "close");
          res.status(503).json({
            error: {
              code: "E_BUSY",
              message: "server busy handling dictation uploads; retry shortly",
            },
          });
        }
        return;
      }

      inFlight += 1;
      inFlightByPermit.set(pre.permitId, permitInFlight + 1);
      inFlightBySub.set(pre.sub, subInFlight + 1);
      try {
        // 3. Stream raw audio up to exact per-codec `pre.maxBytes`.
        const readResult = await readRequestBodyBounded(req, pre.maxBytes, bodyReadTimeoutMs);
        if (readResult.kind === "too_large") {
          try {
            voiceLiveEventsTotal.labels("refused", "too_large").inc();
          } catch {
            // Telemetry must not disrupt error responses.
          }
          if (!res.writableEnded && !res.destroyed) {
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Connection", "close");
            // refusal-ok: @holtjs/live wire error envelope ({ error: { code, message } })
            res.status(413).json({
              error: {
                code: "E_TOO_LARGE",
                message: `audio body exceeds ${pre.maxBytes} byte limit`,
              },
            });
          }
          return;
        }
        if (readResult.kind === "timeout") {
          try {
            voiceLiveEventsTotal.labels("refused", "timeout").inc();
          } catch {
            // Telemetry must not disrupt error responses.
          }
          if (!res.writableEnded && !res.destroyed) {
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Connection", "close");
            // refusal-ok: @holtjs/live wire error envelope ({ error: { code, message } })
            res.status(408).json({
              error: {
                code: "E_INVALID",
                message: "audio upload timed out",
              },
            });
          }
          return;
        }
        if (readResult.kind === "aborted") {
          return;
        }

        // 4. Re-check drain before spending permit & dialing Soniox.
        if (isDraining()) {
          try {
            voiceLiveEventsTotal.labels("refused", "draining").inc();
          } catch {
            // Never disrupt drain refusal path.
          }
          if (!res.writableEnded && !res.destroyed) {
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Connection", "close");
            res.status(503).json({
              error: {
                code: "E_UNAVAILABLE",
                message: "server is restarting",
              },
            });
          }
          return;
        }

        const result = await core.dictate({
          headers,
          body: readResult.body,
          origin,
          meta,
        });
        sendCoreResponse(res, result);
      } finally {
        inFlight = Math.max(0, inFlight - 1);
        const remainingPermit = (inFlightByPermit.get(pre.permitId) ?? 1) - 1;
        if (remainingPermit <= 0) inFlightByPermit.delete(pre.permitId);
        else inFlightByPermit.set(pre.permitId, remainingPermit);
        const remainingSub = (inFlightBySub.get(pre.sub) ?? 1) - 1;
        if (remainingSub <= 0) inFlightBySub.delete(pre.sub);
        else inFlightBySub.set(pre.sub, remainingSub);
      }
    };

    void run().catch(next);
  };
}

export interface SetupVoiceLiveStreamWebSocketOptions {
  getCore?: () => LiveCore | null;
  /** Maximum time to wait for `core.prepareStream()` before closing the upgrade with 503. */
  preUpgradeTimeoutMs?: number;
  /** Test seam: override session-owner persistence for reusable-permit utterances. */
  recordSessionOwner?: typeof recordDictationSessionOwner;
}

interface VerifiedReusablePermitOwner {
  userId: string;
  serverId: string;
  viewerCountry?: string;
}

/**
 * Extract authoritative `(userId, serverId, viewerCountry)` from a reusable `hv2` permit
 * ONLY after `core.prepareStream(init)` has cryptographically verified its Ed25519 signature,
 * expiry, purpose, mode, protocol version, and origin.
 * `@holtjs/live@0.4.5`'s `StreamTicket` is opaque (`{ readonly __ticket: true }`) and does not
 * expose verified claims on `StreamAdmission`, so we decode the exact non-query token that
 * `prepareStream()` just verified (re-checking header/subprotocol agreement defensively).
 * Returns `null` for single-use permits (which already record ownership at mint time) or any
 * malformed/non-reusable token.
 */
function extractVerifiedReusablePermitOwner(
  init: Pick<StreamInit, "authorization" | "permit">,
  negotiatedProtocol: string | null,
  ingressCountry: string | null | undefined,
): VerifiedReusablePermitOwner | null {
  // Reusable permits are refused in `?permit=` by `core.prepareStream()`, so never decode query permits.
  if (typeof init.permit === "string") return null;

  let headerPermit: string | null = null;
  if (typeof init.authorization === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(init.authorization.trim());
    if (!match) return null;
    headerPermit = match[1] ?? null;
  }

  let protoPermit: string | null = null;
  if (
    typeof negotiatedProtocol === "string"
    && negotiatedProtocol.startsWith("bearer.")
    && negotiatedProtocol.length > 7
  ) {
    protoPermit = negotiatedProtocol.slice(7);
  }

  if (headerPermit !== null && protoPermit !== null && headerPermit !== protoPermit) {
    return null;
  }
  const raw = headerPermit ?? protoPermit;
  if (!raw) return null;

  const parts = raw.split(".");
  if (parts.length !== 4 || parts[0] !== "hv2" || !parts[1] || !parts[2] || !parts[3]) {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    const decoded = JSON.parse(Buffer.from(parts[2], "base64url").toString("utf8")) as unknown;
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    parsed = decoded as Record<string, unknown>;
  } catch {
    return null;
  }

  if (
    parsed.v !== 2
    || parsed.pv !== 2
    || parsed.ru !== 1
    || parsed.purpose !== "dictation"
  ) {
    return null;
  }
  if (
    typeof parsed.sub !== "string"
    || parsed.sub.length === 0
    || parsed.sub.length > 64
    || typeof parsed.qsc !== "string"
    || parsed.qsc.length === 0
    || parsed.qsc.length > 64
  ) {
    return null;
  }

  const viewerCountry = normalizeViewerCountry(typeof parsed.cc === "string" ? parsed.cc : null)
    ?? normalizeViewerCountry(ingressCountry)
    ?? undefined;

  return {
    userId: parsed.sub,
    serverId: parsed.qsc,
    ...(viewerCountry ? { viewerCountry } : {}),
  };
}

function parseReadyFrameMeta(
  data: string,
  fallbackTraceId?: string,
): { sessionId: string; traceId: string } | null {
  if (!data.includes('"ready"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const frame = parsed as Record<string, unknown>;
  if (frame.deck !== "ready") return null;
  const sessionId = typeof frame.session_id === "string" ? frame.session_id.trim() : "";
  if (!sessionId || sessionId.length > 128) return null;
  const traceId = sanitizeTraceId(typeof frame.trace_id === "string" ? frame.trace_id : null)
    ?? fallbackTraceId
    ?? newVoiceLiveTraceId();
  return { sessionId, traceId };
}

function reportSessionOwnerWriteFailure(reason: unknown): void {
  try {
    voiceLiveEventsTotal.labels("store_error", "session_owner").inc();
  } catch {
    // Telemetry must never disrupt live streams.
  }
  const safeReason = reason instanceof Error
    ? reason.name
    : typeof reason === "string"
      ? reason
      : typeof reason;
  console.warn("[voice-live] failed to record reusable dictation session owner:", safeReason);
}

export interface VoiceLiveStreamWebSocketHandle {
  wss: WebSocketServer;
  handleUpgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer): void;
  close(): void;
}

/**
 * Create the `/api/voice/live/v1/stream` WebSocket upgrade handler without attaching
 * directly to an `http.Server` (mounted via `lib/httpUpgradeRouter.ts` in production).
 * Enforces its own per-path pre-upgrade admission timeout (`preUpgradeTimeoutMs`)
 * and cancels any late ticket if the socket closes or times out before 101.
 */
export function createVoiceLiveStreamUpgradeHandler(
  options: SetupVoiceLiveStreamWebSocketOptions = {},
): VoiceLiveStreamWebSocketHandle {
  const getCore = options.getCore ?? getRaftVoiceLiveCore;
  const recordSessionOwner = options.recordSessionOwner ?? recordDictationSessionOwner;
  const preUpgradeTimeoutMs = Math.max(10, Math.floor(options.preUpgradeTimeoutMs ?? VOICE_LIVE_PRE_UPGRADE_TIMEOUT_MS));
  const negotiatedProtocols = new WeakMap<http.IncomingMessage, string | null>();

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: VOICE_LIVE_WS_MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
    handleProtocols(_protocols, req) {
      const selected = negotiatedProtocols.get(req);
      negotiatedProtocols.delete(req);
      return selected ?? false;
    },
  });

  const onUpgrade = async (request: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    let url: URL;
    try {
      url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    } catch {
      return;
    }
    if (url.pathname !== VOICE_LIVE_STREAM_PATH) {
      return;
    }

    socket.on("error", () => {
      // Prevent EPIPE/ECONNRESET during pre-upgrade rejections from crashing the process.
    });

    const core = getCore();
    if (!core) {
      writeHttpUpgradeJsonError(socket, 503, "E_NOT_CONFIGURED", "speech to text isn't set up yet");
      return;
    }
    if (isDraining()) {
      try {
        voiceLiveEventsTotal.labels("refused", "draining").inc();
      } catch {
        // Never disrupt shutdown refusal path.
      }
      writeHttpUpgradeJsonError(socket, 503, "E_UNAVAILABLE", "server is restarting");
      return;
    }

    const ingressInfo = requestIngress(upgradeIngressRequest(request));
    const traceId = firstValidTraceId(
      url.searchParams.get("tp"),
      firstHeader(request.headers.traceparent),
      firstHeader(request.headers["x-trace-id"]),
    );
    const init: StreamInit = {
      permit: url.searchParams.get("permit"),
      authorization: firstHeader(request.headers.authorization),
      subprotocols: request.headers["sec-websocket-protocol"] ?? null,
      origin: firstHeader(request.headers.origin),
      meta: {
        ingress: ingressInfo.ingress,
        ...(ingressInfo.country ? { country: ingressInfo.country } : {}),
        ...(traceId ? { traceId } : {}),
      },
    };

    let timedOut = false;
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const onSocketClose = (): void => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };
    socket.once("close", onSocketClose);
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      if (settled) return;
      timedOut = true;
      settled = true;
      try {
        voiceLiveEventsTotal.labels("refused", "timeout").inc();
      } catch {
        // Telemetry must not disrupt timeout refusal path.
      }
      writeHttpUpgradeJsonError(socket, 503, "E_UNAVAILABLE", "upgrade admission timed out");
    }, preUpgradeTimeoutMs);

    let admission: Awaited<ReturnType<LiveCore["prepareStream"]>>;
    try {
      admission = await core.prepareStream(init);
    } catch {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      socket.off("close", onSocketClose);
      if (!timedOut && !settled) {
        settled = true;
        writeHttpUpgradeJsonError(socket, 503, "E_UNAVAILABLE", "try again");
      }
      return;
    }

    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    socket.off("close", onSocketClose);

    if (timedOut || settled) {
      // `prepareStream` resolved after the per-path timeout already rejected the socket:
      // release any reserved ticket/lease immediately so no slot leaks.
      if (admission.ok) core.cancelTicket(admission.ticket);
      return;
    }
    settled = true;

    if (!admission.ok) {
      writeHttpUpgradeResponse(socket, admission.status, admission.headers, admission.body);
      return;
    }

    if (socket.destroyed || !socket.writable) {
      core.cancelTicket(admission.ticket);
      return;
    }

    const reusableOwner = extractVerifiedReusablePermitOwner(
      init,
      admission.protocol,
      ingressInfo.country,
    );

    negotiatedProtocols.set(request, admission.protocol);
    let upgraded = false;
    try {
      wss.handleUpgrade(request, socket, head, (ws) => {
        upgraded = true;
        // Register per server-emitted `ready` frame without a one-shot latch: `@holtjs/live@0.4.5`
        // currently allows one `start` per stream (`4003 protocol_error`), and per-frame registration
        // has zero extra cost while staying forward-compatible with multi-utterance streams.
        const onServerTextFrame = reusableOwner
          ? (data: string): void => {
            const ready = parseReadyFrameMeta(data, traceId);
            if (!ready) return;
            let writePromise: Promise<boolean>;
            try {
              writePromise = Promise.resolve(recordSessionOwner({
                sessionId: ready.sessionId,
                userId: reusableOwner.userId,
                serverId: reusableOwner.serverId,
                traceId: ready.traceId,
                streamUrlSource: "internal",
                ...(reusableOwner.viewerCountry ? { viewerCountry: reusableOwner.viewerCountry } : {}),
              }));
            } catch (err) {
              reportSessionOwnerWriteFailure(err);
              return;
            }
            void writePromise.then(
              (recorded) => {
                if (!recorded) reportSessionOwnerWriteFailure("store_error");
              },
              (err: unknown) => {
                reportSessionOwnerWriteFailure(err);
              },
            );
          }
          : undefined;
        const clientSocket = wrapNodeWebSocket(ws, onServerTextFrame ? { onServerTextFrame } : undefined);
        void core.openStream(clientSocket, admission.ticket).catch((err: unknown) => {
          console.warn(
            "[voice-live] openStream failed:",
            err instanceof Error ? err.name : typeof err,
          );
        });
      });
    } catch {
      negotiatedProtocols.delete(request);
      if (!upgraded) core.cancelTicket(admission.ticket);
      if (!socket.destroyed) socket.destroy();
      return;
    }

    if (!upgraded) {
      // `ws` aborted the handshake synchronously (e.g. missing Sec-WebSocket-Key / bad version)
      // without throwing or invoking the callback: release the ticket slot immediately.
      negotiatedProtocols.delete(request);
      core.cancelTicket(admission.ticket);
    }
  };

  const handleUpgrade = (request: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    void onUpgrade(request, socket, head).catch(() => {
      if (!socket.destroyed) socket.destroy();
    });
  };

  return {
    wss,
    handleUpgrade,
    close() {
      wss.close();
    },
  };
}

/**
 * Attach the `/api/voice/live/v1/stream` WebSocket upgrade handler directly to `server`
 * (convenience wrapper for standalone unit tests; production mounts via `lib/httpUpgradeRouter.ts`).
 */
export function setupVoiceLiveStreamWebSocket(
  server: http.Server,
  options: SetupVoiceLiveStreamWebSocketOptions = {},
): VoiceLiveStreamWebSocketHandle {
  const handle = createVoiceLiveStreamUpgradeHandler(options);
  server.on("upgrade", handle.handleUpgrade);
  return handle;
}
