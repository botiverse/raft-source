import { describe, expect, it } from "vitest";
import {
  agentVoiceCallFeedbackRequestSchema,
  VOICE_FEEDBACK_NOTE_MAX_CHARS,
  VOICE_FEEDBACK_SAMPLE_TEXT_MAX_CHARS,
  voiceDictationFeedbackRequestSchema,
} from "./voiceFeedback";

describe("voice feedback schemas (#wg-call:#6)", () => {
  it("accepts numeric-only dictation clientMetrics without an explicit rating", () => {
    const parsed = voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_0123456789abcdef",
      clientMetrics: {
        dictatedChars: 42,
        sentChars: 40,
        editDistance: 3,
        editRatio: 0.0714,
        sentAsIs: false,
        abandoned: false,
        reRecorded: false,
        sentBeforeRefineDone: false,
        clientConnectMs: 185,
        clientFirstPartialMs: 410,
        clientPlatform: "web",
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts explicit bad dictation feedback with opt-in sample consent", () => {
    const parsed = voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_0123456789abcdef",
      rating: "bad",
      tags: ["wrong_word", "bad_refine"],
      note: "Misheard Raft as rafted",
      sample: {
        consent: true,
        raw: "open rafted",
        refined: "Open rafted.",
        sent: "Open Raft.",
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects empty dictation feedback, spoofed server fields, invalid consent, and oversized payloads", () => {
    // Missing both rating and clientMetrics
    expect(voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_1",
    }).success).toBe(false);

    // Client-supplied traceId or streamUrlSource must be rejected by strictObject
    expect(voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_1",
      rating: "good",
      traceId: "a".repeat(32),
    }).success).toBe(false);
    expect(voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_1",
      clientMetrics: {
        sentAsIs: true,
        streamUrlSource: "raft_edge",
      },
    }).success).toBe(false);

    // Sample consent must be literal true
    expect(voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_1",
      rating: "bad",
      sample: {
        consent: false,
        raw: "hello",
        refined: "Hello.",
      },
    }).success).toBe(false);

    // Bounded note and sample lengths + closed tag enum
    expect(voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_1",
      rating: "bad",
      note: "x".repeat(VOICE_FEEDBACK_NOTE_MAX_CHARS + 1),
    }).success).toBe(false);
    expect(voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_1",
      rating: "bad",
      sample: {
        consent: true,
        raw: "x".repeat(VOICE_FEEDBACK_SAMPLE_TEXT_MAX_CHARS + 1),
        refined: "ok",
      },
    }).success).toBe(false);
    expect(voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_1",
      rating: "bad",
      tags: ["not_a_real_tag"],
    }).success).toBe(false);
    expect(voiceDictationFeedbackRequestSchema.safeParse({
      sessionId: "jti_1",
      clientMetrics: { editRatio: 1.5 },
    }).success).toBe(false);
  });

  it("validates agent voice call feedback strictly", () => {
    expect(agentVoiceCallFeedbackRequestSchema.safeParse({ rating: "good" }).success).toBe(true);
    expect(agentVoiceCallFeedbackRequestSchema.safeParse({
      rating: "bad",
      tags: ["wrong_answer", "too_slow"],
      note: "Took too long to answer",
    }).success).toBe(true);

    // Rejects missing rating, spoofed fields, or oversized note
    expect(agentVoiceCallFeedbackRequestSchema.safeParse({}).success).toBe(false);
    expect(agentVoiceCallFeedbackRequestSchema.safeParse({
      rating: "bad",
      traceId: "b".repeat(32),
    }).success).toBe(false);
    expect(agentVoiceCallFeedbackRequestSchema.safeParse({
      rating: "bad",
      sample: { consent: true, raw: "a", refined: "b" },
    }).success).toBe(false);
    expect(agentVoiceCallFeedbackRequestSchema.safeParse({
      rating: "bad",
      note: "z".repeat(VOICE_FEEDBACK_NOTE_MAX_CHARS + 1),
    }).success).toBe(false);
  });
});
