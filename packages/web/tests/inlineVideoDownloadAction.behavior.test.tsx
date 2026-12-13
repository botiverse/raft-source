// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// Inline attachments in a message: the video card's Download action, the attachments-only placeholder,
// and (at the end) the one signed-URL refetch of an inline image that fails to load.
// The inline video card offers its own Download button beside "Open in preview": Raft Desktop hides the
// native <video controls> download menu (crash guard, utils/desktopMediaControls.ts, PR 16000), so the
// card is the direct download entry, in the browser too (#triage:#616). An upload still in flight has neither.
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import api from "../src/api/client";
import ForwardedBundleCard from "../src/components/message/ForwardedBundleCard";
import { resetInlineAttachmentUrlCache } from "../src/components/message/inlineAttachmentUrlCache";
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
  resetInlineAttachmentUrlCache();
  // Tests that need a URL from GET stub it again; the image tests ask POST /attachments/urls only.
  vi.spyOn(api, "get").mockImplementation(async () => ({ data: {} }) as never);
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

// An attachments-only message stores a placeholder ("[1 attachment]", in its
// sender's language) as its content. The attachments are the message: the body
// shows no text for it, whatever language stored it, and keeps text that only
// looks like one when there is nothing attached.
function bodyText(messageId: string): string {
  const body = document.querySelector(`[data-message-selectable][data-message-id="${messageId}"]`);
  assert.equal(body !== null, true, "the message body renders");
  return body?.textContent ?? "";
}

test("an attachments-only message's stored placeholder is not drawn as its body, in any locale", () => {
  vi.spyOn(api, "get").mockImplementation(async () => ({ data: { url: "https://files.example/demo.mp4" } }) as never);
  renderMessage({ ...videoMessage("att-1"), content: "[1 attachment]" } as Message);
  assert.equal(bodyText("msg-1"), "");
  assert.equal(document.querySelector('[data-message-id="msg-1"] p') === null, true, "no empty paragraph");
  cleanup();
  renderMessage({ ...videoMessage("att-1"), content: "[1 个附件]" } as Message);
  assert.equal(bodyText("msg-1"), "");
  assert.equal(screen.queryByRole("button", { name: "Download demo.mp4" }) !== null, true, "the attachment still renders");
});

test("placeholder-looking text without attachments, and words beside attachments, stay in the body", () => {
  vi.spyOn(api, "get").mockImplementation(async () => ({ data: { url: "https://files.example/demo.mp4" } }) as never);
  renderMessage({ ...videoMessage("att-1"), attachments: [], content: "[1 attachment]" } as Message);
  assert.equal(bodyText("msg-1"), "[1 attachment]");
  cleanup();
  renderMessage({ ...videoMessage("att-1"), content: "Here is the demo" } as Message);
  assert.equal(bodyText("msg-1"), "Here is the demo");
});

test("a quote sent with files and no words draws the quote, not the placeholder after it (en and zh)", () => {
  vi.spyOn(api, "get").mockImplementation(async () => ({ data: { url: "https://files.example/demo.mp4" } }) as never);
  for (const placeholder of ["[1 attachment]", "[1 个附件]"]) {
    renderMessage({
      ...videoMessage("att-1"),
      content: `> The banner goes live at nine\n> msg=00000000-0000-4000-8000-000000000001\n\n${placeholder}`,
    } as Message);
    const text = bodyText("msg-1");
    assert.ok(text.includes("The banner goes live at nine"), text);
    assert.equal(text.includes(placeholder), false, text);
    cleanup();
  }
  // Without attachments the same text is the sender's own words and stays.
  renderMessage({
    ...videoMessage("att-1"),
    attachments: [],
    content: "> The banner goes live at nine\n> msg=00000000-0000-4000-8000-000000000001\n\n[1 attachment]",
  } as Message);
  assert.ok(bodyText("msg-1").includes("[1 attachment]"));
});

// An image without a thumbnail (bridged from Slack/Feishu) renders from a signed URL. When its first load
// fails, the tile drops that URL and asks for a fresh one once, staying blank as while loading; only a second
// failure shows the placeholder. Before, the first failure was final until a page refresh (#wg-apps-ux:#62).
type ImageAttachment = { id: string; filename: string; thumbnailUrl?: string | null };

function imageMessage(...images: ImageAttachment[]) {
  return {
    ...videoMessage("att-img"),
    attachments: images.map((image) => ({ mimeType: "image/png", sizeBytes: 1024, thumbnailUrl: null, ...image })),
  } as Message;
}

const shot = { id: "att-img", filename: "shot.png" };

// Serves /attachments/urls; other POSTs (feature flags) are refused and not counted. Each request mints
// `<id>-<n>.png`; a refetch (2nd request) can be held until released, mint the same URL as the 1st, or fail.
function signedUrlServer(refetch: "fresh" | "held" | "same" | "fails" = "fresh") {
  const requests: unknown[] = [];
  const release: Array<() => void> = [];
  vi.spyOn(api, "post").mockImplementation(async (url, body) => {
    if (url !== "/attachments/urls") throw new Error(`unexpected POST ${url}`);
    requests.push(body);
    let n = requests.length;
    if (n === 2 && refetch === "held") await new Promise<void>((resolve) => release.push(resolve));
    if (n === 2 && refetch === "fails") throw new Error("503");
    if (n === 2 && refetch === "same") n = 1;
    const ids = (body as { attachmentIds: string[] }).attachmentIds;
    return { data: { urls: ids.map((id) => ({ id, url: `https://files.example/${id}-${n}.png` })) } } as never;
  });
  return { requests, releaseRefetch: () => release.forEach((resolve) => resolve()) };
}

function galleryImage(filename = "shot.png"): HTMLImageElement | null {
  return document.querySelector<HTMLImageElement>(`img[alt="${filename}"]`);
}

function placeholderCount(): number {
  return screen.queryAllByTestId("gallery-image-placeholder").length;
}

test("an inline image whose signed URL fails to load refetches it once, then shows the placeholder", async () => {
  const server = signedUrlServer("held");
  renderMessage(imageMessage(shot));

  await waitFor(() => assert.equal(galleryImage()?.getAttribute("src"), "https://files.example/att-img-1.png"));
  assert.equal(server.requests.length, 1);

  fireEvent.error(galleryImage() as HTMLImageElement);
  await waitFor(() => assert.equal(server.requests.length, 2));
  assert.deepEqual(server.requests[1], { attachmentIds: ["att-img"] }, "a fresh URL, not the cached one");
  assert.equal(galleryImage()?.classList.contains("invisible"), true, "blank while refetching, no broken glyph");
  assert.equal(placeholderCount(), 0, "no placeholder yet");

  server.releaseRefetch();
  await waitFor(() => assert.equal(galleryImage()?.getAttribute("src"), "https://files.example/att-img-2.png"));
  assert.equal(galleryImage()?.classList.contains("invisible"), false);

  fireEvent.error(galleryImage() as HTMLImageElement);
  await waitFor(() => assert.equal(placeholderCount(), 1));
  assert.equal(galleryImage() === null, true);
  assert.equal(server.requests.length, 2, "one refetch only");
});

test("a refetch that mints the same URL (same second) still loads it again once", async () => {
  const server = signedUrlServer("same");
  renderMessage(imageMessage(shot));
  await waitFor(() => assert.equal(galleryImage()?.getAttribute("src"), "https://files.example/att-img-1.png"));
  const first = galleryImage();

  fireEvent.error(first as HTMLImageElement);
  await waitFor(() => assert.equal(galleryImage() !== first && galleryImage() !== null, true, "a new <img> for the retry"));
  assert.equal(galleryImage()?.getAttribute("src"), "https://files.example/att-img-1.png");
  assert.equal(galleryImage()?.classList.contains("invisible"), false);
  assert.equal(placeholderCount(), 0);

  fireEvent.error(galleryImage() as HTMLImageElement);
  await waitFor(() => assert.equal(placeholderCount(), 1));
  assert.equal(server.requests.length, 2, "one refetch only");
});

test("a refetch that fails shows the placeholder, not a hidden tile", async () => {
  const server = signedUrlServer("fails");
  renderMessage(imageMessage(shot));
  await waitFor(() => assert.equal(galleryImage() !== null, true));

  fireEvent.error(galleryImage() as HTMLImageElement);
  await waitFor(() => assert.equal(placeholderCount(), 1));
  assert.equal(server.requests.length, 2);
});

test("images that fail together refetch in one request", async () => {
  const server = signedUrlServer();
  renderMessage(imageMessage(shot, { id: "att-img-b", filename: "other.png" }));
  await waitFor(() => assert.equal(galleryImage("other.png")?.getAttribute("src"), "https://files.example/att-img-b-1.png"));

  fireEvent.error(galleryImage() as HTMLImageElement);
  fireEvent.error(galleryImage("other.png") as HTMLImageElement);
  await waitFor(() => assert.equal(galleryImage("other.png")?.getAttribute("src"), "https://files.example/att-img-b-2.png"));
  assert.equal(galleryImage()?.getAttribute("src"), "https://files.example/att-img-2.png");
  assert.deepEqual(server.requests, [
    { attachmentIds: ["att-img", "att-img-b"] },
    { attachmentIds: ["att-img", "att-img-b"] },
  ]);
});

test("an inline image drawn from its thumbnail shows the placeholder on a load failure, with no URL request", async () => {
  const server = signedUrlServer();
  renderMessage(imageMessage(shot, { id: "att-thumb", filename: "thumb.png", thumbnailUrl: "https://cdn.example/thumb.png" }));
  await waitFor(() => assert.equal(galleryImage() !== null, true));
  assert.equal(server.requests.length, 1, "the gallery's signed URLs, for shot.png");

  fireEvent.error(galleryImage("thumb.png") as HTMLImageElement);
  await waitFor(() => assert.equal(placeholderCount(), 1));
  assert.equal(galleryImage() !== null, true, "the signed-URL image is untouched");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(server.requests.length, 1, "no refetch for an unsigned thumbnail");
});

test("an inline image drawn from an expiring signed thumbnail refetches once on load failure", async () => {
  const server = signedUrlServer();
  renderMessage(imageMessage({
    id: "att-signed-thumb",
    filename: "signed.png",
    thumbnailUrl: "https://media.raftusercontent.com/v1/a/d/attachments/v2/s/t.webp?exp=1&kid=k&sig=old",
  }));
  await waitFor(() => assert.equal(galleryImage("signed.png") !== null, true));
  assert.equal(server.requests.length, 0, "no initial URL request when signed thumbnailUrl is already present");

  fireEvent.error(galleryImage("signed.png") as HTMLImageElement);
  await waitFor(() => assert.equal(galleryImage("signed.png")?.getAttribute("src"), "https://files.example/att-signed-thumb-1.png"));
  assert.deepEqual(server.requests, [{ attachmentIds: ["att-signed-thumb"] }]);
});

test("a forwarded image whose signed URL fails to load refetches it once, then shows the placeholder", async () => {
  const server = signedUrlServer("held");
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <ForwardedBundleCard
          metadata={{
            kind: "forwarded-bundle",
            forwardedItems: [{
              contentSnapshot: "",
              attachmentPolicy: "projected",
              attachmentSnapshots: [{ id: "att-img", filename: "shot.png", mimeType: "image/png" }],
            }],
          }}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );

  await waitFor(() => assert.equal(galleryImage()?.getAttribute("src"), "https://files.example/att-img-1.png"));
  fireEvent.error(galleryImage() as HTMLImageElement);
  await waitFor(() => assert.equal(server.requests.length, 2));
  assert.equal(galleryImage() === null, true, "the resolving icon shows while refetching");

  server.releaseRefetch();
  await waitFor(() => assert.equal(galleryImage()?.getAttribute("src"), "https://files.example/att-img-2.png"));
  fireEvent.error(galleryImage() as HTMLImageElement);
  await waitFor(() => assert.equal(galleryImage() === null, true));
  assert.equal(server.requests.length, 2, "one refetch only");
});
