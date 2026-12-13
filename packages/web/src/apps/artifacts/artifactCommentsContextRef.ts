import { createContext, useContext } from "react";
import type {
  ArtifactComment,
  ArtifactCommentId,
  ArtifactCommentPlace,
  ArtifactReviewId,
  ArtifactViewerData,
} from "@botiverse/raft-shared";
import type { AnnotationRect } from "@botiverse/porthole";

import type { ArtifactSource, ArtifactViewerActor } from "./artifactApi";
import type { PageCommentRequest } from "./artifactPageComments";
import type { ArtifactFramePage } from "./useArtifactFramePage";
import type { ArtifactCommentReadMark, ArtifactMarkPlaces } from "./artifactCommentListOrder";
import type { CommentBoxState } from "./useCommentBoxes";
import type { TrackedPlaces } from "./artifactTrackedPlaces";
import type { ArtifactMarginLayer } from "./useArtifactMargin";
import type {
  ArtifactCommentBubble,
  ArtifactCommentTarget,
  ArtifactFrameLayer,
  SentFrom,
  ShownReview,
} from "./artifactCommentsShapes";
import type { ArtifactReviewFilter } from "./artifactReviewFilter";

export interface ArtifactCommentsState {
  data: ArtifactViewerData;
  /** The file shown: comments start on it. */
  shownPath: string | null;
  /** The file the frame is on (a link in the page may have opened another, Porthole `page`): its comments are marked, new ones go there. */
  framePage: ArtifactFramePage;
  /** Who is signed in (the viewer data's `viewer`). */
  viewer: ArtifactViewerActor;
  /** The comments loaded so far (the newest page, then earlier ones on request); null while loading. */
  comments: ArtifactComment[] | null;
  failed: boolean;
  /** Earlier comments are on pages not loaded yet. */
  hasEarlier: boolean;
  loadingEarlier: boolean;
  /** The last request for earlier comments failed (the list offers to try again). */
  earlierFailed: boolean;
  loadEarlier: () => void;
  /** Load the newest page again (what others or an earlier attempt posted meanwhile). */
  reload: () => void;
  reviewShown: ArtifactReviewId | null;
  shownReview: ShownReview | null;
  showAllComments: () => void;
  reviewFilter: ArtifactReviewFilter | null;
  panelOpen: boolean;
  setPanelOpen: (open: boolean) => void;
  landedOn: ArtifactCommentId | null;
  activeThreadId: ArtifactCommentId | null;
  setActiveThreadId: (id: ArtifactCommentId | null) => void;
  threadFromFrame: number | null;
  openThreadFromFrame: (id: string, rect: AnnotationRect | null, focusedFrame?: HTMLIFrameElement | null) => boolean;
  hoveredThreadId: ArtifactCommentId | null;
  setHoveredThreadId: (id: ArtifactCommentId | null) => void;
  bubble: ArtifactCommentBubble | null;
  openThreadBubble: (id: ArtifactCommentId, rect: AnnotationRect, anchorEl?: Element | null) => void;
  openThreadInList: (id: ArtifactCommentId) => void;
  composeAt: (target: ArtifactCommentTarget, rect: AnnotationRect | null, anchorEl?: Element | null) => void;
  closeBubble: () => void;
  pinBubble: () => void;
  keepBubble: () => void;
  cardHeld: boolean;
  focusMark: (id: ArtifactCommentId) => boolean;
  pagePlace: () => Promise<ArtifactCommentPlace | null>;
  shellLanding: ArtifactCommentId | null;
  landBubble: (rect: AnnotationRect | null, anchorEl?: Element | null) => void;
  frameFailed: (failed: boolean) => void;
  pageShown: boolean;
  pageLoaded: (loaded: boolean) => void;
  openFromPage: (request: PageCommentRequest, frameRect?: AnnotationRect | null) => boolean;
  askPageOpen: (stillOpen: boolean) => boolean;
  setComposerHasOwnText: (own: boolean) => void;
  holdsOwnWords: boolean;
  boxEngaged: boolean;
  reportBox: (box: string, state: CommentBoxState | null) => void;
  unsentAt: ArtifactCommentTarget | null;
  reopenUnsent: (rect: AnnotationRect | null, anchorEl?: Element | null) => void;
  unsentForList: string | null;
  frame: ArtifactFrameLayer;
  trackedPlaces: TrackedPlaces;
  margin: ArtifactMarginLayer;
  shellUnits: { path: string; units: readonly string[] } | null;
  setShellUnits: (units: { path: string; units: readonly string[] } | null) => void;
  added: (comment: ArtifactComment) => void;
  /** Posts a comment through the viewer's active ArtifactSource (used by frame error reporting without importing artifactSource). */
  postComment: ArtifactSource["postComment"];
  revealSent: (comment: ArtifactComment, from?: SentFrom | null) => void;
  sentId: ArtifactCommentId | null;
  replaced: (comment: ArtifactComment) => void;
  removed: (id: ArtifactCommentId) => void;
  readMark: ArtifactCommentReadMark;
  markPlaces: () => ArtifactMarkPlaces | null;
  placesKnown: boolean;
}

export const ArtifactCommentsContext = createContext<ArtifactCommentsState | null>(null);

/** The comments of the Artifact open in the viewer, shared by the list, the box and the page's markers. */
export function useArtifactComments(): ArtifactCommentsState | null {
  return useContext(ArtifactCommentsContext);
}
