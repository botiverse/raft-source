import assert from "node:assert/strict";
import { act } from "react";
import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { TestIntlProvider } from "./helpers/intl";
import { resetUploadCapability, withUploadCapability } from "./helpers/uploadCapability";
import api from "../src/api/client";
import { MessageInput } from "../src/features/composer/MessageInput";
import { __resetFailedSendsForTest, dropDeadAttachmentIds, retryFailedSend } from "../src/features/composer/failedSendRetry";
import { clearDraftPendingFilesForTests, clearFailedSendMentionsForTests } from "../src/features/composer/draftPendingFilesCache";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import type { SendMessageResult } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";

const render: typeof rtlRender = (ui, options) => rtlRender(ui, { wrapper: TestIntlProvider, ...options });
const CHANNEL_ID = "channel-dead-attachment";
const originalApiGet = api.get;
const originalApiPost = api.post;
const originalApiDelete = api.delete;
const originalConsoleError = console.error;

afterEach(() => {
  resetUploadCapability();
  cleanup();
  clearDraftPendingFilesForTests();
  clearFailedSendMentionsForTests();
  __resetFailedSendsForTest();
  api.get = originalApiGet;
  api.post = originalApiPost;
  api.delete = originalApiDelete;
  console.error = originalConsoleError;
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
});

function makeSendSpy() {
  const calls: Array<{ content: string; attachmentIds: string[] }> = [];
  const rejections: unknown[] = [];
  const send = async (_channelId: string, content: string, attachmentIds: string[] = []): Promise<SendMessageResult> => {
    calls.push({ content, attachmentIds });
    const rejection = rejections.shift();
    if (rejection !== undefined) throw rejection;
    return { messageId: `message-${calls.length}`, pendingMentionActions: [], unresolvedMentionHandles: [], deliveryWarnings: [] };
  };
  return Object.assign(send, { calls, rejections });
}

function setupComposer(sendMessage: ReturnType<typeof makeSendSpy>) {
  let uploads = 0;
  api.post = (async (url: string) => {
    if (url === "/attachments/upload") {
      uploads += 1;
      return { data: { attachments: [{ id: `attachment-${uploads}` }] } };
    }
    throw new Error(`unexpected POST ${url}`);
  }) as typeof api.post;
  api.get = withUploadCapability((async () => ({ data: { agents: [], humans: [] } })) as typeof api.get);
  useAuthStore.setState({ user: { id: "user-1", email: "user@example.com", name: "user", displayName: "User" } } as never);
  useServerStore.setState({
    current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", plan: "free", role: "owner" },
    members: [],
  } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: "server-1", name: "general", type: "channel", archived: false, archivedAt: null }],
    dmChannels: [],
  } as never);
  useMessageStore.setState({
    drafts: {},
    channelMessages: { [CHANNEL_ID]: [] },
    currentChannelId: CHANNEL_ID,
    messages: [],
    sendMessage,
  } as never);
  const view = render(
    <MemoryRouter>
      <MessageInput channelId={CHANNEL_ID} channelName="#general" />
    </MemoryRouter>,
  );
  const textarea = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
  const form = textarea.closest("form")!;
  const fileInput = view.container.querySelector('input[type="file"]:not([accept])') as HTMLInputElement;
  return { textarea, form, fileInput, uploadCount: () => uploads };
}

async function submitForm(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

async function attachAndSend(names: string[], sendMessage: ReturnType<typeof makeSendSpy>) {
  console.error = () => {};
  const composer = setupComposer(sendMessage);
  fireEvent.change(composer.textarea, { target: { value: "with file" } });
  fireEvent.change(composer.fileInput, {
    target: { files: names.map((name) => new File([name], name, { type: "text/plain" })) },
  });
  await waitFor(() => assert.notEqual((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).getAttribute("aria-disabled"), "true"));
  await submitForm(composer.form);
  await waitFor(() => assert.equal(sendMessage.calls.length, 1));
  return composer;
}

test.each([
  ["offline", new Error("offline")],
  ["temporary server failure", { response: { status: 503 } }],
])("discarding a ready file after %s keeps the reservation ID available for retry", async (_label, failure) => {
  const send = makeSendSpy();
  const composer = setupComposer(send);
  const discarded: string[] = [];
  let failFirst!: (err: unknown) => void;
  api.delete = (async (url: string) => {
    discarded.push(url);
    if (discarded.length === 1) await new Promise<never>((_resolve, reject) => { failFirst = reject; });
    return { data: null };
  }) as typeof api.delete;
  fireEvent.change(composer.fileInput, { target: { files: [new File(["draft"], "draft.txt", { type: "text/plain" })] } });
  await waitFor(() => assert.equal(composer.uploadCount(), 1));
  await waitFor(() => assert.notEqual(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled"), "true"));
  const remove = () => fireEvent.click(screen.getByRole("button", { name: "Remove draft.txt" }));
  remove();
  await screen.findByText("Removing attachment…");
  remove();
  assert.equal(discarded.length, 1);
  await act(async () => failFirst(failure));
  await screen.findByText("Removal failed. Choose Remove to try again.");
  await submitForm(composer.form);
  assert.equal(send.calls.length, 0);
  remove();
  await waitFor(() => assert.ok(screen.queryByRole("button", { name: "Remove draft.txt" }) === null));
  assert.deepEqual(discarded, ["/attachments/attachment-1/draft", "/attachments/attachment-1/draft"]);
});

test.each([
  [404, "attachment_not_found"],
  [409, "attachment_already_consumed"],
])("an already resolved discard clears the stale chip (%s, %s)", async (status, code) => {
  const composer = setupComposer(makeSendSpy());
  api.delete = (async () => { throw { response: { status, data: { code } } }; }) as typeof api.delete;
  fireEvent.change(composer.fileInput, { target: { files: [new File(["draft"], "draft.txt", { type: "text/plain" })] } });
  await waitFor(() => assert.equal(composer.uploadCount(), 1));
  await waitFor(() => assert.notEqual(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled"), "true"));
  fireEvent.click(screen.getByRole("button", { name: "Remove draft.txt" }));
  await waitFor(() => assert.ok(screen.queryByRole("button", { name: "Remove draft.txt" }) === null));
});

function failedRow() {
  const [row] = useMessageStore.getState().channelMessages[CHANNEL_ID] ?? [];
  assert.ok(row?.sendFailure, "the send's row stays in the list, Not sent");
  return row;
}

// #customer-support:#276: a failed send stays on its row; Retry sends it again.
test("a dead attachment id leaves the row Not sent; Retry uploads that file again and sends the new id", async () => {
  const sendMessage = makeSendSpy();
  sendMessage.rejections.push({ response: { status: 410, data: { code: "attachment_expired", error: "raw expired text" } } });
  const composer = await attachAndSend(["retry.txt"], sendMessage);
  assert.deepEqual(sendMessage.calls[0]!.attachmentIds, ["attachment-1"]);

  const row = await waitFor(failedRow);
  // Retry can mend it (a new upload), so no server text on the row.
  assert.deepEqual(row.sendFailure, { reason: null });
  assert.equal(composer.textarea.value, "");
  assert.ok(screen.queryByText("retry.txt") === null, "the file does not come back into the composer");

  await act(async () => {
    await retryFailedSend(row);
  });
  assert.equal(composer.uploadCount(), 2);
  assert.equal(sendMessage.calls.length, 2);
  assert.deepEqual(sendMessage.calls[1], { content: "with file", attachmentIds: ["attachment-2"] });
});

test("a dead-id error that names one attachment uploads only that file again", async () => {
  const sendMessage = makeSendSpy();
  sendMessage.rejections.push({
    response: { status: 400, data: { code: "attachment_already_linked", error: "Attachment attachment-2 is already attached to another message." } },
  });
  const composer = await attachAndSend(["one.txt", "two.txt"], sendMessage);
  const row = await waitFor(failedRow);
  await act(async () => {
    await retryFailedSend(row);
  });
  assert.equal(composer.uploadCount(), 3);
  assert.deepEqual(sendMessage.calls[1]!.attachmentIds, ["attachment-1", "attachment-3"]);
});

test("other send errors show the server text on the row; Retry sends the same attachment ids", async () => {
  const sendMessage = makeSendSpy();
  sendMessage.rejections.push({ response: { status: 409, data: { code: "attachment_replay_conflict", error: "raw conflict text" } } });
  const composer = await attachAndSend(["keep.txt"], sendMessage);
  const row = await waitFor(failedRow);
  assert.deepEqual(row.sendFailure, { reason: "raw conflict text" });
  assert.equal(composer.textarea.value, "");
  await act(async () => {
    await retryFailedSend(row);
  });
  assert.equal(composer.uploadCount(), 1);
  assert.deepEqual(sendMessage.calls[1]!.attachmentIds, ["attachment-1"]);
});

test("dropDeadAttachmentIds clears the named id, else every id, and nothing for another error", () => {
  const files = [
    { attachmentId: "att-a", file: new File(["a"], "a.txt") },
    { attachmentId: "att-b", file: new File(["b"], "b.txt") },
  ];
  assert.deepEqual(
    dropDeadAttachmentIds(files, { response: { status: 400, data: { code: "attachment_already_linked", error: "Attachment att-b is already attached." } } }).map((file) => file.attachmentId),
    ["att-a", null],
  );
  assert.deepEqual(
    dropDeadAttachmentIds(files, { response: { status: 410, data: { code: "attachment_not_found", error: "One or more attachments are no longer stored." } } }).map((file) => file.attachmentId),
    [null, null],
  );
  assert.equal(dropDeadAttachmentIds(files, { response: { status: 403, data: { code: "peer_not_member", error: "x" } } }), files);
});
