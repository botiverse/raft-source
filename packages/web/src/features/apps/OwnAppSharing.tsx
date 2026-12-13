import { useCallback, useId, useState } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  ListRowDescription,
  RadioGroup,
  RadioGroupItem,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { Check, Copy, Link2 } from "lucide-react";
import api from "../../api/client";
import ConfirmDialog from "../../components/ConfirmDialog";
import { ConnectedAppShareLinks } from "../../components/settings/ConnectedAppShareLinks";
import type { ConnectedAppShareLink } from "../../components/settings/ConnectedAppShareLinks";
import { withSecondFactorStepUp } from "../../components/settings/secondFactorStepUp";
import Tooltip from "../../components/ui/Tooltip";
import { useCopyText } from "../../hooks/useCopyText";
import type { MessageId } from "../../i18n/messages";
import { AppEditorShareRows } from "./AppEditorShareRows";
import type { AppEditorShareRowsProps } from "./AppEditorShareRows";
import { ConnectedAppEditorActionRow } from "./connected-apps/ConnectedAppEditorActionRow";
import { ownAppInstallTier, serverOnlyRefusal, useOwnAppShareLinks } from "./useOwnAppShareLinks";
import type { OwnAppInstallTier, ServerOnlyBlocker, UsedShareLink } from "./useOwnAppShareLinks";

const TIERS: ReadonlyArray<{ tier: OwnAppInstallTier; labelId: MessageId; descriptionId: MessageId }> = [
  { tier: "server", labelId: "apps.detail.sharing.serverOnly", descriptionId: "apps.detail.own.install.serverDescription" },
  { tier: "links", labelId: "apps.detail.own.sharing.links", descriptionId: "apps.detail.own.install.linksDescription" },
  { tier: "marketplace", labelId: "apps.detail.own.sharing.marketplace", descriptionId: "apps.detail.own.install.marketplaceDescription" },
];

const BLOCKER_IDS: Record<ServerOnlyBlocker, MessageId> = {
  installed_elsewhere: "apps.detail.own.install.blocked.installedElsewhere",
  marketplace: "apps.detail.own.install.blocked.marketplace",
  pending_requests: "apps.detail.own.install.blocked.pendingRequests",
};

function errorMessage(err: unknown): string | undefined {
  const error = (err as { response?: { data?: { error?: unknown } } } | null)?.response?.data?.error;
  return typeof error === "string" ? error : undefined;
}

/** A link's day, as the design writes it ("Nov 10"); with its year when that isn't this one. */
function useShortDate() {
  const { formatDate } = useIntl();
  return useCallback((iso: string) => formatDate(iso, new Date(iso).getFullYear() === new Date().getFullYear()
    ? { month: "short", day: "numeric" }
    : { year: "numeric", month: "short", day: "numeric" }), [formatDate]);
}

/** Copies a waiting link's URL: only one made in this visit, since Raft shows a link's URL once. */
function ShareLinkCopyButton({ slug, url }: { slug: string; url: string }) {
  const { formatMessage } = useIntl();
  const { copied, copyText } = useCopyText({ resetKey: url });
  const handleCopy = useCallback(() => { copyText(url).catch(() => {}); }, [copyText, url]);
  const label = formatMessage({ id: copied ? "settings.connectedApps.copied" : "apps.detail.own.shareLinks.copyAria" }, { slug });
  return (
    <Tooltip content={label}>
      <Button type="button" variant="ghost" size="icon-md" onClick={handleCopy} aria-label={label} data-testid="own-app-share-link-copy">
        {copied ? <Check /> : <Copy />}
      </Button>
    </Tooltip>
  );
}

/**
 * Sharing › Who can install it, for an App built here (v33 E2 app-ff-share, Q10; #wg-apps-ux:#42 build-14; server
 * slock #17634). Three answers:
 * - Only this server: from a shared App, POST …/server-only at once (its open links stop working). The server's
 *   share-link read says up front what keeps it from that (`serverOnly`); then the answer is off and says why.
 * - Servers you send a link to: chosen here, nothing changes until the first link is made (that makes it shareable).
 * - Everyone, in Marketplace: chosen here, Request publishing asks for the review (the editor's existing request).
 *   A listed App, or one in review, has it chosen and shows where it stands (the editor's rows); it leaves the
 *   Marketplace through those rows, so the other two answers wait.
 * Under it, Share links: each link by the slug it was made for (never looked up, so never a checked server name),
 * used or waiting. A used link whose installation is still there can be removed from that server (a fresh second
 * step; its owners and admins are told); a waiting one revoked, or copied if it was made in this visit.
 */
export function OwnAppSharing(props: AppEditorShareRowsProps) {
  const { client, onClientUpdated, onError } = props;
  const { formatMessage } = useIntl();
  const shortDate = useShortDate();
  const share = useOwnAppShareLinks(client.id, onError, formatMessage({ id: "settings.connectedApps.failedLoadShare" }));
  const { reload } = share;
  const id = useId();
  const tier = ownAppInstallTier(client);
  // A choice made here that the server doesn't hold yet (links before the first link, Marketplace before the
  // request), for the tier it was made from: once the App's tier changes, the App's own answer shows.
  const [choice, setChoice] = useState<{ from: OwnAppInstallTier; to: OwnAppInstallTier } | null>(null);
  const shown = choice?.from === tier ? choice.to : tier;
  const [working, setWorking] = useState(false);
  const [creating, setCreating] = useState(false);
  const [madeUrls, setMadeUrls] = useState<Record<string, string>>({});
  const [removeTarget, setRemoveTarget] = useState<UsedShareLink | null>(null);
  const [confirmServerOnly, setConfirmServerOnly] = useState(false);
  // Why it can't be only here now, as the server says up front; a reason this page has no words for reads as "not now".
  const serverOnlyBlocked = tier !== "server" && share.serverOnly !== null && !share.serverOnly.available;
  const blockedReasons = serverOnlyBlocked
    ? share.serverOnly!.blockedBy.length > 0
      ? share.serverOnly!.blockedBy.map((blocker) => formatMessage({ id: BLOCKER_IDS[blocker] }))
      : [formatMessage({ id: "apps.detail.own.install.blocked.other" })]
    : [];

  const makeServerOnly = useCallback(async () => {
    setWorking(true);
    onError("");
    try {
      const { data } = await api.post(`/integrations/clients/${client.id}/server-only`);
      onClientUpdated(data);
      setChoice(null);
      setCreating(false);
      setMadeUrls({});
    } catch (err: unknown) {
      const blocker = serverOnlyRefusal(err);
      onError(blocker ? formatMessage({ id: BLOCKER_IDS[blocker] }) : errorMessage(err) ?? formatMessage({ id: "apps.detail.own.install.failedServerOnly" }));
    } finally {
      setWorking(false);
      void reload();
    }
  }, [client.id, formatMessage, onClientUpdated, onError, reload]);

  // From a shared App, Only this server acts at once; with links still waiting, it asks first (they stop working).
  const handleTierChange = useCallback((value: OwnAppInstallTier) => {
    if (value === shown || working) return;
    if (value === "server" && tier !== "server") {
      if (share.links.length > 0) setConfirmServerOnly(true);
      else void makeServerOnly();
      return;
    }
    setChoice({ from: tier, to: value });
  }, [makeServerOnly, share.links.length, shown, tier, working]);
  const handleCloseServerOnly = useCallback(() => setConfirmServerOnly(false), []);

  const handleCreated = useCallback((link: ConnectedAppShareLink, url: string) => {
    setMadeUrls((current) => ({ ...current, [link.id]: url }));
    void reload();
  }, [reload]);
  const handleOpenCreate = useCallback(() => setCreating(true), []);

  const handleRevoke = useCallback(async (event: MouseEvent<HTMLButtonElement>) => {
    const linkId = event.currentTarget.dataset.linkId;
    if (!linkId) return;
    setWorking(true);
    onError("");
    try {
      await api.delete(`/integrations/clients/${client.id}/share-links/${linkId}`);
      // A link made in this visit: its URL (in the form's "copy it now" line too) goes with it.
      if (madeUrls[linkId]) setCreating(false);
      setMadeUrls(({ [linkId]: _revoked, ...rest }) => rest);
    } catch (err: unknown) {
      onError(errorMessage(err) ?? formatMessage({ id: "settings.connectedApps.failedRevokeShare" }));
    } finally {
      setWorking(false);
      void reload();
    }
  }, [client.id, formatMessage, madeUrls, onError, reload]);
  const handleRevokeClick = useCallback((event: MouseEvent<HTMLButtonElement>) => { void handleRevoke(event); }, [handleRevoke]);

  const handleAskRemove = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    setRemoveTarget(share.usedLinks.find((link) => link.id === event.currentTarget.dataset.linkId) ?? null);
  }, [share.usedLinks]);
  const handleCloseRemove = useCallback(() => setRemoveTarget(null), []);
  // A fresh second step first ("Verify it's you"); the dialog shows a refusal, and closing that changes nothing.
  const handleConfirmRemove = useCallback(async () => {
    if (!removeTarget) return;
    try {
      await withSecondFactorStepUp(() => api.post(`/integrations/clients/${client.id}/share-links/${removeTarget.id}/remove`), "other");
    } finally {
      void reload();
    }
  }, [client.id, reload, removeTarget]);

  const hasLinks = share.links.length + share.usedLinks.length > 0;
  const showLinks = shown === "links" || hasLinks;
  // Links are made while the App is off the Marketplace path (the editor's rule): its tier is links or only here.
  const canMakeLinks = shown === "links" && tier !== "marketplace";
  return (
    <>
      <div className="stack-y-2" data-testid="own-app-who-can-install">
        <h3 id={`${id}-title`}>
          <Text.Sans size="body" className="font-semibold" render={<span />}>{formatMessage({ id: "apps.detail.own.install.title" })}</Text.Sans>
        </h3>
        <RadioGroup<OwnAppInstallTier>
          value={shown}
          onValueChange={handleTierChange}
          aria-labelledby={`${id}-title`}
          className="gap-0"
        >
          {TIERS.map((option) => {
            const disabled = working
              || (option.tier === "server" && serverOnlyBlocked)
              // Listed or in review: it leaves the Marketplace through the rows under it, not from here.
              || (tier === "marketplace" && option.tier !== "marketplace");
            return (
              // DS Radio rows: the whole row clicks; the name, then what choosing it means.
              <label key={option.tier} className="flex min-h-11 items-start gap-3 py-2" data-testid={`own-app-install-${option.tier}`}>
                <RadioGroupItem
                  value={option.tier}
                  disabled={disabled}
                  className="mt-0.5 shrink-0"
                  // Named by its label alone; what choosing it means (and why it can't be chosen) describes it.
                  aria-labelledby={`${id}-${option.tier}`}
                  aria-describedby={option.tier === "server" && serverOnlyBlocked ? `${id}-server-description ${id}-server-blocked` : `${id}-${option.tier}-description`}
                  data-testid={`own-app-install-${option.tier}-radio`}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <Text.Sans size="body" className="font-semibold" render={<span id={`${id}-${option.tier}`} />}>{formatMessage({ id: option.labelId })}</Text.Sans>
                  <Text.Sans size="small" variant="muted" render={<span id={`${id}-${option.tier}-description`} />}>
                    {helperText(formatMessage({ id: option.descriptionId }), { why: "consequence", about: "who can install it" })}
                  </Text.Sans>
                  {option.tier === "server" && serverOnlyBlocked ? (
                    <Text.Sans size="small" variant="muted" render={<span id={`${id}-server-blocked`} />} data-testid="own-app-install-server-blocked">
                      {helperText(blockedReasons.join(" "), { why: "recovery", about: "who can install it" })}
                    </Text.Sans>
                  ) : null}
                </span>
              </label>
            );
          })}
        </RadioGroup>
      </div>
      {/* Where it stands with the Marketplace (pending, listed, rejected), and Request publishing once chosen. */}
      <AppEditorShareRows {...props} shareLinks={false} publishRequest={shown === "marketplace"} />
      {showLinks ? (
        <ConnectedAppEditorActionRow
          testId="own-app-share-links"
          title={formatMessage({ id: "apps.detail.own.shareLinks.title" })}
          description={formatMessage({ id: "apps.detail.own.shareLinks.description" })}
          action={canMakeLinks && !creating ? (
            <Button type="button" variant="outline" size="md" onClick={handleOpenCreate} data-testid="own-app-share-link-new">
              <Link2 />
              {formatMessage({ id: "apps.detail.own.shareLinks.new" })}
            </Button>
          ) : undefined}
        >
          {canMakeLinks && creating ? (
            <ConnectedAppShareLinks key={client.id} clientId={client.id} listed={false} onCreated={handleCreated} onClientUpdated={onClientUpdated} onError={onError} />
          ) : null}
          {hasLinks ? (
            <Table aria-label={formatMessage({ id: "apps.detail.own.shareLinks.title" })} data-testid="own-app-share-link-table">
              <TableHeader>
                <TableRow>
                  <TableHead>{formatMessage({ id: "apps.detail.own.shareLinks.server" })}</TableHead>
                  <TableHead>{formatMessage({ id: "apps.detail.own.shareLinks.status" })}</TableHead>
                  <TableHead align="right"><span className="sr-only">{formatMessage({ id: "apps.detail.own.shareLinks.actions" })}</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {share.usedLinks.map((link) => (
                  <TableRow key={link.id} data-testid="own-app-share-link-used">
                    <TableCell>
                      {/* The slug breaks and its line wraps: the table fits the 400px panel and a phone without scrolling sideways. */}
                      <span className="flex min-w-0 flex-col">
                        <Text.Mono size="code" className="font-semibold break-all" render={<span />}>{link.targetServerSlug ?? ""}</Text.Mono>
                        <ListRowDescription wrap>
                          {link.installed && link.installedAt
                            ? formatMessage({ id: "apps.detail.own.shareLinks.installedOn" }, { date: shortDate(link.installedAt) })
                            // Used, and that server no longer has it from this link: nothing to remove.
                            : formatMessage({ id: "apps.detail.own.shareLinks.notInstalled" })}
                        </ListRowDescription>
                      </span>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{formatMessage({ id: "apps.detail.own.shareLinks.used" })}</TableCell>
                    <TableCell align="right">
                      {link.installed ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="md"
                          onClick={handleAskRemove}
                          disabled={working}
                          data-link-id={link.id}
                          aria-label={formatMessage({ id: "apps.detail.own.shareLinks.removeAria" }, { slug: link.targetServerSlug ?? "" })}
                          data-testid="own-app-share-link-remove"
                        >
                          {formatMessage({ id: "apps.detail.own.shareLinks.remove" })}
                        </Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
                {share.links.map((link) => {
                  const slug = link.targetServerSlug ?? "";
                  const url = madeUrls[link.id];
                  return (
                    <TableRow key={link.id} data-testid="own-app-share-link-waiting">
                      <TableCell>
                        <span className="flex min-w-0 flex-col">
                          <Text.Mono size="code" className="font-semibold break-all" render={<span />}>{slug}</Text.Mono>
                          <ListRowDescription wrap>{formatMessage({ id: "apps.detail.own.shareLinks.madeOn" }, { date: shortDate(link.createdAt) })}</ListRowDescription>
                        </span>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{formatMessage({ id: "apps.detail.own.shareLinks.waiting" })}</TableCell>
                      <TableCell align="right">
                        <span className="inline-flex items-center gap-1">
                          {url ? <ShareLinkCopyButton slug={slug} url={url} /> : null}
                          <Button
                            type="button"
                            variant="ghost"
                            size="md"
                            onClick={handleRevokeClick}
                            disabled={working}
                            data-link-id={link.id}
                            aria-label={formatMessage({ id: "settings.connectedApps.revokeShareLinkAria" }, { slug })}
                            data-testid="own-app-share-link-revoke"
                          >
                            {formatMessage({ id: "settings.connectedApps.revoke" })}
                          </Button>
                        </span>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          ) : null}
        </ConnectedAppEditorActionRow>
      ) : null}
      {confirmServerOnly ? (
        <ConfirmDialog
          title={formatMessage({ id: "apps.detail.own.install.serverOnlyTitle" })}
          message={formatMessage({ id: "apps.detail.own.install.serverOnlyMessage" }, { count: share.links.length })}
          confirmLabel={formatMessage({ id: "apps.detail.sharing.serverOnly" })}
          confirmVariant="warning"
          confirmTestId="own-app-install-server-confirm"
          initialFocus="cancel"
          layer={1}
          onClose={handleCloseServerOnly}
          onConfirm={makeServerOnly}
        />
      ) : null}
      {removeTarget ? (
        <ConfirmDialog
          title={formatMessage({ id: "apps.detail.own.shareLinks.removeTitle" }, { app: client.name, slug: removeTarget.targetServerSlug ?? "" })}
          message={formatMessage({ id: "apps.detail.own.shareLinks.removeMessage" })}
          confirmLabel={formatMessage({ id: "apps.detail.own.shareLinks.remove" })}
          confirmTestId="own-app-share-link-remove-confirm"
          initialFocus="cancel"
          layer={1}
          onClose={handleCloseRemove}
          onConfirm={handleConfirmRemove}
        />
      ) : null}
    </>
  );
}
