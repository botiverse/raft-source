import { randomUUID } from "node:crypto";
import {
  clearClockTimeout,
  setClockTimeout,
  type MachineScopeAttestationGrant,
  type MachineScopeAttestationRequestMessage,
  type MachineScopeAttestationResultMessage,
} from "@botiverse/raft-shared";
import type { OutboundSendResult } from "./connection";

/**
 * #431: a scope attestation over the machine WebSocket (shared
 * machineScopeAttestation.ts) instead of `POST
 * /internal/machine/scope-attestation`, which every direct upload asks for.
 * requestDaemonScopeAttestation (directUploadCapability.ts) asks here first;
 * anything but a final answer from the server (no capability, the socket not
 * open or its ready not sent, no answer in time, the socket closed, the server
 * saying `use_http`, a 5xx) sends it to the HTTP route, so an upload never
 * depends on the socket being healthy during a drain or a reconnect.
 */

/**
 * How long an answer is waited for before the request goes over HTTP instead:
 * this, or half the caller's own timeout when that is shorter, so the HTTP
 * fallback always keeps at least the other half (the caller's bound holds).
 */
export const SCOPE_ATTESTATION_SOCKET_TIMEOUT_MS = 5_000;

export type ScopeAttestationSocketAnswer =
  | { outcome: "signed"; grant: MachineScopeAttestationGrant }
  /** The 4xx the HTTP route would have answered: final, not asked again over HTTP. */
  | { outcome: "error"; status: number; error: string; code: string | null }
  | { outcome: "use_http"; reason: ScopeAttestationSocketFallbackReason };

export type ScopeAttestationSocketFallbackReason =
  | "other_credential"
  | "not_capable"
  | "not_ready"
  | "not_sent"
  | "timeout"
  | "closed"
  | "aborted"
  | "server_use_http"
  /** The server's flood guard dropped this request: this one over HTTP, the next asked here again. */
  | "server_rate_limited"
  /** A 5xx: signing is stateless, so HTTP may well sign it. */
  | "server_error"
  | "malformed_answer";

export interface ScopeAttestationSocketOptions {
  /** The connection's server and key: a request for any other goes over HTTP. */
  serverUrl: string;
  apiKey: string;
  /** Writes the frame on the open socket (DaemonConnection.send). */
  send: (msg: MachineScopeAttestationRequestMessage) => OutboundSendResult;
  /** This socket is open and this daemon's `ready` went out on it (DaemonConnection.readySent). */
  readySent: () => boolean;
  timeoutMs?: number;
  newRequestId?: () => string;
  trace?: (name: string, attrs: Record<string, string | number | boolean>) => void;
}

type Pending = {
  resolve: (answer: ScopeAttestationSocketAnswer) => void;
  timer: unknown;
  onAbort: (() => void) | null;
  signal: AbortSignal | undefined;
};

function isGrant(value: unknown): value is MachineScopeAttestationGrant {
  if (!value || typeof value !== "object") return false;
  const grant = value as Record<string, unknown>;
  return typeof grant.attestation === "string" && grant.attestation.length > 0
    && typeof grant.scope === "string"
    && typeof grant.audience === "string"
    && typeof grant.expiresAt === "string"
    && (grant.metadata === undefined || (typeof grant.metadata === "object" && grant.metadata !== null && !Array.isArray(grant.metadata)));
}

function sameServerUrl(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

export class ScopeAttestationSocket {
  private serverCapable = false;
  /** The server said this connection is served over HTTP only (a legacy key); until the next connection. */
  private httpOnlyThisConnection = false;
  private readonly pending = new Map<string, Pending>();
  private readonly timeoutMs: number;
  private readonly newRequestId: () => string;

  constructor(private readonly options: ScopeAttestationSocketOptions) {
    this.timeoutMs = options.timeoutMs ?? SCOPE_ATTESTATION_SOCKET_TIMEOUT_MS;
    this.newRequestId = options.newRequestId ?? randomUUID;
  }

  /** From each `machine:context`: whether its server advertised SERVER_CAPABILITY_SCOPE_ATTESTATION_WS_V1. */
  setServerCapable(capable: boolean): void {
    this.serverCapable = capable;
  }

  /** The socket closed: what waits goes over HTTP now, and the next connection's context decides again. */
  connectionClosed(): void {
    this.serverCapable = false;
    this.httpOnlyThisConnection = false;
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, { outcome: "use_http", reason: "closed" });
  }

  /**
   * A `machine:scope_attestation:result`; one for no waiting request (late,
   * or another connection's) is ignored. The frame comes off the wire: a
   * malformed answer is no answer, and the request goes over HTTP.
   */
  acceptResult(msg: MachineScopeAttestationResultMessage): void {
    if (typeof msg.requestId !== "string" || !this.pending.has(msg.requestId)) return;
    if (msg.outcome === "signed" && isGrant(msg.grant)) {
      this.settle(msg.requestId, { outcome: "signed", grant: msg.grant });
    } else if (msg.outcome === "error" && Number.isInteger(msg.status) && msg.status >= 400 && msg.status <= 499 && typeof msg.error === "string") {
      this.settle(msg.requestId, { outcome: "error", status: msg.status, error: msg.error, code: typeof msg.code === "string" ? msg.code : null });
    } else if (msg.outcome === "error" && Number.isInteger(msg.status) && msg.status >= 500 && msg.status <= 599) {
      this.settle(msg.requestId, { outcome: "use_http", reason: "server_error" });
    } else if (msg.outcome === "use_http" && msg.reason === "rate_limited") {
      this.settle(msg.requestId, { outcome: "use_http", reason: "server_rate_limited" });
    } else if (msg.outcome === "use_http") {
      // `principal_unsupported`, or a reason from a newer server: nothing on
      // this connection is served, until the next one.
      this.httpOnlyThisConnection = true;
      this.settle(msg.requestId, { outcome: "use_http", reason: "server_use_http" });
    } else {
      this.settle(msg.requestId, { outcome: "use_http", reason: "malformed_answer" });
    }
  }

  async request(input: {
    serverUrl: string;
    apiKey: string;
    scope: string;
    metadata?: Record<string, unknown>;
    signal?: AbortSignal;
    /** The caller's whole budget for the attestation; the wait here takes at most half of it. */
    timeoutMs: number;
  }): Promise<ScopeAttestationSocketAnswer> {
    if (input.apiKey !== this.options.apiKey || !sameServerUrl(input.serverUrl, this.options.serverUrl)) {
      return { outcome: "use_http", reason: "other_credential" };
    }
    if (!this.serverCapable || this.httpOnlyThisConnection) return { outcome: "use_http", reason: "not_capable" };
    if (!this.options.readySent()) return { outcome: "use_http", reason: "not_ready" };
    if (input.signal?.aborted) return { outcome: "use_http", reason: "aborted" };

    const requestId = this.newRequestId();
    const answer = new Promise<ScopeAttestationSocketAnswer>((resolve) => {
      const waitMs = Math.max(0, Math.min(this.timeoutMs, Math.floor(input.timeoutMs / 2)));
      const timer = setClockTimeout(() => this.settle(requestId, { outcome: "use_http", reason: "timeout" }), waitMs);
      const onAbort = input.signal ? () => this.settle(requestId, { outcome: "use_http", reason: "aborted" }) : null;
      if (onAbort) input.signal!.addEventListener("abort", onAbort, { once: true });
      this.pending.set(requestId, { resolve, timer, onAbort, signal: input.signal });
    });
    let sent: OutboundSendResult;
    try {
      sent = this.options.send({
        type: "machine:scope_attestation:request",
        requestId,
        request: { scope: input.scope, ...(input.metadata ? { metadata: input.metadata } : {}) },
      });
    } catch {
      sent = "dropped";
    }
    // Only a frame written now is waited for: a held one would wait for a ready.
    if (sent !== "sent") this.settle(requestId, { outcome: "use_http", reason: "not_sent" });
    const result = await answer;
    this.options.trace?.("daemon.scope_attestation.socket", {
      outcome: result.outcome,
      ...(result.outcome === "use_http" ? { reason: result.reason } : {}),
      ...(result.outcome === "error" ? { status: result.status } : {}),
    });
    return result;
  }

  private settle(requestId: string, answer: ScopeAttestationSocketAnswer): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    clearClockTimeout(pending.timer);
    if (pending.onAbort) pending.signal?.removeEventListener("abort", pending.onAbort);
    pending.resolve(answer);
  }
}
