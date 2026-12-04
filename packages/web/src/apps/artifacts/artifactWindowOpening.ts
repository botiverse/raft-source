import { createContext } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { ObjectInboxItem } from "@botiverse/raft-shared";
import { canOpenObjectWindows, openObjectWindow, useObjectWindow } from "../../features/objectWindows";
import { useServerStore } from "../../store/serverStore";

import { artifactActivityTarget } from "./artifactActivityRow";
import type { ArtifactOpenSource } from "./artifactAnalytics";
import { ARTIFACT_OPEN_FROM_PARAM, withArtifactOpenParams, withoutArtifactOpenParams } from "./artifactLinks";
import type { ArtifactLinkTarget } from "./artifactLinks";
import { rememberArtifactCard } from "./artifactOpenIntent";
import { isStandaloneMobileWebApp } from "./artifactWindow";

/**
 * The Artifact mini window (#337 PR3, #367; xxchan and Kirby): in Raft Desktop
 * (with `facts.objectWindows`), an Artifact can open in an object window of
 * its own (features/objectWindows), its viewer there (ArtifactObjectWindow.tsx).
 *
 * - "Open in new page" (a message card's ↗, the viewer's ⋯, a home row/tile's
 *   explicit button or context menu) becomes "Open in new window", with a
 *   window icon, and opens it in the object window. Plain clicks on a home row
 *   or message card open in place.
 * - One window per Artifact (#367): opening an Artifact opens its own window
 *   (up to MAX_OBJECT_WINDOWS = 8; beyond that it falls back to the main
 *   window); opening an already-open Artifact raises that existing window
 *   instead of opening a duplicate or replacing another Artifact's window. Same
 *   version/latest raises without remounting; switching between latest and a
 *   pinned version updates and remounts that window.
 * - The window moves the Artifact, and remembers where it came from (xxchan
 *   11-21, #proj-workspace:#353): opened from an in-place viewer (its ⋯, beside
 *   a conversation, the shell's card, the Artifacts home's), that viewer
 *   closes once the window shows it (`closeInPlace`); and every window keeps
 *   the main window's page it was opened from (`origin`), where Open in main
 *   window shows it again (ArtifactObjectWindows).
 *
 * A browser or an older shell without `facts.objectWindows`: none of this, each
 * opener does what it did (openArtifactInWindow answers false). An opener
 * decides with the answer its label was drawn with (useArtifactMiniWindows,
 * passed as `enabled`), so what it says and what it does never differ.
 */
export const ARTIFACT_OBJECT_WINDOW_KIND = "artifact";

/**
 * What an Artifact window shows: the Artifact at a version (null: the latest), what opened it (`artifact_opened`),
 * and the main window's page it was opened from (artifactWindowOriginOf: this app's `/s/…` path and params, the
 * Artifact's own params left out), where Open in main window shows it again; none for a window opened before
 * windows kept it, or from a page outside a server's (Open in main window then opens the Artifacts home's viewer).
 */
export interface ArtifactWindowPayload {
  target: ArtifactLinkTarget;
  source: ArtifactOpenSource;
  origin?: string;
}

/** Activity's `&review=` beside an Artifact's address (core's SEARCH_OPEN_REVIEW_PARAM, which an app does not import). */
const ACTIVITY_REVIEW_PARAM = "review";

/**
 * The page an Artifact window remembers it was opened from: the address's path and params without the params that
 * open an Artifact over it (`artifact`, `version`, `from`; and `review`, which Activity's slot adds with them), so
 * the page as it is under the viewer, and as it is once that viewer closes; the hash dropped. Compared as is with
 * the main window's page at Open in main window (the same page: it reopens in place).
 */
export function artifactWindowOriginOf(pathname: string, search: string): string {
  const params = withoutArtifactOpenParams(new URLSearchParams(search));
  params.delete(ACTIVITY_REVIEW_PARAM);
  const rest = params.toString();
  return rest ? `${pathname}?${rest}` : pathname;
}

/** An origin a payload may carry: one of this app's own server pages (`/s/…`), never another site or a scheme. */
function isArtifactWindowOrigin(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/s/");
}

/**
 * The main window's page as its router has it (artifactWindowOriginOf), read as a window opens. Registered by
 * ArtifactObjectWindows (mounted above the server layout inside the router): the openers run in the main window,
 * whereas an object window's document has no address of its own, so it is never read there. None registered (a test,
 * a surface without the shell host): windows keep no origin.
 */
let mainWindowPage: (() => string) | null = null;

/** Registers the main window's page reader (ArtifactObjectWindows); the returned function unregisters it. */
export function registerArtifactWindowOrigin(read: () => string): () => void {
  mainWindowPage = read;
  return () => {
    if (mainWindowPage === read) mainWindowPage = null;
  };
}

/**
 * The in-place viewer an item is drawn in, as its close (the one its own close button calls): the main window's
 * viewers provide it (ArtifactViewer), an object window's none. Open in new window (ArtifactOpenElsewhereItem) moves
 * the Artifact with it (`closeInPlace`).
 */
export const ArtifactInPlaceCloseContext = createContext<(() => void) | null>(null);

/** Whether Artifacts open in windows of their own here: Raft Desktop hosting object windows. */
export function useArtifactMiniWindows(): boolean {
  return canOpenObjectWindows();
}

/**
 * Whether the viewer's ⋯ shows an item that opens the Artifact in a separate window or browser tab (`#399`):
 * - hidden inside an Artifact's own Desktop object window (no session-losing bounce to the system browser);
 * - hidden in a standalone mobile/tablet home-screen PWA (`_blank` bounces out to the system browser);
 * - shown in Raft Desktop main window (`Open in new window`), computer PWAs (`Open in new window`), and browser tabs (`Open in new page`).
 */
export function useArtifactOpenElsewhereShown(): boolean {
  const inWindow = useObjectWindow() !== null;
  const miniWindows = useArtifactMiniWindows();
  if (inWindow) return false;
  return miniWindows || !isStandaloneMobileWebApp();
}

/** A click that asks for another window: Cmd (macOS) or Ctrl with the primary button, no Shift or Alt. */
export function isNewWindowClick(event: Pick<ReactMouseEvent | MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">): boolean {
  return event.button === 0 && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey;
}

export interface OpenArtifactWindowOptions {
  /** useArtifactMiniWindows() as the opener drew its label: false, and nothing opens. */
  enabled: boolean;
  source: ArtifactOpenSource;
  /** Legacy flag kept for caller compatibility; Artifact windows always key on Artifact ID. */
  additional?: boolean;
  /** The row or button it was opened from: focus goes back there when the window closes. */
  from?: Element | null;
  /** The window's first title, until the viewer names it. */
  title?: string;
  /**
   * The in-place viewer it is opened from (ArtifactInPlaceCloseContext): closed once the window shows the Artifact,
   * so it moves there; left as it is when the window doesn't open. Only the viewer's ⋯ has one.
   */
  closeInPlace?: (() => void) | null;
}

function artifactWindowKeyState(version: number | null): string {
  return version === null ? "latest" : `v${version}`;
}

/**
 * Open `target` in an Artifact window: true when it shows in one, false when
 * the caller shows it its usual way (no object windows here, `enabled: false`,
 * eight already open and this Artifact does not already have a window, or the
 * shell refused the window).
 *
 * One window per Artifact (#367): keyed on `target.id`, with `keyState`
 * encoding `latest` vs `v<n>`. Re-opening an already-open Artifact raises its
 * window instead of opening a duplicate (keeping its viewer intact on matching
 * version/latest, or replacing it when switching between latest and a pinned
 * version); opening another Artifact gives it its own window.
 *
 * The window moves the Artifact and keeps where it came from (xxchan 11-21,
 * #proj-workspace:#353): its payload's `origin` is the main window's page as
 * it opens (registerArtifactWindowOrigin: the router's, without the
 * Artifact's own params; none outside a server's pages), where Open in main
 * window shows it again; and opened from an in-place viewer
 * (`closeInPlace`), that viewer closes as its own close button closes it
 * (its `?artifact=` entry going the usual way), only once the window really
 * shows it: on false nothing closes, the caller's fallback opens it its usual
 * way. The other openers (a message card's ↗, an Artifacts home row, an
 * Activity row's Cmd-click) have no viewer to close.
 */
export function openArtifactInWindow(target: ArtifactLinkTarget, { enabled, source, from = null, title, closeInPlace = null }: OpenArtifactWindowOptions): boolean {
  if (!enabled) return false;
  const origin = mainWindowPage?.();
  const payload: ArtifactWindowPayload = {
    target: { id: target.id, version: target.version },
    source,
    ...(isArtifactWindowOrigin(origin) ? { origin } : {}),
  };
  const current = useServerStore.getState().current;
  const server = current ? { id: current.id, name: current.name, slug: current.slug } : null;
  if (!openObjectWindow(ARTIFACT_OBJECT_WINDOW_KIND, payload, { key: target.id, keyState: artifactWindowKeyState(target.version), from, title, server })) return false;
  closeInPlace?.();
  return true;
}

/** An object window's payload, if it is an Artifact window's (the store keeps it as `unknown`); an origin that is not one of this app's server pages is dropped. */
export function artifactWindowPayloadOf(payload: unknown): ArtifactWindowPayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { target, source, origin } = payload as Partial<ArtifactWindowPayload>;
  if (!target || typeof target.id !== "string" || (target.version !== null && typeof target.version !== "number")) return null;
  return { target, source: source ?? "other", ...(isArtifactWindowOrigin(origin) ? { origin } : {}) };
}

/**
 * Where Open in main window shows an Artifact window's Artifact, for a window that knows its origin: that page with
 * the Artifact open over it at `target`'s version (its `?artifact=`, `&version=` when pinned, `&from=other`: not a
 * search hit, the window's opening counted already), as the page opens it (beside its conversation, the shell's
 * card, Activity's or Search's slot, the Artifacts home's viewer). In place of the entry on screen (`replace`) when
 * the main window is on that page still (`here`, artifactWindowOriginOf of its address): it just opens there again;
 * else a new entry, so Back returns to where the reader was. Null for a window without one (opened before windows
 * kept it, or from outside a server's pages): Open in main window opens it as before, in the Artifacts home's viewer
 * of the server it opens in.
 */
export function artifactMainWindowReturn(origin: string | undefined, target: ArtifactLinkTarget, here: string): { pathname: string; search: string; replace: boolean } | null {
  if (!origin) return null;
  const at = origin.indexOf("?");
  const pathname = at === -1 ? origin : origin.slice(0, at);
  const params = withArtifactOpenParams(new URLSearchParams(at === -1 ? "" : origin.slice(at + 1)), target);
  params.set(ARTIFACT_OPEN_FROM_PARAM, "other");
  return { pathname, search: `?${params.toString()}`, replace: here === origin };
}

/**
 * An Artifacts home row's or tile's Cmd/Ctrl-click where Artifacts open in windows: opens or raises that
 * Artifact's window (at the latest version), focus given back to the row when it closes. True when handled.
 */
export function openInAnotherWindow(event: ReactMouseEvent<HTMLElement>, card: { id: ArtifactLinkTarget["id"]; title: string }, enabled: boolean): boolean {
  if (!isNewWindowClick(event)) return false;
  if (!openArtifactInWindow({ id: card.id, version: null }, { enabled, source: "all", from: event.currentTarget, title: card.title })) return false;
  event.preventDefault();
  return true;
}

/**
 * An Artifact's Activity row Cmd/Ctrl-clicked where Artifacts open in windows: opens or raises that Artifact's
 * window (`artifact_opened` is `activity`), focus back to the row when it closes; the row's card is the viewer's
 * head until its data is in. True when it opened/raised one (the row opens nothing else).
 */
export function openActivityRowInAnotherWindow(event: Pick<ReactMouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey"> & { currentTarget: Element }, item: ObjectInboxItem<"artifact">, enabled: boolean): boolean {
  if (!enabled || !isNewWindowClick(event)) return false;
  const target = artifactActivityTarget(item);
  if (!target) return false;
  if (item.summary) rememberArtifactCard(item.summary);
  return openArtifactInWindow(target, { enabled, source: "activity", from: event.currentTarget, title: item.summary?.title });
}
