/**
 * The full badge snapshot body (badge contract §6), the one shape of
 * `GET /api/me/badge` and realtime `notification:badge`:
 *
 *   { computedAt, total, byServer: [{ serverId, count, readSeq }] }
 *
 * Counts only: no server, channel or sender names. No imports (beyond the
 * badge's type), so the realtime path can use it without the read graph.
 */
import type { NotificationBadge } from "./badge";

export interface NotificationBadgeSnapshot {
  computedAt: number;
  total: number;
  byServer: Array<{ serverId: string; count: number; readSeq: number }>;
}

export function badgeSnapshotBody(badge: NotificationBadge): NotificationBadgeSnapshot {
  return {
    computedAt: badge.computedAt,
    total: badge.total,
    byServer: [...badge.byServer].map(([serverId, count]) => ({ serverId, count, readSeq: badge.readSeqByServer.get(serverId) ?? 0 })),
  };
}
