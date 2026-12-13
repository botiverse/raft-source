import assert from "node:assert/strict";
import type { DesktopDownloadId, DesktopDownloadKey, DesktopDownloadState, DesktopDownloadsBridge } from "@botiverse/raft-shared";

import { AxiosError, CanceledError } from "axios";

import api from "../src/api/client";
import { desktopDownloadToast, showInFolderMessageId } from "../src/components/DesktopDownloadToasts";
import { downloadAttachmentById } from "../src/components/message/downloadAttachment";
import { setToastManager } from "../src/components/toastBridge";
import { loadLocaleMessages } from "../src/i18n/messages";
import {
  cancelDownload,
  desktopDownloads,
  downloadProgressOf,
  openSavedDownload,
  refreshSavedDownload,
  savedDownloadOf,
  showSavedDownloadInFolder,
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

const flush = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };

test("the card's ring and Cancel (#triage:#786): progress by key once main took it, cancel by its id, cleared when it ends", async () => {
  const { downloads, started } = fakeDownloads(id("d1"));
  const cancelled: DesktopDownloadId[] = [];
  downloads.cancel = (d) => { cancelled.push(d); };
  await withHost({ isDesktop: true, downloads }, async () => {
    const KEY = "attachment:a1" as DesktopDownloadKey;
    assert.equal(cancelDownload(KEY), false, "nothing runs yet");
    const saving = saveUrlInDesktop("https://s/x", "x.pdf", () => {}, KEY);
    await flush();
    assert.deepEqual(started, [{ url: "https://s/x", filename: "x.pdf", key: KEY }], "main gets the key with the address");
    assert.deepEqual(downloadProgressOf(KEY), { fraction: null, cancellable: false }, "taken: the spinner, and no cancel yet");
    assert.equal(cancelDownload(KEY), false, "main has no record to cancel until the download began (its first state)");
    assert.deepEqual(cancelled, []);
    noteDesktopDownloadState(state({ phase: "progressing", receivedBytes: 0, totalBytes: 0 }));
    assert.deepEqual(downloadProgressOf(KEY), { fraction: null, cancellable: true }, "begun, size unknown: no percentage, a press cancels");
    noteDesktopDownloadState(state({ phase: "progressing", receivedBytes: 25, totalBytes: 100 }));
    assert.deepEqual(downloadProgressOf(KEY), { fraction: 0.25, cancellable: true });
    noteDesktopDownloadState(state({ phase: "progressing", receivedBytes: 150, totalBytes: 100 }));
    assert.equal(downloadProgressOf(KEY)?.fraction, 1, "never past whole");
    assert.equal(cancelDownload(KEY), true);
    assert.deepEqual(cancelled, [id("d1")], "only the id crosses");
    noteDesktopDownloadState(state({ phase: "cancelled" }));
    assert.equal(await saving, "cancelled");
    assert.equal(downloadProgressOf(KEY), null, "ended: the button is Download again");
    assert.equal(savedDownloadOf(KEY), null, "a cancelled one is not saved");
  });
});

test("a shell without cancel: the ring shows, a press does nothing new", async () => {
  const { downloads } = fakeDownloads(id("d1"));
  await withHost({ isDesktop: true, downloads }, async () => {
    const KEY = "attachment:a1" as DesktopDownloadKey;
    void saveUrlInDesktop("https://s/x", "x.pdf", () => {}, KEY);
    await flush();
    noteDesktopDownloadState(state({ phase: "progressing", receivedBytes: 1, totalBytes: 4 }));
    assert.deepEqual(downloadProgressOf(KEY), { fraction: 0.25, cancellable: false });
    assert.equal(cancelDownload(KEY), false);
  });
});

test("saved (#triage:#786): a finished download of the key offers Open / Show in folder; main is asked again when Open fails", async () => {
  const { downloads } = fakeDownloads(id("d1"));
  const calls: string[] = [];
  let found: { id: DesktopDownloadId; filename: string; openable: boolean } | null = null;
  downloads.findSaved = async (key) => { calls.push(`find ${key}`); return found; };
  downloads.open = async (d) => { calls.push(`open ${d}`); return false; };
  downloads.showInFolder = (d) => { calls.push(`show ${d}`); };
  await withHost({ isDesktop: true, downloads }, async () => {
    const KEY = "attachment:a1" as DesktopDownloadKey;
    const saving = saveUrlInDesktop("https://s/x", "x.pdf", () => {}, KEY);
    await flush();
    noteDesktopDownloadState(state({ phase: "completed", filename: "x (1).pdf", openable: true }));
    await saving;
    assert.deepEqual(savedDownloadOf(KEY), { id: id("d1"), filename: "x (1).pdf", openable: true }, "known at once, without asking main");
    showSavedDownloadInFolder(KEY);
    await flush();
    assert.deepEqual(calls.slice(0, 2), ["show d1", "find attachment:a1"]);
    assert.equal(savedDownloadOf(KEY), null, "main says it is gone (moved or deleted): Download again");
    found = { id: id("d1"), filename: "x (1).pdf", openable: true };
    refreshSavedDownload(KEY);
    await flush();
    assert.deepEqual(savedDownloadOf(KEY), found);
    found = null;
    await openSavedDownload(KEY);
    await flush();
    assert.deepEqual(calls.slice(-2), ["open d1", "find attachment:a1"], "Open failed: asked again");
    assert.equal(savedDownloadOf(KEY), null);
  });
});

test("a shell without findSaved never asks, and a broken answer is no saved file", async () => {
  const { downloads } = fakeDownloads(id("d1"));
  const KEY = "attachment:a1" as DesktopDownloadKey;
  await withHost({ isDesktop: true, downloads }, async () => {
    refreshSavedDownload(KEY);
    await flush();
    assert.equal(savedDownloadOf(KEY), null);
  });
  const broken = fakeDownloads(id("d1")).downloads;
  broken.findSaved = async () => ({ nope: true }) as never;
  await withHost({ isDesktop: true, downloads: broken }, async () => {
    refreshSavedDownload(KEY);
    await flush();
    assert.equal(savedDownloadOf(KEY), null);
  });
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

// An attachment download that fails (#triage:#786): its address request (or the save) throwing says
// "Couldn't download {file}" with Try again, on the web and on desktop; a desktop save main reports failed is
// DesktopDownloadToasts' to tell (the save resolves), and a cancelled request tells nobody.

type RecordedToast = { title: string; type?: string; actionProps?: { children: string; onClick: () => void }; data?: { fileTitle?: { messageId: string; file: string } } };

async function withAttachmentApi(get: (url: string) => Promise<unknown>, body: (toasts: RecordedToast[], closed: string[], urls: string[]) => Promise<void>): Promise<void> {
  await loadLocaleMessages("en");
  const toasts: RecordedToast[] = [];
  const closed: string[] = [];
  const urls: string[] = [];
  const originalGet = api.get;
  api.get = (async (url: string) => { urls.push(url); return get(url); }) as typeof api.get;
  setToastManager({ add: (toast) => { toasts.push(toast as RecordedToast); return `toast-${toasts.length}`; }, close: (toastId) => { closed.push(toastId); } });
  try {
    await body(toasts, closed, urls);
  } finally {
    api.get = originalGet;
    setToastManager(null);
    resetDesktopDownloadsForTest();
  }
}

test("an attachment whose download address fails: an error toast with Try again, which closes it and asks again", async () => {
  await withAttachmentApi(async () => { throw new AxiosError("Request failed with status code 500", "ERR_BAD_RESPONSE"); }, async (toasts, closed, urls) => {
    await downloadAttachmentById({ id: "att1", filename: "report.pdf" });
    assert.deepEqual(urls, ["/attachments/att1/url?disposition=attachment"]);
    assert.equal(toasts.length, 1);
    const [toast] = toasts;
    assert.equal(toast!.type, "error");
    assert.equal(toast!.title, "Couldn't download report.pdf");
    assert.deepEqual(toast!.data?.fileTitle, { messageId: "message.attachment.downloadFailed", file: "report.pdf" });
    assert.equal(toast!.actionProps?.children, "Try again");
    assert.equal(isDownloadInFlight("attachment:att1"), false, "the button stops its loading state");

    toast!.actionProps!.onClick();
    assert.deepEqual(closed, ["toast-1"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(urls.length, 2, "Try again asks for the address again");
    assert.equal(toasts.length, 2, "and says so again when it fails again");
  });
});

test("an attachment download cancelled, or failed in the desktop's own save, adds no toast here", async () => {
  await withAttachmentApi(async () => { throw new CanceledError(); }, async (toasts) => {
    await downloadAttachmentById({ id: "att2", filename: "a.pdf" });
    assert.equal(toasts.length, 0, "cancelled: nothing");
  });
  const { downloads } = fakeDownloads(id("d-failed"));
  await withHost({ isDesktop: true, downloads }, async () => {
    await withAttachmentApi(async () => ({ data: { url: "https://s/a" } }), async (toasts) => {
      noteDesktopDownloadState(state({ id: id("d-failed"), phase: "failed" }));
      await downloadAttachmentById({ id: "att3", filename: "a.pdf" });
      assert.equal(toasts.length, 0, "DesktopDownloadToasts tells the desktop's failure, not a second toast");
    });
  });
});
