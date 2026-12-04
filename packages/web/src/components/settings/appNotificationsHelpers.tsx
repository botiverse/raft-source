import { Badge } from "@botiverse/raft-ui";
import type { IntlShape } from "react-intl";
import type { AppNotificationsDeveloperState } from "./AppNotificationsControls";

type ApiError = {
  message?: string;
  response?: { data?: { error?: string } };
};

export function apiErrorMessage(error: unknown, fallback: string): string {
  const apiError = error as ApiError;
  return apiError.response?.data?.error || apiError.message || fallback;
}

// Takes formatMessage as a parameter: this is a plain helper, not a component, so
// it cannot call useIntl. Both call sites are inside components that already have
// it. (The alternative — returning a MessageId as the F/H2a helpers do — does not
// apply here because this returns JSX, not a string.)
export function statusBadge(
  state: AppNotificationsDeveloperState | null,
  formatMessage: IntlShape["formatMessage"],
) {
  if (state?.pending_revision) return <Badge appearance="soft" variant="warning">{formatMessage({ id: "settings.connectedApps.appNotifications.pendingAppReview" })}</Badge>;
  if (state?.current_events?.length) return <Badge appearance="soft" variant="success">{formatMessage({ id: "settings.connectedApps.appNotifications.requestApproved" })}</Badge>;
  return <Badge appearance="soft" variant="muted">{formatMessage({ id: "settings.connectedApps.appNotifications.disabled" })}</Badge>;
}
