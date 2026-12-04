import assert from "node:assert/strict";
import { test } from "vitest";
import { violations, findBodyWriterViolations } from "../test/message-body-writer-guard";

test("production message body writes use the shared persistence module", () => {
  assert.deepEqual(findBodyWriterViolations(), []);
});

test("guard detects direct, aliased, dynamic and SQL body writes while permitting metadata", () => {
  assert.deepEqual(violations("tx.insert(schema.messages).values(row)", "a.ts"), ["insert"]);
  assert.equal(violations('import { messages as m } from "./db/schema"; tx.update(m).set({content})', "a.ts").length, 1);
  assert.equal(violations("tx.update(messages).set(patch)", "a.ts").length, 1);
  assert.equal(violations("sql`UPDATE public.messages SET content = 'x'`", "a.ts").length, 1);
  assert.deepEqual(violations("tx.update(messages).set({actionMetadata: next})", "a.ts"), []);
});
