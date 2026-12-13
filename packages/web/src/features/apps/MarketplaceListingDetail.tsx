import { useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, ListRowGroup, Text, helperText } from "@botiverse/raft-ui";
import { effectiveAllowedOAuthScopes } from "@botiverse/raft-shared";
import { AppSetupPanel } from "../../components/integrations/AppSetup";
import { AppPromptTextBlock } from "../../components/integrations/AppPromptText";
import { AppNotificationRequestSummary } from "../../components/settings/AppNotificationsControls";
import { ConnectedAppBotInstallOption, ConnectedAppBotRow } from "../../components/settings/ConnectedAppBot";
import { ConnectedAppLogo } from "../../components/settings/ConnectedAppLogo";
import { ConnectedAppDetail } from "./connected-apps/ConnectedAppDetail";
import { ConnectedAppAgentToolsRow, ConnectedAppInRaftSection } from "./connected-apps/ConnectedAppInRaftSection";
import { ConnectedAppUrlLink } from "./connected-apps/ConnectedAppUrlLink";
import { AppRemoveSection } from "./AppRemoveSection";
import { InstalledAppInformation, InstalledAppIntro, InstalledAppPrivacy } from "./InstalledAppPrivacy";
import type { InstalledAppAccess } from "./InstalledAppPrivacy";
import type { ConnectedAppListing } from "./connected-apps/connectedAppTypes";

const TITLE_ID = "connected-app-detail-title";
const ADD_ID = "connected-app-detail-add";
const NO_ACTION = () => {};

/**
 * A Raft App's details from the Marketplace before this Server adds it (Discover, and the Recommended cards on
 * Yours), drawn as an installed App's detail is (App detail v6, its "Discover, not added" state;
 * #wg-apps-ux:#24): the same head (name, its one line, who makes it, its homepage; Add at the top right for
 * owners and admins), "Intro" and "Try it", "What it does in Raft" with what it brings and no switches, "Privacy
 * and permissions", "Basic information", and Raft's review note as one line at the end. An App this Server has
 * opens its installed detail instead (useDiscoverDetail), Remove and all.
 *
 * Add adds it with what this detail shows, flat, nothing folded: the login lines and the data it reads come from
 * the very scopes and groups Add sends (`effectiveAllowedOAuthScopes`, the current data groups, not a pending
 * revision), "Also add @bot" sits under the Bot row (checked, Messages and Files say what its bot reads), and its
 * agent text (the revision Add sends) is the last card of Privacy and permissions. Add opens the add confirmation
 * (`MarketplaceInstallConfirm`) over the detail, the one a card's own Add opens, so who can use it is asked here
 * too; that confirmation adds it. Everyone else reads it; a member sees its login lines and not the data it reads
 * (as on Yours, a member's view of that is the design's open question).
 *
 * While its listing reads installed (Settings' Apps, before this Server's Apps load) it keeps its setup and Remove.
 */
export function MarketplaceListingDetail({
  listing,
  canManage,
  serverId,
  serverName,
  promptTextConsent,
  saving,
  errorBanner,
  botHint,
  installWithBot,
  onClose,
  onAdd,
  onRequestUninstall,
  onBotCheckedChange,
}: {
  listing: ConnectedAppListing;
  canManage: boolean;
  serverId: string | undefined;
  serverName: string;
  promptTextConsent: boolean;
  /** Its add or removal is running. */
  saving: boolean;
  errorBanner: ReactNode;
  /** Installed here with the bot undecided: its Add, or who can add it (the installed fallback above). */
  botHint: ReactNode;
  /** "Also add @bot": what Add sends. */
  installWithBot: boolean;
  onClose: () => void;
  /** Opens the add confirmation (the caller's `MarketplaceInstallConfirm`), which adds it. */
  onAdd: () => void;
  onRequestUninstall: () => void;
  onBotCheckedChange: (checked: boolean) => void;
}) {
  const { formatMessage } = useIntl();
  const canAdd = canManage && !listing.installed;
  // What Add sends as expected_scopes / expected_groups, unfiltered: the lines of "What it can see in Raft".
  const access = useMemo<InstalledAppAccess>(() => ({
    approvedScopes: effectiveAllowedOAuthScopes(listing.allowedScopes),
    approvedGroups: listing.appNotificationGroups,
    pendingGroups: null,
    pendingScopes: null,
  }), [listing.allowedScopes, listing.appNotificationGroups]);
  const handleAdd = useCallback(() => onAdd(), [onAdd]);
  // Its bot, as the installed detail's Bot row draws one not yet decided (no switches before it is added).
  const botOffer = useMemo(() => (listing.bot ? { ...listing.bot, grant: "pending" as const, agentId: undefined } : null), [listing.bot]);
  // Its bot, joining with Add ("Also add @bot" checked), reads where it is invited: Messages and Files say so.
  const sender = useMemo(
    () => (canAdd && listing.bot && installWithBot ? { handle: listing.bot.handle } : null),
    [canAdd, installWithBot, listing.bot],
  );
  // Exactly what Add sends as expected_text_revision_id: the App's live text, as agents on this Server would get it.
  const promptText = canAdd && promptTextConsent && listing.promptTextRevisionId ? (
    <Card render={<section />} data-testid="connected-app-detail-add-text">
      <CardHeader>
        <CardTitle>{formatMessage({ id: "appPromptText.title" })}</CardTitle>
        <CardDescription>{helperText(formatMessage({ id: "appPromptText.installNote" }), { why: "consequence", about: "app install" })}</CardDescription>
      </CardHeader>
      <CardContent>
        <AppPromptTextBlock fields={listing.promptTextFields} service={listing.clientId} />
      </CardContent>
    </Card>
  ) : null;
  return (
    <ConnectedAppDetail
      appKey={listing.id}
      title={listing.name}
      logoUrl={listing.logoUrl}
      logoSeed={listing.defaultLogoSeed}
      labelledBy={TITLE_ID}
      onClose={onClose}
      closeLabel={formatMessage({ id: "settings.connectedApps.closeAppDetail" })}
      identity={(
        // Name, its one line, who makes it, its homepage. The installed detail's head (IntegrationsSection) now says
        // "By {developer}" and has "Open {site} ↗" among its actions; this one keeps the address until Discover's
        // details are brought to it (its Add is in the actions here).
        <div className="flex min-w-0 items-start gap-3">
          <ConnectedAppLogo name={listing.name} logoUrl={listing.logoUrl} seed={listing.defaultLogoSeed} size="lg" />
          <div className="min-w-0">
            <h2 id={TITLE_ID} className="break-words text-headline text-foreground">{listing.name}</h2>
            {listing.whenToUse ? (
              <div className="mt-0.5 break-words text-callout text-foreground" data-testid="connected-app-listing-tagline">{listing.whenToUse}</div>
            ) : null}
            <div className="mt-0.5 text-footnote text-foreground-muted">{listing.developer}</div>
            {listing.homepageUrl ? <ConnectedAppUrlLink url={listing.homepageUrl} label={listing.homepageDomain} className="mt-1" /> : null}
          </div>
        </div>
      )}
      actions={canAdd ? (
        // "Add Orbital Notes": the App in its label, as the add confirmations' (#wg-apps-ux:#29).
        <Button id={ADD_ID} type="button" disabled={saving} onClick={handleAdd} variant="accent" size="md" data-testid="connected-app-detail-add">
          {saving ? formatMessage({ id: "apps.detail.adding" }) : formatMessage({ id: "apps.addDialog.add" }, { name: listing.name })}
        </Button>
      ) : null}
    >
      {errorBanner}
      {listing.installed && listing.setupUrl && serverId ? <AppSetupPanel clientId={listing.id} serverId={serverId} presentation="banner" /> : null}
      <InstalledAppIntro description={listing.description} examples={listing.examples} />
      {/* What it brings to Raft, before anyone decides: what each thing is, no switches (v6). */}
      <ConnectedAppInRaftSection>
        <div className="stack-y-1.5">
          <ListRowGroup>
            {botOffer ? (
              <ConnectedAppBotRow
                appName={listing.name}
                bot={botOffer}
                canManage={false}
                busy={false}
                onAdd={NO_ACTION}
                onDecline={NO_ACTION}
                onRequestRemove={NO_ACTION}
                onViewProfile={NO_ACTION}
              />
            ) : null}
            <ConnectedAppAgentToolsRow appName={listing.name} />
          </ListRowGroup>
          {listing.installed && botHint ? <div data-testid="connected-app-listing-bot-hint">{botHint}</div> : null}
          {/* "Also add @bot": what Add sends, under the row that says what the bot is. */}
          {canAdd && listing.bot ? (
            <ConnectedAppBotInstallOption
              appName={listing.name}
              bot={listing.bot}
              serverName={serverName}
              checked={installWithBot}
              disabled={saving}
              onCheckedChange={onBotCheckedChange}
            />
          ) : null}
        </div>
      </ConnectedAppInRaftSection>
      <div data-testid={canAdd ? "connected-app-detail-add-approves" : undefined}>
        <InstalledAppPrivacy
          canManage={canManage}
          scopesForEveryone
          access={access}
          developer={listing.developer}
          dataAccessSummary={listing.dataAccessSummary ?? null}
          privacyPolicyUrl={listing.privacyPolicyUrl ?? null}
          description={canAdd ? (
            <Text.Sans size="small" variant="muted" render={<p />} data-testid="connected-app-detail-add-approves-note">
              {helperText(formatMessage({ id: "apps.detail.addApproves" }), { why: "consequence", about: "app install" })}
            </Text.Sans>
          ) : undefined}
          extra={promptText}
          sender={sender}
        />
      </div>
      {/* While a permission update waits for Raft's review (App Admin, #proj-apps #19): what it asks for, with no
          approve action. Only then: Add still sends the current set above, never this one. */}
      {listing.appNotificationReviewPending ? (
        <AppNotificationRequestSummary
          groups={listing.appNotificationGroups}
          events={listing.appNotificationEvents}
          pendingGroups={listing.appNotificationPendingGroups}
          pendingEvents={listing.appNotificationPendingEvents}
          reviewPending
        />
      ) : null}
      <InstalledAppInformation
        developer={listing.developer}
        homepageUrl={listing.homepageUrl}
        homepageDomain={listing.homepageUrl ? listing.homepageDomain : null}
        privacyPolicyUrl={listing.privacyPolicyUrl ?? null}
        supportUrl={listing.supportUrl ?? null}
        category={listing.category}
        updatedAt={listing.updatedAt ?? null}
      />
      {canManage && listing.installed ? (
        <AppRemoveSection appName={listing.name} serverName={serverName} cardsRespond={false} busy={saving} onRemove={onRequestUninstall} />
      ) : null}
      <Text.Sans size="small" variant="note" render={<p />} data-testid="connected-app-listing-review-note">
        {formatMessage({ id: "settings.connectedApps.listingReviewNote" })}
      </Text.Sans>
    </ConnectedAppDetail>
  );
}
