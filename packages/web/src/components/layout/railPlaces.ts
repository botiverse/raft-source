import { useMemo } from "react";
import { railPlacesFromAccountOrder } from "@botiverse/raft-shared";
import type { RailPlace, RailPlaceApp } from "@botiverse/raft-shared";
import { useAuthStore } from "../../store/authStore";
import { useServerStore } from "../../store/serverStore";
import { useRailPlacesStore } from "../../store/railPlacesStore";
import { useWorkspaceTabsOn } from "../../workspace/workspaceTabsFlag";

/**
 * Whether the person's places are on for the current server: with the
 * workspace tabs (`workspace_tabs_v0`; `rail_places_v0` folded into it,
 * #proj-workspace:#500). Off while the flag loads or can't be read, and in a
 * server's pending frame,
 * so the rail draws v1.38.3's tabs until the answer is in (as Artifacts' rail
 * entry). The rail reads the flags already loaded (`prefetch: false`, it asks
 * nothing in a pending frame); a page such as Apps may ask for them.
 */
export function useRailPlacesOn({ pending = false, prefetch = true }: { pending?: boolean; prefetch?: boolean } = {}): boolean {
  return useWorkspaceTabsOn({ prefetch }) && !pending;
}

/**
 * The person's places as the rail draws them (raft-design navigation.md,
 * "The person's places"): the current server's list (railPlacesStore), or,
 * until it is read (or from a server with no places yet), Chat and Activity
 * then the account's rail order of the other places, which is what the server
 * derives for someone who never saved a list here.
 */
export interface RailPlacesView {
  serverId: string | null;
  /** Every place on the list, built-in ones the viewer can't see included (a save keeps them). */
  places: RailPlace[];
  placeableApps: RailPlaceApp[];
  /** Whether this is the server's list (a write needs it): false while it is the account order. */
  ready: boolean;
}

const NO_APPS: RailPlaceApp[] = [];

export function useRailPlaces(): RailPlacesView {
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const accountOrder = useAuthStore((s) => s.user?.railTabOrder ?? null);
  const snapshot = useRailPlacesStore((s) => s.snapshot);
  return useMemo(() => {
    if (serverId && snapshot?.serverId === serverId) {
      return { serverId, places: snapshot.places, placeableApps: snapshot.placeableApps, ready: true };
    }
    const places = railPlacesFromAccountOrder(accountOrder).map((key): RailPlace => ({ kind: "built_in", key }));
    return { serverId, places, placeableApps: NO_APPS, ready: false };
  }, [accountOrder, serverId, snapshot]);
}
