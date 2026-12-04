import { useCallback } from "react";
import type { RailPlaceKey } from "@botiverse/raft-shared";
import { useRailPlaces, useRailPlacesOn } from "../../components/layout/railPlaces";
import { useRailPlaceActions } from "../../components/layout/railPlaceActions";

/**
 * Add to navigation bar / Remove from navigation bar for one installed App
 * (raft-design navigation.md, "The person's places"): offered only for an App
 * the person may put on their bar here (the server's placeableApps: installed,
 * enabled, with a page, and not a guest), as Remove once it is on the list.
 * Null: nothing to offer (a bot-only App, a guest, the places not read yet,
 * or rail_places_v0 off or loading for the server).
 */
export function useAppNavigationBar(clientId: string | null | undefined, name: string) {
  const on = useRailPlacesOn();
  const view = useRailPlaces();
  const actions = useRailPlaceActions();
  const id = clientId?.toLowerCase() ?? null;
  const key: RailPlaceKey | null = id ? `app:${id}` : null;
  const placeable = Boolean(id && view.ready && view.placeableApps.some((app) => app.clientId === id));
  const onList = Boolean(key && view.places.some((place) => place.key === key));
  const toggle = useCallback(() => {
    if (!key) return;
    if (onList) actions.remove(key, name);
    else actions.add(key);
  }, [actions, key, name, onList]);
  if (!on || !key || !view.ready || (!placeable && !onList)) return null;
  return { onList, toggle };
}
