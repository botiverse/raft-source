import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { useCallback, useRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ComposerVoiceDictationComposingOverlay } from "../ComposerVoiceDictationComposingOverlay";
import type { DictationRange } from "../voiceDictationText";

afterEach(() => {
  cleanup();
});

function OverlayHarness({
  value,
  provisionalRange,
  useSecondTextarea = false,
}: {
  value: string;
  provisionalRange: DictationRange | null;
  useSecondTextarea?: boolean;
}) {
  const firstRef = useRef<HTMLTextAreaElement>(null);
  const secondRef = useRef<HTMLTextAreaElement>(null);
  const getTextarea = useCallback(
    () => (useSecondTextarea ? secondRef.current : firstRef.current),
    [useSecondTextarea],
  );

  return (
    <div>
      <div className="relative" data-testid="frame-1">
        <textarea ref={firstRef} data-testid="ta-1" value={useSecondTextarea ? "" : value} readOnly />
      </div>
      <div className="relative" data-testid="frame-2">
        <textarea ref={secondRef} data-testid="ta-2" value={useSecondTextarea ? value : ""} readOnly />
      </div>
      <ComposerVoiceDictationComposingOverlay
        getTextarea={getTextarea}
        provisionalRange={provisionalRange}
        textValue={value}
      />
    </div>
  );
}

test("mounts composing dotted underline only while provisionalRange is active, syncs scroll, tracks active textarea, and disappears on final", async () => {
  const view = render(
    <OverlayHarness value="已有内容" provisionalRange={null} />,
  );

  // Idle / committed text -> no mirror overlay mounted at all.
  assert.ok(screen.queryByTestId("composer-voice-dictation-composing-overlay") === null, "overlay must not mount when idle");
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null, "underline must not mount when idle");

  // Incoming partial -> portal mounts inside the textarea's parent frame with dotted underline.
  view.rerender(
    <OverlayHarness
      value="已有内容 正在说还没定稿的字"
      provisionalRange={{ start: 4, end: 14 }}
    />,
  );
  const overlay = screen.getByTestId("composer-voice-dictation-composing-overlay");
  const mirror = screen.getByTestId("composer-voice-dictation-composing-mirror");
  const underline = screen.getByTestId("composer-voice-dictation-provisional-underline");
  assert.ok(overlay.parentElement === screen.getByTestId("frame-1"), "overlay should portal into textarea parent frame");
  assert.equal(overlay.getAttribute("aria-hidden"), "true");
  assert.equal(underline.textContent, "正在说还没定稿的字", "leading joining space stays outside underline");
  assert.match(underline.className, /\bunderline\b/);
  assert.match(underline.className, /\bdecoration-dotted\b/);

  // Scroll event updates mirror transform directly to stay aligned with scrolled textarea.
  const ta1 = screen.getByTestId("ta-1") as HTMLTextAreaElement;
  ta1.scrollTop = 36;
  ta1.scrollLeft = 2;
  await act(async () => {
    fireEvent.scroll(ta1);
  });
  assert.equal(mirror.style.transform, "translate3d(-2px, -36px, 0)");

  // Segmented quote mode: switching active textarea moves the portal to the active segment's frame.
  view.rerender(
    <OverlayHarness
      value="第二段未定稿"
      provisionalRange={{ start: 0, end: 6 }}
      useSecondTextarea
    />,
  );
  const movedOverlay = screen.getByTestId("composer-voice-dictation-composing-overlay");
  assert.ok(movedOverlay.parentElement === screen.getByTestId("frame-2"), "overlay should follow active segmented textarea");
  assert.equal(screen.getByTestId("composer-voice-dictation-provisional-underline").textContent, "第二段未定稿");

  // Final arrives (`provisionalRange: null`) -> underline & overlay unmount completely.
  view.rerender(
    <OverlayHarness value="第二段已定稿。" provisionalRange={null} useSecondTextarea />,
  );
  assert.ok(screen.queryByTestId("composer-voice-dictation-composing-overlay") === null, "overlay must unmount on final");
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null, "underline must unmount on final");
});
