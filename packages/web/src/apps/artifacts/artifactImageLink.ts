import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { artifactFileType } from "@botiverse/raft-shared";
import type { ArtifactFile, ArtifactId } from "@botiverse/raft-shared";

import { useImageLightboxStore } from "../../store/imageLightboxStore";
import { useOwnerWindow } from "../../utils/ownerDocument";
import { blockedSetFile, readerInFrame } from "./artifactBlockedFile";
import { mimeOf, SHELL_IMAGE_TYPES } from "./artifactImageSrc";
import { ArtifactFileReaderContext } from "./artifactLoadHelpers";
import type { ArtifactFileReader } from "./artifactLoadHelpers";
import type { ArtifactFileTarget } from "./artifactApi";

/**
 * A framed page's link to an image of its own set (#proj-workspace:#359): it opens in Raft's image
 * viewer (ImageLightbox, its zoom), as a message's image does, instead of the Files panel.
 */

/** Whether a file of the set opens in the image viewer: an image Raft draws itself (png, jpeg, gif, webp, svg), by its path. */
export function opensInImageViewer(path: string): boolean {
  return SHELL_IMAGE_TYPES.has(mimeOf(artifactFileType(path).contentType));
}

/**
 * Where a page's link to `path`, a file of its set (artifactBlockedFile), goes: an image to
 * `openImage` when there is one, anything else (or an image with none) to `openFile` (the Files
 * panel). Whether it went anywhere.
 */
export function routeBlockedFile(
  path: string,
  openImage: ((path: string) => void) | undefined,
  openFile: ((path: string) => void) | undefined,
): boolean {
  if (openImage && opensInImageViewer(path)) {
    openImage(path);
    return true;
  }
  if (!openFile) return false;
  openFile(path);
  return true;
}

/**
 * Only the latest of several async opens may land: `begin` gives each its own check, true while
 * no later one began and nothing cancelled them all (the frame went away).
 */
export function latestOnly(): { begin: () => () => boolean; cancel: () => void } {
  let latest = 0;
  return {
    begin: () => {
      latest += 1;
      const mine = latest;
      return () => mine === latest;
    },
    cancel: () => {
      latest += 1;
    },
  };
}

/** What became of an image's open: shown, not read (refused or failed), or no longer wanted once read. */
export type ArtifactImageOpen = "opened" | "unread" | "stale";

/**
 * Shows an image file in the image viewer: its bytes read and checked as the viewer's own image
 * is (useArtifactImageSrc: the same reader, path and response both the same image type; an SVG
 * only ever in an `<img>`), as a `blob:` URL revoked once the viewer lets it go. Opened only if
 * `wanted()` still holds once read; `noDownload`: the viewer offers no Download.
 */
export async function openArtifactImage(
  reader: ArtifactFileReader,
  file: ArtifactFileTarget,
  { wanted, noDownload }: { wanted: () => boolean; noDownload: boolean },
): Promise<ArtifactImageOpen> {
  const pathType = mimeOf(artifactFileType(file.path).contentType);
  if (!SHELL_IMAGE_TYPES.has(pathType)) return "unread";
  let blob: Blob;
  try {
    blob = await reader.readBytes(file);
  } catch {
    return "unread";
  }
  if (mimeOf(blob.type) !== pathType) return "unread";
  if (!wanted()) return "stale";
  const url = URL.createObjectURL(blob);
  useImageLightboxStore.getState().openImage(url, file.path.slice(file.path.lastIndexOf("/") + 1), { noDownload });
  const unsubscribe = useImageLightboxStore.subscribe((state) => {
    if (state.images.some((image) => image.directUrl === url)) return;
    unsubscribe();
    URL.revokeObjectURL(url);
  });
  return "opened";
}

/**
 * The frame's answer to a page's blocked link (`url`, the page's word; artifactBlockedFile): a file
 * of `files`, only while the reader is in the frame (`frameRoot`), routed by routeBlockedFile.
 * Whether it was answered. An image is read through the reader around the frame
 * (ArtifactFileReaderContext, else the signed-in source); once read, only the latest link's opens,
 * and only while the frame is mounted and the reader still in it; unread, the Files panel
 * (`onOpenFile`) on the same terms. `mayDownload`: the frame offers its own Download (the reader
 * may download the Artifact: its own server's, never the public page). In an object window (#337)
 * no image viewer (the main window's alone): the Files panel.
 */
export function useArtifactFileLinks({ id, version, files, frameRoot, mayDownload, onOpenFile }: {
  id: ArtifactId;
  version: number;
  files: readonly Pick<ArtifactFile, "path">[] | undefined;
  frameRoot: Element | null;
  mayDownload: boolean;
  onOpenFile: ((path: string) => void) | undefined;
}): (url: string) => boolean {
  const ownerWindow = useOwnerWindow();
  const reader = useContext(ArtifactFileReaderContext);
  const [opens] = useState(latestOnly);
  useEffect(() => () => opens.cancel(), [opens]);
  const openImage = useMemo(() => (ownerWindow !== globalThis.window ? undefined : (path: string) => {
    const latest = opens.begin();
    const wanted = () => latest() && readerInFrame(frameRoot);
    void (async () => {
      const resolvedReader = reader ?? (await import("./artifactSource")).artifactSource();
      const result = await openArtifactImage(resolvedReader, { id, version, path }, { wanted, noDownload: !mayDownload });
      if (result === "unread" && wanted()) onOpenFile?.(path);
    })();
  }), [ownerWindow, opens, frameRoot, reader, id, version, mayDownload, onOpenFile]);
  return useCallback((url: string) => {
    const path = files ? blockedSetFile(url, files) : null;
    return path !== null && readerInFrame(frameRoot) && routeBlockedFile(path, openImage, onOpenFile);
  }, [files, frameRoot, openImage, onOpenFile]);
}
