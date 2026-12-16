import assert from "node:assert/strict";

import { buildOpenApiDocument, openApiContractModules } from "./openApiContract";
import { markConversationUnreadResponseSchema, readMutationBusyResponseSchema, readStateContract } from "./readStateContract";

const answer = { ok: true, unreadCount: 1, maxReadSeq: 4, readStateVersion: 7, markedUnread: false, outcome: "counted" } as const;

test("Mark as Unread is registered: no request body, a channelId path param, explicit statuses", () => {
  assert.equal(openApiContractModules.readState.operations, readStateContract);
  const { markUnread } = readStateContract;
  assert.equal("requestBody" in markUnread, false);
  assert.deepEqual(Object.keys(markUnread.requestParams.shape), ["channelId"]);
  assert.deepEqual(Object.keys(markUnread.responses).map(Number), [200, 202, 403, 404, 429]);
  const operation = buildOpenApiDocument().paths?.["/api/channels/{channelId}/unread"]?.post;
  assert.equal(operation?.operationId, "markConversationUnread");
  assert.equal(operation?.requestBody, undefined);
});

test("the 200 answer: the existing fields plus an optional outcome, nothing else", () => {
  for (const outcome of ["counted", "marked", "nothing"] as const) {
    assert.deepEqual(markConversationUnreadResponseSchema.parse({ ...answer, outcome }), { ...answer, outcome });
  }
  assert.equal(markConversationUnreadResponseSchema.safeParse({ ...answer, outcome: "unknown" }).success, false);
  const { outcome: _omitted, ...withoutOutcome } = answer;
  assert.equal(markConversationUnreadResponseSchema.safeParse(withoutOutcome).success, true, "an older server's answer has no outcome");
  assert.equal(markConversationUnreadResponseSchema.safeParse({ ...answer, extra: 1 }).success, false);
});

test("the 429 answer: the refusal envelope with read_mutation_busy and a positive wait, nothing else", () => {
  const busy = { error: "Too many read or Done changes are still in progress for you; send this one again in a moment.", code: "read_mutation_busy", errorCode: "read_mutation_busy", retryAfterSeconds: 1 } as const;
  assert.deepEqual(readMutationBusyResponseSchema.parse(busy), busy);
  assert.equal(readMutationBusyResponseSchema.safeParse({ ...busy, retryAfterSeconds: 0 }).success, false);
  assert.equal(readMutationBusyResponseSchema.safeParse({ ...busy, code: "READ_MUTATION_PENDING" }).success, false);
  assert.equal(readMutationBusyResponseSchema.safeParse({ ...busy, extra: 1 }).success, false);
});
