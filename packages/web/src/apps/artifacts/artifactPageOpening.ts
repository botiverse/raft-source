import { asArtifactCommentId } from "@botiverse/raft-shared";
import type { ArtifactCommentId } from "@botiverse/raft-shared";
import { hostMenuItems, isChromeless, setHostHash } from "../../embed";
import type { HostMenuItem } from "../../embed";

/** What the Artifact page's address asks it to open with (#proj-workspace:#127, the App). */
export interface ArtifactPageOpening {
  /** `?panel=comments` opens the comment list, `?panel=versions` the version list, `?panel=files` the Files panel; anything else, none. */
  panel: "comments" | "versions" | "files" | null;
  /** `?comment=<id>`: the comment it lands on, as an Activity row does (ArtifactCommentsProvider's `landOn`). */
  comment: ArtifactCommentId | null;
}

// A comment's id as the server gives it (`c_<uuid>`, or `lc_<id>` for one copied from raft-artifacts.com).
const COMMENT_ID = /^l?c_[0-9A-Za-z-]{1,80}$/;

/** Read from the address the page was opened at; malformed values are ignored, never an error. */
export function artifactPageOpening(search: string): ArtifactPageOpening {
  const params = new URLSearchParams(search);
  const panel = params.get("panel");
  const comment = params.get("comment");
  return {
    panel: panel === "comments" || panel === "versions" || panel === "files" ? panel : null,
    comment: comment !== null && COMMENT_ID.test(comment) ? asArtifactCommentId(comment) : null,
  };
}

/** The list open in the page, as the App's address says it (`#panel=`): written by the App and by the page. */
export type ArtifactPagePanel = "comments" | "versions" | "files" | "none";

/**
 * `#panel=comments`, `#panel=versions`, `#panel=files` or `#panel=none` (the App asks; Lagoon,
 * #proj-workspace:#127): null for any other hash, which the page leaves alone.
 */
export function artifactPanelFromHash(hash: string): ArtifactPagePanel | null {
  const match = /^#panel=(comments|versions|files|none)$/.exec(hash);
  return match ? (match[1] as ArtifactPagePanel) : null;
}

/** The hash that says which list is open: none open is no hash at all. */
export function artifactHashForPanel(panel: ArtifactPagePanel): string {
  return panel === "none" ? "" : `#panel=${panel}`;
}

/**
 * `#host=<action>`: the page asks the App for something of its own: `close` (Back in the App's toolbar, `back=host`,
 * embed.ts; Lagoon, #proj-workspace:#264), or an item of the App's menu it declared (`hostMenu`, embed.ts:
 * `desktop-mode`, `open-in-browser`; mobile #4635, which ignores any other name), or `copy-link` (Copy link, done with
 * the system clipboard; mobile #4870), or `open&to=<encoded address>` (a message, opened by the App over the page:
 * `hostOpen=message`, embed.ts; Lagoon, #proj-workspace:#351; see artifactHostOpenHash). Like `#panel=`, a hashchange
 * the App watches, no bridge. Not a panel: artifactPanelFromHash ignores it, and the page's `#panel=` write-back may
 * replace it.
 */
export type ArtifactHostAction = "close" | HostMenuItem;

export const ARTIFACT_HOST_CLOSE_HASH = "#host=close";

/** Whether a hash is one of these requests, `#host=open&to=` too (the page's `#panel=` write-back may replace it). */
export function isArtifactHostActionHash(hash: string): boolean {
  return /^#host=(?:[a-z-]+|open&to=[\w.!~*'()%-]+)$/.test(hash);
}

/**
 * A message's address in this app, as the message links build it (buildMessagePath): `/s/<slug>/channel/<id>` or
 * `/s/<slug>/dm/<id>`, its query naming the message (`msg=`) and whatever else the link adds (`thread=`).
 */
const MESSAGE_ADDRESS = /^\/s\/[^/?#]+\/(?:channel|dm)\/[^/?#]+\?[^#]+$/;

/**
 * `#host=open&to=<encodeURIComponent(address)>`: the App opens the message natively over the page, which stays as it
 * is (`hostOpen=message`; Lagoon, #proj-workspace:#351). Only ever a message's address (path and query, no origin);
 * null for anything else, which is never sent.
 */
export function artifactHostOpenHash(address: string): string | null {
  if (!MESSAGE_ADDRESS.test(address)) return null;
  if (!new URLSearchParams(address.slice(address.indexOf("?"))).get("msg")) return null;
  return `#host=open&to=${encodeURIComponent(address)}`;
}

/**
 * A person/agent profile address in this app: `/s/<slug>/agent/<id>` or
 * `/s/<slug>/human/<id>`, with no query, hash, or dot segments.
 */
const PERSON_ADDRESS = /^\/s\/(?!\.\.?(?:\/|$))[^/?#]+\/(?:agent|human)\/(?!\.\.?$)[^/?#]+$/;

/**
 * `#host=open&to=<encodeURIComponent(address)>`: the App opens an agent/human
 * profile card natively over the page, which stays as it is (`hostOpen=person`;
 * #proj-workspace:#523 / #524). Only ever a profile's address; null for
 * anything else, which is never sent.
 */
export function artifactHostOpenPersonHash(address: string): string | null {
  if (!PERSON_ADDRESS.test(address)) return null;
  return `#host=open&to=${encodeURIComponent(address)}`;
}

/**
 * Asks the App to open a message's address over the page (artifactHostOpenHash), as `requestArtifactHostAction`
 * asks: false, having asked nothing, for anything that isn't a message's address.
 */
export function requestArtifactHostOpen(address: string): boolean {
  const hash = artifactHostOpenHash(address);
  if (hash === null) return false;
  setHostHash(hash);
  return true;
}

/**
 * Asks the App to open an agent/human profile card over the page (artifactHostOpenPersonHash):
 * false, having asked nothing, for anything that isn't `/s/<slug>/(agent|human)/<id>`.
 */
export function requestArtifactHostOpenPerson(address: string): boolean {
  const hash = artifactHostOpenPersonHash(address);
  if (hash === null) return false;
  setHostHash(hash);
  return true;
}

/** Asks the App for `#host=<action>` (setHostHash: a hashchange every time, replaced, never pushed). */
export function requestArtifactHostAction(action: ArtifactHostAction): void {
  setHostHash(`#host=${action}`);
}

/** `#host=close`: Back in the App's toolbar (`back=host`). */
export function requestArtifactHostClose(): void {
  requestArtifactHostAction("close");
}

/** Whether the App declared items of its own for the Artifact page's ⋯ (artifactHostMenu's ArtifactHostMenuItems draws any). */
export function artifactHostMenuShown(): boolean {
  if (isChromeless()) return false;
  // `copy-link`, `share-link`, `open-in-browser` (#proj-mobile:#364) and `row-expand` (#proj-mobile:#636) have their
  // own controls (useCopyArtifactLink, ArtifactShareMenu, ArtifactHostRowExpand), so ⋯ shows `desktop-mode` and/or `float-window`.
  const items = hostMenuItems();
  return items.includes("desktop-mode") || items.includes("float-window");
}
