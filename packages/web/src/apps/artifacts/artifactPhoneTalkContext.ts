import { createContext, useContext, useEffect, useState } from "react";
import type { ArtifactCommentId } from "@botiverse/raft-shared";

import { HOST_STATE_EVENT, readHostDesktop } from "../../embed";
import type { ArtifactPhoneTalkSurface } from "./artifactAnalytics";
import type { PhoneStatusLine } from "./artifactPhoneStatusModel";

/**
 * The App's Desktop mode as the App last said (`hostDesktop=on|off` in the address,
 * read again on its `raft:host-state` event): the page never sets it, it asks
 * (`#host=desktop-mode`) and follows what the App says.
 */
export function useHostDesktop(): boolean {
  const [on, setOn] = useState(() => (typeof window !== "undefined" ? readHostDesktop(window.location.search) === true : false));
  useEffect(() => {
    const follow = () => setOn(readHostDesktop(window.location.search) === true);
    window.addEventListener(HOST_STATE_EVENT, follow);
    return () => window.removeEventListener(HOST_STATE_EVENT, follow);
  }, []);
  return on;
}

export type ArtifactPhoneTalkComposerPlacement = "page" | "sheet";

export interface ArtifactPhoneTalkState {
  /** Whether the phone talk-bar layout is active (phone, not Desktop mode, no `hostHead`). */
  enabled: boolean;
  /** Whether the one-line keyboard reply box opened from the talk bar is open. */
  composerOpen: boolean;
  /**
   * Which surface owns the open talk composer (`"page"` renders in the page's keyboard-attached portal;
   * `"sheet"` renders inline inside the open Comments bottom sheet so it stays inside the modal Drawer's
   * stacking context and focus scope, #proj-workspace:#519).
   */
  composerPlacement: ArtifactPhoneTalkComposerPlacement | null;
  /** Initial text inserted into the talk bar's reply box (e.g. Report a display problem). */
  composerInsert: { key: number; text: string } | null;
  /** Open the one-line keyboard reply box (called inside flushSync on tap for iOS keyboard). */
  openComposer: (surface?: ArtifactPhoneTalkSurface) => void;
  /** Open the one-line keyboard reply box with prefilled text (e.g. Report a display problem). */
  openComposerWithText: (text: string) => void;
  /** Close the one-line keyboard reply box. */
  closeComposer: () => void;
  /** Record that the reader just posted a comment from this page. */
  noteSentComment: (commentId: ArtifactCommentId) => void;
  /** Record a phone talk-bar funnel event (`opened` | `sent`) using this opening's clock (#proj-mobile:#377). */
  reportTalkEvent: (action: "opened" | "sent", surface?: ArtifactPhoneTalkSurface) => void;
  /** Resolved status line above the talk bar, or null when nothing to say. */
  statusLine: PhoneStatusLine | null;
  /** True while sending drafts from the status line. */
  sendingDrafts: boolean;
  /** Send all pending drafts from the status line (surfaces send failure on Retry). */
  sendDrafts: () => void;
  /** Retry loading drafts after a load failure. */
  retryLoadDrafts: () => void;
  /** Press handler for whole-row agent status actions (opens comments/versions & dismisses one-shot notices). */
  openStatusTarget: () => void;
}

export const ArtifactPhoneTalkContext = createContext<ArtifactPhoneTalkState | null>(null);

export function useArtifactPhoneTalk(): ArtifactPhoneTalkState | null {
  return useContext(ArtifactPhoneTalkContext);
}
