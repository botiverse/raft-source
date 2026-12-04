import { Badge, Card, DescriptionDetails, DescriptionItem, DescriptionList, DescriptionTerm } from "@botiverse/raft-ui";
import { useId } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { MCP_AUTH_KIND_MESSAGE_ID } from "../../components/settings/mcpApps/McpAuthKindLabel";
import type { McpAppView } from "../../components/settings/mcpApps/mcpAppApi";
import { CONNECTED_APP_CATEGORY_LABEL_ID } from "./connected-apps/connectedAppCatalog";
import type { ConnectedAppCategory } from "./connected-apps/connectedAppTypes";

/** The cells after the address: the last takes what its row has left (two columns in the panel, three once wide). */
function lastCellSpan(count: number): string {
  const narrow = count % 2 === 1 ? "col-span-2" : "";
  const wide = count % 3 === 1 ? "@xl:col-span-3" : count % 3 === 2 ? "@xl:col-span-2" : "";
  return `${narrow} ${wide}`.trim();
}

const CELL = "min-w-0 border-e border-b border-line-hairline px-3.5 py-2.5";

/**
 * An MCP App's Basic information (App detail v6's 基础信息 for a connected service; #wg-apps-ux:#23): Basic
 * information's grid with where it connects. The head already says who makes it and links its website.
 *
 * - MCP server: the address, whole (where the data goes; everyone sees it), the first row on its own, with
 *   Maintained by Raft for a server Raft maintains.
 * - Sign-in: how it signs in, and an API key's header names.
 * - Transport and Protocol version (once the server has told it), for App managers only (who set the server up).
 * - Category.
 */
export function McpAppServerInformation({ view, canManage, category }: { view: McpAppView; canManage: boolean; category: ConnectedAppCategory }) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const { server } = view;
  const cells: { key: string; term: string; value: ReactNode }[] = [
    {
      key: "sign-in",
      term: formatMessage({ id: "settings.mcpApp.server.signIn" }),
      value: (
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span>{formatMessage({ id: MCP_AUTH_KIND_MESSAGE_ID[server.authKind] })}</span>
          {server.authKind === "headers" && server.requiredHeaderNames.length > 0 ? (
            <span className="font-mono text-mono-meta break-all" data-testid="mcp-app-required-headers">{server.requiredHeaderNames.join(", ")}</span>
          ) : null}
        </span>
      ),
    },
    ...(canManage ? [{
      key: "transport",
      term: formatMessage({ id: "settings.mcpApp.server.transport" }),
      value: formatMessage({ id: "settings.mcpApp.server.transportStreamableHttp" }),
    }] : []),
    // Its own cell, labelled: a bare "2025-06-18" reads as a date.
    ...(canManage && server.serverInfo?.protocolVersion ? [{
      key: "protocol-version",
      term: formatMessage({ id: "settings.mcpApp.server.protocolVersion" }),
      value: <span className="font-mono text-mono-meta">{server.serverInfo.protocolVersion}</span>,
    }] : []),
    { key: "category", term: formatMessage({ id: "apps.detail.category" }), value: formatMessage({ id: CONNECTED_APP_CATEGORY_LABEL_ID[category] ?? "settings.connectedApps.categoryOther" }) },
  ];
  return (
    <section aria-labelledby={titleId} className="@container stack-y-3" data-testid="connected-app-information">
      <h3 id={titleId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "apps.detail.basicInfo" })}</h3>
      <Card>
        {/* Hairlines between the cells: each draws its end and bottom edge, and the card clips the outer ones. */}
        <DescriptionList className="-me-px -mb-px grid grid-cols-2 gap-0 @xl:grid-cols-3">
          <DescriptionItem className={`col-span-2 @xl:col-span-3 ${CELL}`} data-testid="connected-app-information-mcp-server">
            <DescriptionTerm>{formatMessage({ id: "settings.mcpApp.server.serverTerm" })}</DescriptionTerm>
            <DescriptionDetails className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-mono text-mono-meta break-all" data-testid="mcp-server-url-locked">{server.endpointUrl}</span>
              {view.source.maintainedByRaft ? <Badge variant="success">{formatMessage({ id: "settings.connectedApps.mcp.maintainedByRaft" })}</Badge> : null}
            </DescriptionDetails>
          </DescriptionItem>
          {cells.map((cell, index) => (
            <DescriptionItem key={cell.key} className={`${CELL} ${index === cells.length - 1 ? lastCellSpan(cells.length) : ""}`.trim()} data-testid={`connected-app-information-${cell.key}`}>
              <DescriptionTerm>{cell.term}</DescriptionTerm>
              <DescriptionDetails>{cell.value}</DescriptionDetails>
            </DescriptionItem>
          ))}
        </DescriptionList>
      </Card>
    </section>
  );
}
