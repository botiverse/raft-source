// Every refusal by the shared guard for Raft's requests to an App's own
// servers (#proj-apps:#158): a counter to alert on and one log line to find
// the App. The guard is postPublicHttps (`webhook`: App webhooks and the agent
// inbox push) and previewHttp (`link_preview`: link previews, domain proof and
// card actions); both record through here and nowhere else.
//
// Counter: `slock_app_outbound_fetch_refusals_total{path, reason}` (metrics.ts).
// Log line: `app.outbound_fetch.refused` with the App's id, the Server's id and
// the host, never the URL's path or query, a body, a header or an assertion.

import { appOutboundFetchRefusalsTotal } from "../metrics";

export const APP_OUTBOUND_FETCH_PATHS = ["webhook", "link_preview"] as const;
export type AppOutboundFetchPath = (typeof APP_OUTBOUND_FETCH_PATHS)[number];

/**
 * - `private_address`: a DNS answer, or the address the socket connected to, is outside the public-address rule.
 * - `dns_failed`: the host did not resolve (or resolved to nothing in time).
 * - `redirect`: the App answered 3xx. Redirects are never followed.
 * - `tls`: the TLS handshake or the certificate check failed.
 * - `other`: any other failure of the exchange (connect, reset, timeout, an endpoint the guard cannot use).
 */
export const APP_OUTBOUND_FETCH_REFUSAL_REASONS = ["private_address", "dns_failed", "redirect", "tls", "other"] as const;
export type AppOutboundFetchRefusalReason = (typeof APP_OUTBOUND_FETCH_REFUSAL_REASONS)[number];

/** Who a request was for: the App (its OAuth client row id) and the Server. `null` where there is none (the agent inbox push has no App). */
export type AppOutboundFetchContext = { appId: string | null; serverId: string | null };

export const APP_OUTBOUND_FETCH_REFUSED_LOG_EVENT = "app.outbound_fetch.refused";

for (const path of APP_OUTBOUND_FETCH_PATHS) {
  for (const reason of APP_OUTBOUND_FETCH_REFUSAL_REASONS) appOutboundFetchRefusalsTotal.inc({ path, reason }, 0);
}

function errorCode(error: unknown): string {
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code.toUpperCase();
    current = (current as { cause?: unknown }).cause;
  }
  return "";
}

/** `tls` for a handshake or certificate failure (by Node's error code), `other` for anything else. */
export function transportRefusalReason(error: unknown): "tls" | "other" {
  const code = errorCode(error);
  return code.startsWith("CERT_") || code.startsWith("ERR_TLS") || code.startsWith("ERR_SSL") || code.startsWith("DEPTH_")
    || code.startsWith("UNABLE_TO_VERIFY") || code.startsWith("UNABLE_TO_GET_ISSUER") || code.includes("SELF_SIGNED")
    || code === "HOSTNAME_MISMATCH" || code === "ERR_TLS_CERT_ALTNAME_INVALID"
    ? "tls"
    : "other";
}

/** The host of a URL for the log line (no scheme, port, path or query); null when it does not parse. */
function hostOf(url: string | URL | null | undefined): string | null {
  if (!url) return null;
  try {
    return (typeof url === "string" ? new URL(url) : url).hostname.slice(0, 253) || null;
  } catch {
    return null;
  }
}

export function recordAppOutboundFetchRefusal(input: {
  path: AppOutboundFetchPath;
  reason: AppOutboundFetchRefusalReason;
  context?: AppOutboundFetchContext;
  url?: string | URL | null;
}): void {
  appOutboundFetchRefusalsTotal.inc({ path: input.path, reason: input.reason });
  console.warn(APP_OUTBOUND_FETCH_REFUSED_LOG_EVENT, {
    event: APP_OUTBOUND_FETCH_REFUSED_LOG_EVENT,
    path: input.path,
    reason: input.reason,
    app_id: input.context?.appId ?? null,
    server_id: input.context?.serverId ?? null,
    host: hostOf(input.url),
  });
}
