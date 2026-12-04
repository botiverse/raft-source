// A framed page's link to an image of its own set opens Raft's image viewer; any other file of it,
// the Files panel, as before (#proj-workspace:#359, artifactImageLink).
import assert from "node:assert/strict";
import { asArtifactId } from "@botiverse/raft-shared";

import { latestOnly, openArtifactImage, opensInImageViewer, routeBlockedFile } from "../src/apps/artifacts/artifactImageLink";
import { useImageLightboxStore } from "../src/store/imageLightboxStore";

const id = asArtifactId("pt_3c10b4ed-d947-49df-9031-91ae837f010a");
const always = { wanted: () => true, noDownload: false };
const pngReader = { readText: () => Promise.reject(new Error("no")), readBytes: () => Promise.resolve(new Blob(["png"], { type: "image/png" })) };

function recorders() {
  const images: string[] = [];
  const files: string[] = [];
  return { images, files, openImage: (path: string) => images.push(path), openFile: (path: string) => files.push(path) };
}

afterEach(() => {
  useImageLightboxStore.getState().close();
  vi.restoreAllMocks();
});

test("the image types Raft draws itself open in the image viewer, by the path's extension; nothing else does", () => {
  for (const path of ["img/chart.png", "a.PNG", "b.jpg", "c.jpeg", "d.gif", "e.webp", "logo.svg"]) assert.equal(opensInImageViewer(path), true, path);
  for (const path of ["report.pdf", "data.csv", "notes.md", "page.html", "photo.avif", "x.bmp", "favicon.ico", "clip.mp4", "png", "README"]) assert.equal(opensInImageViewer(path), false, path);
});

test("an image goes to the image viewer, any other file to the Files panel", () => {
  const r = recorders();
  assert.equal(routeBlockedFile("img/foo.png", r.openImage, r.openFile), true);
  assert.equal(routeBlockedFile("report.pdf", r.openImage, r.openFile), true);
  assert.equal(routeBlockedFile("data.csv", r.openImage, r.openFile), true);
  assert.deepEqual(r.images, ["img/foo.png"]);
  assert.deepEqual(r.files, ["report.pdf", "data.csv"]);
});

test("no image viewer (an object window): an image goes to the Files panel; neither (the public page): a non-image goes nowhere", () => {
  const r = recorders();
  assert.equal(routeBlockedFile("img/foo.png", undefined, r.openFile), true);
  assert.deepEqual(r.files, ["img/foo.png"]);
  assert.equal(routeBlockedFile("report.pdf", r.openImage, undefined), false);
  assert.equal(routeBlockedFile("report.pdf", undefined, undefined), false);
  assert.equal(routeBlockedFile("pic.png", r.openImage, undefined), true);
  assert.deepEqual(r.images, ["pic.png"]);
});

test("the image is read through the reader and shown by a blob: URL, revoked once the viewer closes", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const asked: unknown[] = [];
  const reader = {
    readText: () => Promise.reject(new Error("not asked")),
    readBytes: (file: unknown) => {
      asked.push(file);
      return Promise.resolve(new Blob(["png"], { type: "image/png" }));
    },
  };
  assert.equal(await openArtifactImage(reader, { id, version: 3, path: "img/chart.png" }, always), "opened");
  assert.deepEqual(asked, [{ id, version: 3, path: "img/chart.png" }]);
  const { isOpen, images } = useImageLightboxStore.getState();
  assert.equal(isOpen, true);
  assert.equal(images.length, 1);
  assert.equal(images[0]!.filename, "chart.png");
  assert.equal(images[0]!.noDownload, undefined, "a reader who may download it gets Download");
  const url = images[0]!.directUrl!;
  assert.match(url, /^blob:/u);
  assert.equal(revoke.mock.calls.length, 0);
  useImageLightboxStore.getState().close();
  assert.deepEqual(revoke.mock.calls, [[url]]);
});

test("bytes of another type than the path's, or a failed read: nothing opens (the caller falls back to the Files panel)", async () => {
  const wrongType = { readText: () => Promise.reject(new Error("no")), readBytes: () => Promise.resolve(new Blob(["<html>"], { type: "text/html" })) };
  const failing = { readText: () => Promise.reject(new Error("no")), readBytes: () => Promise.reject(new Error("offline")) };
  assert.equal(await openArtifactImage(wrongType, { id, version: 1, path: "a.png" }, always), "unread");
  assert.equal(await openArtifactImage(failing, { id, version: 1, path: "a.png" }, always), "unread");
  assert.equal(await openArtifactImage(wrongType, { id, version: 1, path: "a.pdf" }, always), "unread");
  assert.equal(useImageLightboxStore.getState().isOpen, false);
});

test("no longer wanted once read (a later link, the frame gone, focus elsewhere): nothing opens, no blob: URL is made", async () => {
  const create = vi.spyOn(URL, "createObjectURL");
  assert.equal(await openArtifactImage(pngReader, { id, version: 1, path: "a.png" }, { wanted: () => false, noDownload: false }), "stale");
  assert.equal(useImageLightboxStore.getState().isOpen, false);
  assert.equal(create.mock.calls.length, 0);
});

test("a reader who may not download the Artifact (another server's, the public page) gets no Download in the viewer", async () => {
  assert.equal(await openArtifactImage(pngReader, { id, version: 1, path: "a.png" }, { wanted: () => true, noDownload: true }), "opened");
  assert.equal(useImageLightboxStore.getState().images[0]!.noDownload, true);
});

test("the store's openImage: noDownload only when asked; the two-argument call as before", () => {
  useImageLightboxStore.getState().openImage("/avatars/a.webp", "A");
  assert.equal("noDownload" in useImageLightboxStore.getState().images[0]!, false);
  useImageLightboxStore.getState().openImage("blob:x", "b.png", { noDownload: true });
  assert.equal(useImageLightboxStore.getState().images[0]!.noDownload, true);
  useImageLightboxStore.getState().openImage("blob:y", "c.png", { noDownload: false });
  assert.equal("noDownload" in useImageLightboxStore.getState().images[0]!, false);
});

test("only the latest open lands; cancelling (the frame unmounted) ends every one in flight", () => {
  const opens = latestOnly();
  const first = opens.begin();
  assert.equal(first(), true);
  const second = opens.begin();
  assert.equal(first(), false, "a later link took over");
  assert.equal(second(), true);
  opens.cancel();
  assert.equal(second(), false, "unmounted");
  assert.equal(opens.begin()(), true, "a new open after that is its own");
});
