import { useId } from "react";
import type { DesktopWebPreviewBridge } from "@botiverse/raft-shared";

import { FrameSlot, HostedFramePortal, useFrameHost } from "../../components/layout/frameHost";
import type { FrameHostLayerTier } from "../../components/layout/frameHost";
import { WEB_PREVIEW_PHONE_WIDTH, WEB_PREVIEW_SANDBOX } from "./webPreviewStore";
import type { WebPreviewWidth } from "./webPreviewStore";
import { useFirstLoadBusy } from "./pageFrames";
import type { FirstLoadBusy } from "./pageFrames";
import { DesktopSiteView } from "./DesktopWebPreviewView";
import { WebPreviewFootLine, WebPreviewInsecureState } from "./WebPreviewHead";

/**
 * A web page's body, below its head (WebPreviewPanel beside a conversation), one definition wherever a web page
 * shows (a web page tab under workspace tabs reuses it as it is, design 第 9.1 版 + Kirby b350fffb, "工具行 =
 * 今天的标题栏"): a page that can be shown (`framed`) is the page (SiteFrame) with one quiet line at its foot (none in
 * Raft Desktop's native view: nothing refuses a real view); one that can't (http in a frame: mixed content) is the
 * Not secure empty state, which opens it in a new tab (`onOpen`).
 */
export function WebPreviewPageBody({ url, title, framed, width, reloads, native, layer, onOpen, firstLoad }: {
  url: string;
  /** The frame's title (its host). */
  title: string;
  /** The page can be shown here (canShowWebPreview). */
  framed: boolean;
  /** The width the page shows at ("desktop" while covering or in the native view). */
  width: WebPreviewWidth;
  /** Refresh count: a new one mounts the frame again. */
  reloads: number;
  native: DesktopWebPreviewBridge | null;
  layer: FrameHostLayerTier;
  onOpen: () => void;
  /**
   * The frame's first-load busy, held by whoever needs to read it too (a page tab: its background keeps the frame
   * loaded meanwhile; useFirstLoadBusy keyed by the address and the refresh count). Absent: the frame's own.
   */
  firstLoad?: FirstLoadBusy;
}) {
  if (!framed) return <WebPreviewInsecureState native={native !== null} onOpen={onOpen} />;
  return (
    // The page is full-bleed: cut on a hard line where a clipped column ends (index.css Rule 2).
    <div className="flex min-h-0 flex-1 flex-col" data-clip-edge="cut">
      <div className="min-h-0 flex-1 overflow-hidden">
        <SiteFrame url={url} title={title} width={width} reloads={reloads} native={native} layer={layer} firstLoad={firstLoad} />
      </div>
      {native ? null : <WebPreviewFootLine url={url} />}
    </div>
  );
}

function SiteFrame({ url, title, width, reloads, native, layer, firstLoad }: { url: string; title: string; width: WebPreviewWidth; reloads: number; native: DesktopWebPreviewBridge | null; layer: FrameHostLayerTier; firstLoad?: FirstLoadBusy }) {
  // Shared fixed iframe host layer (#proj-workspace:#467, #470): inside the
  // workspace row the frame lives in `<FrameHostLayer>` and only a slot sits
  // here, so the side card expanding, collapsing, moving between the side
  // column's places (beside, floating, covering), being resized or covered
  // never reparents the iframe, which would reload the page (losing what the
  // person typed, a sign-in, the scroll). Outside `<FrameHostProvider>` (or
  // under DisableFrameHost) it renders inline as before. One entry per panel
  // instance (`useId`); Refresh is a new key and a new entry. The native
  // view below is not a frame and is left as it is.
  const frameHost = useFrameHost();
  const instanceId = useId();
  const hostedId = `web:${url}#${reloads}:${instanceId}`;
  // Busy (the layer never evicts it) until the page's first load, or until it
  // gives up on one that never comes (useFirstLoadBusy): an evicted frame comes
  // back as a fresh one when its tab shows again, busy again from then.
  const own = useFirstLoadBusy(hostedId);
  const { busy, onLoad, onEvict, frameRef } = firstLoad ?? own;
  // `credentialless` (Chromium): the page loads in a fresh, throwaway storage
  // partition with no cookies of the person's, so a site they are signed in
  // to elsewhere shows signed out here and can't act as them. A boolean
  // attribute React knows; browsers without it ignore it.
  const credentialless = { credentialless: true };
  // Raft Desktop with its web preview view: a placeholder the shell's real
  // browser view is laid over (DesktopWebPreviewView), not a frame.
  if (native) return <DesktopSiteView bridge={native} url={url} title={title} />;
  const frame = (
    <iframe
      key={`${url}#${reloads}`}
      ref={frameRef}
      src={url}
      title={title}
      // Every token is justified at WEB_PREVIEW_SANDBOX (security boundary).
      sandbox={WEB_PREVIEW_SANDBOX}
      // The page learns only that it was opened from Raft, Raft's origin
      // (`https://app.raft.build`), never which page: no channel, message or
      // path. An embedded player needs that much (YouTube's /embed refuses to
      // play with no Referer at all, "Error 153"); an http page gets nothing.
      // Only the frame sends it: the new-tab links stay `noreferrer`, and the
      // document's own Referrer-Policy is unchanged.
      referrerPolicy="strict-origin"
      // No powerful features at all: camera, microphone, geolocation,
      // clipboard, payment, fullscreen and the rest are denied to the page.
      allow=""
      {...credentialless}
      onLoad={onLoad}
      className="block size-full border-0"
      data-testid="web-preview-frame"
    />
  );
  // Phone width: the 390px box goes with the frame into the layer, whole. The
  // two widths keep one element tree, so the frame stays the same element (no
  // reload) when the width changes, as it does when the card starts covering
  // (covering shows the desktop width).
  const phone = width === "phone";
  const content = (
    <div className={phone ? "flex h-full justify-center overflow-hidden bg-fill-subtle py-4" : "size-full"} data-testid={phone ? "web-preview-phone" : undefined}>
      <div
        className={phone ? "h-full shrink-0 overflow-hidden rounded-[6px] border border-line-hairline bg-layer-card" : "size-full"}
        style={phone ? { width: WEB_PREVIEW_PHONE_WIDTH } : undefined}
      >
        {frame}
      </div>
    </div>
  );
  if (frameHost === null) return content;
  return (
    <>
      <FrameSlot id={hostedId} layer={layer} className="size-full" data-testid="web-preview-frame-slot" />
      <HostedFramePortal id={hostedId} busy={busy} onEvict={onEvict}>
        {content}
      </HostedFramePortal>
    </>
  );
}
