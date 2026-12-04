import assert from "node:assert/strict";
import { isRefusalCode } from "@botiverse/raft-shared";
import { refusalCodeOf } from "../src/utils/apiErrorResponse";
import { agreementRefusalCodeOf } from "../src/utils/agreementRefusal";
import { legalAcceptanceRefusalOf } from "../src/utils/legalAcceptanceRefusal";
import { isCapacityLimitRefusal } from "../src/utils/capacityLimitError";
import { accountLoginRefusalOf } from "../src/features/login-with-raft/loginErrors";
import { isThreadAbsentLookupError } from "../src/store/subConversationGuard";

// The web reads a refusal's code in both shapes (#wg-ax:#13 P3 slice B1): the
// old one, where a route sends the code as `error` (or only a sentence), and
// refuse()'s `{ error: <sentence>, code, errorCode }`. Only listed codes are
// branched on.

test("refusalCodeOf: code first, else error (the old shape), else nothing", () => {
  assert.equal(refusalCodeOf({ code: "agreement_required", error: "Accept the agreement to join." }), "agreement_required");
  assert.equal(refusalCodeOf({ error: "agreement_required" }), "agreement_required");
  assert.equal(refusalCodeOf({ code: "", error: "TERMS_CHANGED" }), "TERMS_CHANGED");
  assert.equal(refusalCodeOf({}), undefined);
  assert.equal(refusalCodeOf(null), undefined);
  assert.equal(refusalCodeOf("agreement_required"), undefined);
});

test("agreement refusals: today's code-as-error and refuse()'s code with a sentence", () => {
  for (const code of ["agreement_required", "agreement_changed"] as const) {
    assert.ok(isRefusalCode(code));
    assert.equal(agreementRefusalCodeOf({ error: code, agreement: {} }), code, "old shape");
    assert.equal(agreementRefusalCodeOf({ code, errorCode: code, error: "Accept this server's agreement to join it.", agreement: {} }), code, "new shape");
  }
  assert.equal(agreementRefusalCodeOf({ code: "already_member", error: "agreement_required" }), null, "the code wins over error");
  assert.equal(agreementRefusalCodeOf({ error: "You are already a member of this server" }), null);
});

test("legal acceptance refusals: today's code-as-error and refuse()'s code with a sentence", () => {
  for (const code of ["LEGAL_ACCEPTANCE_REQUIRED", "TERMS_CHANGED"] as const) {
    assert.ok(isRefusalCode(code));
    assert.equal(legalAcceptanceRefusalOf({ error: code, legal: {} }), code, "old shape");
    assert.equal(legalAcceptanceRefusalOf({ code, errorCode: code, error: "Accept the terms to create your account.", legal: {} }), code, "new shape");
  }
  assert.equal(legalAcceptanceRefusalOf({ code: "provider_conflict", error: "This sign-in is already linked to another account." }), null);
  assert.equal(legalAcceptanceRefusalOf(undefined), null);
});

test("capacity limit: the listed code whatever the sentence; else an older Server's 'limit reached'", () => {
  assert.equal(isCapacityLimitRefusal({ code: "agent_limit_reached", error: "No room for another agent on this plan." }), true, "new shape, reworded");
  assert.equal(isCapacityLimitRefusal({ code: "human_seat_limit_reached", error: "Every seat is taken." }), true, "new shape, reworded");
  assert.equal(isCapacityLimitRefusal({ error: "Seat limit reached (1/1 on Pro plan)." }), true, "old shape");
  assert.equal(isCapacityLimitRefusal({ code: "agent_create_limit_reached", error: "Agent limit reached for this server's plan: upgrade the plan to add more." }), true, "an unlisted catch-all code: the sentence");
  assert.equal(isCapacityLimitRefusal({ code: "agent_name_taken", error: "That agent name is already taken: choose another name." }), false);
  assert.equal(isCapacityLimitRefusal(undefined), false);
});

test("Login with Raft installation suspended: code, errorCode, or the OAuth envelope's error alone", () => {
  const at = (data: Record<string, unknown>) => accountLoginRefusalOf({ response: { status: 403, data } });
  assert.equal(at({ code: "OAUTH_INSTALLATION_SUSPENDED", errorCode: "OAUTH_INSTALLATION_SUSPENDED", error: "This App's installations on your Servers are suspended." }), "installationSuspended", "refuse() shape");
  assert.equal(at({ error: "installation_suspended", errorCode: "OAUTH_INSTALLATION_SUSPENDED", error_description: "…" }), "installationSuspended", "today's body");
  assert.equal(at({ error: "installation_suspended", error_description: "…" }), "installationSuspended", "the OAuth envelope alone");
  assert.equal(at({ code: "installation_suspended", errorCode: "installation_suspended", error: "This App's installation on the selected Server is suspended." }), "installationSuspended", "refuse() with the other listed code");
  assert.equal(at({ code: "app_not_available", error: "installation_suspended" }), null, "another code wins over the envelope's error");
});

test("thread lookup 404: THREAD_NOT_FOUND, or an old Server's sentence without a code", () => {
  const notFound = (data: Record<string, unknown>) => isThreadAbsentLookupError({ response: { status: 404, data } });
  assert.ok(isRefusalCode("THREAD_NOT_FOUND"));
  assert.equal(notFound({ code: "THREAD_NOT_FOUND", errorCode: "THREAD_NOT_FOUND", error: "This message has no thread yet." }), true, "new shape, reworded");
  assert.equal(notFound({ error: "No thread found for this message" }), true, "old shape");
  assert.equal(notFound({ code: "channel_not_found", error: "No thread found for this message" }), false);
});
