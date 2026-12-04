import { useIntl } from "react-intl";
import { Spinner } from "@botiverse/raft-ui";

/**
 * The Public Server page before its server is in. App.tsx shows the same while
 * the page's code loads (the page is outside the first download), so a visitor
 * sees one loading state, not two.
 */
export function PublicServerLoading() {
  const { formatMessage } = useIntl();
  return (
    <div className="flex min-h-screen items-center justify-center bg-layer-sidebar" data-testid="public-server-loading">
      <Spinner size="lg" aria-label={formatMessage({ id: "common.loadingLabel" })} />
    </div>
  );
}
