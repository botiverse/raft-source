import { useIntl } from "react-intl";
import { Globe } from "lucide-react";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import EmptyState from "../../components/ui/EmptyState";
import { browserTabLabel } from "./browserTabsStore";
import type { BrowserTab } from "./browserTabsStore";
import { DesktopBrowserView } from "./DesktopBrowserView";
import { useNewTabApps, useNewTabRecent } from "./newTabData";
import { NewTabPage } from "./NewTabPage";

/**
 * A built-in browser tab's page, below its rows (BrowserToolRow, BrowserTabNotices): the page in the shell's native
 * view (DesktopBrowserView), full-bleed. An empty tab shows the new-tab page (the server's Apps and the pages opened
 * recently) where it has something to offer, else a line in the page's place. One definition wherever such a tab
 * shows (BrowserPanel beside a conversation; a page tab under workspace tabs reuses it as it is, design 第 9.1 版 +
 * Kirby b350fffb, "工具行 = 今天的标题栏"). `conversationId` is the browser's owner; `shown` false: the page tab is
 * hidden (DesktopBrowserView puts its view away).
 */
export function BrowserTabPage({ bridge, conversationId, tab, shown = true }: { bridge: DesktopWebPreviewTabsBridge; conversationId: string; tab: BrowserTab; shown?: boolean }) {
  const { formatMessage } = useIntl();
  const newTabApps = useNewTabApps();
  const newTabRecent = useNewTabRecent(conversationId);
  const empty = tab.url === null && !tab.askedUrl;
  return (
    // A page is full-bleed: cut on a hard line where a clipped column ends (index.css Rule 2).
    <div className="min-h-0 flex-1 overflow-hidden" data-clip-edge={empty ? undefined : "cut"}>
      <DesktopBrowserView bridge={bridge} conversationId={conversationId} tabId={tab.id} title={browserTabLabel(tab) ?? formatMessage({ id: "webPreview.newTab" })} shown={shown}>
        {empty && (newTabApps.length > 0 || newTabRecent.length > 0) ? (
          <NewTabPage apps={newTabApps} recent={newTabRecent} conversationId={conversationId} tabId={tab.id} />
        ) : empty ? (
          <div className="flex size-full items-center justify-center px-(--column-margin)" data-testid="web-preview-empty-tab">
            <EmptyState
              icon={<Globe size={36} />}
              title={formatMessage({ id: "webPreview.newTab" })}
              titleHeading="h3"
            />
          </div>
        ) : undefined}
      </DesktopBrowserView>
    </div>
  );
}
