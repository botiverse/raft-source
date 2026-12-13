// Deleting your own message (#proj-chat:#55): who is offered Delete, how a
// deleted message is worded, and that edit/delete facts survive a later copy
// of the message that lacks them.
process.env.TZ = "UTC";

import "./helpers/memoryLocalStorage";
import assert from "node:assert/strict";

import api from "../src/api/client";
import { AxiosError } from "axios";
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios";
import type { ToastCommands } from "@botiverse/raft-ui";
import {
  applyLocalMessageDeletes,
  useLocalMessageDeletes,
} from "../src/components/message/localMessageDeletes";
import {
  MESSAGE_DELETE_SEND_MARGIN_MS,
  MESSAGE_DELETE_UNDO_MS,
  flushMessageDelete,
  endMessageDeletesForSignOut,
  isMessageDeletePending,
  sendsDeleteAtOnce,
  startMessageDelete,
  undoAllMessageDeletes,
  undoMessageDelete,
} from "../src/components/message/messageDeleteUndo";
import {
  canDeleteForEveryone,
  canEditMessage,
  canHideForMe,
  deletedByOf,
  editedAtOf,
  mutationWindowMinutes,
} from "../src/components/message/messageMutation";
import {
  beginMessageEdit,
  deleteMessageForEveryone,
  hideMessageForMe,
  MessageMutationError,
  saveMessageEdit,
} from "../src/components/message/messageMutationClient";
import { applyMessageHiddenForMe, readHiddenForMe } from "../src/components/message/messageHiddenForMe";
import {
  endMessageEdit,
  handEditToComposer,
  mergeHandoffIntoDraft,
  startMessageEdit,
  subscribeComposerHandoff,
  useMessageEditStore,
} from "../src/store/messageEditStore";
import { mergeIncomingMessage, useMessageStore } from "../src/store/messageStore";
import { savedThreadRowsOverServed } from "../src/store/inboxItem";
import { useServerStore } from "../src/store/serverStore";
import { useThreadStore } from "../src/store/threadStore";
import { refreshQuotesNaming } from "../src/store/messageUpdatedApply";
import type { InboxItem } from "../src/store/inboxStore";
import type { Message } from "../src/store/messageStore";

const SENT = "2026-12-02T09:00:00.000Z";
const SENT_MS = Date.parse(SENT);
const UNTIL = "2026-12-02T09:02:00.000Z";

function own(overrides: Record<string, unknown> = {}): Message {
  return {
    id: "m1",
    channelId: "ch",
    senderType: "user",
    senderId: "me",
    messageType: "chat",
    content: "hello",
    createdAt: SENT,
    deletedAt: null,
    mutableUntil: UNTIL,
    ...overrides,
  } as Message;
}

test("Delete is offered on your own chat message only while the server's window is open", () => {
  assert.equal(canDeleteForEveryone(own(), "me", SENT_MS + 60_000), true, "a minute in");
  assert.equal(canDeleteForEveryone(own(), "me", Date.parse(UNTIL)), false, "at the end of the window");
  assert.equal(canDeleteForEveryone(own(), "me", SENT_MS + 5 * 60_000), false, "after it");
  assert.equal(canDeleteForEveryone(own({ mutableUntil: undefined }), "me", SENT_MS), false, "a server that sends no window");
});

test("Delete is not offered on anyone else's message, a system line, a card, a deleted or a delegated message", () => {
  const now = SENT_MS + 1000;
  assert.equal(canDeleteForEveryone(own(), "someone-else", now), false, "another person's");
  assert.equal(canDeleteForEveryone(own(), null, now), false, "signed out");
  assert.equal(canDeleteForEveryone(own({ senderType: "agent" }), "me", now), false, "an agent with the same id");
  assert.equal(canDeleteForEveryone(own({ messageType: "system" }), "me", now), false, "a system line");
  assert.equal(canDeleteForEveryone(own({ actionMetadata: { kind: "action-card" } }), "me", now), false, "an action card");
  assert.equal(
    canDeleteForEveryone(own({ actionMetadata: { kind: "message-card", revision: 1, card: { root: "r", elements: {} } } }), "me", now),
    false,
    "a message card",
  );
  assert.equal(canDeleteForEveryone(own({ deletedAt: SENT }), "me", now), false, "already deleted");
  assert.equal(
    canDeleteForEveryone(own({ delegatedBy: { id: "a1", name: "Friday", avatarUrl: null, deleted: false } }), "me", now),
    false,
    "sent by your assistant: RFC 077 keeps its own retract",
  );
  assert.equal(
    canDeleteForEveryone(own({ delegatedByAgentId: "a1" }), "me", now),
    false,
    "sent by your assistant, its label not resolved: the server decides on delegatedByAgentId",
  );
});

test("who deleted a message: the server's deletedBy, else the owner for a delegated message and the author otherwise", () => {
  assert.equal(deletedByOf(own()), null, "not deleted");
  assert.equal(deletedByOf(own({ deletedAt: UNTIL, deletedBy: "author" })), "author");
  assert.equal(deletedByOf(own({ deletedAt: UNTIL, deletedBy: "owner" })), "owner");
  assert.equal(deletedByOf(own({ deletedAt: UNTIL })), "author", "no deletedBy yet, not delegated");
  assert.equal(
    deletedByOf(own({ deletedAt: UNTIL, delegatedBy: { id: "a1", name: "Friday", avatarUrl: null, deleted: false } })),
    "owner",
    "no deletedBy yet, delegated (RFC 077)",
  );
});

test("the window's length comes from the message itself, and a bad editedAt reads as not edited", () => {
  assert.equal(mutationWindowMinutes(own()), 2);
  assert.equal(mutationWindowMinutes(own({ mutableUntil: "2026-12-02T09:10:00.000Z" })), 10);
  assert.equal(mutationWindowMinutes(own({ mutableUntil: undefined })), null);
  assert.equal(editedAtOf(own({ editedAt: "2026-12-02T09:01:00.000Z" })), "2026-12-02T09:01:00.000Z");
  assert.equal(editedAtOf(own({ editedAt: "not a time" })), null);
  assert.equal(editedAtOf(own()), null);
});

test("the delete client reads the server's answer and refuses an answer without deletedAt", async () => {
  const original = api.delete;
  try {
    api.delete = (async () => ({ data: { messageId: "m1", deletedAt: UNTIL, deletedBy: "author", readBefore: { agents: 3 } } })) as typeof api.delete;
    assert.deepEqual(await deleteMessageForEveryone("m1"), { deletedAt: UNTIL }, "the agents' read count isn't shown to the author");
    api.delete = (async () => ({ data: { messageId: "m1" } })) as typeof api.delete;
    await assert.rejects(deleteMessageForEveryone("m1"), (error: unknown) => error instanceof MessageMutationError && error.refusal === "unknown");
  } finally {
    api.delete = original;
  }
});

test("a later copy without the edit/delete facts doesn't erase them", () => {
  const known = own({ editedAt: "2026-12-02T09:01:00.000Z", deletedAt: UNTIL, deletedBy: "author" });
  const merged = mergeIncomingMessage(known, { id: "m1", channelId: "ch", content: "x", editedAt: null, deletedBy: null } as Partial<Message> as Message);
  assert.equal(editedAtOf(merged), "2026-12-02T09:01:00.000Z");
  assert.equal(deletedByOf(merged), "author");
  assert.equal((merged as unknown as { deletedBy?: unknown }).deletedBy, "author");
});

// ---- Editing (#proj-chat:#55, design 2b) ----------------------------------

test("a copy with an older bodyRevision never overwrites a newer one; an absent revision is not compared", () => {
  const held = own({ content: "third", bodyRevision: "3", editedAt: "2026-12-02T09:01:30.000Z" });
  const late = { id: "m1", channelId: "ch", content: "second", bodyRevision: "2", editedAt: "2026-12-02T09:01:00.000Z" };
  assert.equal(mergeIncomingMessage(held, late as Partial<Message> as Message), held, "a slow save answer after a newer echo");
  const newer = mergeIncomingMessage(held, { ...late, content: "fourth", bodyRevision: "4" } as Partial<Message> as Message);
  assert.equal(newer.content, "fourth");
  const unversioned = mergeIncomingMessage(held, { id: "m1", channelId: "ch", content: "from a list" } as Partial<Message> as Message);
  assert.equal(unversioned.content, "from a list", "a copy without a revision still applies");
});

test("Edit is offered where Delete is, until this client knows the message was edited ten times", () => {
  const now = SENT_MS + 1000;
  assert.equal(canEditMessage(own(), "me", now, 10), true);
  assert.equal(canEditMessage(own({ bodyRevision: "10" }), "me", now, 10), true, "nine edits so far");
  assert.equal(canEditMessage(own({ bodyRevision: "11" }), "me", now, 10), false, "ten edits");
  assert.equal(canEditMessage(own({ delegatedBy: { id: "a1", name: "Friday", avatarUrl: null, deleted: false } }), "me", now, 10), false, "sent by your assistant");
  assert.equal(canEditMessage(own({ actionMetadata: { kind: "action-card" } }), "me", now, 10), false, "a card");
  assert.equal(canEditMessage(own(), "me", Date.parse(UNTIL), 10), false, "past the window");
});

test("the edit client reads the server's copy and revision, and a save's answer", async () => {
  const originalGet = api.get;
  const originalPatch = api.patch;
  try {
    api.get = (async () => ({ data: { content: "hi", bodyRevision: 3, mutableUntil: UNTIL } })) as typeof api.get;
    assert.deepEqual(await beginMessageEdit("m1"), { content: "hi", bodyRevision: "3", mutableUntil: UNTIL });
    api.get = (async () => ({ data: { content: "hi" } })) as typeof api.get;
    await assert.rejects(beginMessageEdit("m1"), (error: unknown) => error instanceof MessageMutationError && error.refusal === "unknown");

    let sent: unknown;
    api.patch = (async (_url: string, body: unknown) => {
      sent = body;
      return { data: { bodyRevision: "4", editedAt: UNTIL, readBefore: { agents: 0 } } };
    }) as typeof api.patch;
    assert.deepEqual(await saveMessageEdit("m1", { content: "x", expectedRevision: "3", requestId: "r1" }), { bodyRevision: "4", editedAt: UNTIL });
    assert.deepEqual(sent, { content: "x", expectedRevision: "3", requestId: "r1" });
  } finally {
    api.get = originalGet;
    api.patch = originalPatch;
  }
});

test("a refused save carries what the UI needs: the current text on a conflict, the wait when too fast", async () => {
  const originalPatch = api.patch;
  const refuse = (status: number, data: unknown, headers: Record<string, string> = {}) => {
    api.patch = (async () => {
      throw Object.assign(new Error(String(status)), { isAxiosError: true, response: { status, data, headers } });
    }) as typeof api.patch;
  };
  const edit = { content: "x", expectedRevision: "1", requestId: "r" };
  try {
    refuse(409, { code: "message_revision_conflict", bodyRevision: "2", content: "theirs" });
    await assert.rejects(saveMessageEdit("m1", edit), (error: unknown) => (
      error instanceof MessageMutationError && error.refusal === "message_revision_conflict"
      && error.extra.current?.content === "theirs" && error.extra.current.bodyRevision === "2"
    ));
    refuse(429, { code: "rate_limited" }, { "retry-after": "60" });
    await assert.rejects(saveMessageEdit("m1", edit), (error: unknown) => (
      error instanceof MessageMutationError && error.refusal === "rate_limited" && error.extra.retryAfterSeconds === 60
    ));
    refuse(403, { code: "channel_read_only" });
    await assert.rejects(saveMessageEdit("m1", edit), (error: unknown) => error instanceof MessageMutationError && error.refusal === "channel_read_only");
    refuse(400, { code: "something_new" });
    await assert.rejects(saveMessageEdit("m1", edit), (error: unknown) => error instanceof MessageMutationError && error.refusal === "unknown");
  } finally {
    api.patch = originalPatch;
  }
});

test("an edit that can't be saved hands its text to the composer before its draft, and only once", () => {
  assert.equal(mergeHandoffIntoDraft("edited", ""), "edited");
  assert.equal(mergeHandoffIntoDraft("edited", "draft"), "edited\n\ndraft");
  const earlier = startMessageEdit({ messageId: "m0", channelId: "ch", composerKey: "ch", surface: "inline", text: "hi", windowMinutes: 2 });
  const edit = startMessageEdit({ messageId: "m1", channelId: "ch", composerKey: "ch", surface: "inline", text: "hello", windowMinutes: 2 });
  assert.equal(useMessageStore.getState().drafts["message-edit:m1"], "hello", "the box's own draft key");
  const taken: string[] = [];
  const stop = subscribeComposerHandoff("ch", (handoff) => taken.push(`${handoff.text}|${handoff.notice}`));
  handEditToComposer(earlier, "hi there", "an earlier edit's late answer");
  endMessageEdit(earlier);
  assert.equal(useMessageEditStore.getState().session?.edit, edit, "a closed edit's late answer leaves the open one alone");
  handEditToComposer(edit, "hello there", "too late");
  stop();
  assert.deepEqual(taken, ["hello there|too late"]);
  assert.equal(useMessageEditStore.getState().session, null, "the edit ended");
  assert.equal(useMessageStore.getState().drafts["message-edit:m1"], undefined, "its draft is gone");
  assert.deepEqual(useMessageEditStore.getState().handoffs, {}, "taken");
});

// ---- Delete for me and Undo (#proj-chat:#65) --------------------------------

function refusal(status: number, code: string): AxiosError {
  const config = { headers: {} } as InternalAxiosRequestConfig;
  return new AxiosError(code, "ERR_BAD_REQUEST", config, null, { status, statusText: "", headers: {}, config, data: { code } } as AxiosResponse);
}

/**
 * The toast commands as the provider runs them, recording what was shown: an
 * id already showing changes that toast in place and starts its time again;
 * a toast closes when its time is up, unless `paused` (pointer or focus on
 * it). `close(id)` closes one as the provider would (onClose).
 */
function recordingToasts() {
  type Shown = { id: string; kind: string; title: string; action?: string; onClose?: () => void; onAction?: () => void; open: boolean; timer?: ReturnType<typeof setTimeout> };
  const shown: Shown[] = [];
  let paused = false;
  const close = (id: string) => {
    const toast = shown.find((item) => item.id === id && item.open);
    if (!toast) return;
    toast.open = false;
    clearTimeout(toast.timer);
    toast.onClose?.();
  };
  const schedule = (toast: Shown, timeout: number | undefined) => {
    clearTimeout(toast.timer);
    if (timeout && !paused) toast.timer = setTimeout(() => close(toast.id), timeout);
  };
  const add = (kind: string) => (title: string, options?: { id?: string; timeout?: number; action?: { label: unknown; onClick?: unknown }; onClose?: () => void }) => {
    const fields = {
      kind, title,
      action: options?.action ? String(options.action.label) : undefined,
      onClose: options?.onClose,
      onAction: options?.action?.onClick as (() => void) | undefined,
    };
    const existing = options?.id ? shown.find((item) => item.id === options.id && item.open) : undefined;
    if (existing) {
      Object.assign(existing, fields);
      schedule(existing, options?.timeout);
      return existing.id;
    }
    // The provider shows one at a time: a newer toast pushes the open one out.
    for (const item of shown) if (item.open) close(item.id);
    const toast: Shown = { id: options?.id ?? `t${shown.length + 1}`, ...fields, open: true };
    shown.push(toast);
    schedule(toast, options?.timeout);
    return toast.id;
  };
  const toast = {
    info: add("info"), success: add("success"), warning: add("warning"), error: add("error"),
    add: () => "", dismiss: (id?: string) => { if (id) close(id); },
  } as unknown as ToastCommands;
  return {
    shown,
    toast,
    open: () => shown.filter((item) => item.open),
    /** Pointer or focus on the toast: its time stops (the provider's pause). */
    pause: () => {
      paused = true;
      for (const item of shown) clearTimeout(item.timer);
    },
  };
}

/** The ids as they are, a count after its id (`message.delete.doneManyTitle:2`). */
const formatMessage = ((descriptor: { id: string }, values?: { count?: number }) => (
  values?.count !== undefined ? `${descriptor.id}:${values.count}` : descriptor.id
)) as never;

function resetLocalDeletes() {
  useLocalMessageDeletes.setState({ forEveryone: {}, hiddenForMe: {}, rowToast: {} });
}

test("Delete for me is offered on any message one can see but a system line or one already deleted", () => {
  assert.equal(canHideForMe(own({ senderId: "someone-else" })), true, "someone else's");
  assert.equal(canHideForMe(own({ mutableUntil: SENT })), true, "your own, past the window");
  assert.equal(canHideForMe(own({ messageType: "system" })), false);
  assert.equal(canHideForMe(own({ deletedAt: UNTIL })), false);
});

test("a delete for everyone close to its window's end skips the Undo wait; one for me never does", () => {
  const until = Date.parse(UNTIL);
  assert.equal(sendsDeleteAtOnce(own(), "everyone", until - 60_000), false, "a minute left");
  assert.equal(sendsDeleteAtOnce(own(), "everyone", until - 4_000), true, "less than the toast's time left");
  assert.equal(sendsDeleteAtOnce(own(), "me", until + 60_000), false, "for me has no window");
});

test("the lists show this device's deletes: waiting ones as deleted, hidden ones gone but a kept thread root", () => {
  const rows = [own({ id: "a" }), own({ id: "b" }), own({ id: "c" })];
  const state = { forEveryone: { a: UNTIL }, hiddenForMe: { b: true as const, c: true as const } };
  const shown = applyLocalMessageDeletes(rows, state, (message) => message.id === "c");
  assert.deepEqual(shown.map((message) => [message.id, message.deletedAt]), [["a", UNTIL], ["c", null]]);
  assert.equal(applyLocalMessageDeletes(rows, { forEveryone: {}, hiddenForMe: {} }), rows, "nothing applies: the same array");
});

test("a confirmed delete changes this device at once and is sent only once its Undo toast is gone", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const original = api.delete;
  const sent: string[] = [];
  try {
    resetLocalDeletes();
    api.delete = (async (url: string) => {
      sent.push(url);
      return { data: { deletedAt: UNTIL } };
    }) as typeof api.delete;
    const { shown, toast } = recordingToasts();
    startMessageDelete(own({ id: "m-undo" }), "everyone", { toast, formatMessage }, SENT_MS + 10_000);
    assert.ok(useLocalMessageDeletes.getState().forEveryone["m-undo"], "the row reads as deleted at once");
    assert.equal(shown[0]?.title, "message.delete.doneTitle");
    assert.equal(shown[0]?.action, "message.delete.undo");
    vi.advanceTimersByTime(MESSAGE_DELETE_UNDO_MS - 1);
    assert.deepEqual(sent, [], "nothing is sent while Undo is open");
    vi.advanceTimersByTime(1);
    await vi.waitFor(() => assert.deepEqual(sent, ["/messages/m-undo"]));
    await vi.waitFor(() => assert.equal(useLocalMessageDeletes.getState().forEveryone["m-undo"], undefined, "the server's deletedAt took over"));

    startMessageDelete(own({ id: "m-back" }), "me", { toast, formatMessage }, SENT_MS + 10_000);
    assert.equal(useLocalMessageDeletes.getState().hiddenForMe["m-back"], true);
    undoMessageDelete("m-back");
    vi.advanceTimersByTime(MESSAGE_DELETE_UNDO_MS * 2);
    assert.equal(useLocalMessageDeletes.getState().hiddenForMe["m-back"], undefined, "Undo brings it back");
    assert.deepEqual(sent, ["/messages/m-undo"], "and nothing was sent for it");
  } finally {
    api.delete = original;
    vi.useRealTimers();
    resetLocalDeletes();
  }
});

test("near the window's end it is sent at once without Undo; a refusal puts the row back and says why", async () => {
  const original = api.delete;
  try {
    resetLocalDeletes();
    api.delete = (async () => { throw refusal(409, "message_mutation_window_expired"); }) as typeof api.delete;
    const { shown, toast } = recordingToasts();
    startMessageDelete(own({ id: "m-late" }), "everyone", { toast, formatMessage }, Date.parse(UNTIL) - 2_000);
    assert.equal(shown[0]?.title, "message.delete.doneTitle");
    assert.equal(shown[0]?.action, undefined, "no Undo");
    await vi.waitFor(() => assert.equal(shown[1]?.kind, "warning"));
    assert.equal(shown[1]?.title, "message.delete.windowExpired");
    assert.equal(useLocalMessageDeletes.getState().forEveryone["m-late"], undefined, "the row is back");
  } finally {
    api.delete = original;
    resetLocalDeletes();
  }
});

/** Answers a delete for everyone and a hide for me as the server does, recording each request's path. */
function answerDeletes(sent: string[]) {
  const original = { delete: api.delete, put: api.put };
  api.delete = (async (url: string) => {
    sent.push(url);
    return { data: { deletedAt: UNTIL } };
  }) as typeof api.delete;
  api.put = (async (url: string) => {
    sent.push(url);
    return { data: { messageId: url.split("/")[2], channelId: "ch", hidden: true } };
  }) as typeof api.put;
  return () => {
    api.delete = original.delete;
    api.put = original.put;
  };
}

const iso = (ms: number) => new Date(ms).toISOString();

test("consecutive deletes share one Undo toast: it counts them, its time starts again with each, and its Undo brings them all back", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const sent: string[] = [];
  const restore = answerDeletes(sent);
  try {
    resetLocalDeletes();
    const { toast, open } = recordingToasts();
    const now = SENT_MS + 10_000;
    startMessageDelete(own({ id: "m-a" }), "everyone", { toast, formatMessage }, now);
    assert.equal(open()[0]?.title, "message.delete.doneTitle", "one: the single message's words");
    vi.advanceTimersByTime(4_000);
    startMessageDelete(own({ id: "m-b" }), "me", { toast, formatMessage }, now + 4_000);
    assert.equal(open().length, 1, "one toast, not one pushing the other out");
    assert.equal(open()[0]?.title, "message.delete.doneManyTitle:2");
    assert.equal(open()[0]?.action, "message.delete.undo");
    vi.advanceTimersByTime(MESSAGE_DELETE_UNDO_MS - 1);
    assert.deepEqual(sent, [], "its time started again with the second delete");
    open()[0]?.onAction?.();
    assert.equal(open().length, 0, "Undo closes it");
    assert.deepEqual(useLocalMessageDeletes.getState().forEveryone, {}, "both back");
    assert.deepEqual(useLocalMessageDeletes.getState().hiddenForMe, {});
    vi.advanceTimersByTime(MESSAGE_DELETE_UNDO_MS * 2);
    assert.deepEqual(sent, [], "nothing was sent for either");

    startMessageDelete(own({ id: "m-c" }), "everyone", { toast, formatMessage }, now);
    startMessageDelete(own({ id: "m-d" }), "me", { toast, formatMessage }, now);
    vi.advanceTimersByTime(MESSAGE_DELETE_UNDO_MS);
    await vi.waitFor(() => assert.deepEqual([...sent].sort(), ["/messages/m-c", "/messages/m-d/hidden"], "its time up: both go"));
  } finally {
    undoAllMessageDeletes();
    restore();
    vi.useRealTimers();
    resetLocalDeletes();
  }
});

test("a paused Undo toast keeps its deletes past its time; each delete for everyone still goes on its own before its window ends and leaves the count", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const sent: string[] = [];
  const restore = answerDeletes(sent);
  try {
    resetLocalDeletes();
    const { toast, open, pause } = recordingToasts();
    const now = SENT_MS + 60_000;
    // Their windows end 60 s and 40 s from now.
    startMessageDelete(own({ id: "e-60" }), "everyone", { toast, formatMessage }, now);
    startMessageDelete(own({ id: "e-40", mutableUntil: iso(now + 40_000) }), "everyone", { toast, formatMessage }, now);
    startMessageDelete(own({ id: "me" }), "me", { toast, formatMessage }, now);
    // The pointer, or a keyboard user's focus, is on the toast.
    pause();
    vi.advanceTimersByTime(30_000);
    assert.deepEqual(sent, [], "nothing goes while it is paused");
    assert.ok(isMessageDeletePending("me"));
    assert.equal(open()[0]?.title, "message.delete.doneManyTitle:3");

    vi.advanceTimersByTime(40_000 - MESSAGE_DELETE_SEND_MARGIN_MS - 30_000);
    await vi.waitFor(() => assert.deepEqual(sent, ["/messages/e-40"], "the one whose window ends first goes before it does"));
    assert.equal(open().length, 1, "the toast stays for the others");
    assert.equal(open()[0]?.title, "message.delete.doneManyTitle:2");

    vi.advanceTimersByTime(20_000);
    await vi.waitFor(() => assert.deepEqual(sent, ["/messages/e-40", "/messages/e-60"]));
    assert.equal(open()[0]?.title, "message.delete.doneForMeTitle", "one left: its own words");
    assert.ok(isMessageDeletePending("me"), "delete for me has no window: it waits for the toast");
    flushMessageDelete("me");
    assert.equal(open().length, 0, "none left: the toast closes");
    await vi.waitFor(() => assert.deepEqual(sent, ["/messages/e-40", "/messages/e-60", "/messages/me/hidden"]));

    // The only delete in the toast goes before its window ends: the toast goes with it.
    startMessageDelete(own({ id: "e-alone", mutableUntil: iso(now + 20_000) }), "everyone", { toast, formatMessage }, now);
    assert.equal(open().length, 1);
    vi.advanceTimersByTime(20_000 - MESSAGE_DELETE_SEND_MARGIN_MS);
    assert.equal(open().length, 0);
    await vi.waitFor(() => assert.equal(sent.at(-1), "/messages/e-alone"));
  } finally {
    undoAllMessageDeletes();
    restore();
    vi.useRealTimers();
    resetLocalDeletes();
  }
});

test("a refusal for one row waits for the Undo toast rather than pushing out the deletes still waiting in it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const sent: string[] = [];
  const restore = answerDeletes(sent);
  api.delete = (async (url: string) => {
    sent.push(url);
    throw refusal(409, "message_mutation_window_expired");
  }) as typeof api.delete;
  try {
    resetLocalDeletes();
    const { shown, toast, open, pause } = recordingToasts();
    const now = SENT_MS + 90_000;
    startMessageDelete(own({ id: "late", mutableUntil: iso(now + 20_000) }), "everyone", { toast, formatMessage }, now);
    startMessageDelete(own({ id: "keep" }), "me", { toast, formatMessage }, now);
    pause();
    vi.advanceTimersByTime(20_000 - MESSAGE_DELETE_SEND_MARGIN_MS);
    await vi.waitFor(() => assert.equal(useLocalMessageDeletes.getState().forEveryone.late, undefined, "the refused row is back"));
    assert.equal(shown.filter((item) => item.kind === "warning").length, 0, "its toast waits");
    assert.equal(open()[0]?.title, "message.delete.doneForMeTitle", "the Undo toast stays");
    assert.ok(isMessageDeletePending("keep"));
    flushMessageDelete("keep");
    assert.equal(open()[0]?.kind, "warning", "once it is gone, the refusal says why");
    assert.equal(open()[0]?.title, "message.delete.windowExpired");
  } finally {
    undoAllMessageDeletes();
    restore();
    vi.useRealTimers();
    resetLocalDeletes();
  }
});

test("a refusal that waited for the Undo toast is dropped if another server shows once it is gone", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const sent: string[] = [];
  const restore = answerDeletes(sent);
  api.delete = (async (url: string) => {
    sent.push(url);
    throw refusal(409, "message_mutation_window_expired");
  }) as typeof api.delete;
  try {
    resetLocalDeletes();
    useServerStore.setState({ current: { id: "srv-a" } } as never);
    const { shown, toast, open, pause } = recordingToasts();
    const now = SENT_MS + 90_000;
    startMessageDelete(own({ id: "moved-late" }), "everyone", { toast, formatMessage }, now);
    startMessageDelete(own({ id: "moved-keep" }), "me", { toast, formatMessage }, now);
    pause();
    flushMessageDelete("moved-late");
    // Refused while server A still shows: its toast waits for the Undo toast.
    await vi.waitFor(() => assert.equal(useLocalMessageDeletes.getState().forEveryone["moved-late"], undefined, "the refused row is back"));
    assert.equal(shown.filter((item) => item.kind === "warning").length, 0, "its toast waits");
    useServerStore.setState({ current: { id: "srv-b" } } as never);
    flushMessageDelete("moved-keep");
    assert.equal(shown.filter((item) => item.kind === "warning").length, 0, "the Undo toast gone, the refusal doesn't show on server B");
    assert.equal(open().length, 0, "nothing shows");
    assert.equal(useLocalMessageDeletes.getState().rowToast["moved-late"], undefined, "nor does its row keep clear of a toast");
  } finally {
    undoAllMessageDeletes();
    restore();
    useServerStore.setState({ current: null } as never);
    vi.useRealTimers();
    resetLocalDeletes();
  }
});

test("a delete goes to the server it was made on after a switch, and its refusal shows nothing on the other server", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const original = api.delete;
  const servers: unknown[] = [];
  try {
    resetLocalDeletes();
    useServerStore.setState({ current: { id: "srv-a" } } as never);
    api.delete = (async (_url: string, config?: { headers?: Record<string, unknown> }) => {
      servers.push(config?.headers?.["X-Server-Id"]);
      throw refusal(404, "message_not_found");
    }) as typeof api.delete;
    const { shown, toast } = recordingToasts();
    startMessageDelete(own({ id: "sw" }), "everyone", { toast, formatMessage }, SENT_MS + 10_000);
    useServerStore.setState({ current: { id: "srv-b" } } as never);
    vi.advanceTimersByTime(MESSAGE_DELETE_UNDO_MS);
    await vi.waitFor(() => assert.deepEqual(servers, ["srv-a"], "named in the request: not the current server's"));
    await vi.waitFor(() => assert.equal(useLocalMessageDeletes.getState().forEveryone.sw, undefined));
    assert.equal(shown.filter((item) => item.kind === "error").length, 0, "no failure toast on server B");
  } finally {
    undoAllMessageDeletes();
    api.delete = original;
    useServerStore.setState({ current: null } as never);
    vi.useRealTimers();
    resetLocalDeletes();
  }
});

test("signing out sends the waiting deletes at once, with the session's token and the server each was made on", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method?: string; keepalive?: boolean; headers: Record<string, string> }> = [];
  try {
    resetLocalDeletes();
    localStorage.setItem("slock_access_token", "token-1");
    useServerStore.setState({ current: { id: "srv-a" } } as never);
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, method: init.method, keepalive: init.keepalive, headers: init.headers as Record<string, string> });
      return new Response(JSON.stringify({ deletedAt: UNTIL }), { status: 200 });
    }) as typeof fetch;
    const { shown, toast, open } = recordingToasts();
    startMessageDelete(own({ id: "out-1" }), "everyone", { toast, formatMessage }, SENT_MS + 10_000);
    startMessageDelete(own({ id: "out-2" }), "me", { toast, formatMessage }, SENT_MS + 10_000);
    endMessageDeletesForSignOut();
    // Made before the sign-out goes on to clear the session.
    localStorage.removeItem("slock_access_token");
    useServerStore.setState({ current: null } as never);
    assert.deepEqual(requests.map((request) => [request.method, request.url.replace(/^.*\/messages/, "/messages")]), [
      ["DELETE", "/messages/out-1"],
      ["PUT", "/messages/out-2/hidden"],
    ]);
    for (const request of requests) {
      assert.equal(request.keepalive, true, "it outlives what follows");
      assert.equal(request.headers.Authorization, "Bearer token-1");
      assert.equal(request.headers["X-Server-Id"], "srv-a");
    }
    assert.equal(open().length, 0, "the Undo toast went with them");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(shown.length, 1, "nothing shown after");
    assert.equal(isMessageDeletePending("out-2"), false);
  } finally {
    globalThis.fetch = originalFetch;
    localStorage.removeItem("slock_access_token");
    useServerStore.setState({ current: null } as never);
    resetLocalDeletes();
  }
});

test("a thread root hidden or deleted: the replies quoting it in its thread ask for their quotes again too", async () => {
  const original = api.get;
  const requested: string[] = [];
  try {
    useServerStore.setState({ current: { id: "srv-q" } } as never);
    api.get = (async (url: string) => {
      requested.push(url);
      return { data: {} };
    }) as typeof api.get;
    const rootId = "aabbccdd-1111-4222-8333-1234567890ab";
    const quoting = (id: string, channelId: string) => ({ id, channelId, content: "> root words\n> msg=aabbccdd\n\nA reply." }) as Message;
    useMessageStore.setState({
      channelMessages: {
        ch: [own({ id: rootId, channelId: "ch", threadId: "th-root" }), quoting("in-channel", "ch")],
        "th-root": [quoting("in-thread", "th-root")],
      },
    } as never);
    applyMessageHiddenForMe({ messageId: rootId, channelId: "ch", hiddenForMe: true });
    assert.deepEqual([...requested].sort(), ["/messages/in-channel/resolved-quotes", "/messages/in-thread/resolved-quotes"]);

    // A root no longer loaded in its channel: its thread summary names the thread.
    requested.length = 0;
    useMessageStore.setState({ channelMessages: { "th-2": [quoting("in-thread-2", "th-2")] } } as never);
    useThreadStore.setState({ summaries: { [rootId]: { threadChannelId: "th-2" } } } as never);
    refreshQuotesNaming(rootId, "ch");
    assert.deepEqual(requested, ["/messages/in-thread-2/resolved-quotes"]);
  } finally {
    api.get = original;
    useThreadStore.setState({ summaries: {} } as never);
    useMessageStore.setState({ channelMessages: {} } as never);
    useServerStore.setState({ current: null } as never);
    resetLocalDeletes();
  }
});

test("the delete-for-me client PUTs to the message's hidden path with no body and reads the server's answer (slock#18123)", async () => {
  const original = api.put;
  try {
    const sent: unknown[][] = [];
    api.put = (async (...args: unknown[]) => {
      sent.push(args);
      return { data: { messageId: "m1", channelId: "ch1", hidden: true } };
    }) as typeof api.put;
    assert.deepEqual(await hideMessageForMe("m1"), { messageId: "m1", channelId: "ch1" });
    assert.deepEqual(sent, [["/messages/m1/hidden", undefined, undefined]], "no body, the current server");
    api.put = (async () => ({ data: { messageId: "m1", channelId: "ch1", hidden: true, hiddenForMe: true } })) as typeof api.put;
    assert.deepEqual(await hideMessageForMe("m1"), { messageId: "m1", channelId: "ch1", hiddenForMe: true }, "a thread root that keeps its replies");
    api.put = (async () => ({ data: {} })) as typeof api.put;
    await assert.rejects(hideMessageForMe("m1"), (error: unknown) => error instanceof MessageMutationError && error.refusal === "unknown");
    api.put = (async () => { throw refusal(404, "message_not_found"); }) as typeof api.put;
    await assert.rejects(hideMessageForMe("m1"), (error: unknown) => error instanceof MessageMutationError && error.refusal === "message_not_found");
  } finally {
    api.put = original;
  }
  assert.equal(readHiddenForMe({ messageId: "m1", channelId: "ch1" }), null, "not hidden: not this event");
  assert.equal(readHiddenForMe({ messageId: "", channelId: "ch1", hidden: true }), null);
});

test("hidden on any device: a plain hide leaves the lists; a kept thread root turns into the server's placeholder and stays", () => {
  try {
    useMessageStore.setState({ channelMessages: { ch1: [own({ id: "plain", channelId: "ch1" }), own({ id: "root", channelId: "ch1", content: "words" })] } } as never);
    applyMessageHiddenForMe({ messageId: "plain" });
    applyMessageHiddenForMe({ messageId: "root", channelId: "ch1", hiddenForMe: true });
    const stored = useMessageStore.getState().channelMessages.ch1 ?? [];
    const root = stored.find((message) => message.id === "root");
    assert.equal(root?.hiddenForMe, true);
    assert.equal(root?.content, "", "no words kept on this device");
    const shown = applyLocalMessageDeletes(stored, useLocalMessageDeletes.getState());
    assert.deepEqual(shown.map((message) => message.id), ["root"]);
    // A first reply comes live to the message hidden plainly (it had none):
    // its thread summary now counts one (useChannelMessagesShown), so it keeps
    // a row as the muted line, as the server's next read gives its placeholder.
    const withReply = applyLocalMessageDeletes(stored, useLocalMessageDeletes.getState(), (message) => message.id === "plain");
    assert.deepEqual(withReply.map((message) => message.id), ["plain", "root"]);
  } finally {
    useMessageStore.setState({ channelMessages: {} } as never);
    resetLocalDeletes();
  }
});

test("a saved Activity row never brings back the words of a message the answer says was hidden for me (slock#18123)", () => {
  const thread = (overrides: Record<string, unknown>) => ({
    kind: "thread", threadChannelId: "t1", parentMessageId: "root", latestActivityMessageId: "r2", latestActivitySeq: "12",
    latestActivityPreview: "hidden words", latestActivitySenderType: "user", latestActivitySenderId: "u2", replyCount: 2,
    ...overrides,
  }) as unknown as InboxItem;
  const saved = [thread({})];
  // Nothing before it visible: the server's sign, no words, no sender.
  const cleared = thread({ latestActivityPreview: "", latestActivitySenderType: "", latestActivitySenderId: "", latestHiddenForMe: true });
  assert.deepEqual(savedThreadRowsOverServed(saved, [cleared]), [cleared]);
  // The reply before it in its place, at the same position.
  const fallback = thread({ latestActivityMessageId: "r1", latestActivityPreview: "earlier reply", latestActivitySenderId: "u3" });
  assert.deepEqual(savedThreadRowsOverServed(saved, [fallback]), [fallback]);
  // A saved reply the answer has not seen yet still wins.
  const behind = thread({ latestActivityMessageId: "r1", latestActivitySeq: "11", latestActivityPreview: "earlier reply" });
  const [kept] = savedThreadRowsOverServed(saved, [behind]);
  assert.equal((kept as { latestActivityPreview?: string }).latestActivityPreview, "hidden words");
});
