import { ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowIcon, ListRowTitle, Text } from "@botiverse/raft-ui";
import { Wrench } from "lucide-react";
import { useId } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";

/**
 * "What it does in Raft", the body of an installed App's detail (App detail
 * v6), right after its intro: one row per thing the App adds to Raft (its
 * bot, its card buttons, its link previews, its agent tools), each with what
 * it is and its switch or button together. The rows are grouped by who
 * decides (`ConnectedAppInRaftGroup`): "For the whole server" (owners and
 * admins: the bot and card buttons) and "Only for you" (each person's own
 * link previews, which an admin can neither see nor change for anyone else).
 * Groups 12px apart under the one heading (Raft DS › ListRow › More than one
 * group in a section).
 */
export function ConnectedAppInRaftSection({ children }: { children: ReactNode }) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="stack-y-3" data-testid="connected-app-in-raft">
      <h3 id={titleId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "apps.detail.inRaft.title" })}</h3>
      {children}
    </section>
  );
}

/** One group of the section: its heading (who decides) over its rows, and a line under them (`note`). */
export function ConnectedAppInRaftGroup({ who, note, children }: { who: "server" | "you"; note?: ReactNode; children: ReactNode }) {
  const { formatMessage } = useIntl();
  const headingId = useId();
  return (
    <div role="group" aria-labelledby={headingId} className="stack-y-1.5" data-testid={`connected-app-in-raft-${who}`}>
      <Text.Sans size="group" id={headingId}>
        {formatMessage({ id: who === "server" ? "apps.detail.inRaft.serverGroup" : "apps.detail.inRaft.yoursGroup" })}
      </Text.Sans>
      <ListRowGroup>{children}</ListRowGroup>
      {note}
    </div>
  );
}

/**
 * The agent tools row: agents use the App for people. Nothing to switch here:
 * which agents can is "Who can use it", under this section.
 */
export function ConnectedAppAgentToolsRow({ appName }: { appName: string }) {
  const { formatMessage } = useIntl();
  return (
    <ListRow variant="plain" interactive={false} data-testid="connected-app-agent-tools-row">
      <ListRowIcon><Wrench /></ListRowIcon>
      <ListRowBody>
        <ListRowTitle>{formatMessage({ id: "apps.detail.inRaft.tools.title" })}</ListRowTitle>
        <ListRowDescription wrap>{formatMessage({ id: "apps.detail.inRaft.tools.description" }, { app: appName })}</ListRowDescription>
      </ListRowBody>
    </ListRow>
  );
}
