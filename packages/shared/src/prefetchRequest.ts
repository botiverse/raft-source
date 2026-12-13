/**
 * A read a client sends ahead of any open says so in this request header:
 * - `idle` (PREFETCH_REQUEST_IDLE): the web's idle prefetch of unread
 *   conversations (flag idle_unread_prefetch_web). The web no longer sends
 *   it; still accepted from web builds that predate its removal;
 * - `p1`, `p2`, `p3` (PREFETCH_REQUEST_APP_TIERS): a mobile App's silent
 *   background prefetch queue, by tier (App 1.36.0, #proj-mobile:7ef72ead).
 * The server answers it as any read but records nothing that stands for the
 * person seeing the answer: GET /api/messages/channel/:id records no
 * `paywall_hit` for it (routes/messages.ts), and its request span says
 * `prefetch=true` with `prefetch_tier` (#triage:#776). The open's own read
 * carries no header. Any other value is not a prefetch.
 */
export const PREFETCH_REQUEST_HEADER = "X-Raft-Prefetch";
export const PREFETCH_REQUEST_IDLE = "idle";
export const PREFETCH_REQUEST_APP_TIERS = ["p1", "p2", "p3"] as const;

export type PrefetchRequestTier = typeof PREFETCH_REQUEST_IDLE | (typeof PREFETCH_REQUEST_APP_TIERS)[number];

const PREFETCH_REQUEST_TIERS: ReadonlySet<string> = new Set<string>([PREFETCH_REQUEST_IDLE, ...PREFETCH_REQUEST_APP_TIERS]);

/** The prefetch tier a header value names (case and surrounding spaces ignored); null: not a prefetch. */
export function prefetchRequestTier(value: string | null | undefined): PrefetchRequestTier | null {
  const tier = value?.trim().toLowerCase();
  return tier && PREFETCH_REQUEST_TIERS.has(tier) ? tier as PrefetchRequestTier : null;
}

/** Whether a header value marks the read as a prefetch nobody has seen yet. */
export function isPrefetchRequest(value: string | null | undefined): boolean {
  return prefetchRequestTier(value) !== null;
}
