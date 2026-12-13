import type { IntlShape } from "react-intl";
import {
  APP_NOTIFICATION_EVENT_GROUPS,
  APP_NOTIFICATION_GROUPS,
  isAppWriteGroup,
} from "@botiverse/raft-shared";
import type {
  AppNotificationEvent,
  AppNotificationGroup,
} from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";

/**
 * App notification groups and a selection of them, apart from the settings
 * controls (AppNotificationsControls.tsx, in the lazy settings page): the
 * sign-in setup page lists an app's permissions with these labels.
 */

// Holds catalog IDS, not display text: module scope cannot call formatMessage.
// Call sites format. Same shape as the sub-batch F distribution helpers.
const GROUP_META: Record<AppNotificationGroup, { labelId: MessageId; summaryId: MessageId }> = {
  server: { labelId: "settings.connectedApps.appNotifications.group.server.label", summaryId: "settings.connectedApps.appNotifications.group.server.summary" },
  agent: { labelId: "settings.connectedApps.appNotifications.group.agent.label", summaryId: "settings.connectedApps.appNotifications.group.agent.summary" },
  channel: { labelId: "settings.connectedApps.appNotifications.group.channel.label", summaryId: "settings.connectedApps.appNotifications.group.channel.summary" },
  computer: { labelId: "settings.connectedApps.appNotifications.group.computer.label", summaryId: "settings.connectedApps.appNotifications.group.computer.summary" },
  agent_reminder_write: { labelId: "settings.connectedApps.appNotifications.group.agent_reminder_write.label", summaryId: "settings.connectedApps.appNotifications.group.agent_reminder_write.summary" },
  server_admins: { labelId: "settings.connectedApps.appNotifications.group.server_admins.label", summaryId: "settings.connectedApps.appNotifications.group.server_admins.summary" },
  bot_tasks: { labelId: "settings.connectedApps.appNotifications.group.bot_tasks.label", summaryId: "settings.connectedApps.appNotifications.group.bot_tasks.summary" },
};

export { GROUP_META as APP_NOTIFICATION_GROUP_META };

/**
 * A data group's label. The groups come from the server as strings: one this
 * build has no label for (a group newer than this build) reads as its raw name
 * rather than throwing while the page renders, as appNotificationEventLabel
 * (#triage:#634). groupCopy (appPermissionCopy.ts) shows such a group with an
 * "unrecognized" summary where a summary is shown.
 */
export function permissionGroupLabel(group: string, formatMessage: IntlShape["formatMessage"]): string {
  if (!Object.prototype.hasOwnProperty.call(GROUP_META, group)) return group;
  const resource = formatMessage({ id: GROUP_META[group as AppNotificationGroup].labelId });
  return isAppWriteGroup(group) ? resource : formatMessage({ id: "settings.connectedApps.appPermissions.readLabel" }, { resource });
}

const EVENT_LABEL_ID: Record<AppNotificationEvent, MessageId> = {
  "server.member_added": "settings.connectedApps.appNotifications.event.server_member_added",
  "server.member_removed": "settings.connectedApps.appNotifications.event.server_member_removed",
  "server.member_role_changed": "settings.connectedApps.appNotifications.event.server_member_role_changed",
  "server.config_updated": "settings.connectedApps.appNotifications.event.server_config_updated",
  "server.public_channel_created": "settings.connectedApps.appNotifications.event.server_public_channel_created",
  "server.public_channel_archived": "settings.connectedApps.appNotifications.event.server_public_channel_archived",
  "server.plan_changed": "settings.connectedApps.appNotifications.event.server_plan_changed",
  "agent.status_changed": "settings.connectedApps.appNotifications.event.agent_status_changed",
  "agent.profile_updated": "settings.connectedApps.appNotifications.event.agent_profile_updated",
  "agent.runtime_changed": "settings.connectedApps.appNotifications.event.agent_runtime_changed",
  "agent.model_changed": "settings.connectedApps.appNotifications.event.agent_model_changed",
  "agent.removed": "settings.connectedApps.appNotifications.event.agent_removed",
  "channel.member_added": "settings.connectedApps.appNotifications.event.channel_member_added",
  "channel.member_removed": "settings.connectedApps.appNotifications.event.channel_member_removed",
  "channel.config_updated": "settings.connectedApps.appNotifications.event.channel_config_updated",
  "channel.archived": "settings.connectedApps.appNotifications.event.channel_archived",
  "thread.created": "settings.connectedApps.appNotifications.event.thread_created",
  "thread.resolved": "settings.connectedApps.appNotifications.event.thread_resolved",
  "computer.online": "settings.connectedApps.appNotifications.event.computer_online",
  "computer.offline": "settings.connectedApps.appNotifications.event.computer_offline",
  "computer.version_changed": "settings.connectedApps.appNotifications.event.computer_version_changed",
  "computer.agent_started": "settings.connectedApps.appNotifications.event.computer_agent_started",
  "computer.agent_stopped": "settings.connectedApps.appNotifications.event.computer_agent_stopped",
};

/**
 * An event's label. The events come from the server as strings, and a server
 * can be newer than the client reading it: v1.39.0 added `agent.removed`, and
 * a client still on v1.38.3 (a desktop app's web bundle, a tab left open over
 * the release) looked it up blindly in Stamp's listing, got an undefined id,
 * and formatMessage threw, taking the whole Apps page down (Apps → Discover →
 * Stamp, #triage:#634). An event this build has no label for reads as its raw
 * name instead.
 */
export function appNotificationEventLabel(event: string, formatMessage: IntlShape["formatMessage"]): string {
  return Object.prototype.hasOwnProperty.call(EVENT_LABEL_ID, event)
    ? formatMessage({ id: EVENT_LABEL_ID[event as AppNotificationEvent] })
    : event;
}

export type AppNotificationSelection = {
  groups: AppNotificationGroup[];
  events: AppNotificationEvent[];
};

const ALL_EVENTS = Object.keys(APP_NOTIFICATION_EVENT_GROUPS) as AppNotificationEvent[];
export { ALL_EVENTS as ALL_APP_NOTIFICATION_EVENTS };

function sortedSelection(selection: AppNotificationSelection): AppNotificationSelection {
  return {
    groups: APP_NOTIFICATION_GROUPS.filter((group) => selection.groups.includes(group)),
    events: ALL_EVENTS.filter((event) => selection.events.includes(event)),
  };
}

/** The groups an event needs; none for one this build doesn't know (an own key only, as the labels). */
function eventGroups(event: string): readonly AppNotificationGroup[] {
  return Object.prototype.hasOwnProperty.call(APP_NOTIFICATION_EVENT_GROUPS, event)
    ? APP_NOTIFICATION_EVENT_GROUPS[event as AppNotificationEvent]
    : [];
}

export function toggleAppNotificationGroup(
  selection: AppNotificationSelection,
  group: AppNotificationGroup,
  checked: boolean,
): AppNotificationSelection {
  const groups = checked
    ? [...selection.groups, group]
    : selection.groups.filter((item) => item !== group);
  const events = checked
    ? selection.events
    : selection.events.filter((event) => !eventGroups(event).includes(group));
  return sortedSelection({ groups, events });
}

export function toggleAppNotificationEvent(
  selection: AppNotificationSelection,
  event: AppNotificationEvent,
  checked: boolean,
): AppNotificationSelection {
  const events = checked
    ? [...selection.events, event]
    : selection.events.filter((item) => item !== event);
  return sortedSelection({ groups: selection.groups, events });
}
