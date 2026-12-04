import { useEffect, useRef } from "react";
import { useIntl } from "react-intl";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { readUpgradeLinkApp } from "@botiverse/raft-shared";
import { placeFor } from "../../hooks/placeMemory";
import { useServerStore } from "../../store/serverStore";
import { openUpgradeDialog } from "../../store/upgradeDialogStore";
import { APP_UPGRADE_FROM_PARAM, APP_UPGRADE_RETURN_PARAM, appUpgradeExit, appUpgradeReturn } from "../../utils/appUpgradeLink";
import { isElectronDesktopShell } from "../../utils/desktopShell";
import { showToast } from "../toastBridge";

/**
 * `/servers/<serverId>/upgrade?from=<app>&return=<url>` (APP_UPGRADE_ROUTE):
 * where one of Raft's own apps (Deck) sends a person whose server needs Pro
 * for it (task #30, Tenny). Signed out, Sign In shows at this address and
 * this runs once signed in. It opens the server and, there, the app's
 * upgrade dialog (`general`, naming the app): an owner pays, anyone else asks
 * an owner. Stripe returns to that page; once the server is on Pro it goes
 * back to `return` (UpgradeDialog). Not one of the person's servers: they
 * are told so and land where `/` takes them. Already paid: straight back to
 * the app, or into the server when there is no address to go back to.
 */
export function AppUpgradeLinkRoute() {
  const { formatMessage } = useIntl();
  const { serverId } = useParams<{ serverId: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const servers = useServerStore((state) => state.servers);
  // Once per visit: the dialog opens, the toast shows and the page leaves once.
  const handled = useRef(false);

  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    const params = new URLSearchParams(location.search);
    const app = readUpgradeLinkApp(params.get(APP_UPGRADE_FROM_PARAM));
    const appReturn = appUpgradeReturn(app, params.get(APP_UPGRADE_RETURN_PARAM));
    const server = serverId ? servers.find((candidate) => candidate.id === serverId) : undefined;
    if (!server) {
      showToast({ title: formatMessage({ id: "upgradeDialog.app.notMember" }), type: "warning" });
      navigate("/", { replace: true });
      return;
    }
    if (server.plan && server.plan !== "free") {
      // Raft Desktop stays in its window: the app isn't there.
      if (appReturn && !isElectronDesktopShell()) {
        appUpgradeExit.leave(appReturn, { replace: true });
        return;
      }
      navigate(placeFor(server.slug), { replace: true });
      return;
    }
    // Opened by the link, not a click on a paywall: no paywall action is counted.
    openUpgradeDialog("general", {
      serverId: server.id,
      unprompted: true,
      ...(app ? { source: `app:${app}` as const } : {}),
      ...(appReturn ? { appReturn } : {}),
    });
    navigate(placeFor(server.slug), { replace: true });
  }, [formatMessage, location.search, navigate, serverId, servers]);

  // Nothing of its own to show: it leaves at once, as a <Navigate> does.
  return null;
}
