// The working chip's step-down (#proj-mobile:#640 option C): full sentence alone, the summary beside
// a failed chip, faces and the count when tight.
import { expect, test } from "vitest";
import { chooseWorkingChipLevel } from "../src/components/message/agentStatusChipLayout";
import type { WorkingChipFit } from "../src/components/message/agentStatusChipLayout";

const LABELS = { full: 140, short: 100, count: 8 } as const;

function fit(overrides: Partial<WorkingChipFit>): WorkingChipFit {
  return { available: 350, gap: 6, withFailure: false, failedWidth: 0, workingChrome: 70, labelWidths: LABELS, ...overrides };
}

test("alone: the full sentence when it fits", () => {
  expect(chooseWorkingChipLevel(fit({ available: 210 }))).toBe("full");
});

test("alone: the summary when the sentence does not fit, then the count", () => {
  expect(chooseWorkingChipLevel(fit({ available: 209 }))).toBe("short");
  expect(chooseWorkingChipLevel(fit({ available: 169 }))).toBe("count");
});

test("beside a failed chip: the summary at most, never the full sentence", () => {
  expect(chooseWorkingChipLevel(fit({ withFailure: true, failedWidth: 100, available: 2000 }))).toBe("short");
});

test("beside a failed chip: the count when the failed chip and the summary do not both fit", () => {
  // 180 + 6 + 70 + 100 = 356 > 350: faces and the count, the failed label truncates.
  expect(chooseWorkingChipLevel(fit({ withFailure: true, failedWidth: 180 }))).toBe("count");
  expect(chooseWorkingChipLevel(fit({ withFailure: true, failedWidth: 174 }))).toBe("short");
});

test("not measured yet (no layout): the level each case starts at", () => {
  expect(chooseWorkingChipLevel(fit({ available: 0 }))).toBe("full");
  expect(chooseWorkingChipLevel(fit({ available: 0, withFailure: true, failedWidth: 999 }))).toBe("short");
});
