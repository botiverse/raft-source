import { useCallback } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ArrowUpRight, Monitor, RefreshCw, ShieldAlert, Smartphone } from "lucide-react";
import { Button, PanelAction, PanelHeading, PanelMeta, PanelTitle, Text, TextLink, helperText } from "@botiverse/raft-ui";
import { SiteDomain } from "@botiverse/raft-ui/wip";

import Tooltip from "../../components/ui/Tooltip";
import EmptyState from "../../components/ui/EmptyState";
import type { WebPreviewWidth } from "./webPreviewStore";
import { useWebPreviewOpenLabel } from "./useWebPreviewOpenLabel";

/**
 * The web page's head and foot pieces (WebPreviewPanel, the page beside a conversation in a browser), one definition
 * wherever a web page shows in a frame (a web page tab under workspace tabs reuses them as they are, design 第 9.1 版
 * + Kirby b350fffb, "工具行 = 今天的标题栏"): the address (WebPreviewHeadAddress, its parts from useAddressParts), the page's own actions with their
 * step-outs (WebPreviewHeadActions), the foot's line (WebPreviewFootLine) and the http page's empty state
 * (WebPreviewInsecureState).
 */

/** Below this head width Refresh steps out of the head (the head has no ⋯ of its own). */
const HEAD_REFRESH_MIN = 300;
/** Below this, the width toggle steps out too: the page shows at the panel's width. */
const HEAD_WIDTH_MIN = 260;
/** Below this, Open in new tab steps out as well: the foot's line still opens one. */
const HEAD_OPEN_MIN = 200;


/** The address (useAddressParts): the host as the panel's heading, the rest muted after it. */
export function WebPreviewHeadAddress({ url, host, rest }: { url: string; host: string; rest: string }) {
  return (
    <>
      <PanelHeading>
        {/* The panel's heading (raft-design panel.md, Accessibility). */}
        <PanelTitle render={<h2><SiteDomain host={host} /></h2>} title={url} className="select-text" data-testid="web-preview-host" />
      </PanelHeading>
      {rest ? (
        <PanelMeta title={url} className="select-text" data-testid="web-preview-path">
          {rest}
        </PanelMeta>
      ) : null}
    </>
  );
}

/**
 * The page's own actions, in the head's actions before the row's Expand and Close: Open in new tab, the width
 * toggle (one button, named for the width it switches to: Phone width, a 390px frame centred, or Desktop width;
 * Jasper, so the head stays one line) and Refresh. The head fits its column (raft-design panel.md, "A head fits its
 * column"): with no ⋯ of its own, Refresh steps out first (HEAD_REFRESH_MIN), then the width (HEAD_WIDTH_MIN), then
 * Open in new tab (HEAD_OPEN_MIN; the foot's line keeps that one). `headWidth` 0: not measured yet, all show.
 * Refresh and the width only for a page that shows (`framed`); the width not while covering (a phone: the page is
 * the whole screen already).
 */
export function WebPreviewHeadActions({ headWidth, framed, covering, native, width, onOpen, onRefresh, onWidth }: {
  headWidth: number;
  framed: boolean;
  covering: boolean;
  native: boolean;
  width: WebPreviewWidth;
  onOpen: () => void;
  onRefresh: () => void;
  onWidth: (width: WebPreviewWidth) => void;
}) {
  const { formatMessage } = useIntl();
  const openLabel = useWebPreviewOpenLabel(native);
  const refreshLabel = formatMessage({ id: "webPreview.refresh" });
  const showRefresh = framed && (headWidth === 0 || headWidth >= HEAD_REFRESH_MIN);
  const showWidth = framed && !covering && (headWidth === 0 || headWidth >= HEAD_WIDTH_MIN);
  const toWidth: WebPreviewWidth = width === "desktop" ? "phone" : "desktop";
  const widthLabel = formatMessage({ id: toWidth === "phone" ? "webPreview.toPhoneWidth" : "webPreview.toDesktopWidth" });
  const toggleWidth = useCallback(() => onWidth(toWidth), [onWidth, toWidth]);
  const showOpen = headWidth === 0 || headWidth >= HEAD_OPEN_MIN;
  return (
    <>
      {showOpen ? (
        <Tooltip content={openLabel}>
          <PanelAction aria-label={openLabel} onClick={onOpen} data-testid="web-preview-open-tab">
            <ArrowUpRight />
          </PanelAction>
        </Tooltip>
      ) : null}
      {showWidth ? (
        // One button for the two widths (Jasper), so the head stays one
        // line: its icon and name are the width it switches to.
        <Tooltip content={widthLabel}>
          <PanelAction aria-label={widthLabel} onClick={toggleWidth} data-testid="web-preview-width" data-width={width}>
            {toWidth === "phone" ? <Smartphone /> : <Monitor />}
          </PanelAction>
        </Tooltip>
      ) : null}
      {showRefresh ? (
        <Tooltip content={refreshLabel}>
          <PanelAction aria-label={refreshLabel} onClick={onRefresh} data-testid="web-preview-refresh">
            <RefreshCw />
          </PanelAction>
        </Tooltip>
      ) : null}
    </>
  );
}

/**
 * One quiet line at the foot of a framed page: a site that refuses to be framed (X-Frame-Options, CSP
 * frame-ancestors) shows blank, which the app can't detect, so the way out is always on screen. Its link opens the
 * address in a new tab without opener or referrer, as a message link opens.
 */
export function WebPreviewFootLine({ url }: { url: string }) {
  const { formatMessage } = useIntl();
  const newTabLink = useCallback((chunks: ReactNode[]) => (
    <TextLink
      key="open"
      variant="muted"
      render={<a href={url} target="_blank" rel="noopener noreferrer">{chunks}</a>}
      data-testid="web-preview-hint-open"
    />
  ), [url]);
  return (
    <Text.Sans size="caption" variant="muted" className="block shrink-0 truncate border-t border-line-seam px-(--column-margin) py-1.5" data-testid="web-preview-hint">
      {helperText(formatMessage({ id: "webPreview.notShowing" }, { link: newTabLink }), { why: "recovery", about: "web preview" })}
    </Text.Sans>
  );
}

/** An http:// page is never framed (mixed content): an empty state says so and opens it in a new tab. */
export function WebPreviewInsecureState({ native, onOpen }: { native: boolean; onOpen: () => void }) {
  const { formatMessage } = useIntl();
  const openLabel = useWebPreviewOpenLabel(native);
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-(--column-margin)" data-testid="web-preview-insecure">
      <EmptyState
        icon={<ShieldAlert size={36} />}
        title={formatMessage({ id: "webPreview.insecureTitle" })}
        titleHeading="h3"
        action={(
          <Button variant="default" size="md" onClick={onOpen} data-testid="web-preview-insecure-open">
            {openLabel}
          </Button>
        )}
      />
    </div>
  );
}
