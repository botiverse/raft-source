import { describe, expect, it } from "vitest";
import { VOICE_FEEDBACK_TAGS, type VoiceFeedbackTag } from "@botiverse/raft-shared";
import { HOLT_LIVE_FEEDBACK_TAGS } from "./holtLiveClient";
import { mapFeedbackTagsForHoltLive } from "./voiceFeedbackService";

/**
 * Exact `FEEDBACK_TAGS` enum accepted by holt-live `POST /v1/feedback`
 * (`apps/holt-live/src/schemas.ts`). Kept as an explicit contract list in tests
 * so any drift in Raft's `VOICE_FEEDBACK_TAGS` or mapping tables fails fast.
 */
const EXPECTED_HOLT_LIVE_SCHEMA_TAGS: readonly string[] = [
  "wrong_words",
  "missing_words",
  "slow",
  "refine_worse",
  "mic_or_connect",
  "did_not_hear",
  "slow_reply",
  "interrupted_wrong",
  "wrong_answer",
  "audio_glitch",
  "dropped",
  "other",
];

describe("mapFeedbackTagsForHoltLive (#wg-live:#33)", () => {
  it("keeps HOLT_LIVE_FEEDBACK_TAGS aligned with holt-live's strict POST /v1/feedback schema enum", () => {
    expect(HOLT_LIVE_FEEDBACK_TAGS).toEqual(EXPECTED_HOLT_LIVE_SCHEMA_TAGS);
  });

  it("maps every Raft VOICE_FEEDBACK_TAGS value into holt-live's enum for both dictation and call", () => {
    const allowed = new Set<string>(EXPECTED_HOLT_LIVE_SCHEMA_TAGS);

    for (const kind of ["dictation", "call"] as const) {
      const mapped = mapFeedbackTagsForHoltLive(VOICE_FEEDBACK_TAGS, kind);
      expect(mapped).toBeDefined();
      expect(mapped).toHaveLength(VOICE_FEEDBACK_TAGS.length);
      for (const tag of mapped!) {
        expect(allowed.has(tag), `${kind} mapped tag "${tag}" must be in holt-live FEEDBACK_TAGS`).toBe(true);
      }
    }

    expect(mapFeedbackTagsForHoltLive(VOICE_FEEDBACK_TAGS, "dictation")).toEqual([
      "wrong_words",
      "refine_worse",
      "slow",
      "wrong_answer",
      "dropped",
      "interrupted_wrong",
      "other",
    ]);

    expect(mapFeedbackTagsForHoltLive(VOICE_FEEDBACK_TAGS, "call")).toEqual([
      "wrong_words",
      "refine_worse",
      "slow_reply",
      "wrong_answer",
      "dropped",
      "interrupted_wrong",
      "other",
    ]);
  });

  it("deduplicates tags preserving first-seen order and returns undefined for empty inputs", () => {
    expect(mapFeedbackTagsForHoltLive(undefined, "dictation")).toBeUndefined();
    expect(mapFeedbackTagsForHoltLive([], "dictation")).toBeUndefined();
    expect(mapFeedbackTagsForHoltLive([], "call")).toBeUndefined();
    expect(
      mapFeedbackTagsForHoltLive(["wrong_word", "too_slow", "wrong_word", "other"], "dictation"),
    ).toEqual(["wrong_words", "slow", "other"]);
    expect(
      mapFeedbackTagsForHoltLive(["too_slow", "cut_off", "too_slow"], "call"),
    ).toEqual(["slow_reply", "dropped"]);
  });

  it("ignores unknown and Object.prototype keys defensively at runtime", () => {
    const untrusted = ["unknown_tag", "toString", "__proto__", "constructor", "wrong_word"] as unknown as VoiceFeedbackTag[];
    expect(mapFeedbackTagsForHoltLive(untrusted, "dictation")).toEqual(["wrong_words"]);
    expect(
      mapFeedbackTagsForHoltLive(["toString", "__proto__"] as unknown as VoiceFeedbackTag[], "call"),
    ).toBeUndefined();
  });
});
