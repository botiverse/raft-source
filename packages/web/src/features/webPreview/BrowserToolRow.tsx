import type { ReactNode } from "react";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { BrowserAddressBar } from "./BrowserAddressBar";
import { BrowserFindBar } from "./BrowserFindBar";
import { useBrowserTabsStore } from "./browserTabsStore";
import type { BrowserTab } from "./browserTabsStore";
import { hasBrowserFind } from "./browserViews";

/**
 * The rows under a built-in browser tab's head, for the tab in front, one definition wherever such a tab shows
 * (BrowserPanel beside a conversation; a page tab under workspace tabs reuses them as they are, design 第 9.1 版
 * + Kirby b350fffb, "工具行 = 今天的标题栏"):
 *
 * - BrowserToolRow: the address row (BrowserAddressBar; its Cmd/Ctrl+L, the shell's address key, reaches it through
 *   the store's `addressFocus` for `conversationId`; `trailing`, a page tab's ⋯, at its end), then the find row while a
 *   search of the page is open
 *   (BrowserFindBar). Mounted per tab (keyed by the tab), so an empty tab opens with the field focused.
 * - BrowserTabNotices (its own file, which the main area's App page loads up front): the tab's device prompt and
 *   what the shell refused it, under the rows, above the page.
 * - useBrowserFindKeys (useBrowserFindKeys.ts): the find keys pressed with the keyboard in Raft's part of the tab (the address field, the
 *   find field) rather than in the page.
 *
 * `conversationId` is the browser's owner: the conversation, or the rail's owner for an App's page.
 */
export function BrowserToolRow({ bridge, conversationId, tab, trailing }: { bridge: DesktopWebPreviewTabsBridge; conversationId: string; tab: BrowserTab; trailing?: ReactNode }) {
  const find = useBrowserTabsStore((s) => s.find[conversationId]);
  const canFind = hasBrowserFind(bridge);
  return (
    <>
      <BrowserAddressBar key={tab.id} bridge={bridge} conversationId={conversationId} tab={tab} trailing={trailing} />
      {canFind && find && find.tabId === tab.id && tab.url !== null ? (
        <BrowserFindBar key={tab.id} conversationId={conversationId} find={find} />
      ) : null}
    </>
  );
}
