import { closestOverlay } from "@botiverse/raft-ui";
import { currentTimeMs } from "@botiverse/raft-shared";

/**
 * How every Artifact comment card and box goes away, written once (xxchan, #proj-workspace): the
 * floating thread card, the Markdown margin's card, a draft's view, the composer at a selection or
 * a picked block, the box a page's own button opens, the comment list's reply and edit boxes, and
 * the find bar are each one `Dismissable` here, and none of them decides this for itself.
 *
 * The rule (`dismissRule`):
 * - Empty (no typed words in it): a press outside it closes it, and so does Esc, in Raft or in the
 *   Artifact's page.
 * - Holding typed words: it stays open, on a press outside, on Esc in the page, and when another
 *   card opens (a marker's word is the page's too). Only Raft's own Esc on the card closes it, and
 *   its words are then kept on this device, back when it opens again (ArtifactCommentBox,
 *   artifactLocalDrafts). No key and no press here deletes typed words: only a box's own × or
 *   Cancel does. (A box that takes its own Esc, an edit or a reply opened in place, stays open
 *   over typed words on that too: ArtifactCommentBox.)
 * - One card at a time: a card opening closes the card that was open ("replaced"), unless that
 *   one holds typed words. A press on the marker of the card that press just closed leaves it
 *   closed (`sameMarkAgain`); a card closed by Raft's Esc, or anything opening, forgets that press.
 * - One layer per window (useArtifactDismiss `dismissLayerOf`, by document): an object window's
 *   cards are one at a time among themselves, and an Esc or a press in one window's page never
 *   closes another window's.
 * - A key something inside already took (an edit box's Esc, an @ picker's) never also closes what
 *   is around it: an Esc that is `defaultPrevented` is nobody's here.
 *
 * "Typed words" is read from the page as it is, at the moment of the press or key: whatever is
 * drawn inside the dismissable and marked `data-artifact-typed` (a comment box holding words the
 * person typed; an edit left as the comment reads is not marked). So nothing here knows what kind
 * of box it is, or what mode opened it.
 *
 * What it hears: `press` (a click in Raft's own document, for what is drawn in the page's flow and
 * has no Popover or sheet to say so; those say it themselves, `useDismissable`'s `change`),
 * `externalPress` and `externalEscape` (externalLeave: a press, or an Esc nothing took, that what
 * Raft draws but can't hear reported itself: the Artifact's page, Desktop's native browser view),
 * `externalBlur` (this window blurring to the Artifact's frame, as a Popover of Raft's hears a
 * press there), `escape` (Raft's own Esc, for the card on top). No listeners of its own:
 * useArtifactDismiss wires the document's and `onExternalLeave`.
 *
 * What the page says is the page's word, and an agent wrote the page (Porthole THREAT_MODEL §6:
 * hints, never permissions). So neither external signal ever closes anything over typed words. An
 * external press reaches everything by default (`externalPress`): what opts out names its reason
 * in the type (a phone's sheet: its scrim takes the tap). The page's Esc reaches every mode
 * (`onEscape`, or `cancelled` while Raft asked the page for a pick or text), except in Mode C
 * (`reviewing`) or under a modal layer (`isModalLayerOpen`).
 * docs/development/workspace-artifacts.md, "What
 * a page can make Raft close", lists it all; each surface's options are in
 * artifactDismissSurfaces (ARTIFACT_DISMISS_SURFACES).
 */
export type DismissBy = "press" | "externalPress" | "escape" | "externalEscape" | "replaced";

/**
 * Whether a press outside Raft's document (an external leave: the Artifact's page) closes it while
 * it holds no typed words. Closing is the default; staying open needs a reason, written where the
 * surface is declared (artifactDismissSurfaces).
 */
export type ExternalPress = { close: true } | { close: false; reason: string };

/** The rule: whether what `by` says closes something that holds typed words (`typed`) or not. */
export function dismissRule(by: DismissBy, typed: boolean): "close" | "stay" {
  if (!typed) return "close";
  return by === "escape" ? "close" : "stay";
}

/** Marks what holds words the person typed (ArtifactCommentBox's root). */
export const TYPED_ATTRIBUTE = "data-artifact-typed";
const TYPED = `[${TYPED_ATTRIBUTE}]`;
/**
 * How long after an external press closed a card another signal can still be that same press: its
 * marker's own word (`activated`), or the other way the press is heard (the page's report, this
 * window's blur).
 */
export const SAME_MARK_MS = 1000;

export interface Dismissable {
  /** Where it is drawn now (null: not drawn, as a card that stepped aside for its confirmation). */
  element: () => Element | null;
  /**
   * Close it. `by`: what closed it, for what follows a close (where focus goes after Esc), or
   * "closed" for its own way out (its ×, a sheet swiped away), which no rule is asked about.
   */
  close: (by: DismissBy | "closed", event: Event | null) => void;
  /** One of the cards beside the page: one open at a time, and Raft's Esc closes the one on top. */
  card?: boolean;
  /** Optional surface scope (e.g. one workspace tab pane) so Escape and card replacement never cross panes. */
  scope?: symbol;
  /** The marker in the page it is open for (a thread's, a draft's), if any. */
  mark?: string | null;
  /** Whether presses outside reach it (default true). The find bar stays through them, as a browser's does. */
  presses?: boolean;
  /**
   * Whether an external press (externalLeave: a press in the Artifact's page) closes it while
   * empty. Default: it does. Opting out names its reason (`{ close: false, reason }`).
   */
  externalPress?: ExternalPress;
  /** Drawn in the page's flow, with no Popover or sheet around it to hear a press outside: the layer hears it. */
  inFlow?: boolean;
  /**
   * A press closes it with typed words too, because its `close` keeps them itself: a phone's sheet
   * (modal: a tap outside is its way out; the words kept on this device), the composer at a
   * selection (kept as a draft, #proj-workspace:#229).
   */
  pressKeepsWords?: boolean;
}

export function createDismissLayer(now: () => number = currentTimeMs) {
  const entries: Dismissable[] = [];
  let closedByExternalPress: { mark: string; at: number } | null = null;
  // One press in the page can be heard twice: as the page's own report (`externalPress`), and, with
  // the focus coming from Raft's document, as this window's blur, which closes a raft-ui Popover as
  // a press outside does (`externalBlur`, raft-design #1405). One is a message from the page and
  // the other an event here, so they come in either order. Whichever comes first closes what is
  // open and records the card it closed (`closedByExternalPress`); the other is then that same
  // press, and must not forget the record before the marker's own word (`sameMarkAgain`). They are
  // paired by sequence, however long React's close render took in between, but only within
  // SAME_MARK_MS of the close: a blur no press comes with (a press in a frame inside the page) is
  // waited on no longer than a marker's word is, and a later press is its own. Focus the keyboard
  // moves into the page is no press, and never reaches here (useDismissable's `change`).
  let closedByBlur = false;
  let reportedJustClosed = false;
  let lastBlurEvent: Event | null = null;
  /** Whether an external press closed a marked card so recently that another signal can still be that same press. */
  const closedJustNow = () => closedByExternalPress !== null && now() - closedByExternalPress.at < SAME_MARK_MS;

  const typedIn = (entry: Dismissable) => {
    const element = entry.element();
    return element !== null && (element.matches(TYPED) || element.querySelector(TYPED) !== null);
  };
  /** One signal to one dismissable. True: it was its to answer (closed, or kept open over its words). */
  const signal = (entry: Dismissable, by: DismissBy, event: Event | null = null): boolean => {
    if (by === "escape" && event?.defaultPrevented) return false;
    const pressed = by === "press" || by === "externalPress";
    if ((pressed && entry.presses === false) || (by === "externalPress" && entry.externalPress?.close === false)) return false;
    const typed = typedIn(entry);
    if ((pressed && entry.pressKeepsWords ? "close" : dismissRule(by, typed)) === "stay") return true;
    if (by === "externalPress" && entry.mark) closedByExternalPress = { mark: entry.mark, at: now() };
    entry.close(by, event);
    // Closed by Raft's Esc: no press of the page's is the next one. Closing can move the focus
    // into the page's frame (back to the card's marker), which a Popover of Raft's hears as a press
    // there (`externalBlur`, re-entering here with this same card), and the record that made would
    // swallow the person's next press on that marker. The pairing of that blur goes with it.
    if (by === "escape") {
      closedByExternalPress = null;
      closedByBlur = false;
      reportedJustClosed = false;
    }
    return true;
  };

  return {
    signal,
    /** Open: a card takes the place of the card that was (one holding typed words stays). Returns its removal. */
    add(entry: Dismissable): () => void {
      // Something opening (by the keyboard too, where no press in the page comes first): the press
      // that closed a card is past, and that card's marker is heard again.
      closedByExternalPress = null;
      closedByBlur = false;
      reportedJustClosed = false;
      if (entry.card) for (const other of [...entries]) if (other.card && other.scope === entry.scope) signal(other, "replaced");
      entries.push(entry);
      return () => {
        const index = entries.indexOf(entry);
        if (index >= 0) entries.splice(index, 1);
      };
    },
    /** A click in Raft's own document: a press outside whatever is in the page's flow and doesn't hold its target. */
    press(event: Event): void {
      closedByBlur = false;
      reportedJustClosed = false;
      // A node of any window: an object window's are another realm's (#337 PR3).
      const raw = event.target;
      if (typeof raw !== "object" || raw === null || typeof (raw as { nodeType?: unknown }).nodeType !== "number") return;
      const target = raw as Node;
      // A menu, popover or dialog drawn over the page (raft-ui's `closestOverlay`): a press in one is not a press on the ground under it.
      const overlay = closestOverlay(target);
      for (const entry of [...entries]) {
        const element = entry.inFlow ? entry.element() : null;
        if (!element || element.contains(target) || (overlay && !overlay.contains(element))) continue;
        signal(entry, "press", event);
      }
    },
    /** An external press, as its area reported it (the Artifact's page, Desktop's native browser view): outside everything of Raft's, heard by all that don't opt out. */
    externalPress(): void {
      // The blur that just closed a card was this press, heard first: nothing more to close, and its record stays.
      const sameAsBlur = closedByBlur && closedJustNow();
      closedByBlur = false;
      reportedJustClosed = false;
      if (sameAsBlur) return;
      closedByExternalPress = null;
      for (const entry of [...entries]) signal(entry, "externalPress");
      reportedJustClosed = closedByExternalPress !== null;
    },
    /**
     * This window blurred to the Artifact's frame, which a raft-ui Popover of Raft's takes as a
     * press outside it (`event`: that blur; useDismissable's `change`): an external press heard
     * from Raft's side, or the focus going into the page with no press at all. Every open Popover
     * says it of the one blur, which is heard once.
     */
    externalBlur(event: Event): void {
      if (event === lastBlurEvent) return;
      lastBlurEvent = event;
      // The press the page just reported, which closed a card, heard again: nothing more to close.
      const sameAsReport = reportedJustClosed && closedJustNow();
      reportedJustClosed = false;
      if (sameAsReport) return;
      closedByExternalPress = null;
      for (const entry of [...entries]) signal(entry, "externalPress", event);
      closedByBlur = closedByExternalPress !== null;
    },
    /** Raft's own Esc that nothing under the focus took: the card on top (within `scope`, when given). False: no card, or not its key. */
    escape(event: Event | null, scope?: symbol): boolean {
      const top = entries.filter((entry) => entry.card && (scope === undefined || entry.scope === scope)).at(-1);
      return top ? signal(top, "escape", event) : false;
    },
    /** An external Esc (in the Artifact's page): whatever opened last (within `scope`, when given). False: nothing is open. */
    externalEscape(scope?: symbol): boolean {
      const top = (scope === undefined ? entries : entries.filter((entry) => entry.scope === scope)).at(-1);
      return top ? signal(top, "externalEscape") : false;
    },
    /**
     * A marker's own word that it was pressed (`activated`): true when that press, heard first as an
     * external press, has just closed that marker's card, which then stays closed (once).
     */
    sameMarkAgain(mark: string): boolean {
      const same = closedByExternalPress?.mark === mark && closedJustNow();
      closedByExternalPress = null;
      closedByBlur = false;
      reportedJustClosed = false;
      return same;
    },
    /** Whether anything is open (tests). */
    get size() { return entries.length; },
  };
}

export type DismissLayer = ReturnType<typeof createDismissLayer>;
