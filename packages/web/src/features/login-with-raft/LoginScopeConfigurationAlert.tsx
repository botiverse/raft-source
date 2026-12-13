import { useIntl } from "react-intl";

/**
 * The App asked for scopes it may not request (unsupported, not granted, or both): the login can't continue.
 * One line for every reason: the person signing in can only contact the App's developer, and which scopes it asked for.
 */
export function LoginScopeConfigurationAlert({
  appName,
  scopeList,
}: {
  appName: string;
  /** The refused scopes, comma-joined. */
  scopeList: string;
}) {
  const { formatMessage } = useIntl();
  return (
    <div
      role="alert"
      data-testid="oauth-scope-configuration-error"
      className="mt-4 rounded-container border border-line-hairline bg-warning-soft p-4 text-foreground"
    >
      <div className="text-callout font-bold">
        {formatMessage({ id: "pages.humanLogin.scopeConfigurationTitle" })}
      </div>
      <p className="mt-1 text-callout">
        {formatMessage({ id: "pages.humanLogin.scopeConfigurationBody" }, { appName, scopes: scopeList })}
      </p>
    </div>
  );
}
