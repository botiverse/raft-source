import { useCallback, useEffect, useRef } from "react";
import { useIntl } from "react-intl";
import { useLocation } from "react-router-dom";
import { Blocks } from "lucide-react";
import { Button, EmptyState, EmptyStateActions, EmptyStateContent, EmptyStateIcon, EmptyStateTitle } from "@botiverse/raft-ui";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useServerStore } from "../../store/serverStore";
import { clearUnavailableRailApp, useRailPlacesStore } from "../../store/railPlacesStore";

/**
 * An App's place opened after the App stopped being usable here (paused,
 * uninstalled, the person no longer allowed): the main area shows that, with
 * Go to Apps, instead of a blank page or an error (raft-design navigation.md,
 * "The person's places": "Stamp isn't on Raft HQ anymore"). The person stays
 * where they were: the page under it stays mounted, and going anywhere (Go to
 * Apps, any rail item, Back) takes the empty state away. The place itself is
 * already off the rail, since the read that found this drops it.
 */
export function RailPlaceUnavailable() {
  const { formatMessage } = useIntl();
  const unavailable = useRailPlacesStore((s) => s.unavailableApp);
  const server = useServerStore((s) => s.current);
  const location = useLocation();
  const nav = useAppNavigate();
  const shownAt = useRef<string | null>(null);

  useEffect(() => {
    if (!unavailable) {
      shownAt.current = null;
      return;
    }
    if (shownAt.current === null) {
      shownAt.current = location.key;
      return;
    }
    if (shownAt.current !== location.key) clearUnavailableRailApp();
  }, [location.key, unavailable]);

  const goToApps = useCallback(() => {
    clearUnavailableRailApp();
    nav.toApps();
  }, [nav]);

  if (!unavailable || !server || unavailable.serverId !== server.id) return null;
  return (
    <div className="absolute inset-0 z-cover flex bg-layer-canvas" data-testid="rail-place-unavailable">
      <EmptyState className="flex-1">
        <EmptyStateContent>
          <EmptyStateIcon><Blocks /></EmptyStateIcon>
          <EmptyStateTitle render={<h2>{formatMessage({ id: "layout.railPlaces.unavailableTitle" }, { app: unavailable.name, server: server.name })}</h2>} />
        </EmptyStateContent>
        <EmptyStateActions>
          <Button variant="default" size="md" onClick={goToApps} data-testid="rail-place-unavailable-go-to-apps">
            {formatMessage({ id: "layout.railPlaces.unavailableGoToApps" })}
          </Button>
        </EmptyStateActions>
      </EmptyState>
    </div>
  );
}
