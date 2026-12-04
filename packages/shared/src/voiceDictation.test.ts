import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  extractVoiceDictationDraftAfter,
  extractVoiceDictationDraftBefore,
  normalizeVoiceDictationContactHints,
  normalizeVoiceDictationDraftAfter,
  normalizeVoiceDictationDraftBefore,
  VOICE_DICTATION_CALLER_CONTEXT_LIMITS,
  voiceDictationPermitRequestSchema,
} from "./voiceDictation";

describe("voice dictation caller context contract & normalization (#wg-call:#9, #wg-call:#19)", () => {
  test("voiceDictationPermitRequestSchema accepts oversized draftBefore/draftAfter/contactHints within wire DoS caps while keeping strict unknown-key rejection", () => {
    // Oversized draftBefore (> 500 code points), draftAfter (> 200 code points),
    // and oversized contactHints (> 20 items, > 64 code points) must NOT 400.
    const parsed = voiceDictationPermitRequestSchema.safeParse({
      language: "zh",
      v: 2,
      draftBefore: "中".repeat(2_000),
      draftAfter: "\n" + "后".repeat(1_000),
      contactHints: [
        "x".repeat(200),
        ...Array.from({ length: 40 }, (_, i) => `Contact_${i}`),
      ],
    });
    assert.equal(parsed.success, true);

    // Unknown keys remain strictly rejected.
    assert.equal(voiceDictationPermitRequestSchema.safeParse({ unexpected: true }).success, false);
    assert.equal(voiceDictationPermitRequestSchema.safeParse({ draft_before: "wrong case" }).success, false);
    assert.equal(voiceDictationPermitRequestSchema.safeParse({ draft_after: "wrong case" }).success, false);
    assert.equal(voiceDictationPermitRequestSchema.safeParse({ contact_hints: ["wrong case"] }).success, false);

    // Non-string / non-array types are rejected.
    assert.equal(voiceDictationPermitRequestSchema.safeParse({ draftBefore: 123 }).success, false);
    assert.equal(voiceDictationPermitRequestSchema.safeParse({ draftAfter: 123 }).success, false);
    assert.equal(voiceDictationPermitRequestSchema.safeParse({ contactHints: "Alice" }).success, false);
    assert.equal(voiceDictationPermitRequestSchema.safeParse({ contactHints: [42] }).success, false);

    // Wire-level DoS caps still protect the route.
    assert.equal(
      voiceDictationPermitRequestSchema.safeParse({
        draftBefore: "a".repeat(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxDraftBeforeWireChars + 1),
      }).success,
      false,
    );
    assert.equal(
      voiceDictationPermitRequestSchema.safeParse({
        draftAfter: "a".repeat(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxDraftAfterWireChars + 1),
      }).success,
      false,
    );
    assert.equal(
      voiceDictationPermitRequestSchema.safeParse({
        contactHints: Array.from(
          { length: VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxContactHintsWireCount + 1 },
          (_, i) => `c${i}`,
        ),
      }).success,
      false,
    );
  });

  test("normalizeVoiceDictationDraftBefore strips Cc/Cf except newline, trims, and keeps <= 500 code points without splitting surrogate pairs", () => {
    assert.equal(normalizeVoiceDictationDraftBefore(undefined), undefined);
    assert.equal(normalizeVoiceDictationDraftBefore(""), undefined);
    assert.equal(normalizeVoiceDictationDraftBefore("   \u0000\u200B\r\t  "), undefined);

    assert.equal(
      normalizeVoiceDictationDraftBefore("  Hello\u0000\u200B\u202Eworld\r\nLine 2\t!  "),
      "Helloworld\nLine 2!",
    );

    // Keeps the tail near the cursor (<= 500 code points) without splitting surrogate pairs.
    const astral = "😀".repeat(600);
    const normalizedAstral = normalizeVoiceDictationDraftBefore(`leading prefix ${astral}`);
    assert.ok(normalizedAstral);
    const codePoints = Array.from(normalizedAstral);
    assert.equal(codePoints.length, 500);
    assert.equal(normalizedAstral, "😀".repeat(500));
    assert.equal(normalizedAstral.length, 1000, "each astral emoji is 2 UTF-16 units intact");

    // Mixed BMP + CJK + astral at exact tail boundary.
    const prefix = "旧内容".repeat(200);
    const tail = `靠近光标𠮷${"a".repeat(495)}`;
    assert.equal(Array.from(tail).length, 500);
    assert.equal(normalizeVoiceDictationDraftBefore(`${prefix}${tail}`), tail);
  });

  test("extractVoiceDictationDraftBefore slices strictly before caret and avoids dangling high surrogates", () => {
    assert.equal(extractVoiceDictationDraftBefore("Before after", 6), "Before");
    assert.equal(extractVoiceDictationDraftBefore("Before after", 0), undefined);
    assert.equal(extractVoiceDictationDraftBefore("Before after", 999), "Before after");

    // Caret landing mid-surrogate pair inside "A😀B" (index 2 splits 😀 at UTF-16 [1,2]).
    const text = "A😀B";
    assert.equal(extractVoiceDictationDraftBefore(text, 2), "A");
    assert.equal(extractVoiceDictationDraftBefore(text, 3), "A😀");
  });

  test("normalizeVoiceDictationDraftAfter preserves leading newline/whitespace, strips Cc/Cf except newline/tab, drops whitespace-only, and keeps head <= 200 code points without splitting surrogate pairs", () => {
    assert.equal(normalizeVoiceDictationDraftAfter(undefined), undefined);
    assert.equal(normalizeVoiceDictationDraftAfter(""), undefined);
    assert.equal(normalizeVoiceDictationDraftAfter("   \u0000\u200B\r\n\t  "), undefined);
    assert.equal(normalizeVoiceDictationDraftAfter(" ".repeat(250) + "far away"), undefined);

    assert.equal(
      normalizeVoiceDictationDraftAfter("\r\n下一段\u0000\u200B\u202E\t内容  "),
      "\n下一段\t内容",
    );
    assert.equal(normalizeVoiceDictationDraftAfter(" 方案有没有问题  "), " 方案有没有问题");
    assert.equal(normalizeVoiceDictationDraftAfter("\tindented\rnext"), "\tindented\nnext");

    // Keeps the HEAD immediately after the cursor (<= 200 code points) without splitting surrogate pairs.
    const astral = "😀".repeat(250);
    const normalizedAstral = normalizeVoiceDictationDraftAfter(`\n${astral}TRAILING_IGNORED`);
    assert.ok(normalizedAstral);
    const codePoints = Array.from(normalizedAstral);
    assert.equal(codePoints.length, 200);
    assert.equal(normalizedAstral, `\n${"😀".repeat(199)}`);
    assert.equal(normalizedAstral.length, 1 + 199 * 2, "leading newline + 199 intact astral emoji");

    // Mixed CJK + astral at exact head boundary.
    const head = `方案有没有问题𠮷${"b".repeat(192)}`;
    assert.equal(Array.from(head).length, 200);
    assert.equal(normalizeVoiceDictationDraftAfter(`${head}${"旧后缀".repeat(100)}`), head);
  });

  test("extractVoiceDictationDraftAfter slices strictly after selectionEnd, omits end-of-composer or whitespace-only suffixes, and avoids dangling low surrogates", () => {
    assert.equal(extractVoiceDictationDraftAfter("Before after", 6), " after");
    assert.equal(extractVoiceDictationDraftAfter("Before after", 0), "Before after");
    assert.equal(extractVoiceDictationDraftAfter("Before after", 12), undefined);
    assert.equal(extractVoiceDictationDraftAfter("Before after", 999), undefined);
    assert.equal(extractVoiceDictationDraftAfter("Before after", Number.NaN), undefined);
    assert.equal(extractVoiceDictationDraftAfter("Before\nNext", 6), "\nNext");
    assert.equal(extractVoiceDictationDraftAfter("Before   \n  \t", 6), undefined);

    // Selection end landing mid-surrogate pair inside "A😀B" (index 2 splits 😀 at UTF-16 [1,2]).
    assert.equal(extractVoiceDictationDraftAfter("A😀B", 1), "😀B");
    assert.equal(extractVoiceDictationDraftAfter("A😀B", 2), "B");
    assert.equal(extractVoiceDictationDraftAfter("A😀B", 3), "B");
    assert.equal(extractVoiceDictationDraftAfter("A😀", 2), undefined);
  });

  test("normalizeVoiceDictationContactHints collapses to single line, strips controls, drops >64 code points, dedups case-insensitively, and caps at 20", () => {
    assert.equal(normalizeVoiceDictationContactHints(undefined), undefined);
    assert.equal(normalizeVoiceDictationContactHints([]), undefined);
    assert.equal(normalizeVoiceDictationContactHints(["", "   ", "\u0000\u200B"]), undefined);

    const exact64Astral = "😀".repeat(64);
    const over64Astral = "😀".repeat(65);
    const over64Ascii = "a".repeat(65);

    const normalized = normalizeVoiceDictationContactHints([
      "  Alice\n  Chen\u200B  ",
      "alice   chen",
      "ALICE\tCHEN",
      over64Ascii,
      over64Astral,
      exact64Astral,
      "Bob\u0007\r\nLee",
      "",
      "   ",
    ]);
    assert.deepEqual(normalized, ["Alice Chen", exact64Astral, "Bob Lee"]);

    // Caps at first 20 unique valid items (ignoring earlier invalid/duplicate items).
    const many = [
      "",
      "x".repeat(65),
      "First",
      "first",
      ...Array.from({ length: 30 }, (_, i) => `Member ${i + 2}`),
    ];
    const capped = normalizeVoiceDictationContactHints(many);
    assert.ok(capped);
    assert.equal(capped.length, VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxContactHints);
    assert.equal(capped[0], "First");
    assert.equal(capped[19], "Member 20");
  });
});
