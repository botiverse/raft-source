import assert from "node:assert/strict";
import { act } from "react";
import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";
import { TestIntlProvider } from "./helpers/intl";
import { resetUploadCapability, withUploadCapability } from "./helpers/uploadCapability";
import api from "../src/api/client";
import * as analytics from "../src/analytics/track";
import { MessageInput } from "../src/features/composer/MessageInput";
import { clearDraftPendingFilesForTests, clearFailedSendMentionsForTests } from "../src/features/composer/draftPendingFilesCache";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import type { SendMessageResult } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { useUpgradeDialogStore } from "../src/store/upgradeDialogStore";
import { __setUploadFinishedEmitterForTest } from "../src/utils/attachmentUploadOutcomeTrace";
import { ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS } from "../src/utils/directAttachmentUpload";

// #triage:#545: a composer upload never spins forever, and each attempt is
// reported once (slock.attachment.upload_finished).

const render: typeof rtlRender = (ui, options) => rtlRender(ui, { wrapper: TestIntlProvider, ...options });
const CHANNEL_ID = "channel-upload-deadline";
const originalApiGet = api.get;
const originalApiPost = api.post;
const originalConsoleError = console.error;
let finished: Array<Record<string, unknown>> = [];

beforeEach(() => {
  finished = [];
  __setUploadFinishedEmitterForTest((_name, attrs) => { finished.push(attrs); });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  __setUploadFinishedEmitterForTest(null);
  resetUploadCapability();
  cleanup();
  clearDraftPendingFilesForTests();
  clearFailedSendMentionsForTests();
  api.get = originalApiGet;
  api.post = originalApiPost;
  console.error = originalConsoleError;
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useUpgradeDialogStore.setState({ request: null });
});

function setupComposer(options: Readonly<{
  channelId?: string;
  resolveChannelId?: () => Promise<string>;
  upload: (signal: AbortSignal | undefined) => Promise<unknown>;
  get?: typeof api.get;
}>) {
  console.error = () => {};
  api.post = (async (url: string, _body?: unknown, config?: { signal?: AbortSignal }) => {
    if (url === "/attachments/upload") return options.upload(config?.signal);
    throw new Error(`unexpected POST ${url}`);
  }) as typeof api.post;
  api.get = options.get ?? withUploadCapability((async () => ({ data: { agents: [], humans: [] } })) as typeof api.get);
  useAuthStore.setState({ user: { id: "user-1", email: "user@example.com", name: "user", displayName: "User" } } as never);
  useServerStore.setState({
    current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", plan: "free", role: "owner" },
    members: [],
  } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: "server-1", name: "general", type: "channel", archived: false, archivedAt: null }],
    dmChannels: [],
  } as never);
  const sendMessage = async (): Promise<SendMessageResult> => (
    { messageId: "message-1", pendingMentionActions: [], unresolvedMentionHandles: [], deliveryWarnings: [] }
  );
  useMessageStore.setState({
    drafts: {},
    channelMessages: { [CHANNEL_ID]: [] },
    currentChannelId: CHANNEL_ID,
    messages: [],
    sendMessage,
  } as never);
  const view = render(
    <MemoryRouter>
      <MessageInput
        channelId={options.channelId ?? CHANNEL_ID}
        channelName="#general"
        resolveChannelId={options.resolveChannelId}
      />
    </MemoryRouter>,
  );
  const textarea = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
  const fileInput = view.container.querySelector('input[type="file"]:not([accept])') as HTMLInputElement;
  return { form: textarea.closest("form")!, fileInput, view };
}

async function submitForm(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

function pickFile(fileInput: HTMLInputElement, name: string) {
  fireEvent.change(fileInput, { target: { files: [new File([name], name, { type: "text/plain" })] } });
}

test("a thread channel that never resolves times out, and sending again asks afresh and uploads", async () => {
  const resolveCalls: number[] = [];
  let uploads = 0;
  const { form, fileInput } = setupComposer({
    channelId: "pending-thread:parent-deadline",
    resolveChannelId: () => {
      resolveCalls.push(resolveCalls.length + 1);
      // The first lookup hangs for good; the next one gets an answer.
      return resolveCalls.length === 1 ? new Promise<string>(() => undefined) : Promise.resolve("thread-channel-1");
    },
    upload: async () => {
      uploads += 1;
      return { data: { attachments: [{ id: `attachment-${uploads}` }] } };
    },
  });
  pickFile(fileInput, "one.txt");
  await waitFor(() => assert.ok(screen.getByRole("button", { name: "Remove one.txt" })));

  vi.useFakeTimers();
  await submitForm(form);
  assert.deepEqual(resolveCalls, [1]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS);
  });
  vi.useRealTimers();

  await screen.findByText("Failed to create thread");
  assert.equal(uploads, 0);
  assert.equal(finished.length, 0, "no upload attempt started");

  await submitForm(form);
  await waitFor(() => assert.equal(uploads, 1));
  assert.deepEqual(resolveCalls, [1, 2], "the retry does not wait on the hung lookup");
  await waitFor(() => assert.equal(finished.length, 1));
  assert.equal(finished[0]!.outcome, "ok");
  assert.equal(finished[0]!.route, "legacy");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  assert.equal(finished.length, 1, "one report per attempt");
});

test("removing a file mid-upload reports the attempt once, as cancelled", async () => {
  let uploadSignal: AbortSignal | undefined;
  const { fileInput } = setupComposer({
    upload: (signal) => {
      uploadSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  pickFile(fileInput, "two.txt");
  await waitFor(() => assert.ok(uploadSignal));
  assert.equal(finished.length, 0);

  fireEvent.click(screen.getByRole("button", { name: "Remove two.txt" }));
  await waitFor(() => assert.equal(finished.length, 1));
  assert.equal(uploadSignal?.aborted, true);
  assert.equal(finished[0]!.outcome, "cancelled");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  assert.equal(finished.length, 1, "one report per attempt");
});

// The upload size limit couldn't be checked (GET /attachments/upload-capabilities
// failed): the file stays unattached, saying so, with a Retry that asks again.
function serveCapabilityWhile(
  isUp: () => boolean,
  { maxBytes = 90 * 1024 * 1024, hold }: { maxBytes?: number; hold?: () => Promise<void> | null } = {},
) {
  let asked = 0;
  const get = (async (url: string) => {
    if (url !== "/attachments/upload-capabilities") return { data: { agents: [], humans: [] } };
    asked += 1;
    await hold?.();
    if (!isUp()) throw new Error("Network Error");
    return { data: { directUploadEnabled: false, directUploadThresholdBytes: null, sessionExpiresInSeconds: null, maxBytes } };
  }) as typeof api.get;
  return { get, asked: () => asked };
}

test("a file whose upload limit couldn't be checked offers Retry, stays retryable while it fails, and attaches once it succeeds", async () => {
  let uploads = 0;
  let up = false;
  const capability = serveCapabilityWhile(() => up);
  const { form, fileInput } = setupComposer({
    get: capability.get,
    upload: async () => {
      uploads += 1;
      return { data: { attachments: [{ id: `attachment-${uploads}` }] } };
    },
  });
  const track = vi.spyOn(analytics, "trackEvent").mockImplementation(() => {});
  const limitHits = () => track.mock.calls.filter(([name]) => name === "upload_limit_hit").map(([, props]) => props.limit);
  pickFile(fileInput, "shot.txt");

  const retry = await screen.findByRole("button", { name: "Check shot.txt again" });
  assert.deepEqual(limitHits(), ["limit_unknown"], "recorded when picked");
  assert.ok(screen.getByText("Not checked"));
  assert.ok(screen.getByRole("button", { name: "Remove shot.txt" }), "Remove stays");
  assert.equal(uploads, 0);

  // Still down: it asks again and stays unattached, Retry still there.
  const askedBefore = capability.asked();
  fireEvent.click(retry);
  await waitFor(() => assert.ok(capability.asked() > askedBefore));
  const retryAgain = await screen.findByRole("button", { name: "Check shot.txt again" });
  assert.ok(screen.getByText("Not checked"));
  assert.equal(uploads, 0);
  assert.deepEqual(limitHits(), ["limit_unknown"], "not recorded again for a Retry");

  // Back: Retry checks it and it attaches (uploads) like a fresh pick.
  up = true;
  fireEvent.click(retryAgain);
  await waitFor(() => assert.equal(uploads, 1));
  await waitFor(() => assert.ok(screen.queryByText("Not checked") === null));
  assert.ok(screen.queryByRole("button", { name: "Check shot.txt again" }) === null);
  assert.ok(screen.getByRole("button", { name: "Remove shot.txt" }));

  await submitForm(form);
  assert.ok(screen.queryByText("Remove files that can't be attached") === null);
});

test("coming back online checks an unchecked file again and attaches it", async () => {
  let uploads = 0;
  let up = false;
  const { fileInput } = setupComposer({
    get: serveCapabilityWhile(() => up).get,
    upload: async () => {
      uploads += 1;
      return { data: { attachments: [{ id: `attachment-${uploads}` }] } };
    },
  });
  pickFile(fileInput, "offline.txt");
  await screen.findByRole("button", { name: "Check offline.txt again" });

  up = true;
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await waitFor(() => assert.equal(uploads, 1));
  assert.ok(screen.queryByText("Not checked") === null);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  assert.equal(uploads, 1, "uploaded once");
});

test("coming back online quietly attaches what it can and leaves the rest not checked; Retry then says what happened", async () => {
  let uploads = 0;
  let up = false;
  const { fileInput } = setupComposer({
    // Free's ceiling (4 bytes) between the two files, Pro's above both: a pick of the bigger would open the upgrade dialog.
    get: serveCapabilityWhile(() => up, { maxBytes: 4 }).get,
    upload: async () => {
      uploads += 1;
      return { data: { attachments: [{ id: `attachment-${uploads}` }] } };
    },
  });
  fireEvent.change(fileInput, { target: { files: [new File(["tiny"], "small.txt", { type: "text/plain" })] } });
  await screen.findByRole("button", { name: "Check small.txt again" });
  pickFile(fileInput, "bigger.txt");
  await screen.findByRole("button", { name: "Check bigger.txt again" });

  const track = vi.spyOn(analytics, "trackEvent").mockImplementation(() => {});
  up = true;
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await waitFor(() => assert.equal(uploads, 1));
  assert.ok(screen.queryByRole("button", { name: "Check small.txt again" }) === null, "the one that fits attached");
  const retry = screen.getByRole("button", { name: "Check bigger.txt again" });
  assert.equal(screen.getAllByText("Not checked").length, 1, "the other stays not checked");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  assert.equal(uploads, 1, "uploaded once");
  assert.equal(useUpgradeDialogStore.getState().request, null, "no dialog by itself");
  assert.deepEqual(track.mock.calls.filter(([name]) => name === "upload_limit_hit"), [], "nothing recorded by itself");

  // Someone asks: the same as a fresh pick of it, the upgrade dialog.
  fireEvent.click(retry);
  await waitFor(() => assert.equal(useUpgradeDialogStore.getState().request?.gate, "upload_file_size"));
  assert.ok(screen.queryByRole("button", { name: "Remove bigger.txt" }) === null);
  assert.deepEqual(
    track.mock.calls.filter(([name]) => name === "upload_limit_hit").map(([, props]) => [props.limit, props.entry, props.response]),
    [["file_size", "picker", "upgrade_dialog"]],
  );
  assert.equal(uploads, 1);
});

test("Retry keeps the focus in the text box, from the mouse or the keyboard", async () => {
  const { fileInput } = setupComposer({
    get: serveCapabilityWhile(() => false).get,
    upload: async () => ({ data: { attachments: [{ id: "attachment-1" }] } }),
  });
  const textarea = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
  pickFile(fileInput, "focus.txt");

  // A mouse press: the browser focuses what it lands on unless told not to.
  textarea.focus();
  const retry = await screen.findByRole("button", { name: "Check focus.txt again" });
  if (fireEvent.mouseDown(retry)) retry.focus();
  assert.ok(document.activeElement === textarea, "pressing Retry doesn't take the focus");
  fireEvent.mouseUp(retry);
  fireEvent.click(retry);
  const retryAgain = await screen.findByRole("button", { name: "Check focus.txt again" });
  assert.ok(document.activeElement === textarea, "a mouse Retry leaves the focus in the text box");

  // The keyboard: focus is on Retry, which goes away while the file is checked.
  retryAgain.focus();
  fireEvent.click(retryAgain);
  await screen.findByRole("button", { name: "Check focus.txt again" });
  assert.ok(document.activeElement === textarea, "a keyboard Retry hands the focus back to the text box");
});

test("removing a file while it is checked again leaves nothing attached and uploads nothing", async () => {
  let uploads = 0;
  let up = false;
  let held: Promise<void> | null = null;
  let release = () => {};
  const { form, fileInput } = setupComposer({
    get: serveCapabilityWhile(() => up, { hold: () => held }).get,
    upload: async () => {
      uploads += 1;
      return { data: { attachments: [{ id: `attachment-${uploads}` }] } };
    },
  });
  pickFile(fileInput, "gone.txt");
  const retry = await screen.findByRole("button", { name: "Check gone.txt again" });

  up = true;
  held = new Promise<void>((resolve) => { release = resolve; });
  fireEvent.click(retry);
  await screen.findByText("Checking file…");
  // The answer lands right after Remove, before React has run the effects of
  // the removal (as it can on a loaded machine or a busy page): the check must
  // see the file as removed, not upload it.
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Remove gone.txt" }));
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  assert.ok(screen.queryByRole("button", { name: "Remove gone.txt" }) === null, "nothing attached");
  assert.equal(uploads, 0, "nothing uploaded");
  await submitForm(form);
  assert.equal(uploads, 0);
});

test("a check again cut short (the composer goes away and comes back) leaves the file not checked, with Retry", async () => {
  let uploads = 0;
  let up = false;
  let held: Promise<void> | null = null;
  let release = () => {};
  const { fileInput, view } = setupComposer({
    get: serveCapabilityWhile(() => up, { hold: () => held }).get,
    upload: async () => {
      uploads += 1;
      return { data: { attachments: [{ id: `attachment-${uploads}` }] } };
    },
  });
  pickFile(fileInput, "away.txt");
  const retry = await screen.findByRole("button", { name: "Check away.txt again" });

  held = new Promise<void>((resolve) => { release = resolve; });
  fireEvent.click(retry);
  await screen.findByText("Checking file…");
  view.unmount();
  render(
    <MemoryRouter>
      <MessageInput channelId={CHANNEL_ID} channelName="#general" />
    </MemoryRouter>,
  );

  const retryAgain = await screen.findByRole("button", { name: "Check away.txt again" });
  assert.ok(screen.getByText("Not checked"));
  assert.ok(screen.queryByText("File checking was interrupted. Remove it and attach again.") === null);

  // The cut-short check answering later changes nothing; a Retry now attaches it.
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  assert.ok(screen.getByText("Not checked"));
  held = null;
  up = true;
  fireEvent.click(retryAgain);
  await waitFor(() => assert.equal(uploads, 1));
  assert.ok(screen.queryByText("Not checked") === null);
});
