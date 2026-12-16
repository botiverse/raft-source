// The image viewer pages with ArrowLeft/ArrowRight and resets its zoom with 0 (#triage:#721). The raft-ui Lightbox
// popup (Base UI's Dialog) is an overlay over the page that stops arrow keys from propagating, so the viewer's shortcut
// layer listens in the capture phase; a key typed in a field is left to the field.
// ⌘W / Ctrl+W while a file preview is open (registry "close-preview", the desktop app's) closes the preview, never
// the workspace tab under it ("close-tab"): the preview (FileViewerShell, here the image viewer) is a modal layer of
// the shortcut registry whose scope is the lightbox's, so the key stops there. With the preview closed, the same key
// is the tab's again (#triage:#727).
// A video's > / < (registry "video-speed") step its playback speed through Raft's own player (raft-ui
// useVideoShortcuts, components/message/video/): with focus in the player (the preview focuses it when it opens), by
// the character typed. A < or > typed in a text field stays typing; the bar's speed button shows the speed.
// The scrubber, the frame steps and the jumps share the video's one seek queue: a `.` while a drag is still seeking
// steps from where the drag goes.
// A video's frame steps use the file's own frame rate from the moment the preview opens (task
// #proj-raft-ui:#364, components/message/video/videoFrameRate.ts): the server reads it from the
// file's headers (GET /attachments/:id/video-info), so `.` and `,` move exactly one frame on a 25 or
// 30 fps file before anything has played. Before, the rate was only measured while playing, and the
// step used 30 fps until then: on a 25 fps file some presses showed the same frame again.
// Paused, the frame a step goes from and the time on the bar are the frame the picture shows
// (raft-ui getCurrentTime, task #proj-raft-ui:#365): on a Mac the clock of a 25 fps file sat just short
// of the edge of the frame already on screen, so the first `.` showed that frame again.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { frameStepTime } from "@botiverse/raft-ui/wip";
import { renderWithIntl } from "./helpers/intl";
import { appShortcutPhase } from "./helpers/shortcutAppPhase";
import ImageLightbox from "../src/components/ImageLightbox";
import { VideoAttachmentPreviewModal } from "../src/components/message/attachmentPreviewSurfaces";
import { VideoPreviewBody } from "../src/components/message/video/VideoPreviewBody";
import { InlineVideoAttachmentCardLoadingPlaceholder } from "../src/components/message/video/DeferredInlineVideoAttachmentCard";
import { fetchVideoFileFrameRate, resetVideoFileFrameRatesForTests } from "../src/components/message/video/videoFrameRate";
import { useShortcut } from "../src/features/shortcuts/useShortcut";
import { useShortcutLayer } from "../src/features/shortcuts/useShortcutLayer";
import { useImageLightboxStore } from "../src/store/imageLightboxStore";
import type { LightboxImage } from "../src/store/imageLightboxStore";

// The video-info read (GET /attachments/:id/video-info); a preview without a fileId never asks.
const api = vi.hoisted(() => {
  const answer = async () => ({ data: {} });
  return { get: vi.fn(answer), patch: vi.fn(answer), post: vi.fn(answer), put: vi.fn(answer), delete: vi.fn(answer) };
});
vi.mock("../src/api/client", () => ({ default: api }));

const images: LightboxImage[] = ["a", "b", "c"].map((name) => ({
  id: `direct:/img/${name}.png`,
  filename: `${name}.png`,
  mimeType: "image/png",
  sizeBytes: 1,
  directUrl: `/img/${name}.png`,
}));

describe("ImageLightbox arrow keys", () => {
  beforeEach(() => {
    renderWithIntl(<ImageLightbox />);
    act(() => useImageLightboxStore.getState().open(images, 0));
  });
  afterEach(() => {
    act(() => useImageLightboxStore.getState().close());
    cleanup();
  });

  // shortcut-test: lightbox:page
  it("ArrowRight and ArrowLeft page from the focused viewer", () => {
    // The viewer moves focus into its popup on open (FileViewerShell's initialFocus).
    const popup = document.querySelector<HTMLElement>('[data-slot="lightbox-content"]')!;
    popup.focus();
    fireEvent.keyDown(popup, { key: "ArrowRight" });
    assert.equal(useImageLightboxStore.getState().currentIndex, 1);
    fireEvent.keyDown(popup, { key: "ArrowLeft" });
    assert.equal(useImageLightboxStore.getState().currentIndex, 0);
  });

  // shortcut-test: lightbox:zoom-reset
  it("0 resets the zoom, and the arrows page again", async () => {
    const popup = document.querySelector<HTMLElement>('[data-slot="lightbox-content"]')!;
    popup.focus();
    const image = await screen.findByTestId("image-lightbox-image");
    // A pinch (a wheel with Ctrl, as a trackpad sends it) zooms in; zoomed, the arrows pan instead of paging.
    fireEvent.wheel(screen.getByTestId("image-lightbox-stage"), { deltaY: -400, ctrlKey: true, clientX: 10, clientY: 10 });
    // (select-none is drawn from the zoom the viewer settled on, once the pinch's momentum ends; the key handler is
    // that render's from the same commit, see "a key pressed right after a commit" below.)
    await waitFor(() => assert.equal(image.classList.contains("select-none"), true, "zoomed in"));
    fireEvent.keyDown(popup, { key: "ArrowRight" });
    assert.equal(useImageLightboxStore.getState().currentIndex, 0, "zoomed: no paging");

    assert.equal(fireEvent.keyDown(popup, { key: "0" }), false, "the viewer took 0");
    await waitFor(() => assert.equal(image.classList.contains("select-none"), false, "back to fit"));
    fireEvent.keyDown(popup, { key: "ArrowRight" });
    assert.equal(useImageLightboxStore.getState().currentIndex, 1, "pages again");
  });

  it("ArrowRight from a header button pages too", () => {
    const button = screen.getAllByRole("button")[0]!;
    button.focus();
    fireEvent.keyDown(button, { key: "ArrowRight" });
    assert.equal(useImageLightboxStore.getState().currentIndex, 1);
  });

  it("an arrow typed in a field stays in the field", () => {
    const input = document.createElement("input");
    document.querySelector('[data-slot="lightbox-content"]')!.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: "ArrowRight" });
    assert.equal(useImageLightboxStore.getState().currentIndex, 0);
    input.remove();
  });

  it("an arrow inside a menu opened over the image stays in the menu", () => {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.tabIndex = -1;
    document.querySelector('[data-slot="lightbox-content"]')!.appendChild(menu);
    menu.focus();
    fireEvent.keyDown(menu, { key: "ArrowRight" });
    assert.equal(useImageLightboxStore.getState().currentIndex, 0);
    menu.remove();
  });
});

// #triage:#746: the viewer drew select-none (zoomed) and ArrowRight still paged, the layer calling the previous render's
// handler until React's passive effects ran (a task later under load). A key pressed right after a commit reaches the
// handler of that commit: here a later sibling's layout effect presses it, before any passive effect.
describe("useShortcutLayer: a key pressed right after a commit", () => {
  afterEach(cleanup);

  it("reaches the handler drawn in that commit, not the previous one", () => {
    const seen: boolean[] = [];
    function Viewer({ zoomed }: { zoomed: boolean }) {
      useShortcutLayer("lightbox", true, { onKey: () => { seen.push(zoomed); return true; }, phase: "capture" });
      return null;
    }
    function PressAfterCommit({ press }: { press: boolean }) {
      useLayoutEffect(() => {
        if (press) fireEvent.keyDown(document.body, { key: "ArrowRight" });
      }, [press]);
      return null;
    }
    const view = render(<><Viewer zoomed={false} /><PressAfterCommit press={false} /></>);
    view.rerender(<><Viewer zoomed={true} /><PressAfterCommit press={true} /></>);
    assert.deepEqual(seen, [true]);
  });
});

/** Ctrl+W (jsdom is not a Mac: ⌘ is Ctrl); true when the app took the key. */
const pressClose = (target: Element) => !fireEvent.keyDown(target, { key: "w", code: "KeyW", ctrlKey: true });

describe("ImageLightbox Ctrl+W over a workspace tab", () => {
  let tabsClosed = 0;
  /**
   * The workspace tabs shell's ⌘W, standing in for the shell: workspace/shell/shellKeys.ts registers "close-tab" the
   * same way, in the same phase (read from shortcutBubblePhaseDebt.ts, so moving the shell's moves this one too).
   */
  function TabsShellCloseKey() {
    useShortcut("close-tab", () => { tabsClosed += 1; }, { phase: appShortcutPhase("src/workspace/shell/shellKeys.ts useShortcut(close-tab)") });
    return null;
  }
  const isOpen = () => useImageLightboxStore.getState().isOpen;

  beforeEach(() => {
    tabsClosed = 0;
    renderWithIntl(<><TabsShellCloseKey /><ImageLightbox /></>);
  });
  afterEach(() => {
    act(() => useImageLightboxStore.getState().close());
    cleanup();
  });

  // shortcut-test: close-preview
  it("Ctrl+W in an open preview closes the preview, not the tab; closed, Ctrl+W is the tab's again", () => {
    act(() => useImageLightboxStore.getState().open(images, 0));
    assert.equal(isOpen(), true);
    // The viewer moves focus into its popup on open (FileViewerShell's initialFocus).
    const popup = document.querySelector<HTMLElement>('[data-slot="lightbox-content"]')!;
    popup.focus();

    let taken = false;
    act(() => { taken = pressClose(popup); });
    assert.equal(taken, true, "the key is taken (the desktop window doesn't close)");
    assert.equal(isOpen(), false, "the preview closed");
    assert.equal(tabsClosed, 0, "the tab under it stays");

    act(() => { taken = pressClose(document.body); });
    assert.equal(taken, true);
    assert.equal(tabsClosed, 1, "with no preview open, the tab closes");
  });

  it("Ctrl+W with the focus fallen to the page body still closes the open preview first", () => {
    act(() => useImageLightboxStore.getState().open(images, 0));
    act(() => { (document.activeElement as HTMLElement | null)?.blur(); });

    act(() => { pressClose(document.body); });
    assert.equal(isOpen(), false, "the preview closed");
    assert.equal(tabsClosed, 0, "the tab under it stays");
  });
});

describe("video speed keys", () => {
  const faster = { key: ">", code: "Period", shiftKey: true };
  const slower = { key: "<", code: "Comma", shiftKey: true };
  const videoTitled = (title: RegExp) => screen.getByTitle(title) as HTMLVideoElement;
  const playerNamed = (name: RegExp) => screen.getByRole("region", { name });

  afterEach(() => {
    cleanup();
  });

  // shortcut-test: video-speed
  it("> and < step the player's speed, and the speed stays for a refreshed source", () => {
    renderWithIntl(<VideoPreviewBody url="/v.mp4" filename="clip.mp4" commentsEnabled={false} attachmentId={null} />);
    const video = videoTitled(/clip\.mp4/);
    const player = playerNamed(/clip\.mp4/);
    player.focus();

    assert.equal(fireEvent.keyDown(player, faster), false, "taken");
    assert.equal(video.playbackRate, 1.25);
    fireEvent.rateChange(video);
    assert.equal(video.defaultPlaybackRate, 1.25, "a refreshed src keeps the speed");
    fireEvent.keyDown(player, faster);
    assert.equal(video.playbackRate, 1.5);
    for (let i = 0; i < 3; i++) fireEvent.keyDown(player, slower);
    assert.equal(video.playbackRate, 0.75);
    // German / AZERTY: an unshifted < on the key left of Y / W.
    fireEvent.keyDown(player, { key: "<", code: "IntlBackslash" });
    assert.equal(video.playbackRate, 0.5);
  });

  it("an open preview focuses its player, so the keys work at once, and only the preview's video changes", () => {
    renderWithIntl(
      <>
        <VideoPreviewBody url="/inline.mp4" filename="inline.mp4" commentsEnabled={false} attachmentId={null} />
        <VideoAttachmentPreviewModal filename="big.mp4" url="/big.mp4" onClose={() => {}} onDownload={() => {}} />
      </>,
    );
    const preview = videoTitled(/big\.mp4/);
    const inline = videoTitled(/inline\.mp4/);
    const player = playerNamed(/big\.mp4/);
    assert.ok(document.activeElement === player, "the preview's player has focus");
    assert.equal(fireEvent.keyDown(player, faster), false, "taken");
    assert.equal(preview.playbackRate, 1.25);
    assert.equal(inline.playbackRate, 1, "the video under the preview stays as it was");
  });

  it("a < or > (or , . k and Space) typed in a text field is typing, not the video's", () => {
    renderWithIntl(<VideoAttachmentPreviewModal filename="big.mp4" url="/big.mp4" onClose={() => {}} onDownload={() => {}} />);
    const preview = videoTitled(/big\.mp4/);
    const commentBox = document.createElement("textarea");
    commentBox.setAttribute("aria-label", "comment");
    playerNamed(/big\.mp4/).appendChild(commentBox);
    commentBox.focus();

    for (const event of [faster, slower, { key: "<", code: "IntlBackslash" }, { key: ",", code: "Comma" }, { key: "k", code: "KeyK" }, { key: " ", code: "Space" }]) {
      assert.equal(fireEvent.keyDown(commentBox, event), true, `${event.key} on ${event.code}: not prevented, so the browser types it into the field`);
    }
    assert.equal(preview.playbackRate, 1, "the speed stays");
    commentBox.remove();
  });
});

// A video preview's comment panel (task #proj-raft-ui:#366): opening and closing it keeps the same <video>, so the
// speed and time the person set stay (raft-design patterns/video.md). The panel and the video are one stable tree
// (attachmentPreviewChrome.tsx, the "video" surface); beside the video from 1024px or below it under that is CSS
// alone, so this one DOM tree is every width's. The panel's comment box sits outside the player region, so a > or <
// typed there is typing, never the player's speed key.
const PANEL_COMPOSER_FIELD = '[data-message-affordance="attachment-comment-composer"] :is([data-testid="composer-textarea"], [contenteditable="true"])';
const PREVIEW_PLAYER = '[data-message-affordance="video-player"]';

function renderCommentedPreview() {
  renderWithIntl(
    <VideoAttachmentPreviewModal
      filename="take-07.mp4"
      url="/take-07.mp4"
      onClose={() => {}}
      onDownload={() => {}}
      comments={{
        attachmentId: "att-video",
        filename: "take-07.mp4",
        commentCount: 0,
        parentMessage: { id: "m-1", channelId: "ch-1", senderId: "u-1", senderType: "user" },
      }}
    />,
  );
  const video = screen.getByTitle(/take-07\.mp4/) as HTMLVideoElement;
  const toggle = () => document.querySelector<HTMLButtonElement>('[data-message-affordance="attachment-preview-mode"]');
  return { video, toggle };
}

/** The panel, by its open state: the composer's aside is inert while it is closed. */
function panelOpen(): boolean {
  const aside = document.querySelector(PANEL_COMPOSER_FIELD)?.closest("aside");
  assert.ok(aside, "the panel's aside");
  return !aside.hasAttribute("inert");
}

/** The video on screen now: the very element of the first render, at the speed and time it was given. */
function assertSameVideo(first: HTMLVideoElement, label: string) {
  const now = screen.getByTitle(/take-07\.mp4/) as HTMLVideoElement;
  assert.ok(now === first, `${label}: the same <video> element`);
  assert.equal(now.playbackRate, 0.75, `${label}: speed 0.75`);
  assert.equal(now.currentTime, 3, `${label}: time 3`);
}

describe("video preview comment panel", () => {
  beforeEach(() => {
    api.get.mockReset();
    api.get.mockImplementation(async (url: string) => {
      if (/^\/attachments\/[^/]+\/comments$/.test(url)) return { data: { comments: [], threadChannelId: "vc-thread", viewer: { canComment: true, reason: "ok" } } };
      if (url.startsWith("/channels/")) return { data: { agents: [], humans: [] } };
      return { data: {} };
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("opening and closing the panel keeps the same video, with its speed and time", async () => {
    const { video, toggle } = renderCommentedPreview();
    video.playbackRate = 0.75;
    video.currentTime = 3;

    await waitFor(() => assert.ok(toggle(), "the Comment button"));
    act(() => { toggle()!.click(); });
    await waitFor(() => assert.ok(document.querySelector(PANEL_COMPOSER_FIELD), "the panel's comment box"));
    assert.equal(panelOpen(), true);
    assertSameVideo(video, "open");

    act(() => { toggle()!.click(); });
    assert.equal(panelOpen(), false);
    assertSameVideo(video, "closed");

    act(() => { toggle()!.click(); });
    assert.equal(panelOpen(), true);
    assertSameVideo(video, "open again");
  });

  it("> and < typed in the panel's comment box are typing, not the video's speed", async () => {
    const { video, toggle } = renderCommentedPreview();
    video.playbackRate = 0.75;

    await waitFor(() => assert.ok(toggle(), "the Comment button"));
    act(() => { toggle()!.click(); });
    const field = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(PANEL_COMPOSER_FIELD);
      assert.ok(found, "the panel's comment box");
      return found;
    });
    const player = document.querySelector<HTMLElement>(PREVIEW_PLAYER)!;
    assert.equal(player.contains(field), false, "the comment box is outside the player region");
    act(() => { field.focus(); });
    for (const key of [">", ">", "<"]) {
      const event = { key, code: key === ">" ? "Period" : "Comma", shiftKey: true };
      assert.equal(fireEvent.keyDown(field, event), true, `${key}: not prevented, so it types into the box`);
    }
    assert.equal(video.playbackRate, 0.75, "the speed stays");
  });
});

describe("video seek queue", () => {
  afterEach(() => {
    cleanup();
  });

  /** A video that seeks like Chromium: a write starts a seek, currentTime reads the target at once, `seeked` lands it. */
  function seekableVideo(video: HTMLVideoElement, duration: number) {
    const writes: number[] = [];
    let time = 0;
    let seeking = false;
    Object.defineProperty(video, "duration", { configurable: true, get: () => duration });
    Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking });
    Object.defineProperty(video, "paused", { configurable: true, get: () => true });
    Object.defineProperty(video, "pause", { configurable: true, value: () => undefined });
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => time,
      set: (next: number) => {
        writes.push(next);
        time = next;
        seeking = true;
      },
    });
    const land = () => {
      seeking = false;
      fireEvent.seeked(video);
    };
    return { writes, land };
  }

  it("a frame step taken while a scrubber drag is still seeking steps from where the drag goes, one write per landed seek", () => {
    renderWithIntl(<VideoAttachmentPreviewModal filename="big.mp4" url="/big.mp4" onClose={() => {}} onDownload={() => {}} />);
    const video = screen.getByTitle(/big\.mp4/) as HTMLVideoElement;
    const player = screen.getByRole("region", { name: /big\.mp4/ });
    const { writes, land } = seekableVideo(video, 20);
    act(() => {
      fireEvent.loadedMetadata(video);
      fireEvent.durationChange(video);
    });
    const slider = screen.getByRole("slider");

    // A drag (by keys: 5 s a step): the first move starts a seek, the next arrives while it is still seeking.
    act(() => { fireEvent.keyDown(slider, { key: "ArrowRight" }); });
    assert.deepEqual(writes, [5], "the first scrubber move writes at once");
    act(() => { fireEvent.timeUpdate(video); });
    act(() => { fireEvent.keyDown(slider, { key: "ArrowRight" }); });
    assert.deepEqual(writes, [5], "a move while seeking waits for the seek to land");
    // `.` while the drag is still seeking: one frame on from where the drag goes (10 s), not from 5 s.
    act(() => { fireEvent.keyDown(player, { key: "." }); });
    assert.deepEqual(writes, [5], "the step waits for the seek in flight too");

    act(() => { land(); });
    act(() => { land(); });

    const stepped = frameStepTime(10, 30, 1);
    assert.equal(video.currentTime, stepped, "the step starts from where the drag goes");
    assert.deepEqual(writes, [5, stepped], "one write per landed seek: the drag, then the step on top of it");
  });
});

/** A paused video that seeks like Chromium: a write starts a seek (`seeking`), `seeked` lands it. Never played. */
function pausedVideo(video: HTMLVideoElement, duration: number) {
  let time = 0;
  let seeking = false;
  Object.defineProperty(video, "duration", { configurable: true, get: () => duration });
  Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking });
  Object.defineProperty(video, "paused", { configurable: true, get: () => true });
  Object.defineProperty(video, "pause", { configurable: true, value: () => undefined });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => time,
    set: (next: number) => {
      time = next;
      seeking = true;
      fireEvent.seeking(video);
    },
  });
  return () => {
    seeking = false;
    fireEvent.seeked(video);
  };
}

/** Frames the player is shown, as requestVideoFrameCallback reports them: `present(fps, n)` plays n frames at fps. */
function frameCallbacks() {
  let pending: Array<(now: number, metadata: { mediaTime: number; presentedFrames: number }) => void> = [];
  let presented = 0;
  let mediaTime = 0;
  Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", {
    configurable: true,
    value(callback: (typeof pending)[number]) { pending.push(callback); return pending.length; },
  });
  Object.defineProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback", { configurable: true, value: () => undefined });
  return {
    present(fps: number, frames: number) {
      for (let i = 0; i < frames; i++) {
        presented += 1;
        mediaTime += 1 / fps;
        const callbacks = pending;
        pending = [];
        act(() => { for (const callback of callbacks) callback(0, { mediaTime, presentedFrames: presented }); });
      }
    },
    restore() {
      delete (HTMLVideoElement.prototype as Partial<{ requestVideoFrameCallback: unknown }>).requestVideoFrameCallback;
      delete (HTMLVideoElement.prototype as Partial<{ cancelVideoFrameCallback: unknown }>).cancelVideoFrameCallback;
    },
  };
}

/** Opens the preview of attachment `fileId` whose file says `frameRate`, before any playback. */
async function openPreview(fileId: string, frameRate: number | null) {
  api.get.mockImplementation(async (url: string) => {
    assert.equal(url, `/attachments/${fileId}/video-info`);
    return { data: { frameRate } };
  });
  renderWithIntl(<VideoAttachmentPreviewModal filename="clip.mp4" url="/clip.mp4" fileId={fileId} onClose={() => {}} onDownload={() => {}} />);
  const video = screen.getByTitle(/clip\.mp4/) as HTMLVideoElement;
  const player = screen.getByRole("region", { name: /clip\.mp4/ });
  const land = pausedVideo(video, 60);
  // The read answers; nothing has played, so nothing was measured.
  await act(async () => {
    fireEvent.loadedMetadata(video);
    fireEvent.durationChange(video);
    await Promise.resolve();
  });
  const press = (key: "." | ",") => {
    act(() => { fireEvent.keyDown(player, { key }); });
    act(() => { land(); });
  };
  const seekTo = (time: number) => {
    act(() => { video.currentTime = time; });
    act(() => { land(); });
  };
  return { video, press, seekTo };
}

/** The frame showing at `time` of a `fps` file. */
const frameAt = (time: number, fps: number) => Math.floor(time * fps + 1e-6);

describe("frame steps before playback", () => {
  beforeEach(() => {
    api.get.mockReset();
    resetVideoFileFrameRatesForTests();
  });
  afterEach(() => {
    cleanup();
  });

  it.each([25, 30])("on a %d fps file, each . is the next frame and each , the one before, from the first press", async (fps) => {
    const { video, press } = await openPreview(`att-${fps}`, fps);
    const frames: number[] = [];
    for (let i = 0; i < 2 * fps; i++) {
      press(".");
      frames.push(frameAt(video.currentTime, fps));
    }
    assert.deepEqual(frames, Array.from({ length: 2 * fps }, (_, i) => i + 1), "one frame per press, none repeated or skipped");
    const back: number[] = [];
    for (let i = 0; i < fps; i++) {
      press(",");
      back.push(frameAt(video.currentTime, fps));
    }
    assert.deepEqual(back, Array.from({ length: fps }, (_, i) => 2 * fps - 1 - i));
  });

  it("uses a 29.97 fps file's exact rate, snapped from what the server read", async () => {
    const ntsc = 30000 / 1001;
    const { video, press } = await openPreview("att-ntsc", 29.97002997);
    for (let i = 1; i <= 120; i++) {
      press(".");
      assert.equal(frameAt(video.currentTime, ntsc), i);
    }
  });

  it("keeps the 30 fps step when the file gives no rate", async () => {
    const { video, press } = await openPreview("att-none", null);
    press(".");
    press(".");
    assert.equal(frameAt(video.currentTime, 30), 2);
  });

  it("reads each attachment once, and asks again after a failed read", async () => {
    api.get.mockResolvedValueOnce({ data: { frameRate: 25 } });
    assert.equal(await fetchVideoFileFrameRate("att-a"), 25);
    assert.equal(await fetchVideoFileFrameRate("att-a"), 25);
    assert.equal(api.get.mock.calls.length, 1);
    api.get.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ data: { frameRate: 24 } });
    assert.equal(await fetchVideoFileFrameRate("att-b"), null);
    assert.equal(await fetchVideoFileFrameRate("att-b"), 24);
  });

  it("uses the rate measured from shown frames when the file gives none, and the file's over a measured one", async () => {
    const frames = frameCallbacks();
    try {
      const silent = await openPreview("att-silent", null);
      // Played five frames and paused on the fifth: the clock is there too.
      frames.present(25, 5);
      silent.seekTo(5 / 25);
      for (let i = 0; i < 6; i++) silent.press(".");
      assert.equal(frameAt(silent.video.currentTime, 25), 11, "measured 25 fps, not 30 (which would be frame 10)");
      cleanup();
      // A 120 fps file on a 60 Hz screen: the frames shown are 1/60 apart, the file says 120.
      const fast = await openPreview("att-120", 120);
      frames.present(60, 5);
      // Paused back at the start (the fake's presented times run on from the first file's).
      fast.seekTo(0);
      fast.press(".");
      assert.equal(frameAt(fast.video.currentTime, 120), 1, "one 120 fps frame, not a 60 fps one");
    } finally {
      frames.restore();
    }
  });
});

describe("paused, the frame the picture shows", () => {
  beforeEach(() => {
    api.get.mockReset();
    resetVideoFileFrameRatesForTests();
  });
  afterEach(() => {
    cleanup();
  });

  it("steps from the frame on screen and shows its time when the clock is just short of its edge", async () => {
    const frames = frameCallbacks();
    try {
      const { video, press, seekTo } = await openPreview("att-edge", 25);
      // The clock 3 ms short of frame 26's edge (beyond a clock's rounding), the picture already on frame 26.
      seekTo(26 / 25 - 0.003);
      frames.present(25, 26);
      assert.ok(screen.getByText("0:01.040"), "the bar shows the frame on screen");
      press(".");
      assert.equal(frameAt(video.currentTime, 25), 27, "the frame after the one on screen, not frame 26 again");
    } finally {
      frames.restore();
    }
  });
});

describe("deferred inline video attachment placeholder", () => {
  afterEach(() => {
    cleanup();
  });

  it("reuses MessageVideoPreview box and Play icon so loading the chunk never shifts the list", () => {
    const { getByTestId } = render(<InlineVideoAttachmentCardLoadingPlaceholder attachmentId="att-vid-1" />);
    const box = getByTestId("inline-video-attachment-loading");
    assert.equal(box.getAttribute("data-slot"), "message-video-preview");
    assert.equal(box.getAttribute("data-attachment-id"), "att-vid-1");
    assert.match(box.className, /\baspect-video\b/);
    assert.match(box.className, /rounded-container/);
    assert.ok(box.querySelector("svg") !== null, "placeholder shows the same Play icon as pre-load card");
  });
});
