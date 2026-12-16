import assert from "node:assert/strict";
import { act } from "react";
import { cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { TestIntlProvider } from "./helpers/intl";
import api from "../src/api/client";
import { resetUploadCapability, withUploadCapability } from "./helpers/uploadCapability";
import { MessageInput } from "../src/features/composer/MessageInput";
import MessageItem from "../src/components/message/MessageItem";
import { __resetFailedSendsForTest } from "../src/features/composer/failedSendRetry";
import { clearDraftPendingFilesForTests, clearFailedSendMentionsForTests } from "../src/features/composer/draftPendingFilesCache";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import type { Message, SendMessageResult } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";

// #triage:#482: POST /v2/messages committed and the socket echo replaced the
// optimistic row, but the HTTP reply was lost. The composer must not offer the
// text back for a duplicate resend.

const CHANNEL_ID = "channel-echoed-send";
const originalApiGet = api.get;
const originalConsoleError = console.error;

function setupComposer(sendMessage: (...args: never[]) => Promise<SendMessageResult>) {
  api.get = withUploadCapability((async () => ({ data: { agents: [], humans: [] } })) as typeof api.get);
  useAuthStore.setState({ user: { id: "user-1", name: "user", displayName: "User" } } as never);
  useServerStore.setState({ current: { id: "server-1", name: "Server", slug: "server", role: "owner" }, members: [] } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: "server-1", name: "general", type: "channel", archived: false }],
    dmChannels: [],
  } as never);
  useMessageStore.setState({
    drafts: {},
    channelMessages: { [CHANNEL_ID]: [] },
    currentChannelId: CHANNEL_ID,
    messages: [],
    sendMessage,
  } as never);
  rtlRender(
    <MemoryRouter>
      <MessageInput channelId={CHANNEL_ID} channelName="#general" />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
  const textarea = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
  const form = textarea.closest("form");
  assert.ok(form);
  return { textarea, form };
}

async function typeAndSubmit(textarea: HTMLTextAreaElement, form: HTMLFormElement, text: string) {
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    setValue.call(textarea, text);
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

function channelRows(): Message[] {
  return useMessageStore.getState().channelMessages[CHANNEL_ID] ?? [];
}

afterEach(() => {
  resetUploadCapability();
  cleanup();
  clearDraftPendingFilesForTests();
  clearFailedSendMentionsForTests();
  api.get = originalApiGet;
  console.error = originalConsoleError;
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
});

test("a send whose echo landed before the reply was lost stays sent: no error, no restored draft, one row", async () => {
  console.error = () => {};
  const send = async (
    channelId: string,
    content: string,
    _attachmentIds?: string[],
    _asTask?: boolean,
    _optimisticId?: string,
    randomId?: string,
  ): Promise<SendMessageResult> => {
    // The socket echo for this randomId replaces the optimistic row...
    useMessageStore.getState().addMessage({
      id: "server-message-1",
      channelId,
      randomId,
      seq: 1,
      senderType: "user",
      senderId: "user-1",
      senderName: "User",
      messageType: "chat",
      content,
      createdAt: new Date().toISOString(),
    } as Message);
    // ...then the HTTP response is lost.
    throw new Error("timeout of 30000ms exceeded");
  };
  const { textarea, form } = setupComposer(send as never);

  await typeAndSubmit(textarea, form, "hello once");

  await waitFor(() => assert.deepEqual(channelRows().map((row) => row.id), ["server-message-1"]));
  assert.equal(textarea.value, "");
  assert.equal(useMessageStore.getState().drafts[CHANNEL_ID] ?? "", "");
  assert.ok(screen.queryByText("Failed to send message") === null);
});

test("a plain send failure with no echo keeps its row, Not sent, and the composer empty (#customer-support:#276)", async () => {
  console.error = () => {};
  const send = async (): Promise<SendMessageResult> => {
    throw new Error("network down");
  };
  const { textarea, form } = setupComposer(send as never);

  await typeAndSubmit(textarea, form, "hello retry");

  await waitFor(() => assert.deepEqual(channelRows().map((row) => [row.content, row.sendFailure]), [["hello retry", { reason: null }]]));
  assert.equal(textarea.value, "");
  assert.ok(screen.queryByText("Failed to send message") === null);
});

test("#proj-deploy:#50: a send answered 503 primary_unavailable keeps its row, marked unconfirmed, not failed", async () => {
  console.error = () => {};
  const send = async (): Promise<SendMessageResult> => {
    throw Object.assign(new Error("HTTP 503"), {
      isAxiosError: true,
      response: { status: 503, data: { error: "The database is temporarily unavailable", code: "primary_unavailable" }, headers: { "retry-after": "5" } },
    });
  };
  const { textarea, form } = setupComposer(send as never);

  await typeAndSubmit(textarea, form, "hello during the outage");

  await waitFor(() => assert.deepEqual(
    channelRows().map((row) => [row.content, row.sendFailure]),
    [["hello during the outage", { reason: null, unconfirmed: true }]],
  ));
  assert.equal(textarea.value, "");
  assert.ok(screen.queryByText("Failed to send message") === null);
});

// A send that failed stays in the message list at its place, "Not sent", with
// Retry and Delete; the composer stays empty and free for the next message
// (#customer-support:#276, like the mobile app). Retry resends the same content
// with the same randomId (the server's idempotency key) and the row becomes the
// sent message, once; Delete removes it locally.
describe("a failed send stays in the list (#customer-support:#276)", () => {
const LIST_CHANNEL_ID = "channel-failed-send";
const general = { id: LIST_CHANNEL_ID, serverId: "server-1", name: "general", description: null, type: "channel", archived: false, isDefault: false, createdAt: "2026-12-01T00:00:00.000Z" } as unknown as Channel;
const mentionMap = new Map();

const originalApiPost = api.post;

type PostBody = { channelId: string; content: string; attachmentIds?: string[]; randomId?: string };
let posts: PostBody[] = [];
/** Each POST /v2/messages takes the next answer: "fail" rejects like a dropped connection. */
let answers: Array<"fail" | "ok" | "refuse" | "unconfirmed" | "hold"> = [];
/** A "hold" answer waits for this: the send is in flight until the test fails it. */
let failHeldSend: (() => void) | null = null;
let nextSeq = 100;

function serverMessage(body: PostBody): Message {
  nextSeq += 1;
  return {
    id: `server-${nextSeq}`,
    seq: nextSeq,
    channelId: body.channelId,
    randomId: body.randomId ?? null,
    senderType: "user",
    senderId: "user-1",
    senderName: "user",
    content: body.content,
    createdAt: new Date(Date.UTC(2026, 11, 10, 9, 0, nextSeq - 100)).toISOString(),
    reactions: [],
    mentions: [],
  } as Message;
}

const NO_ROWS: Message[] = [];

function MessageList() {
  const messages = useMessageStore((s) => s.channelMessages[LIST_CHANNEL_ID] ?? NO_ROWS);
  return (
    <ol data-testid="message-list">
      {messages.map((message) => (
        <li key={message.id} data-testid="message-row" data-message-row-id={message.id}>
          <MessageItem message={message} channels={[general]} mentionMap={mentionMap} />
        </li>
      ))}
    </ol>
  );
}

function setupList(composerProps: Partial<Parameters<typeof MessageInput>[0]> = {}) {
  api.get = withUploadCapability((async () => ({ data: { agents: [], humans: [] } })) as typeof api.get);
  api.post = (async (url: string, body: PostBody) => {
    if (url !== "/v2/messages") throw new Error(`unexpected POST ${url}`);
    posts.push(body);
    const answer = answers.shift() ?? "ok";
    if (answer === "hold") {
      return new Promise((_, reject) => {
        failHeldSend = () => reject(Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" }));
      });
    }
    if (answer === "fail") throw Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" });
    if (answer === "refuse") throw Object.assign(new Error("HTTP 403"), { isAxiosError: true, response: { status: 403, data: { code: "peer_not_member", error: "They left this server." } } });
    if (answer === "unconfirmed") throw Object.assign(new Error("HTTP 503"), { isAxiosError: true, response: { status: 503, data: { code: "primary_unavailable", error: "down" }, headers: {} } });
    return { data: { message: serverMessage(body), pendingMentionActions: [], unresolvedMentionHandles: [] } };
  }) as typeof api.post;
  useAuthStore.setState({
    user: { id: "user-1", email: "user@example.com", name: "user", displayName: "User", emailVerified: true },
  } as never);
  useServerStore.setState({
    current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role: "owner", plan: "free", createdAt: "2026-12-01T00:00:00.000Z" },
    members: [],
  } as never);
  useChannelStore.setState({ channels: [general], dmChannels: [] } as never);
  useMessageStore.setState({
    drafts: {},
    channelMessages: { [LIST_CHANNEL_ID]: [] },
    currentChannelId: LIST_CHANNEL_ID,
    messages: [],
  } as never);
  rtlRender(
    <MemoryRouter>
      <TestIntlProvider>
        <MessageList />
        <MessageInput channelId={LIST_CHANNEL_ID} channelName="#general" {...composerProps} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const textarea = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
  const form = textarea.closest("form");
  assert.ok(form, "composer should render inside a form");
  return { textarea, form };
}

async function sendFromBox(textarea: HTMLTextAreaElement, form: HTMLFormElement, text: string) {
  fireEvent.change(textarea, { target: { value: text } });
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

function rows() {
  return screen.queryAllByTestId("message-row");
}

function rowWithText(text: string) {
  const row = rows().find((candidate) => candidate.textContent?.includes(text));
  assert.ok(row, `a row shows "${text}"`);
  return row;
}

beforeEach(() => {
  posts = [];
  answers = [];
  failHeldSend = null;
  nextSeq = 100;
  console.error = () => {};
});

afterEach(() => {
  cleanup();
  resetUploadCapability();
  clearDraftPendingFilesForTests();
  clearFailedSendMentionsForTests();
  __resetFailedSendsForTest();
  api.get = originalApiGet;
  api.post = originalApiPost;
  console.error = originalConsoleError;
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
});

  test("a failed send stays in the list as Not sent with Retry and Delete, and the composer stays empty", async () => {
  const { textarea, form } = setupList();
  answers = ["fail"];

  await sendFromBox(textarea, form, "lost on the way");

  const row = await waitFor(() => {
    const found = rowWithText("lost on the way");
    assert.equal(within(found).queryAllByText("Not sent").length, 1);
    return found;
  });
  assert.equal(within(row).queryAllByRole("button", { name: "Retry" }).length, 1);
  assert.equal(within(row).queryAllByRole("button", { name: "Delete" }).length, 1);
  assert.equal(textarea.value, "");
  assert.equal(useMessageStore.getState().drafts[LIST_CHANNEL_ID] ?? "", "");
  // No "Put back" / "Discard" aside above the composer any more.
  assert.equal(screen.queryAllByRole("button", { name: "Put back" }).length, 0);
  assert.equal(screen.queryAllByText("Failed to send message").length, 0);
});

  test("Retry resends the same content with the same randomId and the row becomes the sent message, once", async () => {
  const { textarea, form } = setupList();
  answers = ["fail", "ok"];

  await sendFromBox(textarea, form, "try me again");
  const failedRow = await waitFor(() => {
    const found = rowWithText("try me again");
    assert.equal(within(found).queryAllByText("Not sent").length, 1);
    return found;
  });

  await act(async () => {
    fireEvent.click(within(failedRow).getByRole("button", { name: "Retry" }));
  });

  await waitFor(() => assert.equal(posts.length, 2));
  assert.equal(posts[1]!.content, "try me again");
  assert.equal(posts[1]!.channelId, LIST_CHANNEL_ID);
  assert.ok(posts[0]!.randomId, "the first send carried a randomId");
  assert.equal(posts[1]!.randomId, posts[0]!.randomId, "Retry reuses the send's idempotency key");

  await waitFor(() => {
    const stored = useMessageStore.getState().channelMessages[LIST_CHANNEL_ID] ?? [];
    assert.deepEqual(stored.map((message) => [message.id.startsWith("server-"), message.content]), [[true, "try me again"]]);
  });
  assert.equal(rows().length, 1, "one row: the sent message, no duplicate");
  assert.equal(screen.queryAllByText("Not sent").length, 0);
  assert.equal(screen.queryAllByRole("button", { name: "Retry" }).length, 0);
});

  test("Delete removes the failed message from the list without sending anything", async () => {
  const { textarea, form } = setupList();
  answers = ["fail"];

  await sendFromBox(textarea, form, "never mind");
  const row = await waitFor(() => {
    const found = rowWithText("never mind");
    assert.equal(within(found).queryAllByText("Not sent").length, 1);
    return found;
  });

  fireEvent.click(within(row).getByRole("button", { name: "Delete" }));

  await waitFor(() => assert.equal(rows().length, 0));
  assert.equal((useMessageStore.getState().channelMessages[LIST_CHANNEL_ID] ?? []).length, 0);
  assert.equal(posts.length, 1, "Delete sends nothing");
  assert.equal(textarea.value, "");
});

  test("a new message typed and sent while one failed goes out alone; the failed one stays as it was", async () => {
  const { textarea, form } = setupList();
  answers = ["fail", "ok"];

  await sendFromBox(textarea, form, "first, failed");
  await waitFor(() => assert.equal(within(rowWithText("first, failed")).queryAllByText("Not sent").length, 1));

  await sendFromBox(textarea, form, "second, fine");

  await waitFor(() => assert.equal(posts.length, 2));
  assert.equal(posts[1]!.content, "second, fine", "the new send carries only its own text");
  assert.notEqual(posts[1]!.randomId, posts[0]!.randomId);
  await waitFor(() => assert.equal(rows().length, 2));
  assert.equal(within(rowWithText("first, failed")).queryAllByText("Not sent").length, 1);
  assert.equal(within(rowWithText("second, fine")).queryAllByText("Not sent").length, 0);
  assert.equal(textarea.value, "");
  // The failed row keeps its place, before the one sent after it.
  assert.ok(rows()[0]!.textContent?.includes("first, failed"));
});

  test("the row says why when the server refused the send, or that it could not confirm it", async () => {
  const { textarea, form } = setupList();
  answers = ["refuse", "unconfirmed"];

  await sendFromBox(textarea, form, "refused one");
  await waitFor(() => assert.equal(within(rowWithText("refused one")).queryAllByText("They left this server.").length, 1));
  await sendFromBox(textarea, form, "maybe landed");
  await waitFor(() => assert.equal(
    within(rowWithText("maybe landed")).queryAllByText("Couldn't confirm this was saved. Check, then try again in a moment.").length,
    1,
  ));
  assert.equal(screen.queryAllByText("Not sent").length, 2);
});

  test("a send refused before its row reached the list goes back into the composer instead", async () => {
  const { textarea, form } = setupList({ onWillSend: async () => { throw new Error("blocked before sending"); } });

  await sendFromBox(textarea, form, "never left the box");

  await waitFor(() => assert.equal(textarea.value, "never left the box"));
  assert.equal(rows().length, 0);
  assert.equal(posts.length, 0);
});
  test("a window reload while the send is in flight keeps its row, and the failure marks it Not sent", async () => {
  const { textarea, form } = setupList();
  const listGet = api.get;
  // The channel's latest page, read again while the send waits: the server has no copy of it.
  api.get = (async (url: string, ...rest: unknown[]) => url.startsWith("/messages/channel/")
    ? { data: { messages: [] }, headers: {} }
    : (listGet as (...args: unknown[]) => unknown)(url, ...rest)) as typeof api.get;
  answers = ["hold"];

  await sendFromBox(textarea, form, "sent during a reload");
  await waitFor(() => assert.ok(rowWithText("sent during a reload")));
  await act(async () => { await useMessageStore.getState().loadMessages(LIST_CHANNEL_ID); });
  assert.equal(rows().length, 1, "the reload kept the row being sent");

  await act(async () => { failHeldSend?.(); });

  await waitFor(() => assert.equal(within(rowWithText("sent during a reload")).queryAllByText("Not sent").length, 1));
  assert.equal(textarea.value, "");
});

  test("a send whose list was dropped while it was in flight comes back into the composer", async () => {
  const { textarea, form } = setupList();
  answers = ["hold"];

  await sendFromBox(textarea, form, "nowhere to show it");
  await waitFor(() => assert.ok(rowWithText("nowhere to show it")));
  act(() => { useMessageStore.setState({ channelMessages: {}, messages: [] }); });

  await act(async () => { failHeldSend?.(); });

  await waitFor(() => assert.equal(textarea.value, "nowhere to show it"));
  assert.equal(rows().length, 0);
});

  test("the server copy of a timed-out send arriving with sync:resume replaces its Not sent row", async () => {
  const { textarea, form } = setupList();
  answers = ["fail"];

  await sendFromBox(textarea, form, "landed after all");
  await waitFor(() => assert.equal(within(rowWithText("landed after all")).queryAllByText("Not sent").length, 1));

  act(() => { useMessageStore.getState().batchAddMessages([serverMessage(posts[0]!)]); });

  await waitFor(() => assert.equal(screen.queryAllByText("Not sent").length, 0));
  assert.equal(rows().length, 1, "one row: the server's");
  assert.equal(useMessageStore.getState().channelMessages[LIST_CHANNEL_ID]!.every((message) => !message.id.startsWith("optimistic-")), true);
});

  test("Retry and Delete name the Not sent line, and the focus goes to the composer when they go", async () => {
  const { textarea, form } = setupList();
  answers = ["fail", "fail"];

  await sendFromBox(textarea, form, "focus after delete");
  await sendFromBox(textarea, form, "focus after retry");
  const deleteButton = await waitFor(() => within(rowWithText("focus after delete")).getByRole("button", { name: "Delete" }));
  const statusLine = document.getElementById(deleteButton.getAttribute("aria-describedby") ?? "");
  assert.equal(statusLine?.textContent, "Not sent");
  assert.equal(within(rowWithText("focus after delete")).getByRole("button", { name: "Retry" }).getAttribute("aria-describedby"), deleteButton.getAttribute("aria-describedby"));

  const composerFrame = screen.getByTestId("composer-frame");
  deleteButton.focus();
  fireEvent.click(deleteButton);
  await waitFor(() => assert.equal(composerFrame.contains(document.activeElement), true, "focus is in the composer, not on the page"));

  const retryButton = within(rowWithText("focus after retry")).getByRole("button", { name: "Retry" });
  retryButton.focus();
  await act(async () => { fireEvent.click(retryButton); });
  await waitFor(() => assert.equal(composerFrame.contains(document.activeElement), true));
});
});
