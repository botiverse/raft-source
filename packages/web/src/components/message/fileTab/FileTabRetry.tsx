import { useIntl } from "react-intl";
import { Button, EmptyState, EmptyStateActions, EmptyStateContent, EmptyStateTitle } from "@botiverse/raft-ui";

/** A file tab whose preview got no response (tabs-and-panes.md, Can't open: retry): said in place, with Try again. */
export function FileTabRetry({ onRetry }: { onRetry: () => void }) {
  const { formatMessage } = useIntl();
  return (
    <EmptyState className="flex-1" data-testid="file-tab-retry">
      <EmptyStateContent>
        <EmptyStateTitle>{formatMessage({ id: "workspace.tabs.fileLoadFailed" })}</EmptyStateTitle>
      </EmptyStateContent>
      <EmptyStateActions>
        <Button variant="outline" size="md" type="button" onClick={onRetry}>{formatMessage({ id: "workspace.tabs.retry" })}</Button>
      </EmptyStateActions>
    </EmptyState>
  );
}
