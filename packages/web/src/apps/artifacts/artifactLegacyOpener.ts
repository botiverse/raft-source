import type { MouseEvent as ReactMouseEvent } from "react";
import { ARTIFACT_OPEN_SOURCES } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactCommentId, ArtifactId } from "@botiverse/raft-shared";

import { canOpenObjectWindows } from "../../features/objectWindows";
import { isHTMLElementNode } from "../../utils/ownerDocument";
import { openObject, registerLegacyOpener } from "../../workspace/openObject";
import type { ArtifactObjectRef, OpenOptions } from "../../workspace/openObject";
import type { ObjectDragSource } from "../../workspace/objectDragSource";
import type { ArtifactOpenSource } from "./artifactAnalytics";
import { openRaftLinkInSystemBrowser } from "../../features/webPreview/raftLinkInBrowser";
import { artifactUrl } from "./artifactLinks";
import type { ArtifactLinkTarget } from "./artifactLinks";
import { artifactCardSeed, rememberArtifactCard } from "./artifactOpenIntent";
import { findArtifactPlace, useArtifactViewerStore } from "./artifactViewerStore";
import type { ArtifactCommentsOpening } from "./artifactViewerStore";
import { isNewWindowClick, openArtifactInWindow } from "./artifactWindowOpening";
import { ARTIFACT_CHIP_OPEN_SOURCE, isPlainPrimaryClick, openArtifactInPlace } from "./openArtifactInPlace";

const VALID_OPEN_SOURCES: ReadonlySet<string> = new Set(ARTIFACT_OPEN_SOURCES);

/**
 * Short-lived synchronous title hint for Desktop mini-window opening when `artifactCardSeed(target)` has no entry
 * (e.g. an unpinned message card behind latest, or a cookie-only session without an access token scope).
 * Always cleared in `finally` before returning so it never leaks across accounts or servers.
 */
let pendingTitleHint: { id: ArtifactId; title: string } | null = null;

export function withArtifactTitleHint<T>(id: ArtifactId, title: string | undefined, run: () => T): T {
  const prev = pendingTitleHint;
  pendingTitleHint = title ? { id, title } : null;
  try {
    return run();
  } finally {
    pendingTitleHint = prev;
  }
}

function artifactOpenSourceOf(opts: OpenOptions): ArtifactOpenSource {
  if (opts.analyticsSource && VALID_OPEN_SOURCES.has(opts.analyticsSource)) {
    return opts.analyticsSource as ArtifactOpenSource;
  }
  if (opts.from === "list") {
    if (opts.list === "activity") return "activity";
    if (opts.list === "search") return "search";
    if (opts.list === "artifacts") return "all";
  }
  if (opts.from === "url") return "link";
  return "other";
}

function mouseTriggerOf(opts: OpenOptions): MouseEvent | ReactMouseEvent | null {
  const trigger = opts.trigger;
  return trigger && "button" in trigger ? trigger : null;
}

function triggerElementOf(opts: OpenOptions): HTMLElement | null {
  if (opts.triggerEl) return opts.triggerEl;
  const target = opts.trigger?.currentTarget;
  return isHTMLElementNode(target) ? target : null;
}

function offersMiniWindowOnModifiedClick(opts: OpenOptions, source: ArtifactOpenSource): boolean {
  if (source === "message_card") return true;
  return opts.from === "list" && opts.list === "artifacts";
}

/** Build an `ArtifactObjectRef` from a link target (`version: null` means latest, omitted on the ref). */
export function artifactObjectRef(target: ArtifactLinkTarget): ArtifactObjectRef {
  return {
    kind: "artifact",
    artifactId: target.id,
    ...(target.version !== null ? { version: target.version } : {}),
  };
}

/** Build an `ArtifactObjectRef` from a message card (pinned version and unread/requested comment opening). */
export function artifactCardObjectRef(card: ArtifactCard, toComments = false): ArtifactObjectRef {
  const firstNew = card.unseen && card.unseen.newComments > 0 ? card.unseen.firstNewComment ?? null : null;
  const openComments = toComments || firstNew !== null;
  return {
    kind: "artifact",
    artifactId: card.id,
    ...(card.pinned ? { version: card.version } : {}),
    ...(openComments ? { openComments: true } : {}),
    ...(firstNew !== null ? { commentId: firstNew } : {}),
  };
}

/**
 * Today's Artifact opener, registered with `openObject` under `"artifact"` (#proj-workspace:#475 Phase 1B).
 *
 * Preserves flag-off behavior identically across every open path:
 * - `from: "url"`: restores `?artifact=` in `conversation` (with `conversationId`) or `shell` (`conversationId: null, cover: null`).
 * - Mouse click modifiers: on message cards and Artifacts home rows/tiles, Cmd/Ctrl-click opens an Artifact mini
 *   window when Desktop object windows are available; all other modified or middle clicks return `false` so
 *   `openObject` leaves the native `<a href>` navigation alone.
 * - Plain clicks and element-triggered opens: delegates to `openArtifactInPlace` (preserving object-window opens,
 *   Artifacts home page `?artifact=` routing, return focus, `[data-activity-detail]` source mapping, dialog cover,
 *   and returning `false` outside the app shell on public/standalone pages).
 * - Programmatic opens without a DOM trigger (`ArtifactRecentTitle` pick): opens beside `conversationId` or in the
 *   shell when mounted.
 */
export function openArtifactLegacy(ref: ArtifactObjectRef, opts: OpenOptions): boolean {
  const target: ArtifactLinkTarget = {
    id: ref.artifactId as ArtifactId,
    version: ref.version ?? null,
  };
  const source = artifactOpenSourceOf(opts);
  const comments: ArtifactCommentsOpening | undefined = ref.openComments || ref.commentId !== undefined
    ? { at: (ref.commentId ?? null) as ArtifactCommentId | null }
    : undefined;

  if (opts.from === "url") {
    const place = opts.conversationId ? { conversationId: opts.conversationId } : { conversationId: null, cover: null };
    useArtifactViewerStore.getState().openArtifact({ ...target, ...place, source, ...(comments ? { comments } : {}) });
    return true;
  }

  const from = triggerElementOf(opts);
  const click = mouseTriggerOf(opts);
  if (click && !isPlainPrimaryClick(click)) {
    if (isNewWindowClick(click) && offersMiniWindowOnModifiedClick(opts, source) && canOpenObjectWindows()) {
      const title = (pendingTitleHint?.id === target.id ? pendingTitleHint.title : undefined)
        ?? artifactCardSeed(target)?.title;
      return openArtifactInWindow(target, {
        enabled: true,
        source,
        additional: true,
        from,
        title,
      });
    }
    return false;
  }

  if (from) {
    return openArtifactInPlace(target, from, source, opts.conversationId ?? null, comments);
  }

  if (opts.conversationId) {
    useArtifactViewerStore.getState().openArtifact({
      ...target,
      conversationId: opts.conversationId,
      source,
      ...(comments ? { comments } : {}),
    });
    return true;
  }

  const place = findArtifactPlace(null, null);
  if (!place) return false;
  useArtifactViewerStore.getState().openArtifact({ ...target, ...place, source, ...(comments ? { comments } : {}) });
  return true;
}

let registered = false;

/**
 * Ensures the `"artifact"` legacy opener is registered with `openObject`. Idempotent (registers once per module
 * lifecycle so tests wrapping `registerLegacyOpener("artifact", spy)` are not overwritten), and called from
 * `MainLayout` and `artifactViewerAddress` so barrel side-effect elimination (`pureWebBarrelsWithoutSideEffectsPlugin`)
 * can never tree-shake the registration away.
 */
export function ensureArtifactLegacyOpener(): void {
  if (registered) return;
  registered = true;
  registerLegacyOpener("artifact", openArtifactLegacy);
}

ensureArtifactLegacyOpener();

/**
 * A click on an Artifact link (its chip in a message's text, "Saved as Artifact", message card button, profile
 * description): routes through `openObject`, preventing default only when the app took the open.
 */
export function openArtifactOnPlainClick(
  event: ReactMouseEvent<HTMLElement>,
  target: ArtifactLinkTarget,
  source: ArtifactOpenSource = ARTIFACT_CHIP_OPEN_SOURCE,
): void {
  // Cmd/Ctrl/Alt-click: the system browser, as every link (#proj-workspace:#514), on the address the link shows (the
  // author's, or the chip's own public one).
  const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
  const shown = anchor && /^https?:/i.test(anchor.href) ? anchor.href : null;
  if (openRaftLinkInSystemBrowser(event, shown ?? artifactUrl(target.id, target.version))) return;
  openObject(artifactObjectRef(target), {
    from: "conversation",
    trigger: event,
    analyticsSource: source,
  });
}

/**
 * A message's Artifact card opened programmatically or from a button/menu (`ArtifactMessageCard`): remembers the
 * card seed and routes through `openObject`.
 */
export function openArtifactCardInPlace(card: ArtifactCard, from: HTMLElement, toComments = false): boolean {
  rememberArtifactCard(card);
  return withArtifactTitleHint(card.id, card.title, () => openObject(artifactCardObjectRef(card, toComments), {
    from: "conversation",
    triggerEl: from,
    analyticsSource: "message_card",
  }));
}

/**
 * An Artifact's link in a message (its chip, or the author's words for it: AppLinkChip.tsx) dragged into the
 * workspace tabs shell's panes (useObjectDragSource): the Artifact its click opens (openArtifactOnPlainClick).
 */
export function artifactLinkDragSource(target: ArtifactLinkTarget, title: string): ObjectDragSource {
  return { ref: artifactObjectRef(target), title };
}

/**
 * A message's Artifact card dragged into the workspace tabs shell's panes (useObjectDragSource): the card's object
 * as its click opens it (artifactCardObjectRef), the card kept and its title given to the tab around the drop, as
 * around its click.
 */
export function artifactCardDragSource(card: ArtifactCard): ObjectDragSource {
  return {
    ref: artifactCardObjectRef(card),
    title: card.title,
    around: (land) => {
      rememberArtifactCard(card);
      withArtifactTitleHint(card.id, card.title, land);
    },
  };
}

/**
 * A click on a message's Artifact card title link: remembers the card seed and hands the raw click to `openObject`
 * (a plain click opens in place; Cmd/Ctrl-click opens an Artifact mini window when one opens). The title is an
 * object's opener, so only that is its own; every other Cmd/Ctrl/Alt-click is a link's (raft-design navigation.md;
 * #proj-workspace:#514): an Alt-click, and a Cmd/Ctrl-click with no window (object windows off or unavailable, the
 * window limit reached), go to the system browser on Raft Desktop, as every link. Middle clicks, and everything
 * outside Raft Desktop, are as before (the native link; an Alt-click in place).
 */
export function openArtifactCardClick(card: ArtifactCard, event: ReactMouseEvent<HTMLElement>): boolean {
  rememberArtifactCard(card);
  // The title's own address (its window's realm: an object window's anchor isn't this window's HTMLAnchorElement).
  const anchor = isHTMLElementNode(event.currentTarget) && event.currentTarget.tagName === "A" ? event.currentTarget as HTMLAnchorElement : null;
  const href = anchor && /^https?:/i.test(anchor.href) ? anchor.href : artifactUrl(card.id, card.pinned ? card.version : null);
  if (event.altKey && openRaftLinkInSystemBrowser(event, href)) return true;
  const took = withArtifactTitleHint(card.id, card.title, () => openObject(artifactCardObjectRef(card), {
    from: "conversation",
    trigger: event,
    analyticsSource: "message_card",
  }));
  return took || openRaftLinkInSystemBrowser(event, href);
}
