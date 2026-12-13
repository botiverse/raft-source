import { useCallback } from "react";
import { AppCard } from "./AppCard";
import { AppCardMenu } from "./AppNavigationBar";
import { useAppNavigationBarOn } from "./useAppNavigationBar";
import { canEditSourceOwnedConnectedApp } from "./connected-apps/connectedAppStatus";
import { CONNECTED_APPS_GRID_CLASS } from "./connected-apps/connectedAppCatalog";
import type { InstalledConnectedApp, ServerRegisteredApp } from "./connected-apps/connectedAppTypes";
import type { YoursApp } from "./yoursApps";

interface YoursAppActions {
  /** A Raft App this Server has: its installed detail (everyone may read it). */
  onOpenInstalled: (app: InstalledConnectedApp) => void;
  /** Its waiting update: today's review. */
  onReviewInstalled: (app: InstalledConnectedApp) => void;
  /** A connected service: its editor (App managers), or its read-only detail (members, `canOpenServices`). */
  onOpenService: (app: { id: string }) => void;
  /** Its accounts, where a sign-in is renewed or a key added (its card's Sign in again, Sign in, Add key). */
  onOpenServiceAccounts: (app: { id: string }) => void;
  /** A Raft App built here: its editor. */
  onEditBuilt: (app: ServerRegisteredApp) => void;
}

/**
 * One App under Yours as the redesign's card. The card opens what the App's
 * row opened, and its state button the state's step; a viewer who can't
 * open or act gets a card without that button (today's permission checks:
 * everyone reads an installed App's detail, only App managers open an editor;
 * while MCP App accounts are on, a member opens a connected service's
 * detail too, R15).
 */
function YoursAppCard({ entry, canManage, canOpenServices, makerName, openAppKey, onOpenInstalled, onReviewInstalled, onOpenService, onOpenServiceAccounts, onEditBuilt }: {
  entry: YoursApp;
  canManage: boolean;
  /** A connected service's card opens its detail (App managers, or members while MCP App accounts are on). */
  canOpenServices: boolean;
  /** Who made an App built here ("Built in-house · by"), when the Server's people still have them. */
  makerName: string | null;
  openAppKey: string | null;
} & YoursAppActions) {
  // The ⋮ (Add to / Remove from navigation bar) is the person's places' (workspace_tabs_v0; inside the mobile App the
  // tab_bar_* flags, useAppNavigationBarOn): off, the card as before.
  const navigationBarOn = useAppNavigationBarOn();
  const opens = entry.kind === "installed"
    || (entry.kind === "service" ? canOpenServices : canManage && canEditSourceOwnedConnectedApp(entry.app.status));
  const handleOpen = useCallback(() => {
    if (entry.kind === "installed") onOpenInstalled(entry.app);
    else if (entry.kind === "service") onOpenService(entry.app);
    else onEditBuilt(entry.app);
  }, [entry, onEditBuilt, onOpenInstalled, onOpenService]);
  const handleAction = useCallback(() => {
    if (entry.kind === "installed") onReviewInstalled(entry.app);
    else if (entry.kind === "service") onOpenServiceAccounts(entry.app);
    else onEditBuilt(entry.app);
  }, [entry, onEditBuilt, onOpenServiceAccounts, onReviewInstalled]);
  return (
    <AppCard
      app={entry.view}
      variant="yours"
      creatorName={makerName}
      onOpen={opens ? handleOpen : undefined}
      // The state's step is already this viewer's (`AppView.step`: an App manager's, or none).
      onAction={entry.view.step !== null && opens ? handleAction : undefined}
      // An installed App's and a connected service's details open beside the list (an App built here and not installed opens its editor).
      selected={entry.kind !== "built" && openAppKey === entry.app.id}
      appKey={entry.app.id}
      // A Raft App installed here may go on the person's navigation bar (Add / Remove from navigation bar).
      menu={navigationBarOn && entry.kind === "installed" ? <AppCardMenu clientId={entry.app.id} name={entry.app.name} /> : null}
      testId={`connected-app-item-${entry.app.id}`}
    />
  );
}

/**
 * Yours' collection: the redesign's card for every App. Edit and Uninstall
 * are in the installed detail the card opens.
 */
export function YoursAppsList({ apps, canManage, canOpenServices, makerNames, openAppKey = null, onOpenInstalled, onReviewInstalled, onOpenService, onOpenServiceAccounts, onEditBuilt }: {
  apps: readonly YoursApp[];
  canManage: boolean;
  /** A connected service's card opens its detail (App managers, or members while MCP App accounts are on). */
  canOpenServices: boolean;
  /** The Server's people by user id (`appMakerNames`): a card names who made an App built here. */
  makerNames: ReadonlyMap<string, string>;
  /** The App whose details are open beside the list (its id): its card shows selected. */
  openAppKey?: string | null;
} & YoursAppActions) {
  return (
    <div className={CONNECTED_APPS_GRID_CLASS} data-testid="connected-apps-yours-collection">
      {apps.map((entry) => (
        <YoursAppCard
          key={entry.key}
          entry={entry}
          canManage={canManage}
          canOpenServices={canOpenServices}
          makerName={entry.view.createdByUserId ? makerNames.get(entry.view.createdByUserId) ?? null : null}
          openAppKey={openAppKey}
          onOpenInstalled={onOpenInstalled}
          onReviewInstalled={onReviewInstalled}
          onOpenService={onOpenService}
          onOpenServiceAccounts={onOpenServiceAccounts}
          onEditBuilt={onEditBuilt}
        />
      ))}
    </div>
  );
}
