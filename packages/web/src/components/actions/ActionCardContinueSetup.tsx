import { useRef } from "react";
import { useIntl } from "react-intl";
import { Button, MessageActionCardActions } from "@botiverse/raft-ui";
import type { ActionCardMetadata } from "@botiverse/raft-shared";
import LeavingRaftMark, { opensInNewTabAriaLabel } from "../ui/LeavingRaftMark";
import { useOpensInRaft } from "../../features/webPreview/useOpensInRaft";
import { appTabLinkProps, webLinkProps } from "../../features/webPreview/webLinkRouting";
import { installedAppSetupUrl } from "./actionCardIntentFlows";

/**
 * An installed App's setup page (Continue setup), drawn by the spec card's
 * frame under a done install card's result, from the card's result and only
 * when safe (installedAppSetupUrl). The frame keeps such a card open, so it
 * shows without unfolding the card. Nothing for any other card. A web link like a
 * message's (`webLinkProps`, the one link decision, #proj-workspace:#506): the
 * App is installed here, so in Raft Desktop a plain click opens it in Raft,
 * signed in, and it takes no ↗ there (useOpensInRaft). It is the App's own link
 * (`appTabLinkProps`), as a card Raft got for it: just after the install the
 * list of installed Apps may not have it yet.
 */
export function ActionCardContinueSetup({ metadata }: { metadata: ActionCardMetadata }) {
  const { formatMessage } = useIntl();
  const setupUrl = installedAppSetupUrl(metadata);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const inRaft = useOpensInRaft(setupUrl, linkRef, { appLink: true });
  if (setupUrl === null) return null;
  const label = formatMessage({ id: "appSetup.continue" });
  return (
    <MessageActionCardActions data-action-card-stack="actions">
      <Button
        size="md"
        variant="outline"
        className="max-w-full"
        nativeButton={false}
        role="link"
        render={<a ref={linkRef} href={setupUrl} target="_blank" rel="noopener noreferrer" {...webLinkProps} {...appTabLinkProps} aria-label={inRaft ? label : opensInNewTabAriaLabel(formatMessage, label)} />}
        data-action-card-frame-button="continue-setup"
      >
        {label}
        {inRaft ? null : <LeavingRaftMark data-icon="inline-end" />}
      </Button>
    </MessageActionCardActions>
  );
}
