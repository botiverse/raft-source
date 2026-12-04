import assert from "node:assert/strict";
import type { DesktopDownloadId, DesktopDownloadState, DesktopDownloadsBridge } from "@botiverse/raft-shared";

import { desktopDownloadToast, showInFolderMessageId } from "../src/components/DesktopDownloadToasts";
import {
  desktopDownloads,
  isDownloadInFlight,
  noteDesktopDownloadState,
  resetDesktopDownloadsForTest,
  runDownload,
  saveUrl,
  saveUrlInDesktop,
} from "../src/utils/desktopDownloads";

// In-app downloads (#proj-desktop:#55): in Raft Desktop the app saves a Raft file itself (raftDesktop.downloads);
// anywhere else, and on a desktop that predates the bridge, the browser's `<a download>` stays.

const id = (value: string) => value as DesktopDownloadId;
const state = (over: Partial<DesktopDownloadState>): DesktopDownloadState => ({
  id: id("d1"), filename: "clip.mp4", phase: "completed", receivedBytes: 10, totalBytes: 10, openable: true, ...over,
});

function fakeDownloads(startAnswer: DesktopDownloadId | null = id("d1")) {
  const started: unknown[] = [];
  const downloads: DesktopDownloadsBridge = {
    start: async (request) => { started.push(request); return startAnswer; },
    onState: () => () => {},
    showInFolder: () => {},
    open: async () => true,
  };
  return { downloads, started };
}

/** Runs `body` with `window.raftDesktop` (or none) and a document whose anchor clicks are recorded. */
async function withHost<T>(raftDesktop: unknown, body: (clicks: { href: string; download: string }[]) => Promise<T>): Promise<T> {
  const clicks: { href: string; download: string }[] = [];
  const g = globalThis as { window?: unknown; document?: unknown };
  const saved = { window: g.window, document: g.document };
  g.window = raftDesktop === undefined ? {} : { raftDesktop };
  g.document = {
    createElement: () => {
      const link = { href: "", download: "", rel: "", style: {}, click: () => clicks.push({ href: link.href, download: link.download }), remove: () => {} };
      return link;
    },
    body: { appendChild: () => {} },
  };
  try {
    return await body(clicks);
  } finally {
    g.window = saved.window;
    g.document = saved.document;
    resetDesktopDownloadsForTest();
  }
}

test("no desktop, or a desktop that predates downloads: the browser's <a download>, as before", async () => {
  for (const host of [undefined, { isDesktop: true }, { isDesktop: true, downloads: { start: "nope" } }]) {
    await withHost(host, async (clicks) => {
      assert.equal(desktopDownloads(), null);
      assert.equal(await saveUrlInDesktop("https://s/x", "x.pdf", () => {}), null);
      await saveUrl("https://s/x", "x.pdf", () => {});
      assert.deepEqual(clicks, [{ href: "https://s/x", download: "x.pdf" }]);
    });
  }
});

test("desktop: main gets only the address and the name, and the save resolves when main says it ended", async () => {
  const { downloads, started } = fakeDownloads();
  await withHost({ isDesktop: true, downloads }, async (clicks) => {
    const retry = () => {};
    const saving = saveUrl("https://bucket.example/k?sig=1", "clip.mp4", retry);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(started, [{ url: "https://bucket.example/k?sig=1", filename: "clip.mp4" }]);
    assert.equal(noteDesktopDownloadState(state({ phase: "progressing" })), retry, "running: the retry is known");
    assert.equal(noteDesktopDownloadState(state({ phase: "completed" })), retry);
    await saving;
    assert.deepEqual(clicks, [], "no browser download");
  });
});

test("a download that ended before start() answered still settles its save", async () => {
  const { downloads } = fakeDownloads(id("early"));
  await withHost({ isDesktop: true, downloads }, async () => {
    assert.equal(noteDesktopDownloadState(state({ id: id("early"), phase: "failed" })), null);
    assert.equal(await saveUrlInDesktop("https://s/x", "x", () => {}), "failed");
  });
});

test("an address main refuses (or a start that throws) falls back to <a download>", async () => {
  const refused = fakeDownloads(null).downloads;
  const throwing = { ...refused, start: async () => { throw new Error("no handler"); } };
  for (const downloads of [refused, throwing]) {
    await withHost({ isDesktop: true, downloads }, async (clicks) => {
      await saveUrl("https://s/x", "x.pdf", () => {});
      assert.deepEqual(clicks, [{ href: "https://s/x", download: "x.pdf" }]);
    });
  }
});

test("runDownload: in flight until it settles; a second press meanwhile does nothing", async () => {
  let finish!: () => void;
  let runs = 0;
  const first = runDownload("attachment:a", () => { runs += 1; return new Promise<void>((resolve) => { finish = resolve; }); });
  assert.equal(isDownloadInFlight("attachment:a"), true);
  await runDownload("attachment:a", async () => { runs += 1; });
  assert.equal(runs, 1);
  finish();
  await first;
  assert.equal(isDownloadInFlight("attachment:a"), false);
  await assert.rejects(runDownload("attachment:a", async () => { throw new Error("api"); }));
  assert.equal(isDownloadInFlight("attachment:a"), false, "cleared after a failure too");
});

const formatMessage = ((descriptor: { id: string }, values?: Record<string, unknown>) =>
  `${descriptor.id}${values?.file ? `:${String(values.file)}` : ""}`) as never;
const formatNumber = ((value: number) => String(value)) as never;

test("the done toast: Downloaded {file}, Show in Finder by platform; the name opens it unless it's a program", () => {
  assert.equal(showInFolderMessageId("darwin"), "desktop.download.showInFinder");
  assert.equal(showInFolderMessageId("win32"), "desktop.download.showInExplorer");
  assert.equal(showInFolderMessageId("linux"), "desktop.download.showInFolder");
  const calls: string[] = [];
  const downloads = { open: async (d: DesktopDownloadId) => { calls.push(`open ${d}`); return true; }, showInFolder: (d: DesktopDownloadId) => calls.push(`show ${d}`) };
  const close = () => calls.push("close");
  const toast = desktopDownloadToast(state({ filename: "clip (1).mp4" }), { platform: "darwin", formatMessage, formatNumber, downloads, retry: null, close })!;
  assert.equal(toast.type, "success");
  assert.equal(toast.title, "desktop.download.done:clip (1).mp4");
  assert.equal(toast.actionProps?.children, "desktop.download.showInFinder");
  assert.equal(toast.data?.fileTitle?.file, "clip (1).mp4");
  toast.data!.fileTitle!.open!();
  toast.actionProps!.onClick();
  assert.deepEqual(calls, ["close", "open d1", "close", "show d1"]);
  const program = desktopDownloadToast(state({ filename: "setup.exe", openable: false }), { platform: "win32", formatMessage, formatNumber, downloads, retry: null, close })!;
  assert.equal(program.data?.fileTitle?.open, undefined, "a program's name is not a link");
  assert.equal(program.actionProps?.children, "desktop.download.showInExplorer");
});

test("the failed toast: Couldn't download {file}, Try again when the web can; nothing while running or when cancelled", () => {
  const downloads = { open: async () => true, showInFolder: () => {} };
  let retried = 0;
  const failed = desktopDownloadToast(state({ phase: "failed" }), { platform: "linux", formatMessage, formatNumber, downloads, retry: () => { retried += 1; }, close: () => {} })!;
  assert.equal(failed.type, "error");
  assert.equal(failed.title, "desktop.download.failed:clip.mp4");
  assert.equal(failed.actionProps?.children, "desktop.download.retry");
  failed.actionProps!.onClick();
  assert.equal(retried, 1);
  const blob = desktopDownloadToast(state({ phase: "failed" }), { platform: "linux", formatMessage, formatNumber, downloads, retry: null, close: () => {} })!;
  assert.equal(blob.actionProps, undefined, "an Artifact's blob has no retry here");
  for (const phase of ["progressing", "cancelled"] as const) {
    assert.equal(desktopDownloadToast(state({ phase }), { platform: "linux", formatMessage, formatNumber, downloads, retry: null, close: () => {} }), null, phase);
  }
});
