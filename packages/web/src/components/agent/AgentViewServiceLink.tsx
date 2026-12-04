import { TextLink, TextLinkExternalIcon } from "@botiverse/raft-ui";
import { useCallback, useRef } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { openInstalledAppOnPlainClick } from "../../features/webPreview/webLinkOpen";
import { useOpensAsAppTab } from "../../features/webPreview/useOpensAsAppTab";
import { useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { opensInNewTabAriaLabel } from "../ui/LeavingRaftMark";

/**
 * An agent's App row's View service: the App's homepage. In Raft Desktop the homepage of an App installed on this
 * Server opens as that App's tab beside the conversation (openInstalledAppBeside); there it stays in Raft, so it has no
 * ↗ and no "(opens in a new tab)" (useOpensAsAppTab). Anywhere it opens a new browser tab, it has both.
 */
export function AgentViewServiceLink({ href }: { href: string }) {
  const { formatMessage } = useIntl();
  const raftHostnames = useRaftPermalinkHostnames();
  const ref = useRef<HTMLAnchorElement>(null);
  const inRaft = useOpensAsAppTab(href, ref);
  const openInstalledApp = useCallback((event: MouseEvent<HTMLAnchorElement>) => openInstalledAppOnPlainClick(event, raftHostnames), [raftHostnames]);
  const label = formatMessage({ id: "agent.detail.viewService" });
  return (
    <TextLink
      render={<a ref={ref} href={href} target="_blank" rel="noopener noreferrer" onClick={openInstalledApp} aria-label={inRaft ? undefined : opensInNewTabAriaLabel(formatMessage, label)} />}
      className="text-footnote"
    >
      {label}
      {inRaft ? null : <TextLinkExternalIcon label={formatMessage({ id: "common.opensInNewTab" })} />}
    </TextLink>
  );
}
