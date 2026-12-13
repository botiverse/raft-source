// The delivery-hold owner notices' `actionMetadata` (docs/contracts/agent-delivery-hold.md,
// "Notice metadata"): what the web and the mobile App read to say the notice in
// the reader's language; anything they can't read falls back to the English text.
import assert from "node:assert/strict";
import { test } from "vitest";

import { DELIVERY_HOLD_NOTICE_KIND, readDeliveryHoldNotice } from "./deliveryHoldNotice";

const HELD = {
  kind: "delivery-hold-notice",
  version: 1,
  notice: "held_long",
  computerName: "Studio",
  agents: [{ id: "a1", name: "alice", runtime: "claude", model: "opus" }],
  reason: "provider_limit",
  detail: "quota_exhausted",
  window: "seven_day",
  model: "Fable",
  untilMs: 1_790_000_000_000,
};

const RECOVERED = {
  kind: "delivery-hold-notice",
  version: 1,
  notice: "recovered",
  computerName: "Studio",
  agents: [{ id: "a1", name: "alice" }, { id: "a2", name: "bob" }],
  noticeAtMs: 1_789_990_000_000,
};

test("reads both notices as written", () => {
  assert.equal(DELIVERY_HOLD_NOTICE_KIND, "delivery-hold-notice");
  assert.deepEqual(readDeliveryHoldNotice(HELD), HELD);
  assert.deepEqual(readDeliveryHoldNotice(RECOVERED), RECOVERED);
});

test("anything else, another version, or a notice missing what its text needs is null (the client shows the text)", () => {
  for (const value of [null, undefined, "delivery-hold-notice", [], { kind: "channel-announcement" }, { kind: "action-card" }]) {
    assert.equal(readDeliveryHoldNotice(value), null, JSON.stringify(value));
  }
  assert.equal(readDeliveryHoldNotice({ ...HELD, version: 2 }), null, "another version");
  assert.equal(readDeliveryHoldNotice({ ...HELD, version: undefined }), null, "no version");
  assert.equal(readDeliveryHoldNotice({ ...HELD, notice: "held_short" }), null, "unknown notice");
  assert.equal(readDeliveryHoldNotice({ ...HELD, computerName: "" }), null, "no computer");
  assert.equal(readDeliveryHoldNotice({ ...HELD, agents: [] }), null, "no agent");
  assert.equal(readDeliveryHoldNotice({ ...HELD, agents: [{ id: "a1", name: "alice" }] }), null, "a held agent without its runtime");
  assert.equal(readDeliveryHoldNotice({ ...HELD, reason: "over_budget" }), null, "unknown reason");
  assert.equal(readDeliveryHoldNotice({ ...RECOVERED, noticeAtMs: "yesterday" }), null, "no earlier notice time");
  assert.equal(readDeliveryHoldNotice({ ...RECOVERED, agents: "alice" }), null, "agents not a list");
});

test("an unknown detail or window, a detail of the other reason, or a malformed time reads as not named", () => {
  const read = (patch: Record<string, unknown>) => readDeliveryHoldNotice({ ...HELD, ...patch });
  assert.equal((read({ detail: "new_kind" }) as { detail: unknown }).detail, null);
  assert.equal((read({ detail: "billing" }) as { detail: unknown }).detail, null, "a credential detail on a provider limit");
  assert.equal((read({ reason: "credential_invalid", detail: "billing" }) as { detail: unknown }).detail, "billing");
  assert.equal((read({ window: "fortnight" }) as { window: unknown }).window, null);
  assert.equal((read({ untilMs: -1 }) as { untilMs: unknown }).untilMs, null);
  assert.equal((read({ model: "x".repeat(65) }) as { model: unknown }).model, null);
  // Only a provider limit has a window, model and reset time.
  assert.deepEqual(read({ reason: "credential_invalid", detail: "user_reauth" }), {
    ...HELD, reason: "credential_invalid", detail: "user_reauth", window: null, model: null, untilMs: null,
  });
  // An agent without a name is left out; one without a model runs the runtime's default.
  assert.deepEqual((read({ agents: [{ id: "a0" }, { id: "a1", name: "alice", runtime: "codex" }] }) as { agents: unknown }).agents, [
    { id: "a1", name: "alice", runtime: "codex", model: null },
  ]);
});
