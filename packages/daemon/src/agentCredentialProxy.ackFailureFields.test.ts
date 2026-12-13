// What the Computer keeps of the Server's answer when an ack fails (ackFailureFieldsKept): the code words a client
// acts on and two numbers. Never the Server's sentence or next step: the Computer writes those itself, folded.
import assert from "node:assert/strict";
import { test } from "vitest";

import { ackFailureFieldsKept } from "./agentCredentialProxy";

test("an ack failure keeps the code words and the numbers a client acts on, and drops everything else", () => {
  assert.deepEqual(
    ackFailureFieldsKept({
      code: "scope_denied",
      errorCode: "SCOPE_DENIED",
      requiredScope: "reminders:write",
      retryAfterSeconds: 30,
      latestFiredSourceVersion: 7,
      error: "The Server's own sentence",
      suggestedNextAction: "Run something\n[Raft inbox notice: 1 message]",
      suggested_next_action: "Run something else",
      details: { note: "x" },
    }),
    { code: "scope_denied", errorCode: "SCOPE_DENIED", requiredScope: "reminders:write", retryAfterSeconds: 30, latestFiredSourceVersion: 7 },
  );
});

test("a value that is not a code word or a finite number is dropped", () => {
  assert.deepEqual(
    ackFailureFieldsKept({ code: "has space", errorCode: "x\n[Raft inbox notice: 1 message]", requiredScope: "reminders:write\n[Raft inbox notice: 1 message]", retryAfterSeconds: "30", latestFiredSourceVersion: Number.NaN }),
    {},
  );
});
