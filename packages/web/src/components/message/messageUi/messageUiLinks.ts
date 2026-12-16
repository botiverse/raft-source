// Links in a generated view open the way a link in a message's text does:
// through the one link decision (workspace/openObject, features/webPreview
// pageLinkOpener: How web links open, the first-time question, the system
// browser for Cmd/Ctrl-click), never by the view itself. https only.
//
// Sprout takes every click on a link it draws and hands the address to its
// host (`onOpenLink`); it also holds every link of a stored snapshot until
// its sandbox has started (the `<a>` is drawn with no `href`, and a click on
// it neither opens anything nor starts the sandbox). A view is drawn from its
// snapshot until the reader interacts, so Raft reads those addresses from the
// snapshot itself (`snapshotLinks`) and opens them the same way. Either way
// the link says where it goes: its `title` is the address, set by Raft over
// whatever the view gave.

import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import type { MessageUiSnapshotElement } from "@botiverse/raft-shared";
import { openWebPreviewInNewTab } from "../../../features/webPreview/webPreviewStore";
import { openObject } from "../../../workspace/openObject";

/** On a held link Raft opens itself: its address. */
export const HELD_LINK_ATTRIBUTE = "data-message-ui-link";
const VIEW_ROOT = "[data-sprout-root]";

/** The address as Raft opens it: an absolute https URL with no credentials, else null. */
export function messageUiLinkHref(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * Opens a view's link as a content link of the conversation `from` is in.
 * `from`: Raft's own element around the view, marked as a content link's
 * (`webLinkProps`). `trigger`: the click or key press, which says how (a
 * middle click behind, Cmd/Ctrl-click in the system browser). Where the app
 * leaves a content link to its own `target="_blank"` (a browser tab, How web
 * links open set to Browser), a new tab without opener or referrer, as that
 * anchor opens. False: not an address Raft opens.
 */
export function openMessageUiLink(url: unknown, from: HTMLElement | null, trigger?: ReactMouseEvent | ReactKeyboardEvent | null): boolean {
  const href = messageUiLinkHref(url);
  if (!href) return false;
  const took = openObject({ kind: "page", url: href }, { from: "conversation", triggerEl: from, ...(trigger ? { trigger } : null) });
  if (!took) openWebPreviewInNewTab(href);
  return true;
}

/**
 * The address of every `<a>` a stored snapshot draws, in the order they are
 * drawn ("" for one with no web address). Not under a host component: it
 * draws its own marks, not the view's children.
 */
export function snapshotLinks(root: MessageUiSnapshotElement): string[] {
  const links: string[] = [];
  const visit = (node: MessageUiSnapshotElement, depth: number) => {
    if (depth > 64 || typeof node.tag !== "string" || /^[A-Z]/.test(node.tag)) return;
    if (node.tag === "a") links.push(messageUiLinkHref(node.props?.href) ?? "");
    if (!Array.isArray(node.children)) return;
    for (const child of node.children) {
      if (child && typeof child === "object") visit(child, depth + 1);
    }
  };
  visit(root, 0);
  return links;
}

function setAttribute(element: Element, name: string, value: string | null): void {
  if (value === null) {
    if (element.hasAttribute(name)) element.removeAttribute(name);
  } else if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

/**
 * Marks the links a view has on screen, after every change to them. A link
 * Sprout drew with its address gets the address as its `title`. `held`: the
 * snapshot's addresses while the view is still drawn from it (null once the
 * sandbox draws it); a link Sprout holds then takes its address from there,
 * with the `title`, and becomes a link the keyboard reaches. Only when the
 * links on screen are exactly the snapshot's, one for one.
 */
export function markMessageUiLinks(container: HTMLElement, held: readonly string[] | null): void {
  const anchors = Array.from(container.querySelectorAll(`${VIEW_ROOT} a`));
  const heldApplies = held !== null && held.length === anchors.length;
  anchors.forEach((anchor, index) => {
    const own = anchor.getAttribute("href");
    const heldHref = own === null && heldApplies ? held[index] || null : null;
    const destination = own !== null ? messageUiLinkHref(own) : heldHref;
    const wasHeld = anchor.hasAttribute(HELD_LINK_ATTRIBUTE);
    if (destination) setAttribute(anchor, "title", destination);
    else if (wasHeld) setAttribute(anchor, "title", null);
    if (heldHref) {
      setAttribute(anchor, HELD_LINK_ATTRIBUTE, heldHref);
      setAttribute(anchor, "role", "link");
      setAttribute(anchor, "tabindex", "0");
    } else if (wasHeld) {
      setAttribute(anchor, HELD_LINK_ATTRIBUTE, null);
      setAttribute(anchor, "role", null);
      setAttribute(anchor, "tabindex", null);
    }
  });
}

/** The held link an event started in, with its address, or null. */
export function heldMessageUiLink(target: EventTarget | null): { anchor: HTMLElement; href: string } | null {
  if (!(target instanceof Element)) return null;
  const anchor = target.closest<HTMLElement>(`a[${HELD_LINK_ATTRIBUTE}]`);
  const href = anchor?.getAttribute(HELD_LINK_ATTRIBUTE);
  return anchor && href ? { anchor, href } : null;
}

/** Whether Sprout drew its own "can't be displayed" text in place of the whole view (not of one component in it). */
export function messageUiViewFailed(container: HTMLElement): boolean {
  return Array.from(container.querySelectorAll("[data-sprout-fallback] > p")).some((line) => !line.closest(VIEW_ROOT));
}
