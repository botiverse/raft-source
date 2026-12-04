import { requestIngress, type IngressRequest } from "./requestIngress";

// Whose address a request is, by the ingress rule in lib/requestIngress.ts:
// CloudFront's viewer headers only for a request through our own CloudFront
// (its secret origin header), else `req.ip` (`trust proxy 1`).
//
// clientIpForRateLimit is for rate-limit keys only: never persisted, and traced
// only as a salted HMAC of the limiter key (tracing/clientIpHash.ts). It falls
// back to `req.ip` (CloudFront's edge for a CloudFront request without a usable
// viewer header) so every request has a key.
// trustedViewerIp (the visitor's address, or null — never the edge's) is what
// a stored visitor address uses: the device-login records keep it for 30 days,
// for security only (lib/visitorOrigin.ts). Other stored IP fields keep `req.ip`.

export function clientIpForRateLimit(req: IngressRequest, env: NodeJS.ProcessEnv = process.env): string {
  return requestIngress(req, env).rateLimitIp;
}

/**
 * The visitor's address, or null when the server can't tell (never the edge's
 * `req.ip`, which names CloudFront, not a person). For callers that show or
 * keep the visitor's address: lib/visitorOrigin.ts.
 */
export function trustedViewerIp(req: IngressRequest, env: NodeJS.ProcessEnv = process.env): string | null {
  return requestIngress(req, env).viewerIp;
}
