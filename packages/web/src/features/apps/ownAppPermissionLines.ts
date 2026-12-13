// The lines of an App built here's Permissions checklist (OwnAppPermissionsChecklist.tsx).
import type { MessageId } from "../../i18n/messages";
import {
  APP_DIRECTORY_OAUTH_SCOPES,
  AGENT_INBOUND_OAUTH_SCOPES,
  OPTIONAL_IDENTITY_OAUTH_SCOPES,
} from "../../lib/oauthScopePresentation";
import type { RaftOAuthScopeId } from "../../lib/oauthScopePresentation";

/**
 * The sign-in lines every App has, checked and fixed: who signed in (openid
 * and profile) and which server they are in (identity), as the declared
 * scopes always start (IDENTITY_OAUTH_SCOPES).
 */
export const OWN_APP_FIXED_PERMISSIONS: readonly { key: string; id: MessageId; code: string }[] = [
  { key: "profile", id: "apps.detail.own.permissions.scope.profile", code: "openid profile" },
  { key: "identity", id: "apps.detail.own.permissions.scope.identity", code: "identity" },
];

/** The sign-in scopes it may add, each a line of its own, in the order the declared scopes keep. */
export const OWN_APP_OPTIONAL_SCOPES: readonly RaftOAuthScopeId[] = [...OPTIONAL_IDENTITY_OAUTH_SCOPES, ...APP_DIRECTORY_OAUTH_SCOPES, ...AGENT_INBOUND_OAUTH_SCOPES];

const SCOPE_LINE_ID: Partial<Record<RaftOAuthScopeId, MessageId>> = {
  email: "apps.detail.own.permissions.scope.email",
  "app:read": "apps.detail.own.permissions.scope.appRead",
  "agent:event:write": "apps.detail.own.permissions.scope.agentEventWrite",
  "agent:notification:write": "apps.detail.own.permissions.scope.agentNotificationWrite",
};

/** The checklist's checked lines, as its section's status counts them: the fixed ones, the scopes it adds, the data groups. */
export function ownAppCheckedPermissionCount(scopes: readonly RaftOAuthScopeId[], groups: readonly string[]): number {
  return OWN_APP_FIXED_PERMISSIONS.length + scopes.filter((scope) => OWN_APP_OPTIONAL_SCOPES.includes(scope)).length + groups.length;
}

/** A scope's line; null for one this list has no sentence for (it shows its code name). */
export function ownAppScopeLineId(scope: RaftOAuthScopeId): MessageId | null {
  return SCOPE_LINE_ID[scope] ?? null;
}
