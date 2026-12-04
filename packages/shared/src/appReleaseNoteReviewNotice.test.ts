import { describe, expect, test } from "vitest";

import {
  AGENT_INBOX_OBJECT_REF_PATTERN,
  RELEASE_NOTE_REVIEW_DECISION_OF_CAUSE,
  formatReleaseNoteReviewNoticeSummary,
  releaseNoteReviewAgentNoticeSchema,
  releaseNoteReviewHumanNotice,
  releaseNoteReviewNoticeAppName,
  releaseNoteReviewNoticeObjectRef,
  type ReleaseNoteReviewAgentNotice,
} from "./index";

const NOTE_ID = "3f2a1c9e-1111-4222-8333-444444444444";

const notice = (over: Partial<ReleaseNoteReviewAgentNotice> = {}): ReleaseNoteReviewAgentNotice => ({
  decision: "approved",
  integration: { id: "9f2a1c9e-1111-4222-8333-444444444444", key: "vault", name: "Vault" },
  note: { id: NOTE_ID, title: "Faster sync" },
  at: "2026-11-25T08:50:31.000Z",
  ...over,
});

describe("release note review notices", () => {
  test("the agent's line names the App, the note, the time and Raft's reason", () => {
    expect(formatReleaseNoteReviewNoticeSummary(notice())).toBe('Vault: Raft approved your release note "Faster sync" at 2026-11-25 08:50Z. Every Server that can see the App shows it now.');
    expect(formatReleaseNoteReviewNoticeSummary(notice({ decision: "rejected", reason: "Say what changed." })))
      .toBe('Vault: Raft rejected your release note "Faster sync" at 2026-11-25 08:50Z. No other Server shows it; to publish a corrected one, write a new note. Reason: Say what changed.');
    expect(formatReleaseNoteReviewNoticeSummary(notice({ decision: "taken_down", reason: "Misleading\nclaim" })))
      .toBe('Vault: Raft took down your release note "Faster sync" at 2026-11-25 08:50Z. No other Server shows it any more. Reason: Misleading claim');
  });

  test("a person's notice: a title with the note's title, a body with the App and the reason", () => {
    expect(releaseNoteReviewHumanNotice({ decision: "approved", appName: "Vault", noteTitle: "Faster sync" })).toEqual({
      title: "Release note approved: Faster sync",
      body: "Raft approved this release note of Vault. Every Server that can see the App shows it now.",
    });
    expect(releaseNoteReviewHumanNotice({ decision: "rejected", appName: "Vault", noteTitle: "Faster sync", reason: "Say what changed." }).body)
      .toBe("Raft rejected this release note of Vault. To publish a corrected one, write a new note. Reason: Say what changed.");
    expect(releaseNoteReviewHumanNotice({ decision: "taken_down", appName: "Vault", noteTitle: "Faster sync", reason: "Misleading." }).title)
      .toBe("Release note taken down: Faster sync");
  });

  test("the schema, the inbox ref, the App name and the causes", () => {
    expect(releaseNoteReviewAgentNoticeSchema.safeParse(notice({ decision: "rejected", reason: "x" })).success).toBe(true);
    expect(releaseNoteReviewAgentNoticeSchema.safeParse({ ...notice(), decision: "published" }).success).toBe(false);
    expect(releaseNoteReviewNoticeObjectRef(NOTE_ID)).toBe(`release-note/${NOTE_ID}`);
    expect(AGENT_INBOX_OBJECT_REF_PATTERN.test(releaseNoteReviewNoticeObjectRef(NOTE_ID))).toBe(true);
    expect(() => releaseNoteReviewNoticeObjectRef("not a ref ")).toThrow();
    expect(Array.from(releaseNoteReviewNoticeAppName("A".repeat(100)))).toHaveLength(80);
    expect(RELEASE_NOTE_REVIEW_DECISION_OF_CAUSE).toEqual({
      "app.release_note_approved": "approved",
      "app.release_note_rejected": "rejected",
      "app.release_note_taken_down": "taken_down",
    });
  });
});
