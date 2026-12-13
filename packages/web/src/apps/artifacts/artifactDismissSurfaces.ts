import type { Dismissable, ExternalPress } from "./artifactDismissLayer";

/**
 * Every surface on the dismissal layer (artifactDismissLayer), and the one place its policy is
 * written: a caller of `useDismissable` names its `surface` and passes only what is its own per
 * instance (where it is drawn, how it closes, the marker it is open for), so no caller can drift
 * from what is declared here. tests/artifactDismissSurfaces.test.ts drives the layer for every
 * entry, so a new surface is covered by being added.
 *
 * `externalPress` is left out to take the default: an empty card closes on a press in the
 * Artifact's page. Opting out needs a reason (`{ close: false, reason }`).
 */
export interface ArtifactDismissPolicy {
  /** One of the cards beside the page: one open at a time, Raft's Esc closes the one on top. */
  card: boolean;
  /** Open for a marker in the page (`mark` is passed; ignored when false). */
  mark: boolean;
  /** Whether presses outside reach it, in Raft or in the page (false: `externalPress` is never read). */
  presses: boolean;
  /** Absent: an external press closes it while empty (the default). */
  externalPress?: ExternalPress;
  /** Drawn in the page's flow: the layer hears a click in Raft's document for it. */
  inFlow: boolean;
  /** A press closes it over typed words too, because its own `close` keeps them. */
  pressKeepsWords: boolean;
}

export const ARTIFACT_DISMISS_SURFACES = {
  /** A thread's floating card on a desktop (BubbleShell). */
  "thread-card": { card: true, mark: true, presses: true, inFlow: false, pressKeepsWords: false },
  /** A thread's card drawn in a Markdown Artifact's margin (MarginThreadCard). */
  "margin-thread-card": { card: true, mark: true, presses: true, inFlow: true, pressKeepsWords: false },
  /** A new comment's card on a desktop (ComposeBubble). */
  "compose-card": { card: true, mark: false, presses: true, inFlow: false, pressKeepsWords: false },
  /** The composer at a selection or a picked block (SelectionBox, followed): closing keeps its words as a draft (#229). */
  "selection-composer": { card: true, mark: false, presses: true, inFlow: false, pressKeepsWords: true },
  /** A touch selection's reply bar on top of the soft keyboard (SelectionBox, #423): no scrim, so the layer hears taps in Raft and in the page and keeps typed words as a draft. */
  "selection-bar": { card: true, mark: false, presses: true, inFlow: true, pressKeepsWords: true },
  /** The box the page's own button opens in comment mode B (SelectionBox): the focus stays in the page (Tenny #11389). */
  "page-button-box": { card: true, mark: false, presses: true, inFlow: false, pressKeepsWords: false },
  /** A draft's own view on a desktop (DraftView). */
  "draft-view": { card: true, mark: true, presses: true, inFlow: false, pressKeepsWords: false },
  /**
   * Any of those cards on a phone, a bottom sheet: modal, a tap outside is its way out (its words
   * kept on this device), and its scrim covers the page. Also a message attachment's comments
   * where its viewer has no room for the margin (AttachmentCommentMargin's sheet).
   */
  sheet: {
    card: true,
    mark: false,
    presses: true,
    externalPress: { close: false, reason: "phone: sheet's scrim takes the tap" },
    inFlow: false,
    pressKeepsWords: true,
  },
  /** A comment box opened in place: the list's Reply and Edit, a draft's Edit (ArtifactDismissableBox). */
  "inline-box": { card: false, mark: false, presses: true, inFlow: true, pressKeepsWords: false },
  /**
   * A discussion's card open in a message attachment's comment margin (AttachmentCommentMargin's
   * DiscussionCard, core's file viewer): the same rule as an Artifact's cards, its reply's words
   * kept per discussion on this device (the composer's drafts), so Esc keeps them.
   */
  "attachment-thread-card": { card: true, mark: false, presses: true, inFlow: true, pressKeepsWords: false },
  /** A new comment's card in that margin (AttachmentCommentMargin's NewCommentCard): Esc keeps its words, Cancel drops them. */
  "attachment-compose-card": { card: true, mark: false, presses: true, inFlow: true, pressKeepsWords: false },
  /**
   * The find bar (ArtifactFindBar): on the layer for Esc in the page alone. No press reaches it, in
   * Raft or in the page (`presses: false`): a find bar stays through presses so the person can look
   * at matches, as a browser's does.
   */
  "find-bar": { card: false, mark: false, presses: false, inFlow: false, pressKeepsWords: false },
} as const satisfies Record<string, ArtifactDismissPolicy>;

export type ArtifactDismissSurface = keyof typeof ARTIFACT_DISMISS_SURFACES;

/** A surface's policy, widened to the interface (an absent `externalPress` reads as the default). */
export function dismissPolicy(surface: ArtifactDismissSurface): ArtifactDismissPolicy {
  return ARTIFACT_DISMISS_SURFACES[surface];
}

/** Which surface a comment card is (BubbleShell): a phone's sheet, a new comment's, or a thread's floating or margin card. */
export function bubbleSurface(phone: boolean, thread: string | null, inline: boolean): ArtifactDismissSurface {
  if (phone) return "sheet";
  if (thread === null) return "compose-card";
  return inline ? "margin-thread-card" : "thread-card";
}

/** Which surface a selection's box is (SelectionBox): a touch selection's reply bar, a phone's sheet, the followed composer, or the page's button's box. */
export function selectionSurface(phone: boolean, followed: boolean, touchBar = false): ArtifactDismissSurface {
  if (touchBar) return "selection-bar";
  if (phone) return "sheet";
  return followed ? "selection-composer" : "page-button-box";
}

/** Which surface a draft's view is (DraftView). */
export function draftViewSurface(phone: boolean): ArtifactDismissSurface {
  return phone ? "sheet" : "draft-view";
}

/** What one open surface passes of its own: its `surface`, and what only it knows. */
export interface DismissableInstance {
  surface: ArtifactDismissSurface;
  /** Where it is drawn now (null: not drawn). */
  element: Dismissable["element"];
  /** Close it, told what closed it. */
  close: Dismissable["close"];
  /** The marker in the page it is open for (a thread's, a draft's); read only where the surface has one. */
  mark?: string | null;
}

/**
 * The layer's entry for an instance, read live (`latest.current`: the latest render's, read only
 * when the layer asks), its policy from the registry alone: what useDismissable puts on the layer.
 */
export function surfaceEntry(latest: { readonly current: DismissableInstance }, scope?: symbol): Dismissable {
  const read = () => latest.current;
  const policy = () => dismissPolicy(read().surface);
  return {
    element: () => read().element(),
    close: (by, event) => read().close(by, event),
    ...(scope !== undefined ? { scope } : {}),
    get card() { return policy().card; },
    get mark() { return policy().mark ? read().mark ?? null : null; },
    get presses() { return policy().presses; },
    get externalPress() { return policy().externalPress; },
    get inFlow() { return policy().inFlow; },
    get pressKeepsWords() { return policy().pressKeepsWords; },
  };
}
