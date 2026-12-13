import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { AxiosError, AxiosHeaders } from "axios";
import { PanelHeader, PanelTitle } from "@botiverse/raft-ui";
import api from "../src/api/client";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import MessageItem from "../src/components/message/MessageItem";
import { ConversationMessageInput } from "../src/features/composer/ConversationMessageInput";
import { handEditToComposer, messageEditDraftKey, startMessageEdit } from "../src/store/messageEditStore";
import { useMessageStore } from "../src/store/messageStore";
import { applyLocalMessagePatch, subscribeMessageUpdated } from "../src/store/messageUpdatedApply";
import { ChineseIntl } from "./ChineseIntl";
import { CHANNEL, CHANNELS, NO_MENTIONS, OWN_ID, prime, timeline, useHoldOnPhone } from "./MessageDeleteCases";

// Editing your own message (#proj-chat:#55, design "编辑与删除消息" 2a, 2b,
// 2d): the real MessageItem rows of #design and its real bottom composer, as
// 林舟 sees them, behind message_edit_delete_v0. Each state on a desktop
// (1280) and a phone (390), light and dark:
//   menu      the message menu with 编辑 beside 删除 (the phone: the long-press sheet)
//   editing   the desktop's box in the row; the phone's bottom composer under「正在编辑」
//   conflict  another device saved first:「这条消息刚在别的设备上改过。」and its two buttons
//   expired   the window closed at Save: the edit ended, its text in the bottom
//             composer before the draft that was there, the notice above it
//   receipt   saved: "(已编辑)" and the receipt toast (agents only)
//   readonly  posting here was taken away before Save: the edit ended, the toast
//             「你现在不能在这里发言，修改没有保存。」with「复制改好的文字」
// The edit's reads and saves are answered here; nothing is sent. React only, no parity gate.

const STATES = ["menu", "editing", "conflict", "expired", "receipt", "readonly"] as const;
type State = (typeof STATES)[number];
const VARIANTS = ["desktop", "desktop.dark", "phone", "phone.dark"] as const;

export const MESSAGE_EDIT_CASE_IDS = STATES.flatMap((state) => VARIANTS.map((variant) => `components.message.edit.${state}.${variant}`));

export function isMessageEditCase(caseId: string): boolean {
  return MESSAGE_EDIT_CASE_IDS.includes(caseId);
}

const ORIGINAL = "今天的发布窗口改到 15:00，请按这个时间准备回滚脚本。";
const EDITED = "今天的发布窗口改到 16:00，请按这个时间准备回滚脚本。";
const ELSEWHERE = "今天的发布窗口改到 15:30，回滚脚本 15:00 前准备好。";
const DRAFT = "回滚脚本我来写";

/** The server's 403 to a save in a conversation the person can no longer post in. */
function channelReadOnly(): AxiosError {
  const headers = new AxiosHeaders();
  return new AxiosError("Request failed with status code 403", AxiosError.ERR_BAD_REQUEST, { headers }, null, {
    status: 403,
    statusText: "Forbidden",
    headers,
    config: { headers },
    data: { code: "channel_read_only", error: "You can't post in this channel" },
  });
}

/** The edit's read and save, answered as the server does (one case per page, so nothing is put back). */
function answerEdits(state: State) {
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => (
    url.endsWith(`/messages/${OWN_ID}/edit`)
      ? { data: { content: ORIGINAL, bodyRevision: "1", mutableUntil: "2999-01-01T00:00:00.000Z" } }
      : get(url, config as never)
  )) as typeof api.get;
  api.patch = (async () => {
    if (state === "readonly") throw channelReadOnly();
    return { data: { messageId: OWN_ID, bodyRevision: "2", editedAt: "2026-11-27T10:32:00.000Z", readBefore: { agents: 2 } } };
  }) as typeof api.patch;
}

/** The edit each state shows, made as a person would have made it. */
function setUpScene(state: State, phone: boolean, expiredNotice: string) {
  if (state === "menu") return;
  if (state === "expired") useMessageStore.getState().setDraft(CHANNEL.id, DRAFT);
  const edit = startMessageEdit({
    messageId: OWN_ID,
    channelId: CHANNEL.id,
    composerKey: CHANNEL.id,
    surface: phone ? "composer" : "inline",
    text: ORIGINAL,
    windowMinutes: 2,
  });
  useMessageStore.getState().setDraft(messageEditDraftKey(OWN_ID), EDITED);
  if (state === "expired") handEditToComposer(edit, EDITED, expiredNotice);
  // Another device's save arrives once the edit has read its revision.
  if (state === "conflict") {
    window.setTimeout(() => applyLocalMessagePatch(
      { id: OWN_ID, channelId: CHANNEL.id, content: ELSEWHERE, bodyRevision: "2" } as Parameters<typeof applyLocalMessagePatch>[0],
      { expectHit: false },
    ), 400);
  }
}

function MessageEditScene({ state, phone }: { state: State; phone: boolean }) {
  const { formatMessage } = useIntl();
  const [messages, setMessages] = useState(() => timeline("menu"));
  const [ownRow, setOwnRow] = useState<HTMLElement | null>(null);
  const ownRowRef = useCallback((node: HTMLDivElement | null) => {
    setOwnRow(node?.querySelector<HTMLElement>(`#message-${OWN_ID}`) ?? null);
  }, []);
  useHoldOnPhone(ownRow, phone && state === "menu");
  useEffect(() => subscribeMessageUpdated((patch) => {
    setMessages((current) => current.map((message) => (message.id === patch.id ? { ...message, ...patch } : message)));
    return true;
  }), []);

  // Every state but the menu starts from an open edit with the text changed (once: a
  // development double run must not hand the text over twice).
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    setUpScene(state, phone, formatMessage({ id: "message.edit.expired" }, { minutes: 2 }));
  }, [formatMessage, phone, state]);

  return (
    <main className="flex h-dvh flex-col bg-layer-canvas font-display text-foreground" data-visual-case={`components.message.edit.${state}`}>
      <PanelHeader>
        <PanelTitle># design</PanelTitle>
      </PanelHeader>
      <div className="flex flex-1 flex-col justify-end pb-3">
        {messages.map((message) => (
          <div key={message.id} ref={message.id === OWN_ID ? ownRowRef : undefined}>
            <MessageItem message={message} channels={CHANNELS} mentionMap={NO_MENTIONS} />
          </div>
        ))}
      </div>
      <div className="px-3 pb-3">
        <ConversationMessageInput channelId={CHANNEL.id} channelName="design" />
      </div>
    </main>
  );
}

export function MessageEditCase({ caseId }: { caseId: string }) {
  const [, , , state, device] = caseId.split(".");
  useMemo(() => {
    prime();
    answerEdits(state as State);
  }, [state]);
  return (
    <ChineseIntl>
      <LocalizedToastProvider>
        <MessageEditScene state={state as State} phone={device === "phone"} />
      </LocalizedToastProvider>
    </ChineseIntl>
  );
}
