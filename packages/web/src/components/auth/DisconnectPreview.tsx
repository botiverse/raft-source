import { ListRow, ListRowBody, ListRowGroup, ListRowSubtitle, ListRowTitle } from "@botiverse/raft-ui";
import type { SecurityRevokePreview } from "@botiverse/raft-shared";
import { useIntl } from "react-intl";

import type { MessageId } from "../../i18n/messages/en";
import Banner from "../ui/Banner";
import type { PasswordDisconnectPreviewState } from "./useDisconnectPreview";

/**
 * What the action disconnects, named (#triage:#605): "This will disconnect:",
 * one row per Computer (its server and how many agents stop), and how to
 * reconnect. Agent keys are not shown: they are not a concept people see, so
 * an answer with only agent keys shows nothing, as when nothing is affected.
 */
export function DisconnectPreviewList({ preview }: { preview: SecurityRevokePreview }) {
  const { formatMessage } = useIntl();
  if (preview.computers.length === 0) return null;
  return (
    <div className="stack-y-2" data-testid="disconnect-preview">
      <p className="font-semibold">{formatMessage({ id: "auth.disconnectPreview.title" })}</p>
      <ListRowGroup data-testid="disconnect-preview-rows">
        {preview.computers.map((computer) => (
          <ListRow key={computer.id} variant="plain" interactive={false} data-testid="disconnect-preview-computer">
            <ListRowBody>
              <ListRowTitle>{computer.name}</ListRowTitle>
              <ListRowSubtitle>
                {formatMessage({ id: "auth.disconnectPreview.computerDetail" }, { server: computer.serverName, agents: computer.agentCount })}
              </ListRowSubtitle>
            </ListRowBody>
          </ListRow>
        ))}
      </ListRowGroup>
      <p data-testid="disconnect-preview-reconnect">{formatMessage({ id: "auth.disconnectPreview.reconnect" })}</p>
    </div>
  );
}

/**
 * A password change's or reset's warning above its submit. While the preview
 * is read, or when it could not be, the general line (`generalId`) as before;
 * once read, that it signs you out everywhere (`everywhereId`) and, when
 * something would stop, a warning naming it; or, when the server withheld
 * the names (a reset link of a person with two-step verification on), how
 * many Computers and agents stop, to see which after signing in. Agent keys
 * alone count as nothing affected.
 */
export function PasswordDisconnectNotice({ preview, generalId, everywhereId, density, className }: {
  preview: PasswordDisconnectPreviewState;
  generalId: MessageId;
  everywhereId: MessageId;
  density?: "sm" | "md";
  className?: string;
}) {
  const { formatMessage } = useIntl();
  if (!preview) {
    return <Banner intent="info" density={density} className={className} data-testid="password-disconnect-general">{formatMessage({ id: generalId })}</Banner>;
  }
  if ("withheld" in preview) {
    if (preview.computers === 0) {
      return <Banner intent="info" density={density} className={className} data-testid="password-disconnect-none">{formatMessage({ id: everywhereId })}</Banner>;
    }
    return (
      <Banner intent="warning" density={density} className={className} live={false} title={formatMessage({ id: everywhereId })} data-testid="password-disconnect-totals">
        <div className="stack-y-2">
          <p>{formatMessage({ id: "auth.disconnectPreview.totals" }, { computers: preview.computers, agents: preview.agents })}</p>
          <p>{formatMessage({ id: "auth.disconnectPreview.reconnect" })}</p>
        </div>
      </Banner>
    );
  }
  if (preview.computers.length === 0) {
    return <Banner intent="info" density={density} className={className} data-testid="password-disconnect-none">{formatMessage({ id: everywhereId })}</Banner>;
  }
  return (
    <Banner intent="warning" density={density} className={className} live={false} title={formatMessage({ id: everywhereId })} data-testid="password-disconnect-named">
      <DisconnectPreviewList preview={preview} />
    </Banner>
  );
}
