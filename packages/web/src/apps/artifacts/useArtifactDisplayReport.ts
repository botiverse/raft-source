import { useCallback } from "react";
import type { RefObject } from "react";

import { displayReportShownFile, displayReportText, measureDisplayReportFacts } from "./artifactDisplayReport";
import { useArtifactComments } from "./ArtifactCommentsContext";
import { useArtifactListCompose } from "./artifactListCompose";
import { useArtifactPhoneTalk } from "./artifactPhoneTalkContext";

/**
 * Doesn't display well here (#proj-workspace:#243): opens the comment list (or on phone talk-bar
 * layout, the talk bar's one-line reply box) prefilled with measured display facts.
 * Null where the reader may not comment (`capabilities.comment`).
 */
export function useArtifactDisplayReport(page: RefObject<HTMLElement | null>): (() => void) | null {
  const comments = useArtifactComments();
  const data = comments?.data ?? null;
  // The file the frame is on (a link in the page may have opened another of the set's), else the one opened.
  const shownPath = comments ? comments.framePage.path ?? comments.shownPath : null;
  const composeInList = useArtifactListCompose()?.composeInList;
  const phoneTalk = useArtifactPhoneTalk();
  const phoneOpenWithText = phoneTalk?.enabled ? phoneTalk.openComposerWithText : null;
  const report = useCallback(() => {
    if (!data) return;
    const text = `${displayReportText(measureDisplayReportFacts(page.current, data.card.version), displayReportShownFile(data, shownPath))}\n\n`;
    if (phoneOpenWithText) phoneOpenWithText(text);
    else composeInList?.(text);
  }, [data, shownPath, composeInList, phoneOpenWithText, page]);
  return data?.capabilities.comment && (phoneOpenWithText || composeInList) ? report : null;
}
