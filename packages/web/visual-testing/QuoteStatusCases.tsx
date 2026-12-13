import { useEffect, useMemo } from "react";
import { PanelHeader, PanelTitle } from "@botiverse/raft-ui";
import type { ResolvedInlineQuotesMap } from "@botiverse/raft-shared";
import api from "../src/api/client";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import MessageItem from "../src/components/message/MessageItem";
import { ConversationMessageInput } from "../src/features/composer/ConversationMessageInput";
import { useMessageStore } from "../src/store/messageStore";
import type { Message } from "../src/store/messageStore";
import { refreshQuotesOfChangedMessage } from "../src/store/messageUpdatedApply";
import { hydrateLiveMessageResolvedQuotes } from "../src/store/resolvedQuotesHydrationStore";
import { ChineseIntl } from "./ChineseIntl";
import { CHANNEL, CHANNELS, NO_MENTIONS, VIEWER_ID, prime } from "./MessageDeleteCases";

// What a reply shows for each message it quotes (slock#18101, #proj-chat:#64):
// the real MessageItem rows of #design as 林舟 sees them, and the real bottom
// composer. Each state on a desktop (1280) and a phone (390), light and dark:
//   statuses  a list page's copy, as the server projects it for this reader:
//             a quote of a deleted message (「该消息已删除」), a whole quote of an
//             edited message (its current words, no marker), a passage edited
//             out (「引用的内容已修改」, the jump stays), a message this reader
//             can't see and an old quote holding only `msg=…` (「无法查看这条消息」)
//   live      a reply that came over the room broadcast (the server's
//             placeholder where the words go) gets this reader's own answer,
//             then the message it quotes is deleted live and the reply asks
//             again: 「该消息已删除」
// `GET /messages/:id/resolved-quotes` is answered here; nothing is sent. React only, no parity gate.

const STATES = ["statuses", "live"] as const;
type State = (typeof STATES)[number];
const VARIANTS = ["desktop", "desktop.dark", "phone", "phone.dark"] as const;

export const QUOTE_STATUS_CASE_IDS = STATES.flatMap((state) => VARIANTS.map((variant) => `components.message.quote-status.${state}.${variant}`));

export function isQuoteStatusCase(caseId: string): boolean {
  return QUOTE_STATUS_CASE_IDS.includes(caseId);
}

// Ids the `msg=` lines can name (8 hex characters or a UUID).
const Q_DELETED = "5a1e0c3d-7b2f-4e8a-9c41-0d2b6f3e8a01";
const Q_EDITED = "6b2f1d4e-8c3a-4f9b-8d52-1e3c7a4f9b02";
const Q_UNSEEN = "7c3a2e5f-9d4b-4a0c-9e63-2f4d8b5a0c03";
const Q_OLD = "9e5c4a7b-0f6d-4b1e-8f74-3a5e9c6b1d04";
const Q_LIVE = "8d4b3f6a-1a7e-4c2f-9a85-4b6f0d7c2e05";
const DELETED_AT = "2026-11-27T10:32:00.000Z";
const short = (id: string) => id.slice(0, 8);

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
    mutableUntil: `2026-11-27T${at}:00.000Z`,
    ...extra,
  } as Message;
}

function resolved(messageId: string, name: string, type: "user" | "agent", at: string, isPartial: boolean): ResolvedInlineQuotesMap {
  return { 0: { messageId, shortId: short(messageId), author: { name, type }, createdAt: `2026-11-27T${at}:00.000Z`, isPartial } };
}

function status(msgId: string, kind: "deleted" | "edited" | "unavailable") {
  return { 0: { index: 0, msgId, status: kind } };
}

/** A list page's copy for 林舟: the content and fields as the server sends them. */
function statusesTimeline(): Message[] {
  return [
    row(Q_DELETED, "u-visual-suhe", "苏禾", "设计稿的第二版我放在置顶里了，大家有空看一下。", "10:20", { deletedAt: DELETED_AT }),
    row(Q_EDITED, "agent-visual-lumen", "Lumen", "改动点：图标换成线性的；配色跟随系统深浅色。", "10:21", { editedAt: "2026-11-27T10:22:00.000Z" }),
    row("msg-visual-qs-deleted", VIEWER_ID, "林舟", `> (quoted message deleted)\n> msg=${short(Q_DELETED)}\n\n那我先看置顶里的旧版。`, "10:23", {
      quoteStatuses: status(short(Q_DELETED), "deleted"),
    }),
    // The server writes an edited message's current opening into a whole quote: no status.
    row("msg-visual-qs-whole", "u-visual-suhe", "苏禾", `> 改动点：图标换成线性的；配色跟随系统深浅色。\n> msg=${short(Q_EDITED)}\n\n配色这条我同意。`, "10:24", {
      resolvedQuotes: resolved(Q_EDITED, "Lumen", "agent", "10:21", false),
      quoteStatuses: {},
    }),
    row("msg-visual-qs-passage", VIEWER_ID, "林舟", `> (quoted text was edited)\n> msg=${short(Q_EDITED)}\n\n填充版的图标还要吗？`, "10:25", {
      resolvedQuotes: resolved(Q_EDITED, "Lumen", "agent", "10:21", true),
      quoteStatuses: status(short(Q_EDITED), "edited"),
    }),
    row("msg-visual-qs-unseen", "agent-visual-lumen", "Lumen", `> (quoted message unavailable)\n> msg=${short(Q_UNSEEN)}\n\n我按这条更新了发布清单。`, "10:26", {
      quoteStatuses: status(short(Q_UNSEEN), "unavailable"),
    }),
    // An old quote whose words are gone: only its `msg=` line.
    row("msg-visual-qs-bare", "u-visual-suhe", "苏禾", `> msg=${short(Q_OLD)}\n\n这条之前的讨论也算上。`, "10:27"),
  ];
}

const LIVE_REPLY = "msg-visual-qs-live-reply";
const LIVE_WORDS = "回滚脚本放在 ops/rollback.sh，15:00 前跑一遍演练。";
const LIVE_TEXT = "收到，我 14:30 先跑一遍。";

function liveTimeline(): Message[] {
  return [
    row(Q_LIVE, "agent-visual-lumen", "Lumen", LIVE_WORDS, "10:28"),
    // What `message:new` carried: the server's placeholder where the words go, no statuses.
    row(LIVE_REPLY, VIEWER_ID, "林舟", `> (quoted message unavailable)\n> msg=${short(Q_LIVE)}\n\n${LIVE_TEXT}`, "10:29"),
  ];
}

/** The live state's `resolved-quotes`, answered as the server does before and after the quoted message is deleted. */
function answerResolvedQuotes(): () => void {
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => {
    if (!url.endsWith(`/messages/${LIVE_REPLY}/resolved-quotes`)) return get(url, config as never);
    const quoted = useMessageStore.getState().channelMessages[CHANNEL.id]?.find((message) => message.id === Q_LIVE);
    if (quoted?.deletedAt) {
      return { data: { content: `> (quoted message deleted)\n> msg=${short(Q_LIVE)}\n\n${LIVE_TEXT}`, resolvedQuotes: {}, quoteStatuses: status(short(Q_LIVE), "deleted") } };
    }
    return { data: { content: `> ${LIVE_WORDS}\n> msg=${short(Q_LIVE)}\n\n${LIVE_TEXT}`, resolvedQuotes: resolved(Q_LIVE, "Lumen", "agent", "10:28", false), quoteStatuses: {} } };
  }) as typeof api.get;
  return () => {
    api.get = get;
  };
}

function QuoteStatusScene({ state }: { state: State }) {
  const messages = useMessageStore((s) => s.channelMessages[CHANNEL.id]) ?? [];

  useEffect(() => {
    if (state !== "live") return;
    const restore = answerResolvedQuotes();
    const reply = useMessageStore.getState().channelMessages[CHANNEL.id]?.find((message) => message.id === LIVE_REPLY);
    if (reply) hydrateLiveMessageResolvedQuotes(reply);
    // Lumen deletes the quoted message: its row turns into the notice, the reply asks again.
    const timer = window.setTimeout(() => {
      const deleted = { id: Q_LIVE, channelId: CHANNEL.id, deletedAt: DELETED_AT };
      useMessageStore.setState((s) => ({
        channelMessages: {
          ...s.channelMessages,
          [CHANNEL.id]: (s.channelMessages[CHANNEL.id] ?? []).map((message) => (message.id === Q_LIVE ? { ...message, ...deleted } : message)),
        },
      }));
      refreshQuotesOfChangedMessage(deleted);
    }, 900);
    return () => {
      window.clearTimeout(timer);
      restore();
    };
  }, [state]);

  return (
    <main className="flex h-dvh flex-col bg-layer-canvas font-display text-foreground" data-visual-case={`components.message.quote-status.${state}`}>
      <PanelHeader>
        <PanelTitle># design</PanelTitle>
      </PanelHeader>
      <div className="flex flex-1 flex-col justify-end pb-3">
        {messages.map((message) => (
          <MessageItem key={message.id} message={message} channels={CHANNELS} mentionMap={NO_MENTIONS} />
        ))}
      </div>
      <div className="px-3 pb-3">
        <ConversationMessageInput channelId={CHANNEL.id} channelName="design" />
      </div>
    </main>
  );
}

export function QuoteStatusCase({ caseId }: { caseId: string }) {
  const [, , , state] = caseId.split(".");
  useMemo(() => {
    prime();
    useMessageStore.setState((s) => ({
      channelMessages: { ...s.channelMessages, [CHANNEL.id]: state === "live" ? liveTimeline() : statusesTimeline() },
    }));
  }, [state]);
  return (
    <ChineseIntl>
      <LocalizedToastProvider>
        <QuoteStatusScene state={state as State} />
      </LocalizedToastProvider>
    </ChineseIntl>
  );
}
