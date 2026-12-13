// A moment in a video, to the frame (components/message/video/, raft-design patterns/video.md): the time a comment
// stores is the middle of the frame on screen, so a jump back lands on that frame; a link to the moment carries the
// attachment and the time; the frame rate is read off the frames a browser shows, snapped to the rate files come in;
// the label a comment's chip shows (and parses back to seek) keeps the milliseconds.
import assert from "node:assert/strict";
import { parseTimestampLabel } from "../src/components/message/attachmentCommentAnchors";
import { frameRateFromGaps, snapFrameRate } from "../src/components/message/video/videoFrameRate";
import { frameMomentTime } from "@botiverse/raft-ui/wip";
import { readVideoMoment, videoMomentLink } from "../src/components/message/video/videoMoment";

describe("frameMomentTime", () => {
  it("stores the middle of the frame on screen when the frame rate is known", () => {
    // 25 fps: frame 1064 runs 42.560–42.600.
    assert.equal(frameMomentTime(42.567, 25), 42.58);
    // A time at a frame's very edge belongs to that frame, not the one before.
    assert.equal(frameMomentTime(42.56, 25), 42.58);
    // A paused clock 0.6 ms short of the edge while the picture shows the frame after it (a Mac, #365): that frame.
    assert.equal(frameMomentTime(42.56 - 0.0006, 25), 42.58);
    // 29.97 fps (30000/1001): the middle of the frame, rounded to the millisecond, is still inside it.
    const ntsc = 30000 / 1001;
    const stored = frameMomentTime(600.123, ntsc);
    assert.equal(Math.floor(stored * ntsc), Math.floor(600.123 * ntsc), "the same frame");
  });

  it("keeps the time itself, to the millisecond, without a frame rate", () => {
    assert.equal(frameMomentTime(42.56749, null), 42.567);
    assert.equal(frameMomentTime(-1, null), 0);
    assert.equal(frameMomentTime(Number.NaN, 25), 0);
  });
});

describe("a link to a moment", () => {
  it("adds the attachment and the time to a message permalink, and reads them back", () => {
    const link = videoMomentLink("https://app.raft.build/s/raft/channel/ch-1?msg=m-1", "att-1", 42.58);
    const url = new URL(link);
    assert.equal(url.searchParams.get("msg"), "m-1", "the message link stays");
    assert.deepEqual(readVideoMoment(url.searchParams), { attachmentId: "att-1", time: 42.58 });
    assert.equal(url.searchParams.get("t"), "42.580");
  });

  it("is no moment without an attachment or a usable time", () => {
    assert.equal(readVideoMoment(new URLSearchParams("msg=m-1")), null);
    assert.equal(readVideoMoment(new URLSearchParams("video=att-1")), null);
    assert.equal(readVideoMoment(new URLSearchParams("video=att-1&t=abc")), null);
    assert.equal(readVideoMoment(new URLSearchParams("video=att-1&t=-2")), null);
  });
});

describe("the frame rate", () => {
  it("is the smallest gap between frames shown one after another, seen three times, snapped to a standard rate", () => {
    // A busy browser drops frames: those gaps are two, three, six frames long, never shorter than one.
    assert.equal(frameRateFromGaps([0.12, 0.04, 0.24, 0.04, 0.2, 0.08, 0.04]), 25);
    assert.equal(frameRateFromGaps([1001 / 30000, 1001 / 30000, 1001 / 30000]), 30000 / 1001);
    assert.equal(frameRateFromGaps([1 / 24, 1 / 24, 1 / 24]), 24);
    assert.equal(frameRateFromGaps([0.04, 0.08, 0.04]), null, "not sure yet");
    assert.equal(frameRateFromGaps(Array.from({ length: 120 }, (_, i) => (i === 0 ? 0.04 : 0.08))), 25, "sure enough after many");
    assert.equal(frameRateFromGaps([]), null);
  });

  it("keeps a rate that is no standard one", () => {
    assert.equal(snapFrameRate(15), 15);
    assert.equal(snapFrameRate(12.5), 12.5);
    assert.equal(snapFrameRate(0), null);
  });
});

describe("a comment's time label", () => {
  it("parses back with its milliseconds, and old whole-second labels still parse", () => {
    assert.equal(parseTimestampLabel("0:42.567"), 42.567);
    assert.equal(parseTimestampLabel("1:01:01.250"), 3661.25);
    assert.equal(parseTimestampLabel("0:42"), 42);
    assert.equal(parseTimestampLabel("L3–L7"), null);
  });
});
