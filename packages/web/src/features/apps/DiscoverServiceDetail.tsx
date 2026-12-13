import { useId } from "react";
import { useIntl } from "react-intl";
import { Button } from "@botiverse/raft-ui";
import type { MarketplaceMcpListing } from "@botiverse/raft-shared";
import { ConnectedAppLogo } from "../../components/settings/ConnectedAppLogo";
import { appCardSourceParts } from "./appCardSource";
import type { AppViewContext } from "./appView";
import { listingView } from "./appView";
import { ConnectedAppDetail } from "./connected-apps/ConnectedAppDetail";
import { ConnectedAppUrlLink } from "./connected-apps/ConnectedAppUrlLink";
import { getDomainFromUrl } from "./connected-apps/getDomainFromUrl";
import { InstalledAppInformation, InstalledAppIntro } from "./InstalledAppPrivacy";

/**
 * A connected service's details from Discover, before this Server has it (or
 * for a viewer who can't open its editor): what Raft's listing says (R40),
 * drawn as an installed App's detail is (App detail v6, #wg-apps-ux:#27).
 * Its head has the name, who makes it ("By Notion", else "Listed by Raft")
 * and its homepage, and, for the people who add Apps while it isn't added,
 * "Add Notion" at the top right (R41); the body its Intro and its Basic
 * information, flat, as the installed detail's.
 *
 * No Tools: the service lists its tools only once someone signs in, and the
 * listing carries none. No "Try it" either: the listing has no examples.
 * Nothing here names an App type.
 */
export function DiscoverServiceDetail({
  listing,
  context,
  onAdd,
  onClose,
}: {
  listing: MarketplaceMcpListing;
  context: AppViewContext;
  /** Its add dialog (AddServiceDialog, over the details). Leave it out for a viewer who can't add Apps; it isn't drawn once the listing is added. */
  onAdd?: () => void;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const addId = useId();
  const view = listingView(listing, context);
  // Who makes it, without how widely it is used (that is the card's).
  const source = appCardSourceParts({ ...view, reach: null }, null, formatMessage).join(" · ");
  const homepageLabel = getDomainFromUrl(listing.homepageUrl) || listing.homepageUrl;
  const add = onAdd && !listing.installed ? (
    // "Add Notion": the App in its label (#wg-apps-ux:#27).
    <Button id={addId} type="button" variant="accent" size="md" onClick={onAdd} data-testid="apps-discover-detail-add">
      {formatMessage({ id: "apps.addDialog.add" }, { name: listing.name })}
    </Button>
  ) : null;
  return (
    <ConnectedAppDetail
      appKey={listing.id}
      title={listing.name}
      logoUrl={listing.logoUrl}
      logoSeed={listing.templateKey}
      labelledBy={titleId}
      onClose={onClose}
      closeLabel={formatMessage({ id: "settings.connectedApps.closeAppDetail" })}
      identity={(
        <div className="flex min-w-0 items-start gap-3">
          <ConnectedAppLogo name={listing.name} logoUrl={listing.logoUrl} seed={listing.templateKey} size="lg" />
          <div className="min-w-0">
            <h2 id={titleId} className="break-words text-headline text-foreground">{listing.name}</h2>
            {source ? <div className="mt-0.5 text-footnote text-foreground-muted" data-testid="apps-discover-detail-source">{source}</div> : null}
            {listing.homepageUrl ? <ConnectedAppUrlLink url={listing.homepageUrl} label={homepageLabel} className="mt-1" /> : null}
          </div>
        </div>
      )}
      actions={add}
    >
      <div className="flex flex-col gap-5" data-testid="apps-discover-service-detail">
        <InstalledAppIntro description={listing.description || null} />
        {/* As the installed detail's Basic information: who makes it, its website, its category. */}
        <InstalledAppInformation
          developer={listing.publisherName ?? formatMessage({ id: "apps.detail.listedByRaft" })}
          homepageUrl={listing.homepageUrl}
          homepageDomain={homepageLabel || null}
          category={listing.category}
          updatedAt={null}
        />
      </div>
    </ConnectedAppDetail>
  );
}
