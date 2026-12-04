import assert from "node:assert/strict";

import { modelSeenItemTraceAttrs } from "./modelSeenTrace";
import { traceIdentityHash } from "./traceIdentity";

const originalJwtSecret = process.env.JWT_SECRET;
beforeEach(() => { process.env.JWT_SECRET = "trace-identity-test-secret"; });
afterEach(() => {
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

test("a model-seen item records its conversation hash like a context return, and the seq range it covered", () => {
  const channelId = "22222222-2222-4222-8222-222222222222";
  const attrs = modelSeenItemTraceAttrs({ channelId, seqs: [105, 101, 103] }, "advanced");
  assert.deepEqual(attrs, {
    conversation_id_hash: traceIdentityHash("conversation_id_hash", channelId),
    seq_count: 3,
    seq_min: 101,
    seq_max: 105,
    outcome: "advanced",
  });
  assert.ok(!JSON.stringify(attrs).includes(channelId));
});

test("a model-seen item with no usable seqs records a zero count and no range", () => {
  const attrs = modelSeenItemTraceAttrs({ channelId: "c", seqs: [Number.NaN] }, "unchanged");
  assert.equal(attrs.seq_count, 0);
  assert.equal("seq_min" in attrs, false);
  assert.equal("seq_max" in attrs, false);
});
