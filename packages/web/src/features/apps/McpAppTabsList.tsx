import { TabsLabel, TabsList, TabsTab } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import type { McpAppTab } from "./mcpAppTabs";

const TAB_LABEL_ID = {
  overview: "apps.detail.own.tab.overview",
  sharing: "apps.detail.own.tab.sharing",
} as const;

/**
 * The tab row of an MCP App's details (`mcpAppTabs.ts`): the same raft-ui TabsList as an App built
 * here (OwnAppTabsList: underlined, one line that scrolls sideways on a phone). The detail's Tabs
 * hold it and the selected tab's panel (ConnectedAppDetail's `tabs`).
 */
export function McpAppTabsList({ appName, tabs }: { appName: string; tabs: readonly McpAppTab[] }) {
  const { formatMessage } = useIntl();
  return (
    <TabsList variant="underline" aria-label={formatMessage({ id: "apps.detail.own.tabs.label" }, { app: appName })} data-testid="mcp-app-tabs">
      {tabs.map((tab) => (
        <TabsTab key={tab} value={tab} data-testid={`mcp-app-tab-${tab}`}>
          <TabsLabel>{formatMessage({ id: TAB_LABEL_ID[tab] })}</TabsLabel>
        </TabsTab>
      ))}
    </TabsList>
  );
}
