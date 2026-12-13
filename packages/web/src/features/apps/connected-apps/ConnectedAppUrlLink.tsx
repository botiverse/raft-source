import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { Check, Copy } from "lucide-react";
import { Button, TextLinkExternalIcon } from "@botiverse/raft-ui";
import Tooltip from "../../../components/ui/Tooltip";
import LeavingRaftMark, { opensInNewTabAriaLabel, useLeavingRaftLabel } from "../../../components/ui/LeavingRaftMark";
import { hostOpensApps, isHostShell } from "../../../embed";
import { hostOpenAppHash, hostOpenExternalHash, requestHostOpenApp, requestHostOpenExternal } from "../../../embed/hostOpenExternal";
import "../../webPreview/pageLinkOpener";
import { useOpensInRaft } from "../../webPreview/useOpensInRaft";
import { webLinkProps } from "../../webPreview/webLinkRouting";
import { openObject } from "../../../workspace/openObject";

/**
 * An App's address (its homepage) on the App pages. In the Raft App's settings WebView (`shell=host`) the link never
 * opens a window or takes the WebView to the App's site, where a Raft sign-in could reach a third-party page
 * (#proj-workspace:#355): a tap asks the App to open it outside (`#host=open-external`, mobile 1.28), and Copy link
 * beside it is the way through on an older App, which ignores that request. There the anchor's href is that request
 * itself, never the App's URL, so no way past the click (a long-press preview's Open, a link menu) can reach the site.
 * An App that opens Apps itself (`hostOpen=app`) is asked with `#host=open-app` instead, so it knows the link is an
 * App's (#proj-workspace:#356); an address that isn't https still asks with `#host=open-external`.
 * Elsewhere it is a web link like a message's (`webLinkProps`, the one link decision, #proj-workspace:#506): in Raft
 * Desktop the homepage of an App installed on this Server, plainly clicked, opens in Raft as that App's (its tab beside
 * the conversation, its page in the main area); any other address (an App not installed here, a privacy policy) in
 * Raft or the system browser as How web links open says. Only where it opens in Raft does it drop the ↗ and "(opens
 * in a new tab)" (useOpensInRaft): the person hasn't left Raft. As a `button` (an installed App's head, App detail v6:
 * "Open hands.build ↗") it is the same link drawn as an outline Button whose label is `label`.
 */
export function ConnectedAppUrlLink({ url, label, className = "", variant = "address", testId }: {
  url?: string | null;
  label?: string | null;
  className?: string;
  /**
   * `address`: the address itself, in mono (Basic information, a head without the button); `text`: a link in words, in
   * the text's ink (the Privacy card's "Privacy policy"); `button`: an outline Button saying where it goes (an
   * installed App's head: "Open hands.build").
   */
  variant?: "address" | "text" | "button";
  testId?: string;
}) {
  const { formatMessage } = useIntl();
  const opensInNewTab = useLeavingRaftLabel();
  const hosted = isHostShell();
  const opensApps = hostOpensApps();
  const href = url?.trim();
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const inRaft = useOpensInRaft(hosted ? null : href, anchorRef);
  const openOutside = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (!href) return;
    if (!hosted) {
      // The one link decision (openObject), as from a details panel; else the link's own way.
      openObject({ kind: "page", url: event.currentTarget.href }, { from: "panel", trigger: event });
      return;
    }
    event.preventDefault();
    if (opensApps && requestHostOpenApp(href)) return;
    requestHostOpenExternal(href);
  }, [hosted, opensApps, href]);
  if (!href) return null;
  const visibleLabel = label?.trim() || href;
  // In the host shell: the request, or no href at all for an address that isn't http(s).
  const anchorHref = hosted ? (opensApps ? hostOpenAppHash(href) : null) ?? hostOpenExternalHash(href) ?? undefined : href;
  // A mailto: opens the mail app, not a page: no new tab for it.
  const newTab = !hosted && !/^mailto:/i.test(href);
  // The anchor's own attributes, the same in every variant (in the host shell: the request as its href, no window).
  const anchorProps = {
    ref: anchorRef,
    href: anchorHref,
    ...(newTab ? { target: "_blank" } : {}),
    rel: "noopener noreferrer",
    onClick: openOutside,
    // A middle click from the panel too (WebLinkRouter would take it as from a conversation).
    ...(hosted ? null : { ...webLinkProps, onAuxClick: (event: MouseEvent<HTMLAnchorElement>) => { if (event.button === 1) openOutside(event); } }),
  };
  const link = variant === "button" ? (
    <Button
      variant="outline"
      size="md"
      className={`max-w-full ${hosted ? "" : className}`.trim()}
      nativeButton={false}
      role="link"
      // The anchor's name is the label, then where it opens (the ↗'s words), as the other leaving-Raft buttons'.
      render={<a {...anchorProps} aria-label={inRaft ? visibleLabel : opensInNewTabAriaLabel(formatMessage, visibleLabel)} />}
      data-testid={testId}
    >
      <span className="min-w-0 truncate">{visibleLabel}</span>
      {inRaft ? null : <LeavingRaftMark data-icon="inline-end" />}
    </Button>
  ) : (
    <Tooltip content={href}>
    <a
      {...anchorProps}
      data-testid={testId}
      className={`inline-flex max-w-full min-w-0 items-center rounded-sticker ${variant === "text" ? "text-callout text-foreground" : "font-mono text-mono-meta text-foreground-muted"} outline-none hover:text-foreground focus-visible:shadow-focus ${hosted ? "" : className}`.trim()}
    >
      {/* The underline stays on the text and stops before the ↗ (raft-design
          navigation.md "Links that leave Raft"). */}
      <span className="min-w-0 truncate underline decoration-[1.5px] underline-offset-[3px]">{visibleLabel}</span>
      {inRaft ? null : <TextLinkExternalIcon label={opensInNewTab} />}
    </a>
    </Tooltip>
  );
  if (!hosted) return link;
  return (
    <span className={`inline-flex max-w-full min-w-0 items-center gap-1 ${className}`.trim()}>
      {link}
      <CopyAppUrlButton url={href} />
    </span>
  );
}

function CopyAppUrlButton({ url }: { url: string }) {
  const { formatMessage } = useIntl();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = useCallback(() => {
    void navigator.clipboard.writeText(url).then(() => setCopied(true), () => {});
  }, [url]);
  const label = formatMessage({ id: copied ? "apps.externalLink.copied" : "apps.externalLink.copy" });
  return (
    <Button size="icon-sm" variant="ghost" type="button" className="shrink-0" onClick={copy} aria-label={label} data-testid="connected-app-url-copy">
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
    </Button>
  );
}
