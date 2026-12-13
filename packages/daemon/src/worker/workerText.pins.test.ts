// The Worker texts as they print today, one call (or several, by branch) of
// every builder in workerText.ts with ordinary one-line values
// (testing/workerTextCalls.ts). A change that folds the values in them
// (#wg-ax:#81) must leave every one of these byte for byte: the snapshot was
// written before it. Regenerate only for a change of wording: `vitest run -u`
// on this file.
import assert from "node:assert/strict";
import { expect } from "vitest";

import { WORKER_TEXT_CALLS, workerTextOf } from "../testing/workerTextCalls";
import * as texts from "./workerText";

test("every builder of workerText.ts has a call", () => {
  const called = new Set(WORKER_TEXT_CALLS.map((call) => call.fn as unknown));
  const missing = Object.entries(texts).filter(([, value]) => typeof value === "function" && !called.has(value)).map(([name]) => name);
  assert.deepEqual(missing, [], "add a call of it to testing/workerTextCalls.ts (the guard reads the same list)");
  const names = WORKER_TEXT_CALLS.map((call) => call.name);
  assert.equal(new Set(names).size, names.length);
});

test("the Worker texts with one-line values print as they did", () => {
  const printed = WORKER_TEXT_CALLS.map((call) => `## ${call.name}\n${workerTextOf(call.fn(...(call.args as never[])))}`).join("\n\n");
  expect(`${printed}\n`).toMatchSnapshot();
});
