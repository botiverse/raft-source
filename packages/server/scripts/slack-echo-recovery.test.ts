import assert from "node:assert/strict";
import { test } from "vitest";
import { parseArgs } from "./slack-echo-recovery";

test("the only command is the read-only summary", () => {
  assert.deepEqual(parseArgs(["--", "summary"]), { command: "summary" });
  assert.deepEqual(parseArgs(["summary"]), { command: "summary" });
  assert.throws(() => parseArgs(["summary", "--apply"]), /usage/);
  assert.throws(() => parseArgs(["requeue", "--receipts", "x"]), /usage/);
});
