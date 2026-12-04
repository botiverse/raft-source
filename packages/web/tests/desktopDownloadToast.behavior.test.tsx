import assert from "node:assert/strict";
import "./helpers/domSetup";
import { vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { toast } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import type { DesktopDownloadId, DesktopDownloadState } from "@botiverse/raft-shared";
import { createDesktopDownloadToaster, desktopDownloadToast, DOWNLOAD_CANCELLED_TOAST_MS } from "../src/components/DesktopDownloadToasts";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { showToast } from "../src/components/toastBridge";
import { TestIntlProvider } from "./helpers/intl";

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
