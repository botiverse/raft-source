import { useCallback, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useIntl } from "react-intl";
import type { MarketplaceMcpListing, McpAppListItem } from "@botiverse/raft-shared";
import type { McpAppView } from "../../components/settings/mcpApps/mcpAppApi";
import { showToast } from "../../components/toastBridge";
import { AddServiceDialog } from "./AddServiceDialog";
import type { AddServiceSource } from "./AddServiceDialog";
import { McpAppDetail } from "./McpAppDetail";
import type { McpAppTab } from "./mcpAppTabs";
import type { AppDetailAddressTarget } from "./useAppDetailAddress";
import type { OpenAppDetail } from "./useOpenAppDetail";

/**
 * The Apps page's MCP Apps (#wg-apps-ux:#21): an existing one's details are the page's one open
 * detail (`kind: "mcp"`, McpAppDetail, in the side panel as every other App's) with its address
 * (`?mcp_app=<id>`, `&app_tab=` for a tab after Overview); a tab is written in place, never a Back
 * step. App managers open them; while MCP App accounts are on (`canOpen`) a member does too,
 * read-only but for their own accounts (R15). Adding one is a dialog (AddServiceDialog, v33 B1):
 * Add ▸ Connect with an MCP URL checks the address first; Discover's Add of a connected service asks
 * the account type and agents. Either makes the App at its Sign in (or Add) and hands it over to
 * its details.
 */
export function useMcpAppDetails({
  canManage,
  canOpen,
  openDetail,
  setOpenDetail,
  addressed,
  openAddress,
  closeDetail,
  apps,
  reloadApps,
  onChanged,
  onError,
  onShowYours,
  personalAccounts,
}: {
  canManage: boolean;
  canOpen: boolean;
  openDetail: OpenAppDetail | null;
  setOpenDetail: Dispatch<SetStateAction<OpenAppDetail | null>>;
  addressed: boolean;
  openAddress: (target: AppDetailAddressTarget, options?: { replace?: boolean }) => void;
  closeDetail: () => void;
  /** This Server's MCP Apps (`GET /mcp/apps`): a detail's head while its view is read. */
  apps: readonly McpAppListItem[];
  reloadApps: () => Promise<void>;
  /** An App was added, changed or removed: the page's other lists read again. */
  onChanged: () => void;
  /** The page's banner ("" clears it). */
  onError: (message: string) => void;
  /** An App added by its URL: its details open on Yours. */
  onShowYours: () => void;
  /** The Server flag `mcp_personal_accounts`: the add dialog offers My account. */
  personalAccounts: boolean;
}) {
  const { formatMessage } = useIntl();
  const [adding, setAdding] = useState<AddServiceSource | null>(null);
  const open = useCallback((appId: string, tab: McpAppTab = "overview") => {
    if (!canOpen) return;
    onError("");
    setOpenDetail({ kind: "mcp", appId, tab });
    if (addressed) openAddress({ kind: "mcp", id: appId, tab });
  }, [addressed, canOpen, onError, openAddress, setOpenDetail]);
  // The card, and its step (Sign in again, Sign in, Add key): the App's Overview, its Accounts first, where the
  // account's own Sign in again or Connect account is (#wg-apps-ux:#51 reuses them).
  const openApp = useCallback((app: { id: string }) => open(app.id), [open]);
  const shown = openDetail?.kind === "mcp" && canOpen ? openDetail : null;
  const changeTab = useCallback((tab: McpAppTab) => {
    if (!shown) return;
    setOpenDetail({ ...shown, tab });
    if (addressed) openAddress({ kind: "mcp", id: shown.appId, tab }, { replace: true });
  }, [addressed, openAddress, setOpenDetail, shown]);
  const changed = useCallback(() => {
    void reloadApps();
    onChanged();
  }, [onChanged, reloadApps]);
  // Add ▸ Connect with an MCP URL.
  const startCreating = useCallback(() => {
    onError("");
    setAdding({ kind: "url" });
  }, [onError]);
  // Discover's Add of a connected service (its card's, or its listing's details').
  const startAddingListing = useCallback((listing: MarketplaceMcpListing) => {
    onError("");
    setAdding({ kind: "listing", listing });
  }, [onError]);
  const stopAdding = useCallback(() => setAdding(null), []);
  // Made (signed in, or to sign in on its page): its details, whose Overview starts with its Accounts while it needs one.
  // One added by its URL shows on Yours; one from Discover keeps the page on Discover, its details in the listing's place.
  const added = useCallback((view: McpAppView, signedIn: boolean) => {
    const fromUrl = adding?.kind === "url";
    setAdding(null);
    showToast({
      type: "success",
      data: { hasIcon: false },
      title: signedIn || view.server.authKind === "none"
        ? formatMessage({ id: "apps.addService.added" }, { app: view.profile.name })
        : formatMessage({ id: "apps.addService.addedNeedsAccount" }, { app: view.profile.name }),
    });
    changed();
    if (fromUrl) onShowYours();
    open(view.id);
  }, [adding?.kind, changed, formatMessage, onShowYours, open]);
  // Removed (or deleted): the details close and the list drops it.
  const deleted = useCallback(() => {
    closeDetail();
    changed();
  }, [changed, closeDetail]);
  const render = (serverName: string) => (
    <>
      {shown ? (
        <McpAppDetail
          appId={shown.appId}
          listItem={apps.find((app) => app.id === shown.appId) ?? null}
          tab={shown.tab}
          onTabChange={changeTab}
          canManage={canManage}
          serverName={serverName}
          onClose={closeDetail}
          onChanged={changed}
          onDeleted={deleted}
        />
      ) : null}
      {/* Adding one (App managers only). */}
      {adding && canManage ? <AddServiceDialog source={adding} personalAccounts={personalAccounts} onAdded={added} onClose={stopAdding} /> : null}
    </>
  );
  return { shown, openApp, startCreating, startAddingListing, render };
}
