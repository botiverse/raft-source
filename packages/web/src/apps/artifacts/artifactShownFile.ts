import { createContext, useContext } from "react";
import { artifactCommentPagePath, artifactFramedPagePath } from "@botiverse/raft-shared";
import type { ArtifactFile, ArtifactId, ArtifactViewerData } from "@botiverse/raft-shared";

import { cutsAtClipEdge, opensInFrame } from "./artifactDrawnKind";

import { artifactPagePath, artifactUrl } from "./artifactLinks";

/**
 * The file of the version the viewer shows (#proj-workspace:#272): the entry, unless the reader
 * opened another from the Files panel. `path` is the file asked for (null: the entry) and `show`
 * asks for another (null: the entry again). The viewer's hosts hold it (ArtifactShownFileProvider):
 * the Artifact's own page in its address (`?file=`, so Back returns to the entry and a link can
 * name a file), the in-app viewer in memory. With no provider the entry is shown and `show` does
 * nothing (the public page, a card's preview).
 */
export interface ArtifactShownFile {
  path: string | null;
  show: (path: string | null) => void;
}

const ENTRY_ONLY: ArtifactShownFile = { path: null, show: () => {} };

export const ArtifactShownFileContext = createContext<ArtifactShownFile>(ENTRY_ONLY);

/** The address's name for the file shown, on the Artifact's own page. */
export const ARTIFACT_PAGE_FILE_PARAM = "file";

type Files = ArtifactViewerData["files"];

/** The version's entry: the file marked so, else its first (an older answer). */
export function entryFileOf(files: Files): ArtifactFile | null {
  return files.find((file) => file.entry) ?? files[0] ?? null;
}

/** The file shown for `path`: that file when the version has it, else the entry (a link to a file a later version dropped). */
export function shownFileOf(files: Files, path: string | null): ArtifactFile | null {
  const entry = entryFileOf(files);
  if (path === null) return entry;
  return files.find((file) => file.path === path) ?? entry;
}

/**
 * The file of the version a page names (Porthole's `./` address: P155 `place.page`, P156 `page`,
 * `"./b.html"`): the server's rule (artifactCommentPagePath: without `./`, percent-decoded once; `./`
 * alone the entry), then the file the content server answers that address with (Porthole's
 * `lookupFile`: the file itself, `dir/` its `index.html`, `name` its `name.html`), or the file whose
 * framed page it is (artifactFramedPagePath: `notes.md.html` is `notes.md`'s, `report.pdf.html`
 * `report.pdf`'s). Null for none: no page, or one that is no file of this version (a not-found page,
 * a single-page app's route).
 */
export function placedFilePath(files: Files, place: { page?: string } | null | undefined): string | null {
  const page = place?.page;
  const path = artifactCommentPagePath(typeof page === "string" && page.length > 2 && page.endsWith("/") ? `${page}index.html` : page);
  if (path === null) return null;
  if (path === "") return entryFileOf(files)?.path ?? null;
  const has = (name: string) => files.some((file) => file.path === name);
  if (has(path)) return path;
  if (has(`${path}.html`)) return `${path}.html`;
  const framedOf = path.endsWith(".html") ? path.slice(0, -".html".length) : null;
  return framedOf !== null && has(framedOf) && artifactFramedPagePath(framedOf) === path ? framedOf : null;
}

/** The file the viewer shows of `data`'s version, and whether it is the entry. */
export function useShownFile(data: Pick<ArtifactViewerData, "files">): { file: ArtifactFile | null; entry: boolean } {
  const { path } = useContext(ArtifactShownFileContext);
  const file = shownFileOf(data.files, path);
  return { file, entry: file === entryFileOf(data.files) };
}

/**
 * Whether the page shown can have a block of it picked to comment on: an HTML page in the frame
 * (ArtifactContent draws the entry by the Artifact's kind, another file by its own). A Markdown
 * file, a PDF or a file Raft draws itself is commented on by selecting its text, with or without
 * comment mode, so there the header's Comment button writes on the whole Artifact instead
 * (#proj-workspace:#323). No data yet: as an HTML page (nothing changes until it is known).
 */
export function useShownPicksElements(data: Pick<ArtifactViewerData, "card" | "files"> | null): boolean {
  const { path } = useContext(ArtifactShownFileContext);
  if (!data) return true;
  const file = shownFileOf(data.files, path);
  if (!file || file === entryFileOf(data.files)) return data.card.kind === "html";
  return file.kind === "html" && opensInFrame(data.card.kind, file.kind);
}

/**
 * Whether the file shown is full-bleed media (an HTML page or a PDF in the frame, an image), cut on a
 * hard line where a clipped column ends; a Markdown page or text fades (`cutsAtClipEdge`).
 */
export function useShownCutsAtClipEdge(data: Pick<ArtifactViewerData, "card" | "files">): boolean {
  const { path } = useContext(ArtifactShownFileContext);
  const file = shownFileOf(data.files, path);
  return cutsAtClipEdge(data.card.kind, file?.kind ?? null, !file || file === entryFileOf(data.files));
}

/** Asks the viewer for another file of the version (null: the entry). */
export function useShowFile(): ArtifactShownFile["show"] {
  return useContext(ArtifactShownFileContext).show;
}

/**
 * The address of `path` on the Artifact's own page (null: the entry, the page's plain address):
 * what a Files row links to, so it opens in a new tab and copies as a link like any other.
 */
export function artifactFilePagePath(id: ArtifactId, version: number | null, path: string | null): string {
  const page = artifactPagePath(id, version);
  return path === null ? page : `${page}?${ARTIFACT_PAGE_FILE_PARAM}=${encodeURIComponent(path)}`;
}

/** That address in full, on this deployment's own origin (`artifactUrl`): what "Open in new tab" opens for a file that isn't the entry. */
export function artifactFileUrl(id: ArtifactId, version: number | null, path: string): string {
  return `${artifactUrl(id, version)}?${ARTIFACT_PAGE_FILE_PARAM}=${encodeURIComponent(path)}`;
}
