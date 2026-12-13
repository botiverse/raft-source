import { useCallback } from "react";
import type { MarketplaceMcpListing, McpAppListItem } from "@botiverse/raft-shared";
import type { ConnectedAppListing } from "./connected-apps/connectedAppTypes";
import type { MarketplaceOAuthClientRecord } from "./connected-apps/oauthClientRecords";
import type { DiscoverListing } from "./discoverListings";

/** What a Raft App's listing opens as: its details, or the install confirmation a card's Add opens. */
export type ListingDialogKind = "detail" | "confirm";

/**
 * What Discover's cards open and add (R41). A card opens the App's details:
 *
 * - a Raft App this Server has: its installed detail, the one its Yours card
 *   opens (#wg-apps-ux:#24), as a connected service this Server has opens
 *   its own; one it hasn't added: its Marketplace detail, with Add at the top
 *   right for the people who add Apps;
 * - a connected service this Server has: its details (McpAppDetail), for the
 *   people who manage Apps (as its Yours card); otherwise, and for anyone else, what
 *   Raft's listing says (`DiscoverServiceDetail`), with Add while it isn't
 *   added.
 *
 * The card's own Add doesn't open the details: a connected service's opens
 * its add dialog (`addService`: AddServiceDialog, which asks the account and
 * makes it at its Sign in); a Raft App opens its install confirmation
 * (`MarketplaceInstallConfirm`: what installing approves, its bot, then Add),
 * the set the details' Add sends (`openListing(…, "confirm")`). Recommended
 * cards are Raft Apps by record (`openRecord`, `addRecord`).
 */
export function useDiscoverDetail({
  canManage,
  service,
  showService,
  serviceItems,
  toListing,
  openListing,
  openInstalled,
  openService,
  addService,
}: {
  canManage: boolean;
  /**
   * The connected service whose listing is open, and its open or close (null): the page's one open detail
   * (IntegrationsSection `openDetail`), so opening it closes any other App's.
   */
  service: MarketplaceMcpListing | null;
  showService: (listing: MarketplaceMcpListing | null) => void;
  /** This Server's connected services (`GET /mcp/apps`), by the listing's template. */
  serviceItems: readonly McpAppListItem[];
  toListing: (record: MarketplaceOAuthClientRecord) => ConnectedAppListing;
  openListing: (listing: ConnectedAppListing, kind: ListingDialogKind) => void;
  /** Opens the installed detail of the App a record names, if this Server has it: true when it did. */
  openInstalled: (record: MarketplaceOAuthClientRecord) => boolean;
  /** A connected service's details (App managers only). */
  openService: (app: McpAppListItem) => void;
  /** A connected service's Add: its add dialog (AddServiceDialog), over whatever is open. */
  addService: (listing: MarketplaceMcpListing) => void;
}) {
  const openRecord = useCallback((record: MarketplaceOAuthClientRecord) => {
    if (record.installedAt && openInstalled(record)) return;
    openListing(toListing(record), "detail");
  }, [openInstalled, openListing, toListing]);
  const addRecord = useCallback((record: MarketplaceOAuthClientRecord) => {
    openListing(toListing(record), "confirm");
  }, [openListing, toListing]);

  const open = useCallback((listing: DiscoverListing) => {
    if (listing.kind === "app") {
      openRecord(listing.app);
      return;
    }
    const added = listing.installed && canManage ? serviceItems.find((app) => app.source.templateKey === listing.templateKey) : undefined;
    if (added) openService(added);
    else showService(listing);
  }, [canManage, openRecord, openService, serviceItems, showService]);

  const add = useCallback((listing: DiscoverListing) => {
    if (listing.kind === "app") addRecord(listing.app);
    else addService(listing);
  }, [addRecord, addService]);
  // The open listing's Add: its dialog opens over the details; once the App is made, its own details take their place.
  const addOpenService = useCallback(() => {
    if (service) addService(service);
  }, [addService, service]);
  const closeService = useCallback(() => showService(null), [showService]);

  return { open, add, openRecord, addRecord, service, addOpenService, closeService };
}
