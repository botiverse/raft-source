import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useArtifactComments } from "./ArtifactCommentsContext";
import { useArtifactListCompose } from "./artifactListCompose";
import { TOUCH_QUERY, useArtifactReview } from "./ArtifactReviewContext";
import { useShownPicksElements } from "./artifactShownFile";

/**
 * What the header's Comment (and its folded ⋯ item) does where comment mode would change nothing: on a
 * page with no block to pick (artifactShownFile `useShownPicksElements` false: Markdown, a PDF, a file
 * Raft draws), or on a touch screen where HTML element/selection mode is off (#proj-workspace:#423,
 * xxchan), Comment opens the comment list with its box focused, for a comment on the whole Artifact
 * (artifactListCompose `writeInList`; artin, #proj-workspace:#323). Null while comment mode or C is on
 * (from a desktop HTML page of the same set), so the toggle stays to leave it.
 */
export function useCommentWritesOnArtifact(): (() => void) | null {
  const status = useArtifactReview()?.status ?? null;
  const touch = useMediaQuery(TOUCH_QUERY);
  const picksElements = useShownPicksElements(useArtifactComments()?.data ?? null) && !touch;
  const writeInList = useArtifactListCompose()?.writeInList ?? null;
  return !picksElements && status === "browsing" ? writeInList : null;
}
