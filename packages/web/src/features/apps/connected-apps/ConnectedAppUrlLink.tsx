import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { Check, Copy } from "lucide-react";
import { Button, TextLinkExternalIcon } from "@botiverse/raft-ui";
import Tooltip from "../../../components/ui/Tooltip";
import { useLeavingRaftLabel } from "../../../components/ui/LeavingRaftMark";
import { hostOpensApps, isHostShell } from "../../../embed";
import { hostOpenAppHash, hostOpenExternalHash, requestHostOpenApp, requestHostOpenExternal } from "../../../embed/hostOpenExternal";
import { openInstalledAppOnPlainClick } from "../../webPreview/webLinkOpen";
import { useOpensAsAppTab } from "../../webPreview/useOpensAsAppTab";
import { useRaftPermalinkHostnames } from "../../../store/raftAppHosts";

/**
 * An App's address (its homepage) on the App pages. In the Raft App's settings WebView (`shell=host`) the link never
 * opens a window or takes the WebView to the App's site, where a Raft sign-in could reach a third-party page
 * (#proj-workspace:#355): a tap asks the App to open it outside (`#host=open-external`, mobile 1.28), and Copy link
 * beside it is the way through on an older App, which ignores that request. There the anchor's href is that request
 * itself, never the App's URL, so no way past the click (a long-press preview's Open, a link menu) can reach the site.
 * An App that opens Apps itself (`hostOpen=app`) is asked with `#host=open-app` instead, so it knows the link is an
 * App's (#proj-workspace:#356); an address that isn't https still asks with `#host=open-external`.
 * In Raft Desktop the homepage of an App installed on this Server, plainly clicked, opens as that App's tab beside the
 * conversation on screen (openInstalledAppBeside); with no conversation to open beside (the Apps page,
 * #proj-workspace:#414), it opens outside as before. Only where it opens in Raft does it drop the ↗ and "(opens in a
 * new tab)" (useOpensAsAppTab): the person hasn't left Raft.
 */
export function ConnectedAppUrlLink({ url, label, className = "", variant = "address", testId }: {
  url?: string | null;
  label?: string | null;
  className?: string;
  /** `address`: the address itself, in mono (the head, Basic information); `text`: a link in words, in the text's ink (the Privacy card's "Privacy policy"). */
  variant?: "address" | "text";
  testId?: string;
}) {
  const opensInNewTab = useLeavingRaftLabel();
  const hosted = isHostShell();
  const opensApps = hostOpensApps();
  const href = url?.trim();
  const raftHostnames = useRaftPermalinkHostnames();
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const inRaft = useOpensAsAppTab(hosted ? null : href, anchorRef);
  const openOutside = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (!href) return;
    if (!hosted) {
      openInstalledAppOnPlainClick(event, raftHostnames);
      return;
    }
    event.preventDefault();
    if (opensApps && requestHostOpenApp(href)) return;
    requestHostOpenExternal(href);
  }, [hosted, opensApps, href, raftHostnames]);
  if (!href) return null;
  const visibleLabel = label?.trim() || href;
  // In the host shell: the request, or no href at all for an address that isn't http(s).
  const anchorHref = hosted ? (opensApps ? hostOpenAppHash(href) : null) ?? hostOpenExternalHash(href) ?? undefined : href;
  // A mailto: opens the mail app, not a page: no new tab for it.
  const newTab = !hosted && !/^mailto:/i.test(href);
  const link = (
    <Tooltip content={href}>
    <a
      ref={anchorRef}
      href={anchorHref}
      {...(newTab ? { target: "_blank" } : {})}
      rel="noopener noreferrer"
      onClick={openOutside}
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
