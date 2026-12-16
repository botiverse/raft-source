import assert from "node:assert/strict";
import { buildActionCardPresentation, buildActionCardSpec } from "@botiverse/raft-shared";
import type { ActionCardMetadata, StoredActionCardAction } from "@botiverse/raft-shared";
import { readActionCardStaleVersionRefusal } from "../src/components/actions/actionCardStaleVersionRefusal";

// The card a 409 CONFIRMATION_VERSION_MISMATCH carries (#triage:#831), read for the redraw.
const SERVER_ID = "server-1";

// Not an approval card: a plain card any conversation can hold.
const REGISTER_APP: StoredActionCardAction = {
  type: "integration:register_app",
  name: "Reminder",
  clientKey: "reminder",
  returnUrl: "https://reminder.example/callback",
  homepageUrl: "https://reminder.example",
  scopes: ["identity:read"],
  draftHint: "To send reminders.",
} as StoredActionCardAction;

function cardAt(confirmationVersion: number): ActionCardMetadata {
  return {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    targetServerName: "Acme",
    state: "prepared",
    confirmationVersion,
    requesterAgentId: "33333333-3333-4333-8333-333333333333",
    action: REGISTER_APP,
    presentation: { ...buildActionCardPresentation(REGISTER_APP), card: buildActionCardSpec(REGISTER_APP) as never },
  };
}

const refusal = (status: number, data: unknown) => Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, response: { status, data } });
const STALE = "This action card confirmation is stale; reconfirm the card and retry.";
const stale = (metadata?: ActionCardMetadata) => refusal(409, {
  error: STALE, code: "CONFIRMATION_VERSION_MISMATCH", errorCode: "CONFIRMATION_VERSION_MISMATCH", ...(metadata ? { metadata } : {}),
});

test("the reader takes the card from a 409 CONFIRMATION_VERSION_MISMATCH that carries it, and nothing else", () => {
  assert.deepEqual(readActionCardStaleVersionRefusal(stale(cardAt(2))), cardAt(2));
  // `code` alone (the dialog routes before errorCode, the feedback route) reads the same.
  assert.deepEqual(readActionCardStaleVersionRefusal(refusal(409, { error: STALE, code: "CONFIRMATION_VERSION_MISMATCH", metadata: cardAt(2) })), cardAt(2));
  assert.equal(readActionCardStaleVersionRefusal(stale()), null, "without the card (not theirs to see, an older server): nothing to redraw");
  assert.equal(readActionCardStaleVersionRefusal(refusal(409, { code: "CARD_WITHDRAWN", errorCode: "CARD_WITHDRAWN", metadata: cardAt(2) })), null, "another refusal");
  assert.equal(readActionCardStaleVersionRefusal(refusal(400, { code: "CONFIRMATION_VERSION_MISMATCH", metadata: cardAt(2) })), null, "another status");
  assert.equal(readActionCardStaleVersionRefusal(refusal(409, { code: "CONFIRMATION_VERSION_MISMATCH", metadata: { kind: "other" } })), null, "not a card");
  assert.equal(readActionCardStaleVersionRefusal(new Error("Network Error")), null);
  assert.equal(readActionCardStaleVersionRefusal(null), null);
});
