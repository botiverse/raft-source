import { artifactDownloadFileName, artifactFileType } from "@botiverse/raft-shared";
import type { ArtifactViewerData } from "@botiverse/raft-shared";

import { canShareFiles, isShareAbort } from "./webShareFiles";
import type { FileShareNavigator } from "./webShareFiles";

// Phone Share sheet's "Send file to other apps" (#proj-workspace:#435): the
// version's file itself handed to the system share sheet (`navigator.share({ files })`),
// so a single-file PDF, image, CSV, text or Markdown Artifact goes directly to
// another app. HTML pages and multi-file Artifacts stay link-only because one
// file of a page arrives broken without its sibling assets.

/** Larger files are not read ahead when the Share sheet opens, so file sharing is omitted for them. */
export const ARTIFACT_SHARE_MAX_BYTES = 50 * 1024 * 1024;

/** The file Share hands over: its path in the version, the name it goes by and its type. */
export interface ArtifactShareTarget {
  path: string;
  name: string;
  type: string;
}

/**
 * What "Send file to other apps" would hand over for the version shown:
 * only a single-file Artifact that is not an HTML page (PDF, image, CSV, text,
 * Markdown, etc.), named as Download names it, typed by its extension (the type
 * Raft serves it with, without parameters). Null for HTML pages, multi-file
 * Artifacts, empty file lists, or files above ARTIFACT_SHARE_MAX_BYTES.
 */
export function artifactShareTarget(data: Pick<ArtifactViewerData, "card" | "files">): ArtifactShareTarget | null {
  if (data.files.length !== 1) return null;
  const file = data.files[0];
  if (!file || file.sizeBytes > ARTIFACT_SHARE_MAX_BYTES) return null;
  const fileType = artifactFileType(file.path);
  if (data.card.kind === "html" || file.kind === "html" || fileType.kind === "html") return null;
  return {
    path: file.path,
    name: artifactDownloadFileName({ title: data.card.title, fileCount: data.files.length, path: file.path }),
    type: fileType.contentType.split(";")[0]!.trim(),
  };
}

/** The file to share: the bytes read, by the target's name and type. */
export function artifactShareFile(target: ArtifactShareTarget, bytes: Blob): File {
  return new File([bytes], target.name, { type: target.type });
}

/** Whether this browser shares such a file: asked of an empty one by the same name and type, before reading any bytes. */
export function offersArtifactShare(target: ArtifactShareTarget, nav: FileShareNavigator | undefined): boolean {
  return canShareFiles([new File([], target.name, { type: target.type })], nav);
}

/**
 * Hands `file` to the share sheet. `navigator.share` is called before this
 * returns, so call it in the click itself: a browser (Safari) refuses a share
 * that the click's user activation no longer covers. Resolves `cancelled`
 * where the person closed the sheet (AbortError: nothing to say); rejects on
 * any other failure.
 */
export function shareArtifactFile(file: File, nav: FileShareNavigator): Promise<"shared" | "cancelled"> {
  let sharing: Promise<void>;
  try {
    if (typeof nav.share !== "function") throw new TypeError("navigator.share is unavailable");
    sharing = nav.share({ files: [file] });
  } catch (error) {
    return isShareAbort(error) ? Promise.resolve("cancelled") : Promise.reject(error);
  }
  return Promise.resolve(sharing).then(
    () => "shared" as const,
    (error: unknown) => {
      if (isShareAbort(error)) return "cancelled" as const;
      throw error;
    },
  );
}
