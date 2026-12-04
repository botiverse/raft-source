// Shared fixed iframe host layer (#proj-workspace:#467): mounts iframes once
// in a fixed workspace layer so expand, column moves, and tab switches never
// reparent or reload them across Chrome, Safari, Firefox, and Electron.
// First-party apps (such as Workspace Artifacts) import it only through here
// (scripts/ci/check-app-module-boundaries.ts).
export {
  DEFAULT_MAX_HIDDEN_ENTRIES,
  DEFAULT_VISIBLE_AREA_THRESHOLD,
  FrameHostController,
  claimHostedFrame,
  computeViewportIntersection,
  focusHostedFrame,
  getActiveFrameHostController,
  getHostedFrameContainer,
  getHostedFrameElement,
  getHostedFrameVisibility,
  isHostedFrameVisible,
  remeasureHostedFrames,
  suspendFramePointers,
  subscribeHostedFrameVisibility,
} from "./frameHostStore";
export type {
  FrameHostControllerOptions,
  FrameHostEntryRegistration,
  FrameHostEntrySnapshot,
  FrameHostId,
  FrameHostLayerTier,
  FrameHostRect,
  FrameHostViewportRect,
  FrameHostVisibility,
  FrameSlotMeasurement,
} from "./frameHostTypes";
export {
  DisableFrameHost,
  FrameHostLayer,
  FrameHostProvider,
  FrameSlot,
  HostedFramePortal,
} from "./FrameHostLayer";
export type { FrameSlotProps } from "./FrameHostLayer";
export {
  useFrameHost,
  useHostedFrame,
  useHostedFrameVisibility,
  useHostedFrameVisible,
} from "./useFrameHost";
