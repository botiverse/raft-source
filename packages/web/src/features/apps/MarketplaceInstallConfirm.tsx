import { useCallback, useId, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Button, Dialog, DialogBody, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle, helperText } from "@botiverse/raft-ui";
import { effectiveAllowedOAuthScopes } from "@botiverse/raft-shared";
import type { AppAgentAccessMode } from "@botiverse/raft-shared";
import { AppPromptTextSection } from "../../components/integrations/AppPromptText";
import { ConnectedAppBotInstallOption } from "../../components/settings/ConnectedAppBot";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../components/ui/NarrowDialog";
import type { ConnectedAppListing } from "./connected-apps/connectedAppTypes";
import { InstallAgentAccessChoice } from "./InstallAgentAccessChoice";
import { AppAddApproves } from "./InstalledAppPrivacy";
import { revealAgentListOnOpen } from "./agentListReveal";

/**
 * A Raft App's install confirmation, opened by its card's Add (Discover and
 * its Recommended cards) and by its details' Add (#wg-apps-ux:#24, so who can
 * use it is asked wherever it is added): what installing approves on this Server, exactly
 * as the Marketplace detail's "Installing approves" section lists it and
 * Add sends it (the permissions, "Also add @bot to …" when the App ships a
 * bot, and the agent text with the consent flag on), then which agents can
 * use it (All agents or Selected agents, preselected as the App suggests;
 * #proj-apps:#102), then Cancel or Add. The
 * same parts as an install card's dialog (`InstallAppCardDialog`), which
 * installs through the card instead. The caller installs (`onConfirm`) and
 * shows a refusal in `errorBanner`; a 409 updates `listing` in place, so the
 * next Add sends what the admin now sees.
 */
export function MarketplaceInstallConfirm({
  listing,
  serverName,
  promptTextConsent,
  saving,
  errorBanner,
  installWithBot,
  onBotCheckedChange,
  onCancel,
  onConfirm,
}: {
  listing: ConnectedAppListing;
  serverName: string;
  promptTextConsent: boolean;
  /** The install is running: nothing closes it and Add says Adding…. */
  saving: boolean;
  errorBanner: ReactNode;
  /** "Also add @bot": what Add sends. */
  installWithBot: boolean;
  onBotCheckedChange: (checked: boolean) => void;
  onCancel: () => void;
  /** Install, opening it to the agents chosen here. */
  onConfirm: (agentAccess: AppAgentAccessMode) => void;
}) {
  const { formatMessage } = useIntl();
  // What the admin picked for this App; until then, what the App suggests.
  const [picked, setPicked] = useState<{ listingId: string; value: AppAgentAccessMode } | null>(null);
  const agentAccess = picked?.listingId === listing.id ? picked.value : listing.agentAccessDefault;
  const handleAgentAccessChange = useCallback((value: AppAgentAccessMode) => setPicked({ listingId: listing.id, value }), [listing.id]);
  const handleConfirm = useCallback(() => {
    // Added for selected agents, its details open on the agent list (the caller opens them once it is added).
    if (agentAccess === "selected") revealAgentListOnOpen(listing.id);
    onConfirm(agentAccess);
  }, [agentAccess, listing.id, onConfirm]);
  const titleId = useId();
  // Its bot, joining with the add, reads where it is invited: Messages and Files say so while it is checked.
  const sender = useMemo(() => (listing.bot && installWithBot ? { handle: listing.bot.handle } : null), [installWithBot, listing.bot]);
  const title = formatMessage({ id: "apps.addDialog.title" }, { name: listing.name });
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !saving) onCancel();
  }, [onCancel, saving]);
  return (
    <Dialog open onOpenChange={handleOpenChange} disablePointerDismissal>
      <NarrowDialogContent
        narrow="sheet"
        aria-labelledby={titleId}
        data-testid="apps-install-confirm"
        title={title}
        titleId={titleId}
        closeLabel={formatMessage({ id: "common.close" })}
        closeDisabled={saving}
        header={(
          <DialogHeader>
            <DialogTitle id={titleId}>{title}</DialogTitle>
            <DialogClose aria-label={formatMessage({ id: "common.close" })} />
          </DialogHeader>
        )}
      >
        <DialogBody className="grid gap-4">
          <DialogDescription>{helperText(formatMessage({ id: "apps.detail.addApproves" }), { why: "consequence", about: "app install" })}</DialogDescription>
          {/* Exactly what Add sends as expected_scopes / expected_groups (#wg-apps-ux:#29: the chat card's dialog draws the same). */}
          <AppAddApproves scopes={effectiveAllowedOAuthScopes(listing.allowedScopes)} groups={listing.appNotificationGroups} sender={sender} />
          {listing.bot ? (
            <ConnectedAppBotInstallOption
              appName={listing.name}
              bot={listing.bot}
              serverName={serverName}
              checked={installWithBot}
              disabled={saving}
              onCheckedChange={onBotCheckedChange}
            />
          ) : null}
          <InstallAgentAccessChoice
            appName={listing.name}
            value={agentAccess}
            suggested={listing.agentAccessDefault}
            disabled={saving}
            onChange={handleAgentAccessChange}
          />
          {promptTextConsent && listing.promptTextRevisionId ? (
            <AppPromptTextSection fields={listing.promptTextFields} service={listing.clientId} />
          ) : null}
          {errorBanner}
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <Button type="button" variant="ghost" size="lg" onClick={onCancel} disabled={saving}>
            {formatMessage({ id: "common.confirm.cancel" })}
          </Button>
          <DialogCommit>
            {(inHead) => (
              <Button
                type="button"
                variant="primary"
                size={inHead ? "md" : "lg"}
                loading={saving}
                disabled={saving}
                onClick={handleConfirm}
                data-testid="apps-install-confirm-add"
              >
                {formatMessage({ id: "apps.addDialog.add" }, { name: listing.name })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
