import assert from "node:assert/strict";
import "./helpers/domSetup";
import { vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { toast } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import type { DesktopDownloadEntriesChange, DesktopDownloadEntry, DesktopDownloadId, DesktopDownloadKey, DesktopDownloadSettings, DesktopDownloadState, DesktopDownloadsBridge, DesktopSavedDownload } from "@botiverse/raft-shared";
import { createDesktopDownloadToaster, desktopDownloadToast, DOWNLOAD_CANCELLED_TOAST_MS } from "../src/components/DesktopDownloadToasts";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { showToast } from "../src/components/toastBridge";
import { TestIntlProvider } from "./helpers/intl";
import { AttachmentChip } from "../src/components/message/AttachmentChip";
import { noteDesktopDownloadState, resetDesktopDownloadsForTest, saveUrlInDesktop } from "../src/utils/desktopDownloads";
import { DownloadsPanelGate } from "../src/features/downloads/DownloadsPanelGate";
import { applyEntriesChange, closeDownloadsPanel, openDownloadsPanel, resetDownloadsPanelForTest } from "../src/features/downloads/downloadsPanelStore";
import { executeHostCommand } from "../src/host/hostCommands";
import { DownloadsSettings } from "../src/features/downloads/DownloadsSettings";

// The Downloads panel's Try again (#triage:#786) downloads the attachment again through the web: recorded here.
const downloadsPanelMocks = vi.hoisted(() => ({ retried: [] as unknown[] }));
vi.mock("../src/components/message/downloadAttachment", async (original) => ({
  ...(await original<object>()),
  downloadAttachmentById: async (attachment: unknown) => { downloadsPanelMocks.retried.push(attachment); },
}));

// The toasts Raft Desktop shows when an in-app download ends (#proj-desktop:#55, Kirby's design), as rendered: the
// file's name is a link that opens it only for a type the app opens; a program, a script or a web page (html, svg)
// gets plain text and Show in Finder alone. A failed one says the name it was asked under.

afterEach(() => {
  act(() => toast.dismiss());
  cleanup();
});

const state = (over: Partial<DesktopDownloadState>): DesktopDownloadState => ({
  id: "d1" as DesktopDownloadId, filename: "clip.mp4", phase: "completed", receivedBytes: 1, totalBytes: 1, openable: true, ...over,
});

let formatMessage: IntlShape["formatMessage"] | null = null;
let formatNumber: IntlShape["formatNumber"] | null = null;
function CaptureIntl() {
  ({ formatMessage, formatNumber } = useIntl());
  return null;
}

/** Renders the app's toast viewport and shows the toast main's `s` gets, as DesktopDownloadToasts does. */
function showFor(s: DesktopDownloadState) {
  render(
    <TestIntlProvider>
      <LocalizedToastProvider>
        <CaptureIntl />
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
  const shown = desktopDownloadToast(s, {
    platform: "darwin",
    formatMessage: formatMessage!,
    formatNumber: formatNumber!,
    downloads: { open: async () => true, showInFolder: () => {} },
    retry: () => {},
    close: () => {},
  });
  assert.ok(shown);
  act(() => {
    showToast(shown);
  });
}

test("done, a type the app opens: the file's name is a link", () => {
  showFor(state({ filename: "design-notes (2).zip" }));
  assert.equal(screen.getByTestId("localized-toast-file-link").textContent, "design-notes (2).zip");
  assert.ok(screen.getByRole("button", { name: "Show in Finder" }));
});

for (const filename of ["page.html", "logo.svg", "setup.exe", "run.sh"]) {
  test(`done, ${filename} (not opened from the toast): the name is plain text, Show in Finder only`, () => {
    showFor(state({ filename, openable: false }));
    assert.ok(screen.queryByTestId("localized-toast-file-link") === null, "no link");
    const title = screen.getByText(`Downloaded ${filename}`);
    assert.ok(title.querySelector("a, button, [role='link'], .underline") === null, "not clickable, not underlined");
    assert.ok(screen.getByRole("button", { name: "Show in Finder" }));
  });
}

test("failed: Couldn't download the name it was asked under, with Try again", () => {
  showFor(state({ filename: "design-notes.zip", phase: "failed" }));
  assert.ok(screen.getByText("Couldn't download design-notes.zip"));
  assert.ok(screen.queryByText(/design-notes \(\d\)\.zip/) === null, "not the numbered name");
  assert.ok(screen.getByRole("button", { name: "Try again" }));
});

// --- a built-in browser download's toast (#proj-desktop:#58, Kirby's and Tenny's review): one toast per download,
// shown while it runs (Cancel, size, bar), changed in place to its result; a refusal for coming too soon says why ---

let intl: IntlShape | null = null;
function CaptureFullIntl() {
  intl = useIntl();
  return null;
}

/** The app's toast viewport and DesktopDownloadToasts' toaster, with a fake bridge recording Cancel / Download in browser. */
function browserToaster() {
  render(
    <TestIntlProvider>
      <LocalizedToastProvider>
        <CaptureFullIntl />
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
  const calls: string[] = [];
  const toaster = createDesktopDownloadToaster({
    platform: "darwin",
    formatMessage: intl!.formatMessage,
    formatNumber: intl!.formatNumber,
    downloads: {
      open: async () => true,
      showInFolder: (id) => { calls.push(`show:${id}`); },
      cancel: (id) => { calls.push(`cancel:${id}`); },
      openInBrowser: (id) => { calls.push(`browser:${id}`); },
    },
  });
  return { calls, tell: (s: DesktopDownloadState) => act(() => { toaster(s); }) };
}

const MB = 1024 * 1024;
const running = (over: Partial<DesktopDownloadState>): DesktopDownloadState =>
  state({ id: "b1" as DesktopDownloadId, filename: "big.iso", phase: "progressing", receivedBytes: 0, totalBytes: 10 * MB, openable: false, source: "browser", ...over });
const rows = () => screen.queryAllByTestId("localized-toast-row").filter((row) => !row.className.includes("absolute"));

test("running, size known: Downloading {file}, `3.2 MB / 10 MB` and a determinate bar, with Cancel; it never times out", () => {
  vi.useFakeTimers();
  try {
    const { calls, tell } = browserToaster();
    tell(running({ receivedBytes: 3.2 * MB }));
    assert.ok(screen.getByText("Downloading big.iso"));
    assert.ok(screen.getByText("3.2 MB / 10 MB"));
    const bar = screen.getByTestId("localized-toast-progress");
    assert.equal(bar.getAttribute("aria-valuenow"), "32");
    tell(running({ receivedBytes: 6 * MB }));
    assert.ok(screen.getByText("6 MB / 10 MB"), "the same toast moves on");
    assert.equal(screen.getByTestId("localized-toast-progress").getAttribute("aria-valuenow"), "60");
    assert.equal(rows().length, 1, "one toast for the download");
    act(() => { vi.advanceTimersByTime(10 * 60_000); });
    assert.ok(screen.getByText("Downloading big.iso"), "still there: it doesn't close by itself while it runs");
    act(() => { screen.getByRole("button", { name: "Cancel" }).click(); });
    assert.deepEqual(calls, ["cancel:b1"], "Cancel asks main to stop it, by its id");
    assert.ok(screen.getByText("Downloading big.iso"), "until main says it is cancelled");
  } finally {
    vi.useRealTimers();
  }
});

test("running, size unknown: an indeterminate bar alone, no size and no percentage", () => {
  const { tell } = browserToaster();
  tell(running({ receivedBytes: 5 * MB, totalBytes: 0 }));
  assert.ok(screen.getByText("Downloading big.iso"));
  const bar = screen.getByTestId("localized-toast-progress");
  assert.equal(bar.getAttribute("aria-valuenow"), null, "indeterminate");
  assert.ok(bar.querySelector("[data-indeterminate]"));
  assert.ok(screen.queryByText(/MB|%/) === null, "no numbers");
});

test("Cancelled: the same toast says Cancelled with its name (plain text), then is gone after 2 s", () => {
  vi.useFakeTimers();
  try {
    const { tell } = browserToaster();
    tell(running({ receivedBytes: MB }));
    tell(running({ phase: "cancelled", receivedBytes: MB }));
    assert.ok(screen.getByText("Cancelled download of big.iso"));
    assert.ok(screen.getByText("Cancelled download of big.iso").closest("a, button, u") === null, "the name is not a link: the file is gone");
    assert.ok(screen.queryByText("Downloading big.iso") === null);
    assert.equal(rows().length, 1, "in place, not a second toast");
    assert.ok(screen.queryByRole("button", { name: "Cancel" }) === null);
    act(() => { vi.advanceTimersByTime(DOWNLOAD_CANCELLED_TOAST_MS - 100); });
    assert.ok(screen.getByText("Cancelled download of big.iso"));
    act(() => { vi.advanceTimersByTime(200); });
    assert.equal(rows().length, 0, "gone after 2 s");
  } finally {
    vi.useRealTimers();
  }
});

test("done or failed: the running toast becomes the result in place (Show in Finder; Couldn't download, no Try again)", () => {
  const { calls, tell } = browserToaster();
  tell(running({ receivedBytes: MB }));
  tell(running({ phase: "completed", filename: "big (1).iso", receivedBytes: 10 * MB }));
  assert.ok(screen.getByText("Downloaded big (1).iso"));
  assert.ok(screen.queryByTestId("localized-toast-progress") === null, "no bar once done");
  assert.equal(rows().length, 1, "in place");
  act(() => { screen.getByRole("button", { name: "Show in Finder" }).click(); });
  assert.deepEqual(calls, ["show:b1"]);
  tell(running({ id: "b2" as DesktopDownloadId, filename: "x.zip" }));
  tell(running({ id: "b2" as DesktopDownloadId, filename: "x.zip", phase: "failed" }));
  assert.ok(screen.getByText("Couldn't download x.zip"));
  assert.ok(screen.queryByRole("button", { name: "Try again" }) === null, "no Raft button started it: nothing to retry");
  assert.equal(rows().length, 1);
});

test("two at once: one toast each, the newer replaces; the older, still running, comes back with its Cancel once the newer is gone", () => {
  const { calls, tell } = browserToaster();
  const a = (over: Partial<DesktopDownloadState>) => running({ id: "a" as DesktopDownloadId, filename: "a.iso", ...over });
  const b = (over: Partial<DesktopDownloadState>) => running({ id: "b" as DesktopDownloadId, filename: "b.zip", ...over });
  tell(a({ receivedBytes: MB }));
  tell(b({ receivedBytes: 0 }));
  assert.ok(screen.getByText("Downloading b.zip"));
  assert.ok(screen.queryByText("Downloading a.iso") === null, "one shows at a time (the provider's rule)");
  tell(a({ receivedBytes: 2 * MB }));
  assert.ok(screen.queryByText("Downloading a.iso") === null, "not over the newer one while it shows");
  tell(b({ phase: "completed" }));
  assert.ok(screen.getByText("Downloaded b.zip"), "b's own toast, in place");
  act(() => { screen.getByRole("button", { name: "Show in Finder" }).click(); });
  tell(a({ receivedBytes: 3 * MB }));
  assert.ok(screen.getByText("Downloading a.iso"), "back once nothing else shows");
  act(() => { screen.getByRole("button", { name: "Cancel" }).click(); });
  assert.deepEqual(calls, ["show:b", "cancel:a"]);
});

test("replaced after it moved on in place (two progress states): it still comes back with its Cancel", () => {
  // Tenny's review: the first show put onReplaced in the toast's data, and each progress state's updateToast replaced
  // that data, so a toast replaced after its first tick read the replacement as the person closing it.
  const { calls, tell } = browserToaster();
  const a = (over: Partial<DesktopDownloadState>) => running({ id: "a" as DesktopDownloadId, filename: "a.iso", ...over });
  const b = (over: Partial<DesktopDownloadState>) => running({ id: "b" as DesktopDownloadId, filename: "b.zip", ...over });
  tell(a({ receivedBytes: MB }));
  tell(a({ receivedBytes: 2 * MB }));
  tell(a({ receivedBytes: 3 * MB }));
  assert.ok(screen.getByText("3 MB / 10 MB"), "a's toast moved on in place");
  tell(b({ receivedBytes: 0 }));
  assert.ok(screen.queryByText("Downloading a.iso") === null, "b replaced it");
  tell(b({ phase: "completed" }));
  act(() => { screen.getByRole("button", { name: "Show in Finder" }).click(); });
  tell(a({ receivedBytes: 4 * MB }));
  assert.ok(screen.getByText("Downloading a.iso"), "back once nothing else shows");
  assert.ok(screen.getByText("4 MB / 10 MB"));
  act(() => { screen.getByRole("button", { name: "Cancel" }).click(); });
  assert.deepEqual(calls, ["show:b", "cancel:a"]);
});

test("another download's result never covers a running one's toast: it waits until that toast is gone", () => {
  vi.useFakeTimers();
  try {
    const { calls, tell } = browserToaster();
    const a = (over: Partial<DesktopDownloadState>) => running({ id: "a" as DesktopDownloadId, filename: "a.iso", ...over });
    const b = (over: Partial<DesktopDownloadState>) => running({ id: "b" as DesktopDownloadId, filename: "b.zip", ...over });
    tell(b({ receivedBytes: 0 }));
    tell(a({ receivedBytes: MB }));
    assert.ok(screen.getByText("Downloading a.iso"), "the newer running one replaces b's");
    tell(b({ phase: "completed" }));
    tell(state({ id: "own" as DesktopDownloadId, filename: "notes.pdf", openable: false }));
    assert.ok(screen.getByText("Downloading a.iso"), "b's result and the app's own don't cover it");
    assert.ok(screen.queryByText(/^Downloaded/) === null);
    tell(a({ receivedBytes: 2 * MB }));
    assert.ok(screen.getByText("2 MB / 10 MB"));
    tell(a({ phase: "completed" }));
    assert.ok(screen.getByText("Downloaded a.iso"), "a's own result still replaces its toast in place");
    assert.equal(rows().length, 1);
    act(() => { screen.getByRole("button", { name: "Show in Finder" }).click(); });
    assert.ok(screen.getByText("Downloaded b.zip"), "then the held results, oldest first");
    act(() => { vi.advanceTimersByTime(10_000); });
    assert.ok(screen.getByText("Downloaded notes.pdf"), "each once the one before is gone");
    act(() => { vi.advanceTimersByTime(10_000); });
    assert.equal(rows().length, 0);
    assert.deepEqual(calls, ["show:a"]);
  } finally {
    vi.useRealTimers();
  }
});

test("a held result waits out a newer toast too, and shows once the running one is cancelled", () => {
  vi.useFakeTimers();
  try {
    const { tell } = browserToaster();
    const a = (over: Partial<DesktopDownloadState>) => running({ id: "a" as DesktopDownloadId, filename: "a.iso", ...over });
    tell(a({ receivedBytes: MB }));
    tell(running({ id: "c" as DesktopDownloadId, filename: "c.zip", phase: "failed" }));
    assert.ok(screen.getByText("Downloading a.iso"));
    act(() => { showToast({ title: "Saved" }); });
    assert.ok(screen.getByText("Saved"), "a newer toast replaces the running one, as ever");
    assert.ok(screen.queryByText("Couldn't download c.zip") === null, "the held result doesn't cover the newer toast");
    act(() => { vi.advanceTimersByTime(6_000); });
    tell(a({ receivedBytes: 2 * MB }));
    assert.ok(screen.getByText("Downloading a.iso"), "back once nothing else shows");
    tell(a({ phase: "cancelled" }));
    assert.ok(screen.getByText("Cancelled download of a.iso"));
    act(() => { vi.advanceTimersByTime(DOWNLOAD_CANCELLED_TOAST_MS + 100); });
    assert.ok(screen.getByText("Couldn't download c.zip"), "after a's Cancelled is gone");
  } finally {
    vi.useRealTimers();
  }
});

test("too soon: “{file}” wasn't saved: too many downloads at once, with Download in browser for an http(s) one only", () => {
  const { calls, tell } = browserToaster();
  const refused = (over: Partial<DesktopDownloadState>) => state({ id: "r1" as DesktopDownloadId, filename: "2.zip", phase: "failed", receivedBytes: 0, totalBytes: 0, openable: false, source: "browser", reason: "rate", ...over });
  tell(refused({ inBrowser: true }));
  assert.ok(screen.getByText("“2.zip” wasn't saved: too many downloads at once."));
  act(() => { screen.getByRole("button", { name: "Download in browser" }).click(); });
  assert.deepEqual(calls, ["browser:r1"], "main opens the address it kept, by the id");
  tell(refused({ id: "r2" as DesktopDownloadId, filename: "export.csv" }));
  assert.ok(screen.getByText("“export.csv” wasn't saved: too many downloads at once."));
  assert.ok(screen.queryByRole("button", { name: "Download in browser" }) === null, "a blob: or data: one: no button");
  assert.ok(screen.queryByText(/download it in your browser/i) === null);
});

test("the app's own download still shows nothing while it runs, and nothing when cancelled", () => {
  const { tell } = browserToaster();
  tell(running({ source: undefined }));
  tell(running({ source: undefined, phase: "cancelled" }));
  assert.equal(rows().length, 0);
});

describe("the attachment card in Raft Desktop (#triage:#786)", () => {
  // The download center's card (#triage:#786), as rendered in Raft Desktop: while main saves the file its Download
  // mark is a ring with the percentage beside it and a press cancels; once saved, and while main finds the file still
  // there, the card opens it and Show in Finder is its own button. On a desktop that predates findSaved, as before.

  const d1 = "d1" as DesktopDownloadId;
  const attachment = { id: "a1", filename: "report.pdf", mimeType: "application/pdf", sizeBytes: 100 } as never;
  const flush = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); }); };

  function host(over: Partial<DesktopDownloadsBridge>) {
    const calls: string[] = [];
    const downloads: DesktopDownloadsBridge = {
      start: async () => d1,
      onState: () => () => {},
      showInFolder: (id) => { calls.push(`show ${id}`); },
      open: async (id) => { calls.push(`open ${id}`); return true; },
      cancel: (id) => { calls.push(`cancel ${id}`); },
      ...over,
    };
    (globalThis as { window: Window & { raftDesktop?: unknown } }).window.raftDesktop = { isDesktop: true, platform: "darwin", downloads };
    return calls;
  }

  afterEach(() => {
    cleanup();
    resetDesktopDownloadsForTest();
    delete (window as { raftDesktop?: unknown }).raftDesktop;
  });

  function renderCard(onClick: () => void) {
    render(
      <TestIntlProvider>
        <AttachmentChip attachment={attachment} isOptimistic={false} affordance="download" onClick={onClick} />
      </TestIntlProvider>,
    );
  }

  const progressing = (received: number, total: number): DesktopDownloadState => ({ id: d1, filename: "report.pdf", phase: "progressing", receivedBytes: received, totalBytes: total, openable: true });

  test("running: a ring with its percentage, and a press cancels it instead of downloading again", async () => {
    const calls = host({ findSaved: async () => null });
    let downloads = 0;
    renderCard(() => { downloads += 1; });
    await flush();
    let saving!: Promise<unknown>;
    await act(async () => { saving = saveUrlInDesktop("https://s/x", "report.pdf", () => {}, "attachment:a1" as DesktopDownloadKey); });
    await flush();
    // Taken, not begun: main has nothing to cancel yet, so a press is not a cancel (a quick second press starts nothing new either).
    assert.ok(screen.queryByRole("button", { name: "Cancel download of report.pdf" }) === null, "no cancel before main's first progress");
    act(() => { noteDesktopDownloadState(progressing(426, 1000)); });
    assert.equal(document.querySelector("[data-message-affordance='attachment-download-percent']")?.textContent, "42%", "floored");
    assert.equal(document.querySelector("[data-download-progress]")?.getAttribute("data-download-progress"), "43");
    act(() => { noteDesktopDownloadState(progressing(996, 1000)); });
    assert.equal(document.querySelector("[data-message-affordance='attachment-download-percent']")?.textContent, "99%", "never 100% while it runs");
    const card = screen.getByRole("button", { name: "Cancel download of report.pdf" });
    fireEvent.click(card);
    assert.deepEqual(calls, ["cancel d1"]);
    assert.equal(downloads, 0, "not a second download");
    act(() => { noteDesktopDownloadState({ ...progressing(996, 1000), phase: "cancelled" }); });
    await act(async () => { await saving; });
    assert.ok(screen.getByRole("button", { name: "report.pdf" }), "back to Download");
    assert.ok(document.querySelector("[data-download-progress]") === null, "no ring");
  });

  test("saved and still there: the card opens it and Show in Finder is its own button; a program only shows in its folder", async () => {
    let found: DesktopSavedDownload | null = { id: d1, filename: "report.pdf", openable: true };
    const calls = host({ findSaved: async () => found });
    let downloads = 0;
    renderCard(() => { downloads += 1; });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Open report.pdf" }));
    fireEvent.click(screen.getByRole("button", { name: "Show report.pdf in Finder" }));
    await flush();
    assert.deepEqual(calls.slice(0, 2), ["open d1", "show d1"]);
    assert.equal(downloads, 0);
    cleanup();
    resetDesktopDownloadsForTest();
    found = { id: d1, filename: "setup.exe", openable: false };
    host({ findSaved: async () => found });
    renderCard(() => { downloads += 1; });
    await flush();
    assert.ok(screen.getByRole("button", { name: "Show report.pdf in Finder" }), "the card shows it in Finder");
    assert.ok(screen.queryByRole("button", { name: "Open report.pdf" }) === null, "no Open");
  });

  test("a desktop that predates findSaved (or nothing saved): Download, as before", async () => {
    host({});
    let downloads = 0;
    renderCard(() => { downloads += 1; });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "report.pdf" }));
    assert.equal(downloads, 1);
  });

  test("checked again: when the window comes back to the front, and by the next card after the last one went", async () => {
    let found: DesktopSavedDownload | null = { id: d1, filename: "report.pdf", openable: true };
    let asked = 0;
    host({ findSaved: async () => { asked += 1; return found; } });
    renderCard(() => {});
    await flush();
    assert.ok(screen.getByRole("button", { name: "Open report.pdf" }));
    found = null; // deleted in Finder meanwhile
    await act(async () => { fireEvent.focus(window); });
    await flush();
    assert.ok(screen.getByRole("button", { name: "report.pdf" }), "back to Download");
    cleanup();
    found = { id: d1, filename: "report.pdf", openable: true };
    const before = asked;
    renderCard(() => {});
    await flush();
    assert.equal(asked, before + 1, "asked again on the next mount");
    assert.ok(screen.getByRole("button", { name: "Open report.pdf" }));
  });

  test("the audio card's own Download button: cancels while it runs, then Show in Finder once saved", async () => {
    let found: DesktopSavedDownload | null = null;
    const calls = host({ findSaved: async () => found });
    let downloads = 0;
    render(
      <TestIntlProvider>
        <AttachmentChip
          attachment={{ ...attachment as object, filename: "a.mp3" } as never}
          isOptimistic={false}
          affordance="preview"
          onClick={() => {}}
          secondaryDownload={{ onClick: () => { downloads += 1; }, label: "Download a.mp3", affordanceName: "audio-download" }}
        />
      </TestIntlProvider>,
    );
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Download a.mp3" }));
    assert.equal(downloads, 1);
    await act(async () => { void saveUrlInDesktop("https://s/x", "a.mp3", () => {}, "attachment:a1" as DesktopDownloadKey); });
    await flush();
    act(() => { noteDesktopDownloadState({ ...progressing(1, 2), filename: "a.mp3" }); });
    fireEvent.click(screen.getByRole("button", { name: "Cancel download of a.mp3" }));
    assert.deepEqual(calls, ["cancel d1"]);
    found = { id: d1, filename: "a.mp3", openable: true };
    act(() => { noteDesktopDownloadState({ ...progressing(2, 2), filename: "a.mp3", phase: "completed" }); });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Show a.mp3 in Finder" }));
    assert.deepEqual(calls, ["cancel d1", "show d1"]);
    assert.equal(downloads, 1);
  });
});

describe("the Downloads panel (#triage:#786)", () => {
  // The Downloads panel (#triage:#786) in Raft Desktop: opened by View › Downloads / ⌘⇧J (a host command) and the
  // Downloaded toast's link; it lists what main keeps, follows its changes while open, and acts only by id.

  const id = (value: string) => value as DesktopDownloadId;
  const entry = (over: Partial<DesktopDownloadEntry>): DesktopDownloadEntry => ({
    id: id("d1"), filename: "report.pdf", phase: "completed", receivedBytes: 2048, totalBytes: 2048, openable: true, startedAt: 1, endedAt: 2, ...over,
  });

  let push: ((change: DesktopDownloadEntriesChange) => void) | null = null;
  function host(list: DesktopDownloadEntry[], over: Partial<DesktopDownloadsBridge> = {}) {
    const calls: string[] = [];
    const downloads: DesktopDownloadsBridge = {
      start: async () => null,
      onState: () => () => {},
      showInFolder: (d) => { calls.push(`show ${d}`); },
      open: async (d) => { calls.push(`open ${d}`); return true; },
      cancel: (d) => { calls.push(`cancel ${d}`); },
      clear: (d) => { calls.push(`clear ${d}`); },
      list: async () => list,
      onEntries: (handler) => { push = handler; return () => { push = null; calls.push("unsubscribed"); }; },
      ...over,
    };
    (window as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, platform: "darwin", downloads };
    return calls;
  }
  const flush = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); }); };

  afterEach(() => {
    act(() => resetDownloadsPanelForTest());
    cleanup();
    downloadsPanelMocks.retried.length = 0;
    push = null;
    delete (window as { raftDesktop?: unknown }).raftDesktop;
  });

  function renderGate() {
    render(<TestIntlProvider><DownloadsPanelGate /></TestIntlProvider>);
  }
  const rows = () => screen.getAllByTestId("downloads-panel-row");
  const row = (downloadId: string) => rows().find((each) => each.getAttribute("data-download-id") === downloadId)!;

  test("View › Downloads (the host command) opens it: newest first, each row's actions by what it is", async () => {
    const calls = host([
      entry({ id: id("run"), filename: "clip.mp4", phase: "progressing", receivedBytes: 512, totalBytes: 2048, endedAt: undefined }),
      entry({ id: id("ok"), key: "attachment:a1" as DesktopDownloadKey }),
      entry({ id: id("gone"), filename: "old.pdf", missing: true }),
      entry({ id: id("bad"), filename: "data.csv", phase: "failed", key: "attachment:a2" as DesktopDownloadKey, receivedBytes: 0, totalBytes: 0 }),
      entry({ id: id("site"), filename: "setup.exe", phase: "cancelled", source: "browser", openable: false }),
    ]);
    renderGate();
    act(() => executeHostCommand({ type: "open-downloads" }, { navigate: () => {}, stepHistory: () => {}, layerOpen: () => false }));
    await flush();
    assert.ok(await screen.findByTestId("downloads-panel"));
    assert.deepEqual(rows().map((each) => each.getAttribute("data-download-id")), ["run", "ok", "gone", "bad", "site"]);
    const actions = (downloadId: string) => within(row(downloadId)).queryAllByRole("button").map((button) => button.getAttribute("aria-label"));
    assert.deepEqual(actions("run"), ["Cancel download of clip.mp4"], "running: Cancel only");
    assert.equal(within(row("run")).getByTestId("downloads-panel-status").textContent, "512 B / 2 KB");
    assert.deepEqual(actions("ok"), ["Open report.pdf", "Show report.pdf in Finder", "Remove report.pdf from the list"]);
    assert.deepEqual(actions("gone"), ["Remove old.pdf from the list"], "moved or deleted: nothing to open or show");
    assert.equal(within(row("gone")).getByTestId("downloads-panel-status").textContent, "Moved or deleted");
    assert.deepEqual(actions("bad"), ["Download data.csv again", "Remove data.csv from the list"], "an attachment that failed: Try again");
    assert.deepEqual(actions("site"), ["Remove setup.exe from the list"], "the built-in browser's: no Try again (the web can't start it again)");
    fireEvent.click(within(row("run")).getByRole("button", { name: "Cancel download of clip.mp4" }));
    fireEvent.click(within(row("ok")).getByRole("button", { name: "Open report.pdf" }));
    fireEvent.click(within(row("ok")).getByRole("button", { name: "Show report.pdf in Finder" }));
    fireEvent.click(within(row("gone")).getByRole("button", { name: "Remove old.pdf from the list" }));
    fireEvent.click(within(row("bad")).getByRole("button", { name: "Download data.csv again" }));
    fireEvent.click(screen.getByTestId("downloads-panel-clear-all"));
    assert.deepEqual(calls, ["cancel run", "open ok", "show ok", "clear gone", "clear null"], "only ids cross");
    assert.deepEqual(downloadsPanelMocks.retried, [{ id: "a2", filename: "data.csv" }], "Try again downloads the attachment again, through the web");
  });

  test("follows main's changes while open; closed, it stops listening", async () => {
    const calls = host([entry({ id: id("a") })]);
    renderGate();
    act(() => openDownloadsPanel());
    await flush();
    act(() => push!({ entries: [entry({ id: id("b"), filename: "new.zip", phase: "progressing", totalBytes: 0, receivedBytes: 10, endedAt: undefined })], removed: [] }));
    assert.deepEqual(rows().map((each) => each.getAttribute("data-download-id")), ["b", "a"], "a new one first");
    act(() => push!({ entries: [entry({ id: id("b"), filename: "new.zip" })], removed: [id("a")] }));
    assert.deepEqual(rows().map((each) => [each.getAttribute("data-download-id"), each.getAttribute("data-phase")]), [["b", "completed"]], "changed in place, cleared one gone");
    act(() => closeDownloadsPanel());
    assert.ok(screen.queryByTestId("downloads-panel") === null);
    assert.ok(calls.includes("unsubscribed"));
  });

  test("empty: says so, and has no Clear all", async () => {
    host([]);
    renderGate();
    act(() => openDownloadsPanel());
    await flush();
    assert.ok(screen.getByTestId("downloads-panel-empty"));
    assert.ok(screen.queryByTestId("downloads-panel-clear-all") === null);
  });

  test("a desktop that predates the panel: nothing opens", async () => {
    host([], { list: undefined, onEntries: undefined });
    renderGate();
    act(() => openDownloadsPanel());
    await flush();
    assert.ok(screen.queryByTestId("downloads-panel") === null);
  });

  test("the Downloaded toast has one action, Show in Finder, and no link to the panel even where it exists (Jasper, #proj-desktop:85a18100)", async () => {
    host([]);
    renderGate();
    const toast = desktopDownloadToast(
      { id: id("d1"), filename: "a.pdf", phase: "completed", receivedBytes: 1, totalBytes: 1, openable: true },
      { platform: "darwin", formatMessage: ((d: { id: string }) => d.id) as never, formatNumber: String as never, downloads: { open: async () => true, showInFolder: () => {} }, retry: null, close: () => {} },
    );
    assert.equal(toast?.actionProps?.children, "desktop.download.showInFinder");
    assert.deepEqual(Object.keys(toast?.data ?? {}), ["fileTitle"], "only the file's name (which opens it), no link under it");
  });

  test("Show in Finder of a file that is gone is not silent (#customer-support:#294): main says so and a toast tells the person", async () => {
    let answer: "shown" | "missing" | "failed" = "missing";
    const calls = host([entry({ id: id("ok") })], {
      reveal: async (d) => { calls.push(`reveal ${d}`); return answer; },
    });
    render(<TestIntlProvider><LocalizedToastProvider><DownloadsPanelGate /></LocalizedToastProvider></TestIntlProvider>);
    act(() => openDownloadsPanel());
    await flush();
    const show = () => fireEvent.click(within(row("ok")).getByRole("button", { name: "Show report.pdf in Finder" }));
    show();
    await flush();
    assert.deepEqual(calls, ["reveal ok"], "asked with reveal, never the unanswered showInFolder as well");
    assert.ok(await screen.findByText("This file was moved or deleted"));
    act(() => toast.dismiss());
    await flush();
    answer = "failed";
    show();
    assert.ok(await screen.findByText("Couldn't show this file"));
    act(() => toast.dismiss());
    await flush();
    answer = "shown";
    show();
    await flush();
    assert.ok(screen.queryByText("This file was moved or deleted") === null && screen.queryByText("Couldn't show this file") === null, "shown: nothing more to say");
    // The Downloaded toast's Show in Finder goes the same way.
    answer = "missing";
    const downloaded = desktopDownloadToast(
      { id: id("ok"), filename: "report.pdf", phase: "completed", receivedBytes: 1, totalBytes: 1, openable: true },
      { platform: "darwin", formatMessage: ((d: { id: string }) => d.id) as never, formatNumber: String as never, downloads: { open: async () => true, showInFolder: (d) => { calls.push(`show ${d}`); }, reveal: async (d) => { calls.push(`reveal ${d}`); return answer; } }, retry: null, close: () => {} },
    );
    act(() => downloaded!.actionProps!.onClick());
    assert.ok(await screen.findByText("This file was moved or deleted"));
    assert.deepEqual(calls, ["reveal ok", "reveal ok", "reveal ok", "reveal ok"]);
  });

  test("applyEntriesChange: in place, new first, removed gone", () => {
    const a = entry({ id: id("a") });
    const b = entry({ id: id("b") });
    assert.deepEqual(applyEntriesChange([a, b], { entries: [{ ...b, phase: "failed" }, entry({ id: id("c") })], removed: [id("a")] }).map((each) => [each.id, each.phase]), [["c", "completed"], ["b", "failed"]]);
  });
});

describe("Settings › Downloads (#triage:#786)", () => {
  // Settings › Downloads (#triage:#786) in Raft Desktop: the folder as main says it is, Change… is main's own picker
  // (no folder crosses from the page), Use Downloads folder goes back, Ask where is a switch; none of it elsewhere.

  const flush = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); }); };

  function host(start: DesktopDownloadSettings, picked: string | null = "/data/Inbox") {
    let current = start;
    const calls: unknown[][] = [];
    const settings = {
      get: async () => current,
      chooseFolder: async (...args: unknown[]) => { calls.push(["choose", ...args]); if (picked) current = { ...current, folder: picked, isDefault: false }; return current; },
      resetFolder: async () => { calls.push(["reset"]); current = { ...current, folder: "/home/me/Downloads", isDefault: true }; return current; },
      setAsk: async (ask: boolean) => { calls.push(["ask", ask]); current = { ...current, ask }; return current; },
    };
    const downloads = { start: async () => null, onState: () => () => {}, showInFolder: () => {}, open: async () => true, settings } as DesktopDownloadsBridge;
    (window as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, platform: "darwin", downloads };
    return calls;
  }

  afterEach(() => {
    cleanup();
    delete (window as { raftDesktop?: unknown }).raftDesktop;
  });

  function renderIt() {
    render(<TestIntlProvider><DownloadsSettings /></TestIntlProvider>);
  }

  test("default: the system Downloads folder, Change… only, Ask off; Change… asks main, which answers the new folder", async () => {
    const calls = host({ folder: "/home/me/Downloads", isDefault: true, ask: false });
    renderIt();
    await flush();
    assert.equal(screen.getByTestId("downloads-settings-folder").textContent, "/home/me/Downloads");
    assert.ok(screen.queryByTestId("downloads-settings-reset") === null, "nothing to reset");
    assert.equal(screen.getByRole("switch", { name: "Ask where to save each file" }).getAttribute("aria-checked"), "false");
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await flush();
    assert.deepEqual(calls, [["choose"]], "no folder from the page");
    assert.equal(screen.getByTestId("downloads-settings-folder").textContent, "/data/Inbox");
    fireEvent.click(screen.getByRole("button", { name: "Use Downloads folder" }));
    await flush();
    assert.equal(screen.getByTestId("downloads-settings-folder").textContent, "/home/me/Downloads");
    fireEvent.click(screen.getByRole("switch", { name: "Ask where to save each file" }));
    await flush();
    assert.deepEqual(calls.at(-1), ["ask", true]);
    assert.equal(screen.getByRole("switch", { name: "Ask where to save each file" }).getAttribute("aria-checked"), "true");
  });

  test("a chosen folder that is gone says so", async () => {
    host({ folder: "/home/me/Downloads", isDefault: false, unavailable: true, ask: false });
    renderIt();
    await flush();
    assert.ok(screen.getByTestId("downloads-settings-unavailable"));
    assert.ok(screen.getByRole("button", { name: "Use Downloads folder" }));
  });

  test("a browser, or a desktop that predates the setting: nothing", async () => {
    renderIt();
    assert.ok(screen.queryByTestId("downloads-settings") === null);
    (window as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, downloads: { start: async () => null, onState: () => () => {}, showInFolder: () => {}, open: async () => true } };
    cleanup();
    renderIt();
    await flush();
    assert.ok(screen.queryByTestId("downloads-settings") === null);
  });
});
