import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { BrowserBlockedNotice } from "./BrowserBlockedNotice";
import { BrowserPermissionPrompt } from "./BrowserPermissionPrompt";
import type { BrowserTab } from "./browserTabsStore";

/**
 * The tab's device prompt (BrowserPermissionPrompt) and what the shell refused it (BrowserBlockedNotice), under a
 * built-in browser tab's rows, above its page: one definition wherever such a tab shows (BrowserPanel beside a
 * conversation, under BrowserToolRow; the App's page in the main area, under its own head, RailAppPage; a page tab
 * under workspace tabs). `conversationId` is the browser's owner: the conversation, or the rail's owner for an App.
 */
export function BrowserTabNotices({ bridge, conversationId, tab }: { bridge: DesktopWebPreviewTabsBridge; conversationId: string; tab: BrowserTab }) {
  return (
    <>
      {tab.permissionPrompt && bridge.answerPermission ? (
        <BrowserPermissionPrompt key={tab.permissionPrompt.id} bridge={bridge} tabId={tab.id} prompt={tab.permissionPrompt} />
      ) : null}
      {tab.blocked && tab.blocked.at !== tab.blockedDismissedAt ? (
        <BrowserBlockedNotice key={tab.blocked.at} conversationId={conversationId} tab={tab} blocked={tab.blocked} />
      ) : null}
    </>
  );
}
