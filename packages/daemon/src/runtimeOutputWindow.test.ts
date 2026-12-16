import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  DecisionErrorWindow,
  pushRecentStderr,
  pushRecentStdout,
} from "./runtimeOutputWindow";

function referencePushRecentLines(
  lines: string[],
  chunk: string,
  maxLines = 8,
  maxLineLength = 240,
): string[] {
  const next = [...lines];
  for (const rawLine of chunk.split(/\r?\n/)) {
    const text = rawLine.trim();
    if (!text) continue;
    next.push(
      text.length > maxLineLength
        ? `${text.slice(0, maxLineLength)}...`
        : text,
    );
  }
  return next.slice(-maxLines);
}

describe("runtimeOutputWindow", () => {
  it("matches full regex split across edge cases without mutating input", () => {
    const cases: Array<{ prev: string[]; chunk: string }> = [
      { prev: [], chunk: "" },
      { prev: ["a", "b"], chunk: "" },
      { prev: ["a", "b"], chunk: "   \r\n\t\n\r\n  " },
      { prev: ["a", "b"], chunk: "\n  one  \r\n\n\t two \r\n  " },
      { prev: ["1", "2", "3", "4", "5", "6", "7", "8"], chunk: "nine" },
      { prev: ["1", "2", "3", "4", "5", "6", "7", "8"], chunk: "nine\r\nten\r\n" },
      { prev: ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"], chunk: "" },
      { prev: ["prev"], chunk: "x".repeat(300) + "\n" + "  " + "y".repeat(240) + "  " },
      { prev: ["prev"], chunk: "inline\rcarriage\nnext\r\n" },
      {
        prev: ["old1", "old2"],
        chunk: Array.from({ length: 1000 }, (_, i) => `line-${i}-${"a".repeat(60)}`).join("\r\n") + "\r\n   \n",
      },
    ];

    for (const { prev, chunk } of cases) {
      const snapshot = [...prev];
      const expected = referencePushRecentLines(prev, chunk);
      const actualStdout = pushRecentStdout(prev, chunk);
      const actualStderr = pushRecentStderr(prev, chunk);

      assert.deepEqual(actualStdout, expected);
      assert.deepEqual(actualStderr, expected);
      assert.deepEqual(prev, snapshot, "must not mutate caller lines array");
      assert.notEqual(actualStdout, prev, "must return a fresh array");
    }
  });

  it("resets stderr lines across progress epochs in DecisionErrorWindow", () => {
    const win = new DecisionErrorWindow();
    win.recordStderr("err-1\nerr-2\n");
    assert.deepEqual(win.currentStderrLines(), ["err-1", "err-2"]);

    win.noteRuntimeProgress();
    assert.deepEqual(win.currentStderrLines(), []);
    win.recordStderr("err-3");
    assert.deepEqual(win.currentStderrLines(), ["err-3"]);
  });
});
