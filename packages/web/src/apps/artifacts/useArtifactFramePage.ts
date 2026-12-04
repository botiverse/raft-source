import { useCallback, useMemo, useState } from "react";
import type { ArtifactCommentPlace, ArtifactViewerData } from "@botiverse/raft-shared";

import { placedFilePath } from "./artifactShownFile";

/** Which file of the version the frame is on (useArtifactFramePage). */
export interface ArtifactFramePage {
  /** The file the frame is on: its comments are marked there. Null on a page that is no file of this version. */
  path: string | null;
  /** The file a comment written at `place` is on: the one its page names, else the frame's, else the file opened. */
  of: (place: ArtifactCommentPlace | null | undefined) => string | null;
  /** Porthole's `onPage` (P156): a link, a form or a script opened another page of the version's files in the frame. */
  onPage: (moved: { readonly page: string }) => void;
  /** Porthole's `onInitialized`: every run of the frame (a reload, a restart) starts on the file opened. */
  onInitialized: () => void;
}

/**
 * A link in a page can open another page of the version's files in the same frame (Porthole P084),
 * which Porthole tells as `page` (P156). The frame is on the file the viewer opened (`shownPath`)
 * until then, and again from each run's start (`initialized`) and in each new frame (another file
 * or version opened). Comments written there are on that file, and its comments are the marks.
 */
export function useArtifactFramePage(data: Pick<ArtifactViewerData, "card" | "files">, shownPath: string | null): ArtifactFramePage {
  const frame = `${data.card.id}@${data.card.version}:${shownPath ?? ""}`;
  const [moved, setMoved] = useState<{ frame: string; path: string | null } | null>(null);
  const files = data.files;
  const path = moved?.frame === frame ? moved.path : shownPath;
  const of = useCallback((place: ArtifactCommentPlace | null | undefined) => placedFilePath(files, place) ?? path ?? shownPath, [files, path, shownPath]);
  const onPage = useCallback(({ page }: { readonly page: string }) => setMoved({ frame, path: placedFilePath(files, { page }) }), [files, frame]);
  const onInitialized = useCallback(() => setMoved(null), []);
  return useMemo(() => ({ path, of, onPage, onInitialized }), [path, of, onPage, onInitialized]);
}
