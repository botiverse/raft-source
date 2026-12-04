// What a login scope or a data group is called and what it allows, for every
// list of an App's permissions (AppPermissionSetList, an update's review).
// Nothing is dropped: a scope or group this build has no copy for says so,
// under its raw name.

import type { IntlShape } from "react-intl";
import type { AppNotificationGroup } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import { OAUTH_SCOPE_PRESENTATION, isVisibleOAuthScope } from "../../lib/oauthScopePresentation";
import { APP_NOTIFICATION_GROUP_META, permissionGroupLabel } from "../settings/appNotificationSelection";

// Scopes in the shared catalog that are deliberately NOT in
// OAUTH_SCOPE_PRESENTATION: that table also decides which scopes the consent
// screen recognizes and Settings offers as toggles, and these are reserved, so
// adding them there would make them selectable. An app can still declare one,
// and an install still records it, so this list describes it rather than
// saying Raft knows nothing about a scope Raft defined.
const RESERVED_SCOPE_COPY_IDS: Readonly<Record<string, MessageId>> = {
  "agent:action_request:write": "appPermissionSet.scope.agentActionRequestWrite",
};

export function isKnownPermissionGroup(group: string): group is AppNotificationGroup {
  return Object.prototype.hasOwnProperty.call(APP_NOTIFICATION_GROUP_META, group);
}

/** What a login scope allows, in a sentence. */
export function scopeDescription(scope: string, formatMessage: IntlShape["formatMessage"]): string {
  if (isVisibleOAuthScope(scope)) return formatMessage({ id: OAUTH_SCOPE_PRESENTATION[scope].copyId });
  return formatMessage({
    id: Object.prototype.hasOwnProperty.call(RESERVED_SCOPE_COPY_IDS, scope)
      ? RESERVED_SCOPE_COPY_IDS[scope]!
      : "appPermissionSet.unrecognizedScope",
  });
}

/** A data group's name (null for one this build doesn't know: show its raw name) and what it covers. */
export function groupCopy(group: string, formatMessage: IntlShape["formatMessage"]): { label: string | null; summary: string } {
  return isKnownPermissionGroup(group)
    ? { label: permissionGroupLabel(group, formatMessage), summary: formatMessage({ id: APP_NOTIFICATION_GROUP_META[group].summaryId }) }
    : { label: null, summary: formatMessage({ id: "appPermissionSet.unrecognizedGroup" }) };
}
