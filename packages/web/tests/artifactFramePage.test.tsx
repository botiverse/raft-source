import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, renderHook } from "@testing-library/react";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactFile, ArtifactViewerData } from "@botiverse/raft-shared";

import { placedFilePath } from "../src/apps/artifacts/artifactShownFile";
import { useArtifactFramePage } from "../src/apps/artifacts/useArtifactFramePage";

// A link in a page opens another page of the version's files in the same frame (Porthole P084),
// which Porthole tells the host as `page` (P156), named as a selection's `place.page` (P155). A
// comment made there is on that file, and that file's comments are the frame's marks, not the file
// the viewer opened; each run of the frame (`initialized`) starts on the file opened again.
const file = (path: string, entry = false): ArtifactFile => ({ path, kind: "html", sizeBytes: 1, entry });
const files = [file("index.html", true), file("b.html"), file("about.html"), file("docs/index.html"), file("docs/my report.html")];

afterEach(cleanup);

test("the file a page names: Porthole's address, the server's rule, the file the content server answers it with", () => {
  assert.equal(placedFilePath(files, { page: "./b.html", hash: "#bottom" }), "b.html");
  assert.equal(placedFilePath(files, { page: "./docs/my%20report.html" }), "docs/my report.html");
  assert.equal(placedFilePath(files, { page: "./" }), "index.html", "the entry, at the files' root");
  assert.equal(placedFilePath(files, { page: "./about" }), "about.html", "`name` is its name.html");
  assert.equal(placedFilePath(files, { page: "./docs/" }), "docs/index.html", "`dir/` is its index.html");
  assert.equal(placedFilePath(files, { page: "./gone.html" }), null, "not a file of this version");
  assert.equal(placedFilePath(files, { page: "./gone/" }), null);
  assert.equal(placedFilePath(files, { page: "./%zz" }), null);
  assert.equal(placedFilePath(files, { hash: "#bottom" }), null);
  assert.equal(placedFilePath(files, null), null);
  assert.equal(placedFilePath(files, undefined), null);
  // A Markdown file or a PDF opens as the page the content Worker makes beside it (artifactFramedPagePath).
  const withFramed = [...files, file("notes.md"), file("report.pdf"), file("data.csv")];
  assert.equal(placedFilePath(withFramed, { page: "./notes.md.html" }), "notes.md");
  assert.equal(placedFilePath(withFramed, { page: "./report.pdf.html" }), "report.pdf");
  assert.equal(placedFilePath(withFramed, { page: "./data.csv.html" }), null, "a kind no frame shows has no page");
  assert.equal(placedFilePath(files, { page: "./notes.md.html" }), null, "no such file in this version");
});

test("the frame's file: the one opened until Porthole says the frame moved; a run or a new frame starts again", () => {
  const card = { id: asArtifactId("a1"), version: 1 };
  const { result, rerender } = renderHook(({ shown, version }: { shown: string | null; version: number }) => (
    useArtifactFramePage({ card: { ...card, version } as unknown as ArtifactViewerData["card"], files }, shown)
  ), { initialProps: { shown: "index.html" as string | null, version: 1 } });
  assert.equal(result.current.path, "index.html");
  // A selection's place names its own page: where its comment goes.
  assert.equal(result.current.of({ page: "./b.html" }), "b.html");
  assert.equal(result.current.of({ hash: "#bottom" }), "index.html");

  act(() => result.current.onPage({ page: "./b.html" }));
  assert.equal(result.current.path, "b.html");
  assert.equal(result.current.of(null), "b.html");
  // Back by a link: told as any other page.
  act(() => result.current.onPage({ page: "./" }));
  assert.equal(result.current.path, "index.html");
  // A page that is no file of this version (a not-found page): no file's comments are marked there,
  // and a comment written there goes on the file opened.
  act(() => result.current.onPage({ page: "./gone.html" }));
  assert.equal(result.current.path, null);
  assert.equal(result.current.of(null), "index.html");
  // A run of the frame (a reload, a restart) starts on the file opened.
  act(() => result.current.onPage({ page: "./b.html" }));
  act(() => result.current.onInitialized());
  assert.equal(result.current.path, "index.html");

  act(() => result.current.onPage({ page: "./b.html" }));
  rerender({ shown: "docs/my report.html", version: 1 });
  assert.equal(result.current.path, "docs/my report.html", "another file opened is a new frame, at that file");
  act(() => result.current.onPage({ page: "./b.html" }));
  rerender({ shown: "docs/my report.html", version: 2 });
  assert.equal(result.current.path, "docs/my report.html", "another version is a new frame too");
});
