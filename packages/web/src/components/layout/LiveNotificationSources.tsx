import { useEffect } from "react";
import { useVisibleNotifications } from "./useSystemNotifications";
import { useLiveNotificationsStore } from "./liveNotificationsStore";

/**
 * Headless subscription bridge loaded after the first screen is done so
 * `useSystemNotifications` (and its source hooks) stay out of the startup bundle
 * while `NotificationTrigger` keeps its button DOM node mounted across the transition.
 */
export function LiveNotificationSources({
  instanceId,
  viewport,
}: {
  instanceId: string;
  viewport: "desktop" | "mobile";
}) {
  const liveNotifications = useVisibleNotifications(viewport);
  useEffect(() => {
    useLiveNotificationsStore.getState().setEntries(instanceId, liveNotifications);
  }, [instanceId, liveNotifications]);
  useEffect(() => () => {
    useLiveNotificationsStore.getState().clearEntries(instanceId);
  }, [instanceId]);
  return null;
}
