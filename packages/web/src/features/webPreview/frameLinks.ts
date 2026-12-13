/**
 * A link out of a frame Raft doesn't trust (#proj-workspace:#506 PR 3b; raft-design navigation.md, "Where Raft isn't
 * signed in"): an Artifact's page (its `openLink`, ArtifactFrame openFrameLink) or an HTML attachment's preview (its
 * parent-owned link hotspots and their fallback button, attachmentPreviewSurfaces). Both come here, after the checks
 * their surface already has, which stay theirs and are never loosened (the Artifact: http(s) only, behind Porthole's
 * confirm; the attachment: validateAttachmentPreviewExternalLink, parent-owned clicks only, a cooldown):
 *
 * - A browser (no Raft Desktop bridge): exactly as before, a new browser tab with no opener and no referrer (the
 *   attachment's through its about:blank reservation).
 * - Raft Desktop: what the address is, by classifyLinkTarget with NO App origins (a page's address never gets an App's
 *   sign-in identity). Raft's own pages (`raft`): an Artifact's, past Porthole's confirm, as before (`view.open`: main's
 *   own-page route, in the app); an attachment preview's go to the system browser, never into an in-app route.
 * - From an object window (`view` isn't the main window), or without a real activation (`activated`, frameActivation):
 *   the system browser, as before; no question, nothing read or recorded.
 * - A real activation in the main window: the one decision for a plain click (routeLink): In Raft as a page
 *   (openObject, laid out by layer 2: a workspace tab, or beside the conversation), In your browser the system
 *   browser, not chosen yet the first-time question (WebLinkRouter's, with no element), then as answered. An address
 *   on an installed App's origin goes to the system browser: in Raft, the layout would give it the App's identity.
 *
 * The decision itself lives with the one link decision (pageLinkOpener decideFrameLink, registered here when that
 * module loads): this file stays light, because an Artifact's frame is also the public Artifact page's, whose entry
 * must not pull the app in. Not registered (the public page): the system browser.
 *
 * True: opened, or handed to the decision (the question asked). False: nothing opened (the attachment's reservation
 * blocked in a browser, which shows its fallback button; a Raft page on a shell without openInSystemBrowser).
 */
import { classifyLinkTarget } from "@botiverse/raft-shared";

import { openAttachmentPreviewExternalLink } from "../../components/message/attachmentPreviewExternalLink";
import { raftPermalinkHostnames } from "../../store/raftAppHosts";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { openInSystemBrowser } from "../objectWindows/systemBrowser";

export type FrameLinkSource = "artifact" | "attachment-preview";

export interface FrameLinkOptions {
  source: FrameLinkSource;
  /** The window the frame shows in (useOwnerWindow): the main window, or an object window. */
  view: Window;
  /** A real activation in `view` as the link came (frameActivation), read by the caller. */
  activated: boolean;
  /** Raft's own element the link came through (the frame's box, the hotspot): where layer 2 lays the page out from. */
  triggerEl?: HTMLElement | null;
}

/**
 * The one decision for a web link a frame asked for with a real activation in the main window of Raft Desktop: true
 * where it took it (in Raft, or the first-time question), false for the system browser.
 */
export type FrameLinkDecision = (href: string, opts: FrameLinkOptions) => boolean;

let frameLinkDecision: FrameLinkDecision | null = null;

/** pageLinkOpener's decideFrameLink, registered when it loads; returns the unregister. */
export function registerFrameLinkDecision(decide: FrameLinkDecision): () => void {
  frameLinkDecision = decide;
  return () => {
    if (frameLinkDecision === decide) frameLinkDecision = null;
  };
}

/**
 * Whether `view` has a real activation now (`navigator.userActivation.isActive`): a click on Artifact's confirm or on
 * an attachment's hotspot, not a page's script. Where the browser has no User Activation API (jsdom), treated as
 * activated: the caller's own gate (Porthole's confirm, a parent-owned click) is the activation there.
 */
export function frameActivation(view: Window): boolean {
  const activation = (view.navigator as { userActivation?: { isActive: boolean } } | undefined)?.userActivation;
  return activation === undefined ? true : activation.isActive;
}

/** A new tab of `view` with no opener and no referrer: Raft Desktop's main hands it to the system browser. */
function openWithoutOpener(href: string, view: Window): true {
  view.open(href, "_blank", "noopener,noreferrer");
  return true;
}

/** A browser: as each surface opened its links before (#proj-workspace:#506 contract point 2). */
function openInBrowserTab(href: string, { source, view }: FrameLinkOptions): boolean {
  if (source === "artifact") return openWithoutOpener(href, view);
  return openAttachmentPreviewExternalLink({ href }, (url, target) => view.open(url, target));
}

/** Opens `href`, a link a frame asked for, already checked by its surface (see the file comment). */
export function openLinkFromFrame(href: string, opts: FrameLinkOptions): boolean {
  if (!getDesktopBridge()) return openInBrowserTab(href, opts);
  // No App origins: the App rule is for Raft's own links, never a frame's.
  const target = classifyLinkTarget(href, raftPermalinkHostnames(), []);
  // Raft's own page. An Artifact's link: as before, `view.open`, which Raft Desktop's main opens in the app (its own-page
  // route, ownAppRoute: only the shared route prefixes, as a raft:// link), after Porthole's confirm showed the address;
  // a link between Artifacts stays signed in (#proj-workspace:#506, Remy 31b21874). An attachment's preview refuses
  // Raft's hosts before this; any that got here goes to the system browser by name, never window.open (an in-app route).
  if (target === "raft") return opts.source === "artifact" ? openWithoutOpener(href, opts.view) : openInSystemBrowser(href);
  const { view } = opts;
  if (view !== globalThis.window || !opts.activated || target !== "web" || !frameLinkDecision) return openWithoutOpener(href, view);
  return frameLinkDecision(href, opts) || openWithoutOpener(href, view);
}
