// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// Inline attachments in a message: the video card's Download action, the attachments-only placeholder,
// and (at the end) the one signed-URL refetch of an inline image that fails to load.
// Also (describe "inline video handed to the preview"): a video playing in a message's inline player, opened in the
// large preview from the bar's expand button (#triage:#858): the inline video pauses, the preview goes on from its
// time and plays on, so the two never play at once. Closing the preview leaves the inline video at the preview's
// time, paused. The handoff belongs to that one open: a failed open leaves none, and a file tab never takes one.
// The inline video card offers its own Download button beside "Open in preview": Raft Desktop hides the
// native <video controls> download menu (crash guard, utils/desktopMediaControls.ts, PR 16000), so the
// card is the direct download entry, in the browser too (#triage:#616). An upload still in flight has neither.
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import api from "../src/api/client";
import ForwardedBundleCard from "../src/components/message/ForwardedBundleCard";
import { resetInlineAttachmentUrlCache } from "../src/components/message/inlineAttachmentUrlCache";
import MediaPreviewHost from "../src/components/message/MediaPreviewHost";
import MessageItem from "../src/components/message/MessageItem";
import { VideoPreviewBody } from "../src/components/message/video/VideoPreviewBody";
import { handOffInlineVideo, resetVideoHandoff } from "../src/components/message/video/videoHandoff";
import { useMediaPreviewStore } from "../src/store/mediaPreviewStore";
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

  const download = await screen.findByRole("button", { name: "Download demo.mp4" });
  assert.equal(download.getAttribute("data-message-affordance"), "inline-video-download");
  assert.equal(screen.queryByRole("button", { name: "Open demo.mp4 in preview" }) !== null, true, "the preview button stays");

  fireEvent.click(download);
  await waitFor(() => assert.deepEqual(clicked, ["demo.mp4|https://files.example/demo.mp4"]));
  assert.equal(get.mock.calls.some(([url]) => url === "/attachments/att-1/url?disposition=attachment"), true, "asked for a download URL");
});

test("an optimistic (uploading) video has no Download button", async () => {
  vi.spyOn(api, "get").mockImplementation(async () => ({ data: { url: "blob:x" } }) as never);
  renderMessage(videoMessage("optimistic-att-1"));
  await waitFor(() => assert.equal(document.querySelector('[data-message-affordance="inline-video-preview"]') !== null, true));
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

test("an attachments-only message's stored placeholder is not drawn as its body, in any locale", async () => {
  vi.spyOn(api, "get").mockImplementation(async () => ({ data: { url: "https://files.example/demo.mp4" } }) as never);
  renderMessage({ ...videoMessage("att-1"), content: "[1 attachment]" } as Message);
  assert.equal(bodyText("msg-1"), "");
  assert.equal(document.querySelector('[data-message-id="msg-1"] p') === null, true, "no empty paragraph");
  cleanup();
  renderMessage({ ...videoMessage("att-1"), content: "[1 个附件]" } as Message);
  assert.equal(bodyText("msg-1"), "");
  await screen.findByRole("button", { name: "Download demo.mp4" });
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

// #triage:#855: an image whose URL is still being fetched (a send's HTTP answer, a receiver's first copy:
// no local preview, the thumbnail URL scrubbed) keeps its gallery tile, blank, instead of flashing as a
// file card; it becomes a file card only when the server gives it no URL at all.
function heldUrlServer(answer: "url" | "none") {
  let release = () => {};
  const answered = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(api, "post").mockImplementation(async (url, body) => {
    if (url !== "/attachments/urls") throw new Error(`unexpected POST ${url}`);
    await answered;
    const ids = (body as { attachmentIds: string[] }).attachmentIds;
    return { data: { urls: answer === "url" ? ids.map((id) => ({ id, url: `https://files.example/${id}.png` })) : [] } } as never;
  });
  return { release: () => release() };
}

function imageFileCardCount(): number {
  return document.querySelectorAll('[data-message-affordance="image-preview"]').length;
}

test("an image waiting for its URL is a blank image tile from the first frame, never a file card", async () => {
  const server = heldUrlServer("url");
  renderMessage(imageMessage(shot));
  assert.equal(imageFileCardCount(), 0, "no file card while the URL is fetched");
  assert.equal(screen.queryAllByTestId("gallery-image-pending").length, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(screen.queryAllByTestId("gallery-image-pending").length, 1, "still a tile while the request is out");
  assert.equal(imageFileCardCount(), 0);
  server.release();
  await waitFor(() => assert.equal(galleryImage()?.getAttribute("src"), "https://files.example/att-img.png"));
  assert.equal(screen.queryAllByTestId("gallery-image-pending").length, 0);
  assert.equal(imageFileCardCount(), 0);
});

test("an image the server gives no URL becomes a file card once the answer is in", async () => {
  const server = heldUrlServer("none");
  renderMessage(imageMessage(shot));
  assert.equal(imageFileCardCount(), 0);
  server.release();
  await waitFor(() => assert.equal(imageFileCardCount(), 1));
  assert.equal(screen.queryAllByTestId("gallery-image-pending").length, 0);
});

const handoffMessage = {
  id: "msg-1",
  channelId: "ch-general",
  senderType: "user",
  senderId: "user-1",
  senderName: "Ann",
  content: "",
  createdAt: "2026-11-20T09:00:00.000Z",
  updatedAt: "2026-11-20T09:00:00.000Z",
  reactions: [],
  attachments: [{ id: "att-1", filename: "demo.mp4", mimeType: "video/mp4", sizeBytes: 1024, localPreviewUrl: "blob:demo" }],
  mentions: [],
} as unknown as Message;

/** jsdom plays nothing: a video's paused flag and time are plain fields here, play/pause flip the flag. */
const played: string[] = [];
const paused: string[] = [];
function fakeMedia() {
  const state = new WeakMap<HTMLMediaElement, { paused: boolean; time: number; ready: number }>();
  const of = (el: HTMLMediaElement) => {
    let s = state.get(el);
    if (!s) { s = { paused: true, time: 0, ready: 0 }; state.set(el, s); }
    return s;
  };
  vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(function (this: HTMLMediaElement) { return of(this).paused; });
  vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockImplementation(function (this: HTMLMediaElement) { return of(this).time; });
  vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (this: HTMLMediaElement, t: number) { of(this).time = t; });
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockImplementation(function (this: HTMLMediaElement) { return of(this).ready; });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    of(this).paused = false;
    played.push(this.title);
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    of(this).paused = true;
    paused.push(this.title);
  });
}

describe("inline video handed to the preview", () => {
  beforeEach(() => {
    played.length = 0;
    paused.length = 0;
    resetVideoHandoff();
    fakeMedia();
    vi.spyOn(api, "get").mockImplementation(async () => ({ data: { url: "https://files.example/demo.mp4" } }) as never);
  });

  afterEach(() => {
    act(() => useMediaPreviewStore.getState().close());
  });

  function inlineVideo(): HTMLVideoElement {
    const video = document.querySelector<HTMLVideoElement>('[data-message-affordance="inline-video-preview"] video');
    assert.equal(video !== null, true, "the inline video renders");
    return video as HTMLVideoElement;
  }

  function previewVideo(): HTMLVideoElement {
    const video = document.querySelector<HTMLVideoElement>('[data-message-affordance="video-player"] video');
    assert.equal(video !== null, true, "the preview's video renders");
    return video as HTMLVideoElement;
  }

  /** The message and the app's media preview host (the lightbox), as in the app. */
  async function renderMessageAndHost(): Promise<{ inline: HTMLVideoElement; expand: HTMLElement }> {
    render(
      <MemoryRouter>
        <TestIntlProvider>
          <MessageItem message={handoffMessage} channels={channels} mentionMap={mentionMap} />
          <MediaPreviewHost />
        </TestIntlProvider>
      </MemoryRouter>,
    );
    await waitFor(() => inlineVideo());
    return { inline: inlineVideo(), expand: screen.getByRole("button", { name: "Open demo.mp4 in preview" }) };
  }

  test("opening a playing inline video in the preview pauses it and the preview plays on from its time; closing hands the time back", async () => {
    const { inline, expand } = await renderMessageAndHost();
    void inline.play();
    inline.currentTime = 12.5;
    played.length = 0;

    fireEvent.click(expand);
    assert.equal(inline.paused, true, "the inline video pauses as the preview opens");

    await waitFor(() => previewVideo());
    const big = previewVideo();
    // The preview's video knows its length: then it goes to the time (WebKit drops an earlier write).
    fireEvent.loadedMetadata(big);
    assert.equal(big.currentTime, 12.5, "the preview starts at the inline video's time, not 0:00");
    assert.equal(big.paused, false, "the preview plays on");
    assert.equal(inline.paused, true, "only one video plays");

    big.currentTime = 30;
    act(() => useMediaPreviewStore.getState().close());
    await waitFor(() => assert.equal(document.querySelector('[data-message-affordance="video-player"]') === null, true, "closed"));
    assert.equal(inline.currentTime, 30, "the inline video waits at the preview's time");
    assert.equal(inline.paused, true, "paused");
  });

  test("a preview closed before its video loads leaves the inline video at its own time", async () => {
    const { inline, expand } = await renderMessageAndHost();
    void inline.play();
    inline.currentTime = 12.5;
    fireEvent.click(expand);
    await waitFor(() => previewVideo());
    act(() => useMediaPreviewStore.getState().close());
    await waitFor(() => assert.equal(document.querySelector('[data-message-affordance="video-player"]') === null, true, "closed"));
    assert.equal(inline.currentTime, 12.5, "not rewound to 0:00");
    assert.equal(inline.paused, true);
  });

  test("a paused inline video opens paused at its time", async () => {
    const { inline, expand } = await renderMessageAndHost();
    inline.currentTime = 4;
    fireEvent.click(expand);
    await waitFor(() => previewVideo());
    fireEvent.loadedMetadata(previewVideo());
    assert.equal(previewVideo().currentTime, 4);
    assert.equal(previewVideo().paused, true, "stays paused");
    assert.equal(played.length, 0, "nothing plays by itself");
  });

  test("a second press while the preview loads keeps it playing on", async () => {
    const { inline, expand } = await renderMessageAndHost();
    void inline.play();
    inline.currentTime = 7;
    fireEvent.click(expand);
    fireEvent.click(expand);
    await waitFor(() => previewVideo());
    fireEvent.loadedMetadata(previewVideo());
    assert.equal(previewVideo().currentTime, 7);
    assert.equal(previewVideo().paused, false, "plays on");
  });

  test("an open that fails leaves no handoff, and a file tab never takes one", async () => {
    const { inline, expand } = await renderMessageAndHost();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(api, "get").mockImplementation(async () => { throw new Error("offline"); });
    void inline.play();
    inline.currentTime = 40;
    played.length = 0;
    fireEvent.click(expand);
    await waitFor(() => assert.equal(useMediaPreviewStore.getState().loadingId, null, "the open gave up"));
    vi.spyOn(api, "get").mockImplementation(async () => ({ data: {} }) as never);

    // A later preview of the same file starts at 0:00 and does not play by itself.
    const tab = render(
      <TestIntlProvider>
        <VideoPreviewBody url="https://files.example/demo.mp4" filename="demo.mp4" commentsEnabled={false} attachmentId={null} fileId="att-1" inPreview />
      </TestIntlProvider>,
    );
    fireEvent.loadedMetadata(previewVideo());
    assert.equal(previewVideo().currentTime, 0);
    assert.equal(played.length, 0);
    tab.unmount();

    // A file tab (not the lightbox) leaves a pending handoff to the lightbox.
    inline.currentTime = 9;
    act(() => { handOffInlineVideo("att-1", inline); });
    render(
      <TestIntlProvider>
        <VideoPreviewBody url="https://files.example/demo.mp4" filename="demo.mp4" commentsEnabled={false} attachmentId={null} fileId="att-1" />
      </TestIntlProvider>,
    );
    fireEvent.loadedMetadata(previewVideo());
    assert.equal(previewVideo().currentTime, 0, "the file tab starts as before");
  });
});
