import { webLinkOf } from "../../features/webPreview/webLinkRouting";
import { registeredObjectDragSource } from "../objectDragSource";
import type { ObjectDragSource } from "../objectDragSource";
import { raftOwnPageOf } from "./raftPageRef";

/**
 * What a press in a message would pick up to drag into the panes (shellDrag.tsx; #proj-workspace:#486): the
 * nearest element from the press up to its message that registered an object (useObjectDragSource: an Artifact
 * card, an Artifact's link or chip, a task chip, a task row under the message), or else a marked web link (an
 * inline link, a link preview card's link: webLinkRouting.ts), which opens the page its address names, as
 * WebLinkRouter opens it on a click. A registered element wins over a marked link inside it: an Artifact's link
 * the author gave words to is a marked link inside its registered wrapper, and its click opens the Artifact, not
 * the page. A marked link to Raft's own address is never a page (raftOwnPageOf): an Artifact's is that Artifact,
 * any other isn't picked up. `element` is what the lifted copy starts over: the nearest link on the way (a
 * registered wrapper may be `display: contents`, with no box), else the registered element. Only in a message
 * (`data-message-id`); null anywhere else.
 */

const MESSAGE_SELECTOR = "[data-message-id]";

export interface MessageObjectSource {
  element: HTMLElement;
  source: ObjectDragSource;
}

export function messageObjectSourceAt(target: EventTarget | null): MessageObjectSource | null {
  if (!(target instanceof Element)) return null;
  const message = target.closest(MESSAGE_SELECTOR);
  if (!message) return null;
  let link: HTMLAnchorElement | null = null;
  let webLink: HTMLAnchorElement | null = null;
  for (let element: Element | null = target; element; element = element.parentElement) {
    const registered = registeredObjectDragSource(element);
    if (registered && element instanceof HTMLElement) return { element: link ?? element, source: registered };
    if (element instanceof HTMLAnchorElement) {
      link ??= element;
      if (!webLink && webLinkOf(element) === element) webLink = element;
    }
    if (element === message) break;
  }
  if (!webLink) return null;
  const page = { kind: "page" as const, url: webLink.href };
  const raftPage = raftOwnPageOf(page);
  if (raftPage === "raft") return null;
  return { element: webLink, source: { ref: raftPage ?? page, title: webLink.textContent?.trim() || webLink.href } };
}
