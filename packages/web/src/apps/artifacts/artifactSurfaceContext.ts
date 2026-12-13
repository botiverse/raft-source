import { createContext } from "react";
import type { RefObject } from "react";
import type { ArtifactViewerData } from "@botiverse/raft-shared";

import type { ArtifactFilesJump } from "./ArtifactFilesPanel";
import type { useArtifactPresence } from "./ArtifactPresence";
import type { PickVersion } from "./ArtifactVersionHistory";
import type { ArtifactViewerActions } from "./ArtifactViewerMenu";

/** Which shell draws it: names its test ids, and leaves out of ⋯ what makes no sense there (ArtifactViewerMenu). */
export type ArtifactSurfaceKind = "viewer" | "page";

/**
 * Where the open comment list (or comment mode's review) goes:
 * - "measure": beside the content where the surface is wide enough, else
 *   over it, full height, the content inert under it (a card whose width
 *   varies);
 * - "beside": always beside it (a whole window);
 * - "sheet": a bottom sheet over the page (a phone: the Artifact's page and the
 *   viewer), comment mode's review too (ArtifactReviewLayer).
 */
export type ArtifactCommentsFit = "measure" | "beside" | "sheet";

export interface ArtifactSurfaceState {
  /** The data as shown: the viewer data with what this reader's writes changed. */
  data: ArtifactViewerData;
  actions: ArtifactViewerActions;
  kind: ArtifactSurfaceKind;
  phone: boolean;
  /** Phone talk-bar layout (#proj-mobile:#366): 5-control head, bottom talk bar, Details backlinks row. */
  talkBar: boolean;
  fit: ArtifactCommentsFit;
  presence: ReturnType<typeof useArtifactPresence>;
  /**
   * The `Who can open` Select trigger inside the open Share Popover or phone Share Drawer:
   * where narrowing/public confirmations return focus (#proj-workspace:#375).
   */
  shareScopeRef: RefObject<HTMLButtonElement | null>;
  /** Share button in the header: fallback focus target when Share closed before a dialog finished. */
  shareRef: RefObject<HTMLButtonElement | null>;
  shareOpen: boolean;
  setShareOpen: (open: boolean) => void;
  /** ⋯: where focus goes back when the comment list closes and nothing within the surface opened it. */
  menuRef: RefObject<HTMLButtonElement | null>;
  versionsOpen: boolean;
  setVersionsOpen: (open: boolean) => void;
  /** The Files panel is open (in the comment list's place). */
  filesOpen: boolean;
  /** Open (closing the comment list) or close the Files panel. */
  setFilesOpen: (open: boolean) => void;
  /** Close the Files panel, focus back on ⋯ (which opened it). */
  closeFiles: () => void;
  /** The file a page's link opened the panel at (each link a new jump), or null. */
  filesJump: ArtifactFilesJump | null;
  /** Open the panel at a file of the version shown (a framed page's link to it; ArtifactFrame `onOpenFile`). */
  openFile: (path: string) => void;
  pickVersion: PickVersion;
  /** Show the latest, read again (View latest on a newer version's notice). */
  showLatest: () => void;
  /** The same read, when the surface follows a newer version itself (useFollowLatest): not the reader's switch, so not tracked as one. */
  followLatest: () => void;
  /** Close the comment list, focus back on what opened it (within `root`, the surface), or ⋯. */
  closeComments: (root: Element | null) => void;
  /** The content's box (SurfaceBody sets it), where Doesn't display well here measures the page area (#proj-workspace:#243). */
  pageRef: RefObject<HTMLDivElement | null>;
}

export const ArtifactSurfaceContext = createContext<ArtifactSurfaceState | null>(null);
