// #triage:#855: a sent image is drawn as an image from its first frame. The
// later copies of the message (the send's HTTP answer after its socket echo,
// `message:updated` when the thumbnail is made) carry no local preview and no
// thumbnail URL; they must not turn the image into a file card while a server
// URL is fetched.
import "./helpers/memoryLocalStorage";
import assert from "node:assert/strict";

import { mergeIncomingMessage, useMessageStore } from "../src/store/messageStore";
import type { Message, MessageAttachment } from "../src/store/messageStore";
import {
  buildImageInlineFallbackKey,
  isPreviewableImageAttachment,
  shouldRenderImageAsAttachmentChip,
} from "../src/components/message/urlImageFallback";

const BLOB = "blob:http://localhost/sent-image";

function serverAttachment(overrides: Partial<MessageAttachment> = {}): MessageAttachment {
  return { id: "att-1", filename: "photo.png", mimeType: "image/png", sizeBytes: 2048, width: null, height: null, ...overrides };
}

function persisted(attachments: MessageAttachment[]): Message {
  return {
    id: "m1",
    channelId: "ch",
    seq: 7,
    senderType: "user",
    senderId: "u1",
    senderName: "Me",
    messageType: "chat",
    content: "",
    createdAt: "2026-12-15T00:00:00.000Z",
    attachments,
  } as Message;
}

/** What the timeline draws for this attachment with no fallback URL fetched yet. */
function drawnAsFileCard(att: MessageAttachment, pendingIds?: ReadonlySet<string>): boolean {
  return !isPreviewableImageAttachment(att) || shouldRenderImageAsAttachmentChip(att, {}, pendingIds);
}

test("the send's HTTP answer after the echo keeps the local preview and decoded size", () => {
  const echoed = persisted([serverAttachment({ localPreviewUrl: BLOB, width: 800, height: 600 })]);
  const merged = mergeIncomingMessage(echoed, persisted([serverAttachment()]));
  const att = merged.attachments![0];
  assert.equal(att.localPreviewUrl, BLOB);
  assert.equal(att.width, 800);
  assert.equal(att.height, 600);
  assert.equal(drawnAsFileCard(att), false, "still an image, never a file card");
});

test("message:updated (thumbnail made) keeps the local preview; the server's own size wins", () => {
  useMessageStore.setState({
    channelMessages: { ch: [persisted([serverAttachment({ localPreviewUrl: BLOB, width: 800, height: 600 })])] },
  } as never);
  useMessageStore.getState().updateMessage({
    id: "m1",
    channelId: "ch",
    attachments: [serverAttachment({ hasThumbnail: true, width: 1600, height: 1200 })],
  });
  const att = useMessageStore.getState().channelMessages.ch![0].attachments![0];
  assert.equal(att.localPreviewUrl, BLOB);
  assert.equal(att.hasThumbnail, true);
  assert.equal(att.width, 1600);
  assert.equal(drawnAsFileCard(att), false);
  assert.equal(buildImageInlineFallbackKey([att]), "", "no URL fetch needed: the blob draws it");
  useMessageStore.setState({ channelMessages: {} } as never);
});

test("an image without a source yet keeps its tile while its URL is fetched; a card only once none came", () => {
  const att = serverAttachment();
  assert.equal(buildImageInlineFallbackKey([att]), "att-1");
  assert.equal(drawnAsFileCard(att, new Set(["att-1"])), false, "fetching: blank image tile");
  assert.equal(drawnAsFileCard(att, new Set()), true, "answered without a URL: file card");
  assert.equal(drawnAsFileCard(att), true);
});

test("other files keep the copy the server sends", () => {
  const echoed = persisted([serverAttachment({ id: "att-pdf", filename: "a.pdf", mimeType: "application/pdf" })]);
  const incoming = persisted([serverAttachment({ id: "att-pdf", filename: "a.pdf", mimeType: "application/pdf" })]);
  const merged = mergeIncomingMessage(echoed, incoming);
  assert.equal(merged.attachments, incoming.attachments);
});
