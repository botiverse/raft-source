import { useCallback, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useIntl } from "react-intl";
import type { MarketplaceMcpListing, McpAppListItem } from "@botiverse/raft-shared";
import api from "../../api/client";
import { McpAppEditor } from "../../components/settings/mcpApps/McpAppEditor";
import { mcpAppErrorMessage, profilePayload } from "../../components/settings/mcpApps/mcpAppApi";
import type { McpAppView } from "../../components/settings/mcpApps/mcpAppApi";
import { showToast } from "../../components/toastBridge";
import { McpAppDetail } from "./McpAppDetail";
import type { McpAppTab } from "./mcpAppTabs";
import type { AppDetailAddressTarget } from "./useAppDetailAddress";
import type { OpenAppDetail } from "./useOpenAppDetail";

/**
 * The Apps page's MCP Apps (#wg-apps-ux:#21): an existing one's details are the page's one open
 * detail (`kind: "mcp"`, McpAppDetail, in the side panel as every other App's) with its address
 * (`?mcp_app=<id>`, `&app_tab=` for a tab after Overview); a tab is written in place, never a Back
 * step. App managers open them; while MCP App accounts are on (`canOpen`) a member does too,
 * read-only but for their own accounts (R15). The new-App form (Add App ▸ Add a Custom MCP App)
 * stays a dialog and hands the App it made over to its details. Discover's Add makes one from
 * Raft's listing in one step and opens its details on Accounts.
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
  onBrowseMarketplace,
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
  /** A new App's details open on Yours. */
  onShowYours: () => void;
  /** The new-App form's Browse Marketplace: Discover. */
  onBrowseMarketplace: () => void;
}) {
  const { formatMessage } = useIntl();
  const [creating, setCreating] = useState(false);
  const open = useCallback((appId: string, tab: McpAppTab = "overview") => {
    if (!canOpen) return;
    onError("");
    setOpenDetail({ kind: "mcp", appId, tab });
    if (addressed) openAddress({ kind: "mcp", id: appId, tab });
  }, [addressed, canOpen, onError, openAddress, setOpenDetail]);
  const openApp = useCallback((app: { id: string }) => open(app.id), [open]);
  // A card's Sign in or View: the App's Overview, its Accounts first.
  const openAccounts = useCallback((app: { id: string }) => {
    if (canManage) open(app.id);
  }, [canManage, open]);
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
  const startCreating = useCallback(() => {
    onError("");
    setCreating(true);
  }, [onError]);
  const stopCreating = useCallback(() => setCreating(false), []);
  const browseMarketplace = useCallback(() => {
    setCreating(false);
    onBrowseMarketplace();
  }, [onBrowseMarketplace]);
  // A new App made by its URL: its details, whose Overview starts with its Accounts while it needs one.
  const created = useCallback((view: McpAppView) => {
    setCreating(false);
    changed();
    onShowYours();
    open(view.id);
  }, [changed, onShowYours, open]);
  // Removed (or deleted): the details close and the list drops it.
  const deleted = useCallback(() => {
    closeDetail();
    changed();
  }, [changed, closeDetail]);
  // Discover's Add of a connected service, in one step: the App is made from the Raft template (its profile is the
  // listing's), then its details open on Overview, whose Accounts come first, where a template's sign-in is added (in its listing's place if
  // that was open). One add at a time, and its failure where its Add was pressed (`useDiscoverDetail`): null once
  // made, else what failed, never the page's banner.
  const addFromListing = useCallback(async (listing: MarketplaceMcpListing): Promise<string | null> => {
    try {
      const { data } = await api.post<McpAppView>("/mcp/apps", {
        source: { kind: "template", templateKey: listing.templateKey },
        profile: profilePayload({
          name: listing.name,
          description: listing.description ?? "",
          homepageUrl: listing.homepageUrl,
          category: listing.category,
          whenToUse: "",
        }),
      });
      showToast({
        type: "success",
        data: { hasIcon: false },
        title: formatMessage(
          { id: data.server.authKind === "none" ? "settings.mcpApp.installedReady" : "settings.mcpApp.installedNeedsConnection" },
          { name: data.profile.name },
        ),
      });
      await reloadApps();
      onChanged();
      open(data.id);
      return null;
    } catch (installError) {
      return mcpAppErrorMessage(installError, formatMessage);
    }
  }, [formatMessage, onChanged, open, reloadApps]);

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
      {/* The new-App form (App managers only). */}
      {creating && canManage ? <McpAppEditor onBrowseMarketplace={browseMarketplace} onClose={stopCreating} onCreated={created} /> : null}
    </>
  );
  return { shown, openApp, openAccounts, startCreating, addFromListing, render };
}
