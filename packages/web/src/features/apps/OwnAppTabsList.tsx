import { TabsLabel, TabsList, TabsTab } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { OWN_APP_TABS } from "./ownAppTabs";

const TAB_LABEL_ID = {
  overview: "apps.detail.own.tab.overview",
  profile: "apps.detail.own.tab.profile",
  access: "apps.detail.own.tab.access",
  cards: "apps.detail.own.tab.cards",
  sharing: "apps.detail.own.tab.sharing",
} as const;

/**
 * The tab row of an App built here (`ownAppTabs.ts`): raft-ui's TabsList,
 * underlined (a row in a panel already rich in colour), on one line that
 * scrolls sideways when the panel is narrow (a phone), never widening it.
 * The detail's Tabs hold it and the selected tab's panel (ConnectedAppDetail's `tabs`).
 */
export function OwnAppTabsList({ appName }: { appName: string }) {
  const { formatMessage } = useIntl();
  return (
    <TabsList variant="underline" aria-label={formatMessage({ id: "apps.detail.own.tabs.label" }, { app: appName })} data-testid="connected-app-own-tabs">
      {OWN_APP_TABS.map((tab) => (
        <TabsTab key={tab} value={tab} data-testid={`connected-app-own-tab-${tab}`}>
          <TabsLabel>{formatMessage({ id: TAB_LABEL_ID[tab] })}</TabsLabel>
        </TabsTab>
      ))}
    </TabsList>
  );
}
