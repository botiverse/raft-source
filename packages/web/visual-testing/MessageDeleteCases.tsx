import { useCallback, useEffect, useMemo, useState } from "react";
import { InboxRow } from "../src/features/thread/InboxRow";
import { itemKey } from "../src/features/thread/inboxRowShared";
import type { RowSwipeProps } from "../src/features/thread/inboxRowShared";
import type { ConversationInboxItem as InboxItem } from "../src/store/inboxStore";
import { AxiosError } from "axios";
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios";
import { PanelHeader, PanelTitle } from "@botiverse/raft-ui";
import { MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import api from "../src/api/client";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { DeleteMessageDialog } from "../src/components/message/DeleteMessageDialog";
import { markHiddenForMe, useLocalMessageDeletesApplied } from "../src/components/message/localMessageDeletes";
import MessageItem from "../src/components/message/MessageItem";
import { ConversationMessageInput } from "../src/features/composer/ConversationMessageInput";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { subscribeMessageUpdated } from "../src/store/messageUpdatedApply";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { ThreadSummary } from "../src/store/threadStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";
import { ChineseIntl } from "./ChineseIntl";

// Deleting your own message (#proj-chat:#55, design "编辑与删除消息" 2a, 2c,
// 2d, 2b's marker): the real MessageItem rows of #design as 林舟 (the viewer)
// sees them, behind message_edit_delete_v0. Each state on a desktop (1280) and
// a phone (390), light and dark:
//   menu      the message menu on 林舟's own message within its window (the
//             phone: the long-press sheet, held by a touch the case makes)
//   confirm   Delete's confirm
//   deleted   the one-line notices: 林舟's own ("你删除了这条消息"), 苏禾's
//             ("苏禾 删除了一条消息"), which is a thread root keeping its replies
//   edited    "(已编辑)" after the time, its "编辑于 …" open
// Delete for me and Undo (#proj-chat:#65, design c v8+, Tenny eefc2a74), with
// the "for me" server API answered here (messageMutationClient.ts TODO):
//   menu-other     the menu on 苏禾's message: Delete is there too (for me)
//   confirm        (now) the choice: for everyone (chosen) or for me
//   confirm-closing the window closed while the confirm was open: for everyone
//                  off, "已超过 2 分钟", for me chosen (Artea c_b5edd883)
//   confirm-forme  苏禾's message: only for me, no choice
//   undo           confirmed for everyone: the row is its notice already, the
//                  toast "已删除 · 撤销"; nothing is sent during it
//   undo-forme     confirmed for me: the row has left the list, "已从你这边删除 · 撤销"
//   near-limit     the window ends within the toast's time: sent at once, "已删除" without 撤销
//   failure        the server refuses once the toast is gone: the row comes back, the toast says why
//   sent           after the wait: the DELETE went (answered here), the row is
//                  its notice; no receipt toast (Artea a9739133)
//   hidden         after delete for me: Lumen's message gone; 苏禾's thread root
//                  keeps "你删除了这条消息（只对你）" (the server's placeholder:
//                  no author, avatar, actions or 撤销), its replies under it
//   activity       Activity rows after delete for me (slock#18123): a thread whose
//                  root I hid, one whose latest reply I hid, a channel whose
//                  latest message I hid (nothing visible before it), one as usual
// Quotes of deleted, edited and hidden messages: QuoteStatusCases.tsx.
// React only, no parity gate.

const STATES = [
  "menu", "menu-other", "confirm", "confirm-closing", "confirm-forme", "undo", "undo-forme", "near-limit", "failure",
  "deleted", "hidden", "activity", "sent", "edited",
] as const;
type State = (typeof STATES)[number];
const VARIANTS = ["desktop", "desktop.dark", "phone", "phone.dark"] as const;

export const MESSAGE_DELETE_CASE_IDS = STATES.flatMap((state) => VARIANTS.map((variant) => `components.message.delete.${state}.${variant}`));

export function isMessageDeleteCase(caseId: string): boolean {
  return MESSAGE_DELETE_CASE_IDS.includes(caseId);
}

const SERVER = fixtureData.server;
export const VIEWER_ID = "u-visual-linzhou";
export const CHANNEL: Channel = {
  id: "ch-visual-design",
  name: "design",
  description: null,
  type: "channel",
  createdAt: "2026-11-01T00:00:00.000Z",
} as unknown as Channel;
// The window is the server's; a far end keeps the fixture's message inside it on any day it is shot.
const OPEN_WINDOW = "2999-01-01T00:00:00.000Z";
export const OWN_ID = "msg-visual-del-own";
export const NO_MENTIONS = new Map();
export const CHANNELS = [CHANNEL];

function row(id: string, senderId: string, senderName: string, content: string, at: string, extra: Record<string, unknown> = {}): Message {
  return {
    id,
    channelId: CHANNEL.id,
    senderType: senderId === "agent-visual-lumen" ? "agent" : "user",
    senderId,
    senderName,
    messageType: "chat",
    content,
    createdAt: `2026-11-27T${at}:00.000Z`,
    deletedAt: null,
    reactions: [],
    attachments: [],
    mentions: [],
    mutableUntil: senderId === VIEWER_ID ? OPEN_WINDOW : `2026-11-27T${at}:00.000Z`,
    ...extra,
  } as Message;
}

const DELETED_AT = "2026-11-27T10:32:00.000Z";
const SUHE_THREAD: ThreadSummary = {
  threadChannelId: "thread-visual-del-suhe",
  replyCount: 3,
  lastReplyAt: "2026-11-27T10:28:00.000Z",
  participantIds: [VIEWER_ID, "agent-visual-lumen"],
  unreadCount: 0,
  firstUnreadMessageId: null,
};

/** #design as 林舟 sees it; `menu` (or any state but deleted/edited) is the plain timeline. */
export function timeline(state: State): Message[] {
  const deleted = state === "deleted";
  return [
    row("msg-visual-del-suhe", "u-visual-suhe", "苏禾", "设计稿的第二版我放在置顶里了，大家有空看一下。", "10:24", deleted ? { deletedAt: DELETED_AT, threadId: SUHE_THREAD.threadChannelId } : {}),
    row("msg-visual-del-lumen", "agent-visual-lumen", "Lumen", "收到。我先对照第一版列出改动点，10:40 前发在这里。", "10:26"),
    row("msg-visual-del-first", VIEWER_ID, "林舟", "第一版的图标先别删，回滚时还要用。", "10:29", { mutableUntil: "2026-11-27T10:31:00.000Z" }),
    row(OWN_ID, VIEWER_ID, "林舟", "今天的发布窗口改到 15:00，请按这个时间准备回滚脚本。", "10:31", {
      ...(deleted ? { deletedAt: DELETED_AT } : {}),
      ...(state === "edited" ? { editedAt: "2026-11-27T10:32:00.000Z" } : {}),
    }),
  ];
}

export function prime() {
  useServerStore.setState({ current: { id: SERVER.id, name: SERVER.name, slug: SERVER.slug, avatarUrl: null, role: "member" } } as never);
  useAuthStore.setState({ user: { id: VIEWER_ID, name: "linzhou", displayName: "林舟" } } as never);
  useChannelStore.setState({ channels: [CHANNEL], dmChannels: [] } as never);
  setServerFeatureFlagForTests(SERVER.id, MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, true);
}

function refused(status: number, code: string): AxiosError {
  const config = { headers: {} } as InternalAxiosRequestConfig;
  return new AxiosError("refused", "ERR_BAD_REQUEST", config, null, { status, statusText: "", headers: {}, config, data: { code } } as AxiosResponse);
}

/**
 * The DELETE (for everyone) and PUT …/hidden (for me), answered as the server
 * does, or (failure) refused as past the window;
 * nothing is sent.
 */
function useAnsweredDelete(state: State) {
  useEffect(() => {
    const original = { delete: api.delete, put: api.put };
    api.delete = (async (url: string) => {
      if (state === "failure") throw refused(409, "message_mutation_window_expired");
      return {
        data: { messageId: url.split("/").pop(), deletedAt: DELETED_AT, deletedBy: "author", readBefore: { agents: 2 }, mutationWindowMs: 120_000 },
      };
    }) as typeof api.delete;
    api.put = (async (url: string) => {
      if (!url.endsWith("/hidden")) throw refused(404, "message_not_found");
      return { data: { messageId: url.split("/").at(-2), channelId: CHANNEL.id, hidden: true } };
    }) as typeof api.put;
    return () => {
      api.delete = original.delete;
      api.put = original.put;
    };
  }, [state]);
}

/** The states that open on Delete's confirm (their interactions press on from there). */
const DIALOG_STATES: ReadonlySet<State> = new Set(["confirm", "confirm-closing", "confirm-forme", "undo", "undo-forme", "near-limit", "failure", "sent"]);

/** Press and hold on the row, as a finger does, so the phone's sheet opens (the provider has no touch hold). */
export function useHoldOnPhone(target: HTMLElement | null, enabled: boolean) {
  useEffect(() => {
    if (!enabled || !target) return;
    // A browser without touch events would shoot a plain timeline as "the sheet": fail the case instead.
    if (typeof Touch === "undefined") throw new Error("a phone menu case needs touch events (hasTouch)");
    const rect = target.getBoundingClientRect();
    const touch = new Touch({ identifier: 1, target, clientX: rect.left + 120, clientY: rect.top + 30 });
    const fire = (type: string, touches: Touch[]) => target.dispatchEvent(new TouchEvent(type, {
      bubbles: true, cancelable: true, touches, targetTouches: touches, changedTouches: [touch],
    }));
    fire("touchstart", [touch]);
    const timers = [window.setTimeout(() => fire("touchend", []), 900)];
    // The sheet opens at its compact height, above its last group (Delete): drag it up by
    // its top edge to full height, as a finger would.
    timers.push(window.setTimeout(() => {
      const sheet = document.querySelector<HTMLElement>("[data-testid='message-action-sheet']");
      if (!sheet) return;
      const top = sheet.getBoundingClientRect().top + 12;
      const grip = document.elementFromPoint(window.innerWidth / 2, top) ?? sheet;
      const at = (y: number) => new Touch({ identifier: 2, target: grip, clientX: window.innerWidth / 2, clientY: y });
      const drag = (type: string, y: number, down: boolean) => grip.dispatchEvent(new TouchEvent(type, {
        bubbles: true, cancelable: true, touches: down ? [at(y)] : [], targetTouches: down ? [at(y)] : [], changedTouches: [at(y)],
      }));
      drag("touchstart", top, true);
      const steps = 12;
      for (let step = 1; step <= steps; step += 1) {
        timers.push(window.setTimeout(() => drag("touchmove", top - (420 * step) / steps, true), step * 24));
      }
      timers.push(window.setTimeout(() => drag("touchend", top - 420, false), steps * 24 + 120));
    }, 1300));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [enabled, target]);
}

function sceneTimeline(state: State): Message[] {
  const messages = timeline(state);
  // Delete for me, as the server reads it back: 苏禾's thread root (it has
  // replies) is its placeholder, only these fields (slock#18123).
  if (state === "hidden") {
    return messages.map((message) => (message.id === SUHE_ID
      ? { id: SUHE_ID, channelId: CHANNEL.id, seq: 1, createdAt: message.createdAt, threadId: SUHE_THREAD.threadChannelId, hiddenForMe: true, content: "" } as Message
      : message));
  }
  // The window ends within the Undo toast's time: the delete goes at once.
  if (state === "near-limit") {
    return messages.map((message) => (message.id === OWN_ID
      ? { ...message, mutableUntil: new Date(Date.now() + 4_000).toISOString() } as Message
      : message));
  }
  // The window closes 1.5 s after the confirm opens: the choice turns to "for me" by itself.
  if (state === "confirm-closing") {
    const now = Date.now();
    return messages.map((message) => (message.id === OWN_ID
      ? { ...message, createdAt: new Date(now - 118_500).toISOString(), mutableUntil: new Date(now + 1_500).toISOString() } as Message
      : message));
  }
  // Sent 110 s ago, its window 2 minutes: it still waits for Undo, and the
  // server (its clock a little ahead) refuses it once the toast is gone.
  if (state === "failure") {
    const now = Date.now();
    return messages.map((message) => (message.id === OWN_ID
      ? { ...message, createdAt: new Date(now - 110_000).toISOString(), mutableUntil: new Date(now + 10_000).toISOString() } as Message
      : message));
  }
  return messages;
}

const SUHE_ID = "msg-visual-del-suhe";
/** Delete for me: Lumen's message (it leaves the list; 苏禾's thread root is the server's placeholder). */
const HIDDEN_IDS = ["msg-visual-del-lumen"];

const ignore = () => {};
const OPS_CHANNEL = { ...CHANNEL, id: "ch-visual-ops", name: "ops" } as Channel;
const PHONE_SWIPE: RowSwipeProps = { open: false, onOpenChange: ignore, actions: { hiddenKeys: new Set(), done: ignore, unfollow: ignore, mute: ignore } };

function threadRow(id: string, over: Partial<Extract<InboxItem, { kind: "thread" }>>): InboxItem {
  return {
    kind: "thread",
    threadChannelId: `thread-${id}`,
    parentMessageId: `root-${id}`,
    parentChannelId: CHANNEL.id,
    parentChannelName: "design",
    parentChannelType: "channel",
    parentMessagePreview: "设计稿的第二版我放在置顶里了，大家有空看一下。",
    parentMessageSenderType: "user",
    parentMessageSenderId: "u-visual-suhe",
    latestActivityPreview: "图标我按线性的改了，配色也跟着系统走。",
    latestActivitySenderType: "agent",
    latestActivitySenderId: "agent-visual-lumen",
    latestActivitySenderName: "Lumen",
    latestActivityMessageId: `reply-${id}`,
    latestActivitySeq: "3",
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    replyCount: 3,
    lastActivityAt: "2026-11-27T10:28:00.000Z",
    lastReplyAt: "2026-11-27T10:28:00.000Z",
    unreadCount: 0,
    hasMention: false,
    taskNumber: null,
    taskStatus: null,
    taskClaimedByName: null,
    ...over,
  } as InboxItem;
}

/** Activity as the server sends it to 林舟 after deleting for himself (slock#18123). */
const ACTIVITY_ROWS: InboxItem[] = [
  // 苏禾's thread root, hidden: the row stays, its root preview empty.
  threadRow("root", { hiddenForMe: true, parentMessagePreview: "" }),
  // The latest reply, hidden: its words and sender cleared, its time kept.
  threadRow("reply", { parentMessagePreview: "发布窗口改到 15:00，回滚脚本谁来写？", latestActivityPreview: "", latestActivitySenderId: "", latestActivitySenderName: null }),
  // The channel's latest message, hidden, nothing visible before it: `latestHiddenForMe`, words and sender empty.
  {
    kind: "channel", channelId: "ch-visual-ops", channelName: "ops", channelType: "channel", lastMessageId: "m-ops", latestActivitySeq: "9",
    firstUnreadMessageId: null, firstMentionMessageId: null, lastMessageAt: "2026-11-27T10:20:00.000Z",
    lastMessagePreview: "", lastMessageSenderType: "user", lastMessageSenderId: "", lastMessageSenderName: null, unreadCount: 0, hasMention: false,
    latestHiddenForMe: true,
  } as InboxItem,
  // As usual.
  {
    kind: "channel", channelId: CHANNEL.id, channelName: "design", channelType: "channel", lastMessageId: OWN_ID, latestActivitySeq: "4",
    firstUnreadMessageId: null, firstMentionMessageId: null, lastMessageAt: "2026-11-27T10:31:00.000Z",
    lastMessagePreview: "今天的发布窗口改到 15:00，请按这个时间准备回滚脚本。", lastMessageSenderType: "user", lastMessageSenderId: VIEWER_ID, lastMessageSenderName: "林舟", unreadCount: 0, hasMention: false,
  } as InboxItem,
];

function ActivityScene({ phone }: { phone: boolean }) {
  return (
    <main className="flex h-dvh flex-col bg-layer-canvas font-display text-foreground" data-visual-case="components.message.delete.activity">
      <div className="flex flex-col gap-0.5 py-2">
        {ACTIVITY_ROWS.map((item) => (
          <InboxRow
            key={itemKey(item)}
            item={item}
            swipe={phone ? PHONE_SWIPE : undefined}
            filter="all"
            searchQuery=""
            onOpen={ignore}
            onDone={ignore}
            onContextMenu={ignore}
            onLongPress={ignore}
          />
        ))}
      </div>
    </main>
  );
}

function MessageDeleteScene({ state, phone }: { state: State; phone: boolean }) {
  const [stored, setMessages] = useState(() => sceneTimeline(state));
  const withThread = state === "deleted" || state === "hidden";
  const keepThreadRoot = useCallback((message: Message) => withThread && message.id === SUHE_ID, [withThread]);
  // As a conversation's list: deletes waiting for Undo read as deleted, hidden ones leave.
  const messages = useLocalMessageDeletesApplied(stored, keepThreadRoot);
  const dialogTarget = stored.find((message) => message.id === (state === "confirm-forme" ? SUHE_ID : OWN_ID))!;
  const [dialogOpen, setDialogOpen] = useState(DIALOG_STATES.has(state));
  const holdId = state === "menu-other" ? SUHE_ID : OWN_ID;
  const [heldRow, setHeldRow] = useState<HTMLElement | null>(null);
  const heldRowRef = useCallback((node: HTMLDivElement | null) => {
    setHeldRow(node?.querySelector<HTMLElement>(`#message-${holdId}`) ?? null);
  }, [holdId]);
  const closeDialog = useCallback(() => setDialogOpen(false), []);
  useHoldOnPhone(heldRow, phone && (state === "menu" || state === "menu-other"));
  // The rows follow the store's patches, as a conversation's list does.
  useEffect(() => subscribeMessageUpdated((patch) => {
    setMessages((current) => current.map((message) => (message.id === patch.id ? { ...message, ...patch } : message)));
    return true;
  }), []);

  return (
    <main className="flex h-dvh flex-col bg-layer-canvas font-display text-foreground" data-visual-case={`components.message.delete.${state}`}>
      <PanelHeader>
        <PanelTitle># design</PanelTitle>
      </PanelHeader>
      <div className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden pb-3">
        {messages.map((message) => (
          <div key={message.id} ref={message.id === holdId ? heldRowRef : undefined}>
            <MessageItem
              message={message}
              channels={CHANNELS}
              mentionMap={NO_MENTIONS}
              threadSummary={message.id === SUHE_ID && withThread ? SUHE_THREAD : undefined}
            />
          </div>
        ))}
      </div>
      {/* The real composer: toasts sit just above it, as in a conversation. */}
      <div className="px-3 pb-3">
        <ConversationMessageInput channelId={CHANNEL.id} channelName="design" />
      </div>
      {dialogOpen ? (
        <DeleteMessageDialog
          message={dialogTarget}
          senderName={state === "confirm-forme" ? "苏禾" : "林舟"}
          forEveryone={state !== "confirm-forme"}
          onClose={closeDialog}
        />
      ) : null}
    </main>
  );
}

export function MessageDeleteCase({ caseId }: { caseId: string }) {
  const [, , , state, device] = caseId.split(".");
  useMemo(() => {
    prime();
    if (state === "activity") useChannelStore.setState({ channels: [CHANNEL, OPS_CHANNEL], dmChannels: [], loungeChannels: [], channelActivity: {} } as never);
    if (state === "hidden") HIDDEN_IDS.forEach(markHiddenForMe);
  }, [state]);
  useAnsweredDelete(state as State);
  return (
    <ChineseIntl>
      <LocalizedToastProvider>
        {state === "activity"
          ? <ActivityScene phone={device === "phone"} />
          : <MessageDeleteScene state={state as State} phone={device === "phone"} />}
      </LocalizedToastProvider>
    </ChineseIntl>
  );
}
