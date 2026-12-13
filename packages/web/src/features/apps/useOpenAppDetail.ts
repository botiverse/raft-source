import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { MarketplaceMcpListing, McpAppListItem } from "@botiverse/raft-shared";
import type { ConnectedAppListing, InstalledConnectedApp } from "./connected-apps/connectedAppTypes";
import { useAppDetailAddress } from "./useAppDetailAddress";
import type { AppDetailAddressTarget } from "./useAppDetailAddress";
import type { ListingDialogKind } from "./useDiscoverDetail";
import { mcpAppTabsFor } from "./mcpAppTabs";
import type { McpAppTab } from "./mcpAppTabs";

/**
 * A Raft App's listing: its details, or the install confirmation a card's Add opened. `confirming`: its details'
 * Add opened that same confirmation over them (Cancel goes back to the details; #wg-apps-ux:#24).
 */
export type ListingDialog = { kind: ListingDialogKind; listing: ConnectedAppListing; confirming?: boolean };

/**
 * The one App whose details are open on the Apps page (or in Settings ›
 * Applications): an installed App, and whether the bot add link
 * (?app_bot=) opened it; a Raft App's listing, as its details or as its
 * install confirmation (a later open, a link's ?marketplace_app=, is never
 * shown as an earlier confirmation); a connected service this Server has (an
 * MCP App, on one of its tabs); or a connected service's listing. One
 * value, so one panel at a time: opening another replaces it, on any scope.
 */
export type OpenAppDetail =
  | { kind: "installed"; app: InstalledConnectedApp; fromLink: boolean }
  | { kind: "listing"; dialog: ListingDialog }
  | { kind: "mcp"; appId: string; tab: McpAppTab }
  | { kind: "service"; listing: MarketplaceMcpListing };

/**
 * The open App and, on the Apps page (`variant="page"`), its address
 * (useAppDetailAddress): opening pushes, Back closes. `closeDetail` is every
 * close from the page (×, Back, Escape, an uninstall): the state, then the
 * address; `leaveDetail` one that goes on elsewhere at once (a profile,
 * which writes its own address next): the address without it, in place.
 * `openAppKey` is the open App as its card names it (`data-app-key`), so the
 * card shows selected; an install confirmation is a dialog over the page,
 * not the details.
 */
export function useOpenAppDetail(variant: "page" | "settings") {
  const [openDetail, setOpenDetail] = useState<OpenAppDetail | null>(null);
  const listingDialog = openDetail?.kind === "listing" ? openDetail.dialog : null;
  // The listing within the one value: setting it replaces whatever is open; clearing it clears only a listing.
  const setListingDialog = useCallback((next: ListingDialog | null | ((open: ListingDialog | null) => ListingDialog | null)) => {
    setOpenDetail((current) => {
      const open = current?.kind === "listing" ? current.dialog : null;
      const value = typeof next === "function" ? next(open) : next;
      if (value) return { kind: "listing", dialog: value };
      return current?.kind === "listing" ? null : current;
    });
  }, []);
  const openAppKey = variant !== "page" || !openDetail ? null
    : openDetail.kind === "installed" ? openDetail.app.id
      : openDetail.kind === "service" ? openDetail.listing.id
      : openDetail.kind === "mcp" ? openDetail.appId
        : openDetail.dialog.kind === "detail" ? openDetail.dialog.listing.id : null;
  const addressed = variant === "page";
  const { target: detailTarget, key: detailKey, open: openAddress, close: closeAddress, leave: leaveAddress } = useAppDetailAddress();
  const closeDetail = useCallback(() => {
    setOpenDetail(null);
    if (addressed) closeAddress();
  }, [addressed, closeAddress]);
  const leaveDetail = useCallback(() => {
    setOpenDetail(null);
    if (addressed) leaveAddress();
  }, [addressed, leaveAddress]);
  return {
    openDetail, setOpenDetail, listingDialog, setListingDialog, openAppKey, addressed,
    detailTarget, detailKey, openAddress, closeAddress, leaveAddress, closeDetail, leaveDetail,
  };
}

/**
 * What the address names, shown (Back or Forward to an entry, a reload, a
 * link). One the page itself just wrote already shows. An App that isn't
 * here (gone, or a crafted link's) opens nothing and says nothing, and
 * leaves the address; so does a connected service's entry this page didn't
 * open (a reload: its listing can't be read back). An MCP App opens once the
 * page's MCP Apps are read, for a viewer who may open it (`services` is
 * null otherwise), on the tab the address names if the viewer has it (a
 * member has no Sharing), else on Overview with the address saying so. An entry with none closes
 * what is open, but for an install confirmation, which has no address.
 * Settings › Applications only opens what a link names, then the link
 * leaves the address, as it did; its own opens write none.
 */
export function useAppDetailFromAddress({
  state,
  loaded,
  installedApps,
  listings,
  services,
  canManageServices = false,
  onInstalledShown,
  onListingShown,
}: {
  state: {
    openDetail: OpenAppDetail | null;
    setOpenDetail: Dispatch<SetStateAction<OpenAppDetail | null>>;
    addressed: boolean;
    detailTarget: AppDetailAddressTarget | null;
    detailKey: string;
    leaveAddress: () => void;
    openAddress: (target: AppDetailAddressTarget, options?: { replace?: boolean }) => void;
  };
  loaded: boolean;
  /** The installed Apps a link may name (never one only built here). */
  installedApps: readonly InstalledConnectedApp[];
  /** The Marketplace's listings, by listing id or client id. */
  listings: readonly ConnectedAppListing[];
  /** This Server's MCP Apps once read (`GET /mcp/apps`), or null while unread or for a viewer who can't open them. */
  services: readonly McpAppListItem[] | null;
  /** The viewer manages Apps: an MCP App's every tab, else Overview and Accounts. */
  canManageServices?: boolean;
  /** An installed App opened from the address: the page shows it on Yours. */
  onInstalledShown: () => void;
  /** A listing opened from the address: the page's banner clears (`""`). */
  onListingShown: (error: string) => void;
}) {
  const { openDetail, setOpenDetail, addressed, detailTarget: target, detailKey, leaveAddress, openAddress } = state;
  // The entry last shown: an entry with no App closes what is open only when the page comes to it (Back), not when
  // the lists are read (the bot link opens its App then, before its address is written).
  const shownKey = useRef<string | null>(null);
  const show = useCallback(() => {
    const leave = addressed ? leaveAddress : () => {};
    const arrived = shownKey.current !== detailKey;
    shownKey.current = detailKey;
    if (!target) {
      if (addressed && arrived) setOpenDetail((open) => (open && !(open.kind === "listing" && open.dialog.kind === "confirm") ? null : open));
      return;
    }
    if (target.kind === "service") {
      if (openDetail?.kind !== "service") leave();
      return;
    }
    if (target.kind === "mcp") {
      const named = target.tab ?? "overview";
      const tab = mcpAppTabsFor(canManageServices).includes(named) ? named : "overview";
      // A tab the viewer doesn't have: the address names the one shown, in place.
      if (tab !== named && addressed) openAddress({ kind: "mcp", id: target.id }, { replace: true });
      if (openDetail?.kind === "mcp" && openDetail.appId === target.id) {
        if (openDetail.tab !== tab) setOpenDetail({ ...openDetail, tab });
        return;
      }
      if (!services) return;
      if (!services.some((app) => app.id === target.id)) {
        leave();
        return;
      }
      onInstalledShown();
      setOpenDetail({ kind: "mcp", appId: target.id, tab });
      if (!addressed) leaveAddress();
      return;
    }
    if (target.kind === "installed") {
      if (openDetail?.kind === "installed" && openDetail.app.id === target.id) return;
      if (!loaded) return;
      const app = installedApps.find((entry) => entry.id === target.id);
      if (!app) {
        leave();
        return;
      }
      onInstalledShown();
      setOpenDetail({ kind: "installed", app, fromLink: false });
      if (!addressed) leaveAddress();
      return;
    }
    if (openDetail?.kind === "listing" && (openDetail.dialog.listing.id === target.id || openDetail.dialog.listing.clientId === target.id)) return;
    if (!loaded) return;
    // A Marketplace link to an App this Server has: its installed detail (#wg-apps-ux:#24), at its own address.
    const added = installedApps.find((entry) => entry.id === target.id || entry.clientId === target.id);
    if (added) {
      onInstalledShown();
      setOpenDetail({ kind: "installed", app: added, fromLink: false });
      if (addressed) openAddress({ kind: "installed", id: added.id }, { replace: true });
      else leaveAddress();
      return;
    }
    const listing = listings.find((entry) => entry.id === target.id || entry.clientId === target.id);
    if (!listing) {
      leave();
      return;
    }
    onListingShown("");
    setOpenDetail({ kind: "listing", dialog: { kind: "detail", listing } });
    if (!addressed) leaveAddress();
  }, [addressed, canManageServices, detailKey, installedApps, leaveAddress, listings, loaded, onInstalledShown, onListingShown, openAddress, openDetail, services, setOpenDetail, target]);
  const showFromAddress = useEffectEvent(show);
  const servicesRead = services !== null;
  useEffect(() => {
    showFromAddress();
  }, [detailKey, loaded, servicesRead]);
}
