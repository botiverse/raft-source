/**
 * The Feishu callback route's budgets (design "飞书 bridge MVP" v5, 2.2 step
 * 1, with Tenny's F3 conditions, #botiverse-raft-IM-bridge:#71 b48df8e0, and
 * the bucket split, #botiverse-raft-IM-bridge:#80 16bfcde5):
 *
 * - Unauthenticated traffic, counted across replicas by the real source IP
 *   (lib/clientIpForRateLimit.ts: CloudFront's viewer address, never a
 *   client's own X-Forwarded-For), in two separate per-IP windows, so one
 *   kind of traffic can never spend the other's budget:
 *   - unsigned (the url_verification path, counted before it is processed,
 *     so each of its failures counts): 60 a minute per IP, and also 10 a
 *     minute per endpoint;
 *   - signed failures: every signed 404 (unknown or malformed endpoint) and
 *     every signed request whose body, timestamp or signature fails: 60 a
 *     minute per IP.
 *   Feishu sends from a few shared egress IPs and keeps sending signed events
 *   to endpoints a customer removed without unsubscribing; those 404s fill
 *   only the failure window, so they cannot 429 another customer's
 *   url_verification from the same Feishu IP. Signed 404s still count
 *   (anyone can add signature headers).
 *   These need Redis: a Redis error refuses either kind (503, fail closed).
 * - Signed, verified events: only this process's per-endpoint token bucket
 *   (50 a second, burst 200), debited after the signature passed, so a forger
 *   who knows the URL cannot spend Feishu's budget, and never Redis, so a
 *   Redis outage cannot make Feishu give up on real events.
 *
 * The IP is a limiter key only: hashed before it is a Redis key, never stored
 * or logged.
 */
import { createHash } from "node:crypto";

import { countFeishuFixedWindows, feishuRetryAfterSeconds } from "./feishuBridgeCredentialRateLimit";

/** Unsigned (url_verification) requests per IP. */
export const FEISHU_INGRESS_UNSIGNED_IP_LIMIT = 60;
/** Signed 404s and signed requests whose body, timestamp or signature fails, per IP. */
export const FEISHU_INGRESS_FAILURE_IP_LIMIT = 60;
export const FEISHU_INGRESS_IP_WINDOW_SECONDS = 60;
export const FEISHU_INGRESS_UNSIGNED_ENDPOINT_LIMIT = 10;
export const FEISHU_INGRESS_UNSIGNED_ENDPOINT_WINDOW_SECONDS = 60;
export const FEISHU_INGRESS_ENDPOINT_RATE_PER_SECOND = 50;
export const FEISHU_INGRESS_ENDPOINT_BURST = 200;

export type FeishuIngressAdmission =
  | { admitted: true }
  | { admitted: false; reason: "rate_limited"; retryAfterSeconds: number }
  | { admitted: false; reason: "limiter_unavailable" };

export interface FeishuIngressLimiter {
  /**
   * Count one unsigned request (the url_verification path) by IP, and by
   * endpoint when its endpoint id is well formed. Redis-backed;
   * `limiter_unavailable` on a Redis error.
   */
  countUnsigned(input: { ip: string; endpointId: string | null }): Promise<FeishuIngressAdmission>;
  /**
   * Count one signed request that failed before it was verified (404, body,
   * timestamp or signature) by IP, apart from the unsigned window.
   * Redis-backed; `limiter_unavailable` on a Redis error.
   */
  countSignedFailure(input: { ip: string }): Promise<FeishuIngressAdmission>;
  /** Debit one token of the endpoint's in-process bucket (verified events only; no I/O). */
  takeVerified(endpointId: string): FeishuIngressAdmission;
}

type WindowCounter = typeof countFeishuFixedWindows;

function ipKey(ip: string): string {
  return createHash("sha256").update(`feishu-ingress-ip:${ip}`, "utf8").digest("hex").slice(0, 32);
}

export function createFeishuIngressLimiter(options: {
  nowMs?: () => number;
  /** Tests: a counter that fails like Redis does. */
  count?: WindowCounter;
} = {}): FeishuIngressLimiter {
  const nowMs = options.nowMs ?? Date.now;
  const count = options.count ?? countFeishuFixedWindows;
  const buckets = new Map<string, { tokens: number; atMs: number }>();
  const admit = async (windows: Array<{ key: string; limit: number; seconds: number }>): Promise<FeishuIngressAdmission> => {
    let counts: Awaited<ReturnType<WindowCounter>>;
    try {
      counts = await count(windows, nowMs());
    } catch {
      counts = null;
    }
    if (!counts) return { admitted: false, reason: "limiter_unavailable" };
    const retryAfterSeconds = feishuRetryAfterSeconds(windows, counts);
    return retryAfterSeconds > 0 ? { admitted: false, reason: "rate_limited", retryAfterSeconds } : { admitted: true };
  };
  return {
    async countUnsigned(input) {
      const windows = [
        { key: `slock:feishu-ingress:unsigned-ip:${ipKey(input.ip)}`, limit: FEISHU_INGRESS_UNSIGNED_IP_LIMIT, seconds: FEISHU_INGRESS_IP_WINDOW_SECONDS },
      ];
      if (input.endpointId) {
        windows.push({
          key: `slock:feishu-ingress:unsigned:${input.endpointId}`,
          limit: FEISHU_INGRESS_UNSIGNED_ENDPOINT_LIMIT,
          seconds: FEISHU_INGRESS_UNSIGNED_ENDPOINT_WINDOW_SECONDS,
        });
      }
      return admit(windows);
    },
    async countSignedFailure(input) {
      return admit([
        { key: `slock:feishu-ingress:failure-ip:${ipKey(input.ip)}`, limit: FEISHU_INGRESS_FAILURE_IP_LIMIT, seconds: FEISHU_INGRESS_IP_WINDOW_SECONDS },
      ]);
    },
    takeVerified(endpointId) {
      const now = nowMs();
      const bucket = buckets.get(endpointId) ?? { tokens: FEISHU_INGRESS_ENDPOINT_BURST, atMs: now };
      const refill = (Math.max(0, now - bucket.atMs) / 1000) * FEISHU_INGRESS_ENDPOINT_RATE_PER_SECOND;
      bucket.tokens = Math.min(FEISHU_INGRESS_ENDPOINT_BURST, bucket.tokens + refill);
      bucket.atMs = now;
      buckets.set(endpointId, bucket);
      if (buckets.size > 10_000) {
        for (const [key, value] of buckets) {
          // Idle long enough to be full again: the same as no entry.
          if (key !== endpointId && now - value.atMs >= 10_000) buckets.delete(key);
        }
      }
      if (bucket.tokens < 1) return { admitted: false, reason: "rate_limited", retryAfterSeconds: 1 };
      bucket.tokens -= 1;
      return { admitted: true };
    },
  };
}
