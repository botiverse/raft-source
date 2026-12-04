import { useCallback } from "react";
import { useIntl } from "react-intl";
import { Checkbox } from "@botiverse/raft-ui";
import { scopeDescription } from "../integrations/appPermissionCopy";
import { isVisibleOAuthScope } from "../../lib/oauthScopePresentation";

/**
 * A permission in plain words (App detail v6): what the scope lets the App do, never its raw name,
 * since the sentence is what someone reads before approving. A scope this build has no words for
 * shows its raw name, so nothing is hidden.
 */
export function PlainScope({ scope }: { scope: string }) {
  const { formatMessage } = useIntl();
  if (!isVisibleOAuthScope(scope)) {
    return <span className="break-all font-mono text-mono-meta text-foreground">{scope}</span>;
  }
  return <span className="text-callout text-foreground" data-scope={scope}>{scopeDescription(scope, formatMessage)}</span>;
}

export function GrantScopeCheckbox({
  scope,
  checked,
  onToggle,
}: {
  scope: string;
  checked: boolean;
  onToggle: (scope: string, checked: boolean) => void;
}) {
  const handleCheckedChange = useCallback((next: boolean) => onToggle(scope, next), [onToggle, scope]);
  return (
    <label className="flex min-h-8 items-start gap-2 py-1">
      <Checkbox checked={checked} onCheckedChange={handleCheckedChange} className="mt-0.5 shrink-0" />
      <PlainScope scope={scope} />
    </label>
  );
}
