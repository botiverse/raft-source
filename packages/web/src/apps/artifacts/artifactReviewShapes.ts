import type {
  ArtifactAnnotationAnchor,
  ArtifactCommentAnchor,
  ArtifactCommentDraft,
  ArtifactCommentDraftId,
  ArtifactCommentId,
  ArtifactCommentPart,
  ArtifactCommentPlace,
  ArtifactReviewRejected,
  ObjectFileId,
} from "@botiverse/raft-shared";
import type { AnnotationAnchor, AnnotationRect, AnnotationReport } from "@botiverse/porthole";

import type { ArtifactCommentTarget, ArtifactFrameLayer, LiveAnchorSpec, SentFrom } from "./ArtifactCommentsContext";
import type { PageCommentRequest } from "./artifactPageComments";
import type { PlaceStore, SelectionFollow } from "./artifactTrackedPlaces";
import type { DraftHistory, DraftHistoryStep } from "./artifactDraftHistory";

/**
 * Comment mode (#proj-workspace:#148, xxchan's final mockup): three states and no others. In A and
 * B alike a text selection offers one Comment button at its end, which turns into the comment box
 * there; the box sends now (notifying) or saves a draft (only the writer sees it), and drafts wait
 * until they are sent together or one by one (#421).
 * - `browsing` (A): the page is live. Selecting text in a Markdown, PDF or HTML page offers
 *   Comment. An HTML page's clicks stay its own (Porthole's text-only mode takes no pointer event;
 *   only a block pick does), on touch too (a coarse pointer: the platform's long press selects the
 *   text, and every tap stays the page's). A block without text (an image, a chart) is commented
 *   on from B.
 * - `commenting` (B): on an HTML page, Pick Element: the page's clicks pause and a picked block
 *   (on touch a block held 500 ms, Porthole 0.14 `elements: "hold"`, co-design P3, or selected
 *   text, the page's taps staying its own) or the page's own button (`comments.open`) opens the
 *   box at once. Elsewhere B is A with the bar shown (selected text, as in A).
 * - `reviewing` (C): the drafts, to edit, delete, sum up and submit. The page doesn't respond.
 */
export type ArtifactReviewStatus = "browsing" | "commenting" | "reviewing";

/**
 * Why the last submit posted nothing, shown in C (or on the draft card for a single-draft send)
 * until the next attempt or until the marked draft is edited.
 */
export type ArtifactReviewProblem =
  | { kind: "rejected"; rejection: ArtifactReviewRejected }
  | { kind: "draftsChanged" }
  | { kind: "refused"; code: "NOT_VISIBLE" | "VERSION_NOT_FOUND" | "FORBIDDEN" | "other" };

/**
 * A draft's marker clicked in the page (Porthole `activated`, the page's word), or one Raft draws
 * beside a text or csv file's lines or rows (`openDraftView`): the draft alone, beside the marker
 * (`rect`, client px), to read, edit or send on its own (#421). Never C: Delete stays behind ⋯ and
 * confirmation, and Send is guarded by `useArmed` while `fromPage` is true (THREAT_MODEL §6, P107).
 * `key`: this opening; `fromPage`: the page's word (armed, no focus), else Raft's own press.
 */
export interface ArtifactDraftView {
  draftId: ArtifactCommentDraftId;
  rect: AnnotationRect;
  liveAnchor?: LiveAnchorSpec | null;
  key: number;
  fromPage: boolean;
}

/**
 * What the person pointed at in the page (an annotation anchor), or where the page's own button
 * asked to comment (a page anchor, `fromPage` with its suggested text), and where it is on screen
 * (client px; null: beside the frame's top). The page's word: a hint.
 */
export interface ArtifactReviewSelection {
  place: Extract<ArtifactCommentAnchor, { type: "annotation" | "page" }>;
  rect: AnnotationRect | null;
  liveAnchor?: LiveAnchorSpec | null;
  key: number;
  writing?: boolean;
  fromPage?: { draft: string | null };
  /** Where an element was picked (Porthole `selected.pointDocument`, document px): `composerPlace` opens a huge pick's box there. */
  point?: { x: number; y: number };
  pagePlace?: ArtifactCommentPlace | null;
}

export interface ArtifactReviewState {
  status: ArtifactReviewStatus;
  /** The person's drafts of this Artifact, oldest first; null until they load. */
  drafts: ArtifactCommentDraft[] | null;
  draftCount: number;
  /** The drafts couldn't be loaded: offered again by `reloadDrafts` (Retry). */
  draftsFailed: boolean;
  reloadDrafts: () => void;
  /** Comment mode is offered: a framed version the person may comment on. */
  canComment: boolean;
  /** Drafts are offered: the person may comment on this Artifact (any kind). */
  draftsOffered: boolean;
  enterCommenting: () => void;
  /** Out of comment mode (B or C to A), drafts kept. */
  done: () => void;
  /** Out of C, back to the mode it was opened from (A or B). C opens only on a send refused. */
  leaveReview: () => void;
  /** The draft C brings into view, with the key of that opening. */
  reviewFocus: { draftId: ArtifactCommentDraftId | null; key: number };
  /** The draft a marker in the page opened on its own (ArtifactDraftView); null: none. */
  draftView: ArtifactDraftView | null;
  /** A draft's marker beside a text or csv file pressed (Raft's own): its view beside it (`rect`, client px). Not in C. */
  openDraftView: (draftId: ArtifactCommentDraftId, rect: AnnotationRect, anchorEl?: Element | null) => void;
  closeDraftView: () => void;
  /** The open selection: its Comment button, or the comment box at it. */
  selection: ArtifactReviewSelection | null;
  clearSelection: () => void;
  /** A selection's Comment: the button becomes the comment box there. */
  commentNow: () => void;
  /** The box sent or saved its comment (its `onDone`): the box goes, and so does the page's selection it was for. */
  commentSent: () => void;
  openFromPage: (request: PageCommentRequest, frameRect?: AnnotationRect | null) => boolean;
  setComposerHasOwnText: (own: boolean) => void;
  addDraft: (body: ArtifactCommentPart[], images?: ObjectFileId[]) => Promise<void>;
  addDraftAt: (target: ArtifactCommentTarget, body: ArtifactCommentPart[], images?: ObjectFileId[], place?: ArtifactCommentPlace | null) => Promise<void>;
  addReplyDraft: (replyTo: ArtifactCommentId, body: ArtifactCommentPart[], images?: ObjectFileId[]) => Promise<void>;
  updateDraft: (draftId: ArtifactCommentDraftId, body: ArtifactCommentPart[]) => Promise<void>;
  removeDraft: (draftId: ArtifactCommentDraftId) => Promise<DraftHistoryStep | null>;
  /**
   * Send one draft on its own (#421): posted as a single comment, the other drafts kept; when the
   * last draft is sent, leaves comment mode (`browsing`). `from`: where its card sat on the page, so
   * an anchored draft becomes its thread's card in place. True when posted.
   */
  sendDraft: (draftId: ArtifactCommentDraftId, from?: SentFrom | null) => Promise<boolean>;
  discardAll: () => Promise<void>;
  submit: (options?: { openPanel?: boolean }) => Promise<void>;
  submitting: boolean;
  problem: ArtifactReviewProblem | null;
  history: Pick<DraftHistory, "canUndo" | "canRedo" | "busy" | "undo" | "redo" | "undoStep" | "watch">;
  toggleFocus: number;
  handleEscape: () => boolean;
  selectionPlaces: PlaceStore<SelectionFollow>;
  frame: ArtifactFrameLayer;
}

/**
 * A reported anchor as Raft stores it (the same fields, copied), with the section Porthole says it
 * is in (P152 `context`: its headings and named region) when it says one, for readers of the comment.
 */
export function storedAnchor(anchor: AnnotationReport & { type: "selected" }): ArtifactAnnotationAnchor {
  const context = anchor.anchor.context;
  return {
    kind: anchor.anchor.kind,
    label: anchor.anchor.label,
    selectors: anchor.anchor.selectors.map((s) => ({ ...s })),
    ...(context ? { context: { ...(context.headings ? { headings: [...context.headings] } : {}), ...(context.region !== undefined ? { region: context.region } : {}) } } : {}),
  };
}

/**
 * A text selection the page reported, as one key (its selectors); null for a picked block (each
 * pick is the person's own click, never a report repeated).
 */
export function textSelectionKey(anchor: AnnotationAnchor): string | null {
  return anchor.kind === "text" ? JSON.stringify(anchor.selectors) : null;
}

/** The mode and the drafts, changed together so a transition reads the drafts it follows. */
export interface ReviewData {
  status: ArtifactReviewStatus;
  /** The mode C was opened from, which leaving it goes back to. */
  reviewFrom: Exclude<ArtifactReviewStatus, "reviewing">;
  /** Null until they load (and while a failed load waits for Retry). */
  drafts: ArtifactCommentDraft[] | null;
  draftsFailed: boolean;
}

export type ReviewAction =
  | { type: "status"; status: Exclude<ArtifactReviewStatus, "reviewing"> }
  | { type: "review" }
  | { type: "leaveReview" }
  | { type: "draftsLoaded"; drafts: ArtifactCommentDraft[] }
  | { type: "draftsFailed" }
  | { type: "draftAdded"; draft: ArtifactCommentDraft }
  | { type: "draftUpdated"; draft: ArtifactCommentDraft }
  | { type: "draftRemoved"; draftId: ArtifactCommentDraftId }
  | { type: "draftSent"; draftId: ArtifactCommentDraftId }
  | { type: "emptied" };

export function reviewReducer(state: ReviewData, action: ReviewAction): ReviewData {
  switch (action.type) {
    case "status":
      return { ...state, status: action.status };
    case "review":
      return state.status === "reviewing" ? state : { ...state, status: "reviewing", reviewFrom: state.status };
    case "leaveReview":
      return state.status === "reviewing" ? { ...state, status: state.reviewFrom } : state;
    case "draftsLoaded":
      return { ...state, drafts: action.drafts, draftsFailed: false };
    case "draftsFailed":
      return { ...state, draftsFailed: true };
    case "draftAdded":
      return { ...state, drafts: [...(state.drafts ?? []), action.draft] };
    case "draftUpdated":
      return { ...state, drafts: (state.drafts ?? []).map((d) => (d.id === action.draft.id ? action.draft : d)) };
    case "draftRemoved": {
      const left = (state.drafts ?? []).filter((d) => d.id !== action.draftId);
      return left.length === 0 && state.status === "reviewing" ? { ...state, drafts: left, status: state.reviewFrom } : { ...state, drafts: left };
    }
    case "draftSent": {
      const left = (state.drafts ?? []).filter((d) => d.id !== action.draftId);
      return left.length === 0 ? { ...state, drafts: left, status: "browsing" } : { ...state, drafts: left };
    }
    case "emptied":
      return { ...state, drafts: [], status: "browsing" };
  }
}

/** Whether a failure says nothing about the attempt (offline, a 5xx, 408, 429): the retry sends the same key. */
export function isTransient(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status !== "number" || status >= 500 || status === 408 || status === 429;
}
