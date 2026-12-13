import { TextLink, TextLinkExternalIcon } from "@botiverse/raft-ui";
import { useCallback, useRef } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import "../../features/webPreview/pageLinkOpener";
import { useOpensInRaft } from "../../features/webPreview/useOpensInRaft";
import { webLinkProps } from "../../features/webPreview/webLinkRouting";
import { openObject } from "../../workspace/openObject";
import { opensInNewTabAriaLabel } from "../ui/LeavingRaftMark";

/**
 * An agent's App row's link to the App's homepage: its name in the row's App cell (v33 D2 agent-penny; once a "View
 * service" link). A web link like a message's (`webLinkProps`, the one link decision, #proj-workspace:#506): in Raft
 * Desktop the homepage of an App installed on this Server, plainly clicked, opens in Raft as that App's; any other
 * address in Raft or the system browser as How web links open says. Where it opens in Raft it has no ↗ and no "(opens
 * in a new tab)" (useOpensInRaft). Anywhere it opens a new browser tab, it has both.
 */
export function AgentViewServiceLink({ href, label, className = "text-callout" }: {
  href: string;
  /** The link's words: the App's name in its row's App cell (v33 D2 agent-penny). */
  label: string;
  className?: string;
}) {
  const { formatMessage } = useIntl();
  const ref = useRef<HTMLAnchorElement>(null);
  const inRaft = useOpensInRaft(href, ref);
  // The one link decision (openObject), as from a details panel; WebLinkRouter leaves it alone (a middle click is its).
  const openLink = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    openObject({ kind: "page", url: event.currentTarget.href }, { from: "panel", trigger: event });
  }, []);
  return (
    <TextLink
      render={<a ref={ref} href={href} target="_blank" rel="noopener noreferrer" onClick={openLink} onAuxClick={(event) => { if (event.button === 1) openLink(event); }} {...webLinkProps} aria-label={inRaft ? undefined : opensInNewTabAriaLabel(formatMessage, label)} />}
      className={className}
    >
      {label}
      {inRaft ? null : <TextLinkExternalIcon label={formatMessage({ id: "common.opensInNewTab" })} />}
    </TextLink>
  );
}
