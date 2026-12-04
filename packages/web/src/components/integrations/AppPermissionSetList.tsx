// The login scopes and data groups an install or an approved update records.
// Every surface that sends `expected_scopes` / `expected_groups`
// shows the same set here first, so what the admin reads is what the server
// records. Nothing is filtered: a scope or group this build has no copy for is
// listed by its raw name rather than dropped.
//
// Raft Design System › Built from existing parts › Authorization: the
// requested permissions as a DescriptionList.

import { useIntl } from "react-intl";
import {
  DescriptionDetails,
  DescriptionItem,
  DescriptionList,
  DescriptionTerm,
  InlineCode,
} from "@botiverse/raft-ui";
import { groupCopy, scopeDescription } from "./appPermissionCopy";

function uniqueValues(values: readonly string[] | null | undefined): string[] {
  return [...new Set(values ?? [])];
}

export function AppPermissionSetList({
  scopes,
  groups,
  testId = "app-permission-set",
  className,
}: {
  /** Absent reads as none (an older card or response), never as "unknown". */
  scopes: readonly string[] | null | undefined;
  groups: readonly string[] | null | undefined;
  testId?: string;
  className?: string;
}) {
  const { formatMessage } = useIntl();
  const none = formatMessage({ id: "appPermissionSet.none" });

  const scopeRows = uniqueValues(scopes).map((scope) => ({
    key: scope,
    name: <InlineCode>{scope}</InlineCode>,
    description: scopeDescription(scope, formatMessage),
  }));
  const groupRows = uniqueValues(groups).map((group) => {
    const { label, summary } = groupCopy(group, formatMessage);
    return {
      key: group,
      name: label !== null ? <span className="font-semibold text-foreground">{label}</span> : <InlineCode>{group}</InlineCode>,
      description: summary,
    };
  });

  const renderRows = (kind: "scope" | "group", rows: typeof scopeRows) => (
    rows.length === 0 ? (
      <span className="text-foreground-hint">{none}</span>
    ) : (
      <ul className="stack-y-2">
        {rows.map((row) => (
          <li key={row.key} data-app-permission-kind={kind} data-app-permission-value={row.key}>
            <div className="flex flex-wrap items-center gap-1.5">{row.name}</div>
            <div className="mt-0.5 text-footnote text-foreground-muted">{row.description}</div>
          </li>
        ))}
      </ul>
    )
  );

  return (
    // Each value carries a description line, so the facts need more air than
    // the list's default 2px row gap.
    <DescriptionList direction="horizontal" className={className ? `gap-y-3 ${className}` : "gap-y-3"} data-testid={testId}>
      <DescriptionItem>
        <DescriptionTerm>{formatMessage({ id: "appPermissionSet.loginScopes" })}</DescriptionTerm>
        <DescriptionDetails>{renderRows("scope", scopeRows)}</DescriptionDetails>
      </DescriptionItem>
      <DescriptionItem>
        <DescriptionTerm>{formatMessage({ id: "appPermissionSet.dataAccess" })}</DescriptionTerm>
        <DescriptionDetails>{renderRows("group", groupRows)}</DescriptionDetails>
      </DescriptionItem>
    </DescriptionList>
  );
}
