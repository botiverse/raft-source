import { createContext, useContext } from "react";
import type { ReactNode } from "react";

import type { FrameHostLayerTier } from "../../components/layout/frameHost";

export interface ArtifactFrameHostSlotState {
  layer: FrameHostLayerTier;
  occluded: boolean;
  overlay?: ReactNode;
}

const DEFAULT_SLOT_STATE: ArtifactFrameHostSlotState = {
  layer: "base",
  occluded: false,
};

export const ArtifactFrameHostContext = createContext<ArtifactFrameHostSlotState>(DEFAULT_SLOT_STATE);

export function useArtifactFrameHostSlot(): ArtifactFrameHostSlotState {
  return useContext(ArtifactFrameHostContext);
}
