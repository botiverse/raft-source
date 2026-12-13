// A machine's scope attestation over its daemon WebSocket (#raft-botiverse-deployment:#431).
//
// The daemon asks `POST /internal/machine/scope-attestation` for a short-lived
// signed capability before each direct upload (trace bundles, feedback
// attachments). The same request may go as a frame on the machine's already
// authenticated WebSocket instead, which is not an HTTP request at the edge.
// Additive: the HTTP route stays, and is what a daemon uses whenever the frame
// is not possible (no capability, socket not open or its ready not sent, no
// answer in time, a principal the frame does not serve).

/**
 * Server capability (on `machine:context.capabilities` and the WebSocket 101
 * `RAFT_SERVER_CAPABILITIES_HEADER`): the server answers
 * `machine:scope_attestation:request` with `machine:scope_attestation:result`
 * after the connection's ready is accepted. Without it the daemon only uses
 * the HTTP route.
 */
export const SERVER_CAPABILITY_SCOPE_ATTESTATION_WS_V1 = "machine:scope-attestation-ws-v1";

/** Longest `requestId` the server answers; a request with a longer or no id is not answered. */
export const MACHINE_SCOPE_ATTESTATION_REQUEST_ID_MAX_CHARS = 128;

/**
 * Daemon → Server, only after this connection's `ready` (never on the
 * pre-ready list). `request` is exactly the HTTP route's JSON body and is
 * validated by the same code. The machine is the connection's, never a field
 * of the frame. `requestId` is the daemon's own id; the answer echoes it.
 */
export type MachineScopeAttestationRequestMessage = {
  type: "machine:scope_attestation:request";
  requestId: string;
  request: {
    scope: string;
    metadata?: Record<string, unknown>;
  };
};

/** What the HTTP route answers with 200: the signed capability and what it binds. */
export type MachineScopeAttestationGrant = {
  attestation: string;
  scope: string;
  audience: string;
  resource: string;
  metadata?: Record<string, unknown>;
  expiresAt: string;
};

/**
 * Server → Daemon: the answer to one `machine:scope_attestation:request`, on
 * the connection it came on.
 * - `signed`: the HTTP route's 200 body.
 * - `error`: the status and `error` / `code` the HTTP route would have
 *   answered. A 4xx refusal is final: the daemon treats it as that HTTP answer
 *   and does not ask again. A 5xx is not: signing is stateless, so the daemon
 *   asks over HTTP, as it does after no answer.
 * - `use_http`: ask this request over HTTP. `principal_unsupported`: the frame
 *   does not serve this connection (a legacy `sk_machine_*` key: its HTTP
 *   standing is checked per request, the socket's only at connect), so neither
 *   does any later request on it. `rate_limited`: the connection's ingress
 *   flood guard dropped this request; a later one may be answered.
 */
export type MachineScopeAttestationResultMessage = {
  type: "machine:scope_attestation:result";
  requestId: string;
} & (
  | { outcome: "signed"; grant: MachineScopeAttestationGrant }
  | { outcome: "error"; status: number; error: string; code?: string }
  | { outcome: "use_http"; reason: "principal_unsupported" | "rate_limited" }
);
