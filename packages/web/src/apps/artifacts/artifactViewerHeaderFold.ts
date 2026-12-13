import { useMemo } from "react";

import {
  HEAD_ACTION_GAP,
  HEAD_ACTION_WIDTH,
  shownOwnActions,
} from "../../components/layout/appPanelHead";
import { useArtifactComments } from "./ArtifactCommentsContext";
import { useArtifactReview } from "./ArtifactReviewContext";
import { useCommentWritesOnArtifact } from "./artifactCommentWrites";

/** Fork in Raft's labelled `md` Button in the head (its longest label, es / pt-br, about this). */
const FORK_WIDTH = 120;
const HEADER_ACTIONS_MIN_WIDTH = 440;
/** Desktop viewer width at or above which the Share button shows `[<ScopeIcon> Share]` instead of an icon alone (#408). */
const HEADER_SHARE_LABEL_MIN_WIDTH = 560;

/**
 * How the Artifact viewer header / tab tool row gives way as its container narrows.
 * Shared verbatim between `ArtifactViewer` and `ArtifactTabToolRow` so both surfaces keep
 * identical button order, visibility rules, ⋯ items, and narrow/phone fold order (#proj-workspace:#475).
 */
export interface ArtifactViewerHeaderFold {
  /** A phone's compact head: the Comments toggle and Fork in Raft in the ⋯ menu (Expand stays). */
  actions: boolean;
  /** Wide desktop viewer head (>= 560px, expanded, or object window): show `[<ScopeIcon> Share]` (#408). */
  shareWithLabel?: boolean;
  /** A phone's comment controls in ⋯, comment mode's or the Comments toggle (#189 rule 6: own actions fold, the last first). */
  review?: boolean;
  /** A phone's Share button folded into ⋯ when the header is too narrow to keep it (#375). */
  share?: boolean;
  /** Fork in Raft in ⋯ (the last own action: it folds first; on a desktop, under 440px). */
  fork?: boolean;
  /** Following agents folded into ⋯ on phone or narrow desktop columns (< 560px, e.g. 480px side card; #proj-workspace:#515). */
  followers?: boolean;
  expanded: boolean;
  onToggleExpanded?: () => void;
}

/**
 * A phone's head's own actions' widths, in its order: the slot Open in New Page had (its fold is as it was: the
 * phone's head never showed the button, ⋯ has it), then comment mode's controls (the Comment toggle on a page with
 * blocks to pick, and the Comments toggle with its count, with Retry where shown) or, where comment mode isn't
 * offered, the Comments toggle. `comments`: there is a comment control (comment mode's folds as one into ⋯ items).
 * Then Share, then Fork in Raft where offered (#proj-workspace:#375).
 */
function useViewerHeadOwn(phone: boolean, fork: boolean): { widths: number[]; comments: boolean } {
  const review = useArtifactReview();
  const comments = useArtifactComments();
  const offered = review?.canComment ?? false;
  const extra = offered && (review?.draftsFailed || review?.draftCount) ? 1 : 0;
  // No Comment toggle where the page has no block to pick: the Comments toggle alone.
  const writes = useCommentWritesOnArtifact();
  const pick = offered && writes === null ? 1 : 0;
  const widths = useMemo(() => {
    const list: number[] = phone ? [HEAD_ACTION_WIDTH] : [];
    if (offered) list.push(HEAD_ACTION_WIDTH + 20 + pick * (HEAD_ACTION_WIDTH + HEAD_ACTION_GAP) + extra * (56 + HEAD_ACTION_GAP));
    else if (comments) list.push(HEAD_ACTION_WIDTH);
    list.push(HEAD_ACTION_WIDTH);
    if (fork) list.push(FORK_WIDTH);
    return list;
  }, [comments, extra, fork, offered, phone, pick]);
  return { widths, comments: offered || comments !== null };
}

export function useArtifactViewerHeadFold({
  width,
  headWidth,
  phone,
  fork,
  leadCount = 0,
  controlsCount = 0,
  leadWidth,
  alwaysWideShare = false,
  expanded = false,
  onToggleExpanded,
}: {
  width: number;
  headWidth: number;
  phone: boolean;
  fork: boolean;
  leadCount?: number;
  controlsCount?: number;
  leadWidth?: number;
  alwaysWideShare?: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
}): ArtifactViewerHeaderFold {
  const narrow = width > 0 && width < HEADER_ACTIONS_MIN_WIDTH;
  const headOwn = useViewerHeadOwn(phone, fork);
  const ownShown = shownOwnActions({
    width: headWidth,
    lead: leadCount,
    own: headOwn.widths,
    controls: controlsCount,
    menuItems: 1,
    content: 0,
    leadWidth,
  });
  // In a phone's head's order: Open in New Page's slot, the comment controls, Share, Fork in Raft; the last folds first.
  const ownCount = headOwn.widths.length;
  const foldFork = fork && ownShown < ownCount;
  const foldShare = ownShown < ownCount - (fork ? 1 : 0);
  const foldReview = headOwn.comments && ownShown < ownCount - (fork ? 1 : 0) - 1;
  const wideShare = !phone && (alwaysWideShare || expanded || width >= HEADER_SHARE_LABEL_MIN_WIDTH);
  // Fold agent followers into ⋯ on phone and narrow desktop columns (< 560px, e.g. 480px side column), matching thread headers (#515).
  const foldFollowers = phone || (!alwaysWideShare && !expanded && width > 0 && width < HEADER_SHARE_LABEL_MIN_WIDTH);
  return useMemo<ArtifactViewerHeaderFold>(
    () => (phone
      ? { actions: narrow, review: foldReview, share: foldShare, fork: foldFork, followers: true, expanded, onToggleExpanded }
      : { actions: false, shareWithLabel: wideShare, fork: fork && narrow, followers: foldFollowers, expanded, onToggleExpanded }),
    [expanded, foldFollowers, foldFork, foldReview, foldShare, fork, narrow, onToggleExpanded, phone, wideShare],
  );
}
