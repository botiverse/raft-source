import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactFile, ArtifactViewerData } from "@botiverse/raft-shared";

import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import ArtifactContent from "../src/apps/artifacts/ArtifactContent";
import { ArtifactFrameFallback } from "../src/apps/artifacts/ArtifactFrameState";
import { placedFilePath } from "../src/apps/artifacts/artifactShownFile";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import type { ArtifactSource } from "../src/apps/artifacts/artifactSource";
import { useArtifactFramePage } from "../src/apps/artifacts/useArtifactFramePage";
import { TestIntlProvider } from "./helpers/intl";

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

// A file that can't be previewed here (#triage:#745): its Download says "Downloading…" with a spinner while the bytes
// are fetched, takes no second press meanwhile, and a failure says so in the toast ⋯ › Download gives.
test("the can't-preview Download is busy while it runs, and one press is one download", async () => {
  let finish!: () => void;
  let presses = 0;
  const onDownload = () => {
    presses += 1;
    return new Promise<void>((resolve) => { finish = resolve; });
  };
  render(
    <TestIntlProvider>
      <ArtifactFrameFallback state={{ status: "error", code: "NOT_FRAMED" } as never} retry={() => {}} onDownload={onDownload} />
    </TestIntlProvider>,
  );
  const button = screen.getByTestId("artifact-frame-download");
  assert.equal(button.textContent, "Download");
  fireEvent.click(button);
  assert.equal(button.textContent, "Downloading…");
  assert.equal(button.getAttribute("aria-busy"), "true");
  fireEvent.click(button);
  assert.equal(presses, 1, "a second press while it runs downloads nothing more");
  await act(async () => finish());
  assert.equal(button.textContent, "Download");
  assert.equal(button.getAttribute("aria-busy"), null);
  fireEvent.click(button);
  assert.equal(presses, 2);
});

test("a can't-preview Download that fails says so in the toast ⋯ › Download gives, and the button comes back", async () => {
  let fail!: () => void;
  setArtifactSourceForTests({
    readBytes: () => new Promise<Blob>((_, reject) => { fail = () => reject(new Error("offline")); }),
  } as unknown as ArtifactSource);
  try {
    const data = {
      card: { id: asArtifactId("pt_no-preview"), version: 1, title: "Clip", kind: "other", pinned: false, home: { kind: "channel" } },
      files: [{ path: "clip.bin", kind: "other", sizeBytes: 1, entry: true }],
    } as unknown as ArtifactViewerData;
    render(
      <TestIntlProvider>
        <LocalizedToastProvider>
          <ArtifactContent data={data} />
        </LocalizedToastProvider>
      </TestIntlProvider>,
    );
    const button = screen.getByTestId("artifact-viewer-download");
    fireEvent.click(button);
    assert.equal(button.textContent, "Downloading…");
    await act(async () => fail());
    await screen.findByText("Couldn't download the file. Try again.");
    assert.equal(button.textContent, "Download");
  } finally {
    setArtifactSourceForTests(null);
  }
});

test("two presses in the same tick, before the busy render, still start one download", async () => {
  let finish!: () => void;
  let presses = 0;
  const onDownload = () => {
    presses += 1;
    return new Promise<void>((resolve) => { finish = resolve; });
  };
  render(
    <TestIntlProvider>
      <ArtifactFrameFallback state={{ status: "error", code: "NOT_FRAMED" } as never} retry={() => {}} onDownload={onDownload} />
    </TestIntlProvider>,
  );
  const button = screen.getByTestId("artifact-frame-download");
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  assert.equal(presses, 1, "the second press in the same tick downloads nothing more");
  await act(async () => finish());
});

test("another version opened while a can't-preview Download runs shows its own Download, not that one's wait", () => {
  setArtifactSourceForTests({
    readBytes: () => new Promise<Blob>(() => {}),
  } as unknown as ArtifactSource);
  try {
    const dataAt = (version: number) => ({
      card: { id: asArtifactId("pt_no-preview"), version, title: "Clip", kind: "other", pinned: false, home: { kind: "channel" } },
      files: [{ path: "clip.bin", kind: "other", sizeBytes: 1, entry: true }],
    } as unknown as ArtifactViewerData);
    const tree = (version: number) => (
      <TestIntlProvider>
        <LocalizedToastProvider>
          <ArtifactContent data={dataAt(version)} />
        </LocalizedToastProvider>
      </TestIntlProvider>
    );
    const { rerender } = render(tree(1));
    fireEvent.click(screen.getByTestId("artifact-viewer-download"));
    assert.equal(screen.getByTestId("artifact-viewer-download").textContent, "Downloading…");
    rerender(tree(2));
    assert.equal(screen.getByTestId("artifact-viewer-download").textContent, "Download");
  } finally {
    setArtifactSourceForTests(null);
  }
});

// A frame whose page never spoke (Porthole's `framing`, shown as `needs-tab`; #customer-support:#354): a network or a
// proxy answered in its place, so the screen says it couldn't load and offers Retry, never a new tab (Raft Desktop
// would open that in the app again).
test("a frame blocked before its page spoke says it couldn't load and offers only Retry", () => {
  let retried = 0;
  render(
    <TestIntlProvider>
      <ArtifactFrameFallback state={{ status: "fallback", kind: "needs-tab" }} retry={() => { retried += 1; }} />
    </TestIntlProvider>,
  );
  const screenState = screen.getByTestId("artifact-frame-needs-tab");
  assert.match(screenState.textContent ?? "", /This Artifact couldn't load/);
  assert.match(screenState.textContent ?? "", /Your network or a proxy may be blocking it\. Check your connection and try again\./);
  assert.equal(screenState.querySelectorAll("button").length, 1, "Retry is its one way out");
  assert.ok(screen.queryByTestId("artifact-frame-open-tab") === null, "no open-in-new-tab button");
  fireEvent.click(screen.getByTestId("artifact-frame-retry"));
  assert.equal(retried, 1);
});
