import { Button, Text, helperText } from "@botiverse/raft-ui";
import { useId } from "react";
import { useIntl } from "react-intl";
import { ConnectedAppEditorActionRow } from "./connected-apps/ConnectedAppEditorActionRow";

/**
 * The end of an installed App's details (App detail v6): "Remove from
 * {server}", one line on what that does, and "Remove {app}", which asks
 * first (AppRemoveDialog). Laid out as the editor's delete row
 * (ConnectedAppEditorActionRow): the text, and the button at the row's end.
 * For another Server's App (an App built here is deleted from its editor) and
 * for owners and admins only; the caller decides. An MCP App added from Raft's
 * list ends its details with the same section.
 */
export function AppRemoveSection({
  appName,
  serverName,
  cardsRespond = false,
  accounts = false,
  busy,
  testId,
  sectionTestId = "app-remove-section",
  onRemove,
}: {
  appName: string;
  serverName: string;
  /** Its card buttons answer a press here now: its cards stop responding too. */
  cardsRespond?: boolean;
  /** An MCP App with accounts: they are disconnected too. */
  accounts?: boolean;
  /** The removal is running. */
  busy: boolean;
  testId?: string;
  sectionTestId?: string;
  onRemove: () => void;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} data-testid={sectionTestId}>
      <ConnectedAppEditorActionRow
        wrapAction
        title={<h3 id={titleId}>{formatMessage({ id: "apps.detail.remove.title" }, { server: serverName })}</h3>}
        description={(
          <Text.Sans size="small" variant="muted">
            {helperText(formatMessage({ id: accounts ? "apps.detail.remove.descriptionAccounts" : cardsRespond ? "apps.detail.remove.descriptionCards" : "apps.detail.remove.description" }), { why: "consequence", about: "App" })}
          </Text.Sans>
        )}
        action={(
          <Button type="button" variant="danger" size="md" className="min-w-0 max-w-full" disabled={busy} onClick={onRemove} data-testid={testId}>
            <span className="truncate">{busy ? formatMessage({ id: "apps.detail.remove.removing" }) : formatMessage({ id: "apps.detail.remove.button" }, { app: appName })}</span>
          </Button>
        )}
      />
    </section>
  );
}
