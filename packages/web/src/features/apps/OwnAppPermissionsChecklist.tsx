import { APP_NOTIFICATION_GROUPS } from "@botiverse/raft-shared";
import type { AppNotificationGroup } from "@botiverse/raft-shared";
import { Card, Checkbox, Field, FieldItem, FieldLabel, Text, helperText } from "@botiverse/raft-ui";
import { useCallback, useId } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { toggleAppNotificationGroup } from "../../components/settings/appNotificationSelection";
import type { AppNotificationSelection } from "../../components/settings/appNotificationSelection";
import { DeveloperAppPermissionsPending } from "../../components/settings/AppNotificationsControls";
import type { AppNotificationsDeveloperState } from "../../components/settings/AppNotificationsControls";
import { nextDeclaredScopes } from "../../lib/oauthScopePresentation";
import type { RaftOAuthScopeId } from "../../lib/oauthScopePresentation";
import { privacyGroupLineId } from "./appPrivacyLines";
import { OWN_APP_FIXED_PERMISSIONS, OWN_APP_OPTIONAL_SCOPES, ownAppScopeLineId } from "./ownAppPermissionLines";

/** One line: its box, what it lets the App do in a sentence, and under it the code names a developer looks for. */
function PermissionLine({ children, code, checked, disabled, onCheckedChange, testId }: {
  children: ReactNode;
  /** The code names, space-separated. */
  code: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
  testId: string;
}) {
  const id = useId();
  // raft-ui's checkbox field (Field, FieldItem, FieldLabel); the code name is data under the label, not helper text.
  return (
    <Field className="border-b border-line-hairline px-3.5 py-2.5" data-testid={testId}>
      <FieldItem>
        <Checkbox id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
        <div className="min-w-0 break-words">
          <FieldLabel htmlFor={id}>{children}</FieldLabel>
          <Text.Mono size="meta" variant="note" render={<span />} className="block">{code}</Text.Mono>
        </div>
      </FieldItem>
    </Field>
  );
}

function ScopeLine({ scope, value, disabled, onChange }: {
  scope: RaftOAuthScopeId;
  value: readonly RaftOAuthScopeId[];
  disabled: boolean;
  onChange: (next: RaftOAuthScopeId[]) => void;
}) {
  const { formatMessage } = useIntl();
  const handleChange = useCallback((checked: boolean) => {
    const next = nextDeclaredScopes(value, scope, checked);
    if (next) onChange(next);
  }, [onChange, scope, value]);
  const id = ownAppScopeLineId(scope);
  return (
    <PermissionLine code={scope} checked={value.includes(scope)} disabled={disabled} onCheckedChange={handleChange} testId={`own-app-permission-${scope}`}>
      {id ? formatMessage({ id }) : scope}
    </PermissionLine>
  );
}

function GroupLine({ group, value, disabled, onChange }: {
  group: AppNotificationGroup;
  value: AppNotificationSelection;
  disabled: boolean;
  onChange: (next: AppNotificationSelection) => void;
}) {
  const { formatMessage } = useIntl();
  const handleChange = useCallback((checked: boolean) => onChange(toggleAppNotificationGroup(value, group, checked)), [group, onChange, value]);
  const id = privacyGroupLineId(group);
  return (
    <PermissionLine code={group} checked={value.groups.includes(group)} disabled={disabled} onCheckedChange={handleChange} testId={`own-app-permission-${group}`}>
      {id ? formatMessage({ id }) : group}
    </PermissionLine>
  );
}

const noop = () => {};

/**
 * An App built here's permissions on its Sign-in and permissions tab (v33
 * E2 app-ff-signin): one box per permission, a plain sentence of what it
 * lets the App do, the code name under it. First what it sees of someone
 * who signs in (the declared login scopes: the fixed ones checked and
 * disabled), then, as the detail's Privacy card says them, what it reads
 * without anyone signing in (the installation's data groups). Both are the
 * editor's form, sent by its Save; the editor dialog keeps the scope chips
 * and the group table.
 */
export function OwnAppPermissionsChecklist({ scopes, onScopesChange, groups, onGroupsChange, state, groupsDisabled }: {
  scopes: readonly RaftOAuthScopeId[];
  onScopesChange: (next: RaftOAuthScopeId[]) => void;
  groups: AppNotificationSelection;
  onGroupsChange: (next: AppNotificationSelection) => void;
  /** The App's permissions read: an update waiting for review shows under the list. */
  state: AppNotificationsDeveloperState | null;
  /** The data groups wait for the App's permissions read. */
  groupsDisabled: boolean;
}) {
  const { formatMessage } = useIntl();
  return (
    <div className="stack-y-3" data-testid="own-app-permissions">
      {scopes.includes("agent:read") ? (
        <Text.Sans size="small" variant="muted" render={<p />} data-testid="legacy-agent-login-scope">
          {helperText(formatMessage({ id: "settings.connectedApps.appPermissions.legacyLoginScope" }), { why: "consequence", about: "app permissions" })}
        </Text.Sans>
      ) : null}
      <Card>
        {/* Hairlines between the lines: each draws its bottom edge, and the card clips the last one (no structural selectors). */}
        <div className="-mb-px">
        {OWN_APP_FIXED_PERMISSIONS.map((line) => (
          <PermissionLine key={line.key} code={line.code} checked disabled onCheckedChange={noop} testId={`own-app-permission-${line.key}`}>
            {formatMessage({ id: line.id })}
          </PermissionLine>
        ))}
        {OWN_APP_OPTIONAL_SCOPES.map((scope) => <ScopeLine key={scope} scope={scope} value={scopes} disabled={false} onChange={onScopesChange} />)}
        </div>
      </Card>
      {/* As the detail's Privacy card says it. */}
      <Text.Sans size="small" variant="note" render={<p />} className="pt-2">{formatMessage({ id: "apps.detail.privacy.reads.title" })}</Text.Sans>
      <Card>
        <div className="-mb-px">
        {APP_NOTIFICATION_GROUPS.map((group) => <GroupLine key={group} group={group} value={groups} disabled={groupsDisabled} onChange={onGroupsChange} />)}
        </div>
      </Card>
      <DeveloperAppPermissionsPending state={state} />
    </div>
  );
}
