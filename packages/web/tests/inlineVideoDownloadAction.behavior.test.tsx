// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// The inline video card offers its own Download button beside "Open in preview": Raft Desktop hides the
// native <video controls> download menu (crash guard, utils/desktopMediaControls.ts, PR 16000), so the
// card is the direct download entry, in the browser too (#triage:#616). An upload still in flight has neither.
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import api from "../src/api/client";
import MessageItem from "../src/components/message/MessageItem";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const general = { id: "ch-general", name: "general", description: null, type: "channel", createdAt: "2026-11-20T00:00:00.000Z" } as unknown as Channel;
const channels = [general];
const mentionMap = new Map();

function videoMessage(attachmentId: string) {
  return {
    id: "msg-1",
    channelId: "ch-general",
    senderType: "user",
    senderId: "user-1",
    senderName: "Ann",
    content: "",
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-11-20T09:00:00.000Z",
    reactions: [],
    attachments: [{ id: attachmentId, filename: "demo.mp4", mimeType: "video/mp4", sizeBytes: 1024 }],
    mentions: [],
  } as unknown as Message;
}

function renderMessage(message: Message) {
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <MessageItem message={message} channels={channels} mentionMap={mentionMap} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never, serverEpoch: 1 });
  useChannelStore.setState({ channels: [general], dmChannels: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("the inline video card's Download button downloads the attachment", async () => {
  const get = vi.spyOn(api, "get").mockImplementation(async () => ({ data: { url: "https://files.example/demo.mp4" } }) as never);
  const clicked: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(`${this.download}|${this.href}`);
  });
  renderMessage(videoMessage("att-1"));

  const download = screen.getByRole("button", { name: "Download demo.mp4" });
  assert.equal(download.getAttribute("data-message-affordance"), "inline-video-download");
  assert.equal(screen.queryByRole("button", { name: "Open demo.mp4 in preview" }) !== null, true, "the preview button stays");

  fireEvent.click(download);
  await waitFor(() => assert.deepEqual(clicked, ["demo.mp4|https://files.example/demo.mp4"]));
  assert.equal(get.mock.calls.some(([url]) => url === "/attachments/att-1/url?disposition=attachment"), true, "asked for a download URL");
});

test("an optimistic (uploading) video has no Download button", () => {
  vi.spyOn(api, "get").mockImplementation(async () => ({ data: { url: "blob:x" } }) as never);
  renderMessage(videoMessage("optimistic-att-1"));
  assert.equal(screen.queryByRole("button", { name: "Download demo.mp4" }) === null, true, "no download while uploading");
  assert.equal(screen.queryByRole("button", { name: "Open demo.mp4 in preview" }) === null, true, "no preview either");
});
