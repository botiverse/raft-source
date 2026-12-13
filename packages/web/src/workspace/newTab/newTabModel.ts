import type { ReactNode } from "react";
import { parseRaftRefTarget } from "@botiverse/raft-shared";
import type { PersonSearchHit, RailPlaceApp } from "@botiverse/raft-shared";

import { typedWebAddress } from "../../features/webPreview/webPreviewAddress";
import type { PaneObjectRef } from "../openObject";
import type { SeenObject } from "../shell/seenObjects";
import type { TabKey } from "../tabModule";

/**
 * What the New tab page shows (tabs-and-panes.md, New tab): its parts, each a list of options the field's ↑↓ walk
 * through in one order, App tiles included. Pure: the page builds the parts from its stores, this decides the order,
 * the highlight and the matching.
 */

/** An object: a document, a task, a file, a page, a panel. One line: icon, name, place, and its time or count. */
export interface NewTabObjectOption {
  type: "object";
  /** Unique on the page: the part's id and the object's key. */
  id: string;
  ref: PaneObjectRef;
  /** Its tab's key (one tab per object); null where its module isn't registered. */
  key: TabKey | null;
  icon: ReactNode;
  title: string;
  /** What goes before the title: a task's reference. */
  prefix?: string;
  /** Where it is, where the part's heading doesn't say: `#channel`, or a web page's domain. */
  place?: string;
  /** A web page: `place` is its domain (drawn with SiteDomain); without its own title, so is `title`. */
  site?: { titleIsDomain: boolean };
  /** Who, at the end, before `meta`. */
  who?: string;
  /** Its time or its count, at the end. */
  meta?: string;
  /** A tab of it is open in this set: ↩ goes there. */
  open: boolean;
}

/** Text that reads as an address: Open ‹address›, as a web page tab. */
export interface NewTabAddressOption {
  type: "address";
  id: string;
  url: string;
  /** The host, as SiteDomain draws it. */
  host: string;
}

/** An App, as a tile (with the field empty) or a row (typing). */
export interface NewTabAppOption {
  type: "app";
  id: string;
  app: RailPlaceApp;
}

/** A member: choosing one opens their profile card over the row, not a tab (a person is a glance). */
export interface NewTabPersonOption {
  type: "person";
  id: string;
  person: PersonSearchHit;
}

export type NewTabOption = NewTabObjectOption | NewTabAddressOption | NewTabAppOption | NewTabPersonOption;

export interface NewTabSection {
  id: "channel" | "seen" | "apps" | "address" | "documents" | "tasks" | "files" | "members" | "panels";
  heading: string;
  /** After the heading, lighter: the channel's name. */
  place?: string;
  /** App tiles, or one-line rows. */
  layout: "rows" | "tiles";
  options: NewTabOption[];
}

/** Recently seen shows at most this many (the closed tabs among them, newest first). */
export const NEW_TAB_SEEN_MAX = 6;
/** In this channel shows its latest documents, so Recently seen still shows without scrolling in a pane of common height. */
export const NEW_TAB_CHANNEL_DOCUMENTS = 3;
/** A kind's results while typing. */
export const NEW_TAB_RESULTS_PER_KIND = 5;

/** The options in the order ↑↓ walk through them. */
export function optionIds(sections: readonly NewTabSection[]): string[] {
  return sections.flatMap((section) => section.options.map((option) => option.id));
}

/**
 * The highlight after ↑ (-1) or ↓ (1): round, through everything shown. From none, ↓ is the first and ↑ the last.
 */
export function stepHighlight(ids: readonly string[], current: string | null, step: 1 | -1): string | null {
  if (ids.length === 0) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at < 0) return step > 0 ? ids[0]! : ids[ids.length - 1]!;
  return ids[(at + step + ids.length) % ids.length]!;
}

/**
 * The highlight as shown: while typing, the first option unless one still shown was chosen with the arrows (so ↩
 * needs no arrow); with the field empty, only one chosen with the arrows.
 */
export function shownHighlight(ids: readonly string[], chosen: string | null, typing: boolean): string | null {
  if (chosen !== null && ids.includes(chosen)) return chosen;
  return typing ? ids[0] ?? null : null;
}

/** The words, folded for matching: lower case, one space. */
export function foldQuery(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Whether every word of `query` (folded) is somewhere in `texts`. */
export function matchesQuery(query: string, ...texts: Array<string | null | undefined>): boolean {
  const words = foldQuery(query).split(" ").filter(Boolean);
  if (words.length === 0) return false;
  const haystack = texts.filter(Boolean).join(" ").toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/**
 * The address the words are, if they read as one (a URL, or a domain with a dot: `example.com`): it opens as a web
 * page. Text with a space, or a bare word, isn't.
 */
export function addressOption(query: string): NewTabAddressOption | null {
  const url = typedWebAddress(query);
  if (!url) return null;
  return { type: "address", id: "address", url: url.href, host: url.host };
}

/** Parts with nothing in them aren't shown. */
export function shownSections(sections: ReadonlyArray<NewTabSection | null>): NewTabSection[] {
  return sections.filter((section): section is NewTabSection => section !== null && section.options.length > 0);
}

/**
 * Recently seen as the page shows it (tabs-and-panes.md, New tab), newest first: not what is open in this set nor
 * what the page already shows (`shown`: This channel's documents); never a title the person can't see any more (a tab
 * that said it can't open, a conversation the person has left: `stillThere`); only what opens as a tab from here
 * (`opensAsTab`: an image is the Lightbox's); at most `max`.
 */
export function pickRecentlySeen(seen: readonly SeenObject[], rules: {
  open: ReadonlySet<string>;
  shown: ReadonlySet<string | null>;
  stillThere: (anchor: string) => boolean;
  opensAsTab: (ref: PaneObjectRef) => boolean;
  max: number;
}): SeenObject[] {
  const out: SeenObject[] = [];
  for (const each of seen) {
    if (out.length === rules.max) break;
    if (rules.open.has(each.key) || rules.shown.has(each.key)) continue;
    if (each.label.source === "object" && each.label.title === null) continue;
    if (!rules.stillThere(each.anchor) || !rules.opensAsTab(each.ref)) continue;
    out.push(each);
  }
  return out;
}

/**
 * A task's reference typed in the field (tabs-and-panes.md, New tab: "a task's reference finds it"): `#7` (this
 * conversation's task 7), `launch-week:#25` or `#launch-week:#25` (a channel's, by its name), `dm:@Martin:#7` (a DM's,
 * by the other person's name), `lounge:@Remy:#7` (an Agent Lounge's). Read with the shared grammar (raftRefs.ts
 * `parseRaftRefTarget`), a channel's leading `#` optional. Null for anything else.
 */
export type TaskReference =
  | { board: "here"; number: number }
  | { board: "channel" | "dm" | "lounge"; name: string; number: number };

export function parseTaskReference(text: string): TaskReference | null {
  const typed = text.trim();
  const here = /^#(\d+)$/u.exec(typed);
  const parsed = here ? null : parseRaftRefTarget(/^(?:#|dm:|lounge:)/iu.test(typed) ? typed : `#${typed}`);
  const number = here ? Number(here[1]) : parsed?.kind === "task" ? parsed.taskNumber : NaN;
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  if (here || parsed?.kind !== "task") return here ? { board: "here", number } : null;
  if (parsed.channelName !== undefined) return { board: "channel", name: parsed.channelName, number };
  // A DM's name may say whom (`~agent`, `~human`): the person's name is before it.
  if (parsed.peerName !== undefined) return { board: "dm", name: parsed.peerName.replace(/~(?:agent|human)$/iu, ""), number };
  if (parsed.loungeAgentName !== undefined) return { board: "lounge", name: parsed.loungeAgentName, number };
  return { board: "here", number };
}
