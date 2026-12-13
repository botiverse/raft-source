import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SERVER_SYSTEM_ATTENTION_CONTRACT_VERSION } from "@botiverse/raft-shared";
import type {
  ServerSystemAttentionResponse,
  UsageLimitAttentionNotification,
} from "@botiverse/raft-shared";

import api from "../../api/client";
import { isHostPageInForeground } from "../../store/autoReadActivity";
import { useServerStore } from "../../store/serverStore";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { createVisiblePoll, PINGED_LIST_SAFETY_POLL_MS } from "../../utils/visiblePoll";

/**
 * Usage-limit incidents change on the scale of minutes to hours, and the
 * person acts on them (mark seen, dismiss) through this hook, which updates
 * the snapshot in place. A 5-minute poll while visible is enough.
 */
const POLL_MS = PINGED_LIST_SAFETY_POLL_MS;
/**
 * A focus or show within this long of the last read does not read again:
 * switching windows back and forth used to read on every focus.
 */
export const USAGE_LIMIT_FOCUS_COOLDOWN_MS = 60_000;

export interface UsageLimitAttentionState {
  notifications: UsageLimitAttentionNotification[];
  unseenCount: number;
  markSeen: (incidentId: string) => Promise<void>;
  dismiss: (incidentId: string) => Promise<void>;
}

export function useUsageLimitAttention(): UsageLimitAttentionState {
  const serverId = useServerStore((state) => state.current?.id ?? null);
  const [snapshot, setSnapshot] = useState<ServerSystemAttentionResponse | null>(null);
  const lastReadAtRef = useRef(Number.NEGATIVE_INFINITY);

  const refresh = useCallback(async () => {
    if (!serverId) {
      setSnapshot(null);
      return;
    }
    lastReadAtRef.current = Date.now();
    try {
      const response = await api.get<ServerSystemAttentionResponse>(
        `/servers/${serverId}/system-notifications-v2`,
      );
      if (response.data.contractVersion === SERVER_SYSTEM_ATTENTION_CONTRACT_VERSION) {
        setSnapshot(response.data);
      }
    } catch {
      // Fail closed: a stale card must never outlive an authoritative replace
      // snapshot failure by being re-derived from local Agent errors.
      setSnapshot(null);
    }
  }, [serverId]);

  useEffect(() => {
    // Another Server: no cooldown carried over from the last one's read.
    lastReadAtRef.current = Number.NEGATIVE_INFINITY;
    // A Raft Desktop server page staged behind the one in front makes no
    // read at all, the mount read included, until it comes to the front.
    if (!serverId || isHostPageInForeground()) void refresh();
    if (!serverId || typeof window === "undefined") return;
    // Paused while the page is hidden; one read when it shows again or takes
    // focus, unless the last read is younger than the cooldown. A Raft Desktop
    // server page staged behind the one in front (visible to Chromium) does
    // not read; it reads once when brought to the front.
    const poll = createVisiblePoll(() => {
      if (!isHostPageInForeground()) return;
      if (Date.now() - lastReadAtRef.current < USAGE_LIMIT_FOCUS_COOLDOWN_MS) return;
      void refresh();
    }, { intervalMs: POLL_MS, refreshOnFocus: true });
    const stopForeground = getDesktopBridge()?.serverViews?.onForegroundChange?.((foreground) => {
      if (foreground) poll.request();
    });
    return () => {
      poll.stop();
      stopForeground?.();
    };
  }, [refresh, serverId]);

  const markSeen = useCallback(async (incidentId: string) => {
    if (!serverId) return;
    try {
      await api.post(`/servers/${serverId}/system-notifications-v2/${incidentId}/seen`);
    } catch {
      return;
    }
    setSnapshot((current) => current ? {
      ...current,
      unseenCount: Math.max(0, current.unseenCount - (current.notifications.some(
        (notification) => notification.id === incidentId && notification.seenAt === null,
      ) ? 1 : 0)),
      notifications: current.notifications.map((notification) => notification.id === incidentId
        ? { ...notification, seenAt: notification.seenAt ?? new Date().toISOString() }
        : notification),
    } : current);
  }, [serverId]);

  const dismiss = useCallback(async (incidentId: string) => {
    if (!serverId) return;
    try {
      await api.post(`/servers/${serverId}/system-notifications-v2/${incidentId}/dismiss`);
    } catch {
      return;
    }
    setSnapshot((current) => current ? {
      ...current,
      unseenCount: Math.max(0, current.unseenCount - (current.notifications.some(
        (notification) => notification.id === incidentId && notification.seenAt === null,
      ) ? 1 : 0)),
      notifications: current.notifications.filter((notification) => notification.id !== incidentId),
    } : current);
  }, [serverId]);

  return useMemo(() => ({
    notifications: snapshot?.notifications ?? [],
    unseenCount: snapshot?.unseenCount ?? 0,
    markSeen,
    dismiss,
  }), [dismiss, markSeen, snapshot]);
}
