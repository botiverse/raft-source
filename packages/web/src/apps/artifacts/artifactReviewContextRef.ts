import { createContext, useContext } from "react";
import type { ArtifactReviewState } from "./artifactReviewShapes";

export const ArtifactReviewContext = createContext<ArtifactReviewState | null>(null);

/** Comment mode of the Artifact open in the viewer; null where it is off (the flags) or there is no viewer. */
export function useArtifactReview(): ArtifactReviewState | null {
  return useContext(ArtifactReviewContext);
}
