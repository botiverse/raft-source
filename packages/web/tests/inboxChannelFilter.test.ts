import assert from "node:assert/strict";
import {
  itemFilterChannelLabel,
} from "../src/components/thread/inboxChannelFilter";
import type {
  ChannelLike,
} from "../src/components/thread/inboxChannelFilter";
import type { InboxItem } from "../src/store/inboxStore";
import { createIntl } from "react-intl";
import { mergedMessages } from "../src/i18n/messages";

const { formatMessage } = createIntl({ locale: "en", defaultLocale: "en", messages: mergedMessages("en") });

function channelItem(channelId: string, channelName: string, kind: "channel" | "dm" = "channel"): InboxItem {
  return {
    kind,
    channelId,
    channelName,
    channelType: kind === "dm" ? "dm" : "channel",
    lastMessageId: "m1",
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    lastMessageAt: "2026-07-11T00:00:00Z",
    lastMessagePreview: "hi",
    lastMessageSenderType: "user",
    lastMessageSenderId: "u1",
    lastMessageSenderName: "U",
    unreadCount: 0,
    hasMention: false,
  };
}

function threadItem(threadChannelId: string, parentChannelId: string, parentChannelName: string): InboxItem {
  return {
    kind: "thread",
    threadChannelId,
    parentMessageId: "pm",
    parentChannelId,
    parentChannelName,
    parentChannelType: "channel",
    parentMessagePreview: "p",
    parentMessageSenderType: "user",
    parentMessageSenderId: "u1",
    latestActivityPreview: "reply",
    latestActivitySenderType: "user",
    latestActivitySenderId: "u2",
    latestActivityMessageId: "am",
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    replyCount: 1,
    lastActivityAt: "2026-07-11T00:00:00Z",
    lastReplyAt: "2026-07-11T00:00:00Z",
    unreadCount: 1,
    hasMention: false,
    taskNumber: null,
    taskStatus: null,
    taskClaimedByName: null,
  };
}

test("itemFilterChannelLabel resolves DM peer name and parent-channel prefixes", () => {
  const dmChannels: ChannelLike[] = [{ id: "dm-1", name: "fallback", type: "dm", peerDisplayName: "Alice", peerName: "alice" }];
  assert.equal(itemFilterChannelLabel(channelItem("dm-1", "fallback", "dm"), [], dmChannels, formatMessage), "@Alice");
  assert.equal(itemFilterChannelLabel(threadItem("t1", "eng", "engineering"), [], [], formatMessage), "#engineering");
  assert.equal(itemFilterChannelLabel(channelItem("eng", "engineering"), [], [], formatMessage), "#engineering");
  assert.equal(itemFilterChannelLabel(channelItem("lounge-1", "_lounge-kirby-ab12"), [], [], formatMessage), "Lounge", "a Lounge's slug is never shown");
});
