import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, renderHook } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import { IntlProvider, createIntl } from "react-intl";
import { codeRefusalCopy } from "../src/components/auth/codeRefusalCopy";
import { recoveryRequestFailure } from "../src/components/auth/secondFactorRecovery";
import { secondFactorFailureOf } from "../src/components/settings/secondFactorApi";
import { passkeyRenameFailure, useFailureCopy } from "../src/components/settings/secondFactorAnswer";
import { useStepFailure } from "../src/features/settings/account/deleteAccountFlow";
import { endsAccountLink } from "../src/hooks/useAccountLinkSignIn";
import { appLoginUnusableMessageId, revokeFailureMessageId } from "../src/components/auth/loginLinkRefusal";
import { en } from "../src/i18n/messages/en";

// Refusal P3 slice B4 (#wg-ax:#13): two-step verification, passkeys and the
// account's re-verification say the server's sentence; where it goes (under
// the field, a banner) and the lock's time come from the status and the data,
// never from an unlisted code. Both shapes: a sentence beside `code`, and the
// old one (the code as `error`, no sentence: a local line).

const messages = en as Record<string, string>;
const intl = createIntl({ locale: "en", messages });
const wrapper = ({ children }: { children: ReactNode }) => createElement(IntlProvider, { locale: "en", messages }, children);
const refusal = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });

afterEach(() => cleanup());

test("a failure carries the refusal's sentence, never a code or a 5xx's text", () => {
  assert.equal(secondFactorFailureOf(refusal(400, { error: "That code didn't work.", code: "second_factor_code_invalid" })).sentence, "That code didn't work.");
  assert.equal(secondFactorFailureOf(refusal(400, { error: "second_factor_code_invalid" })).sentence, null);
  assert.equal(secondFactorFailureOf(refusal(503, { error: "Two-step verification is not available right now.", code: "second_factor_unavailable" })).sentence, null);
});

test("settings' step-up copy: a typed answer refused goes under the field, the rest in a banner", () => {
  const { result } = renderHook(() => useFailureCopy(), { wrapper });
  const copy = result.current;
  assert.deepEqual(copy(refusal(400, { error: "That code didn't work.", code: "second_factor_code_invalid" }), "totp"), { field: "That code didn't work." });
  assert.deepEqual(copy(refusal(400, { error: "backup_code_used" }), "backup_code"), { field: en["settings.twoStep.backupCodeInvalid"] });
  assert.deepEqual(copy(refusal(401, { error: "Current password is incorrect", code: "password_incorrect" }), "password"), { field: "Current password is incorrect" });
  assert.deepEqual(copy(refusal(400, { error: "That passkey didn't work. Try again.", code: "second_factor_code_invalid" }), "passkey"), { banner: "That passkey didn't work. Try again." });
  assert.deepEqual(copy(refusal(404, { error: "passkey_not_found" }), "passkey"), { banner: en["auth.secondFactor.passkeyInvalid"] });
  assert.deepEqual(copy(refusal(409, { error: "Set up an authenticator app first.", code: "totp_setup_required" }), "totp"), { banner: "Set up an authenticator app first." });
  assert.deepEqual(copy(refusal(503, { error: "Two-step verification is not available right now.", code: "second_factor_unavailable" }), "totp"), { banner: en["settings.twoStep.unavailable"] });
  assert.deepEqual(copy(refusal(409, { error: "totp_setup_required" }), "totp"), { banner: en["common.confirm.somethingWentWrong"] });
  assert.deepEqual(copy(refusal(503, { error: "Passkeys are not available right now.", code: "passkeys_unavailable" }), "passkey"), { banner: en["settings.passkeys.unavailable"] });
  // A lock says until when, by its lockedUntil (in both shapes).
  const lock = copy(refusal(429, { error: "Too many wrong codes. Try again later.", code: "second_factor_locked", lockedUntil: "2026-10-31T12:30:00.000Z" }), "totp");
  assert.match(lock.banner ?? "", /^Too many wrong codes\. Try again after .+\.$/);
  assert.match(copy(refusal(429, { error: "reauth_locked", lockedUntil: "2026-10-31T12:30:00.000Z" }), "password").banner ?? "", /Try again after/);
});

test("the sign-in's code entry: the same placement, the sentence first", () => {
  const copy = (err: unknown, method: "totp" | "backup_code" | "passkey") => codeRefusalCopy(secondFactorFailureOf(err), method, intl.formatMessage, "pages.login.failed");
  assert.deepEqual(copy(refusal(400, { error: "That backup code was already used.", code: "backup_code_used" }), "backup_code"), { kind: "field", message: "That backup code was already used." });
  assert.deepEqual(copy(refusal(400, { error: "backup_code_used" }), "backup_code"), { kind: "field", message: en["auth.secondFactor.backupCodeInvalid"] });
  assert.deepEqual(copy(refusal(400, { error: "That passkey didn't work. Try again.", code: "second_factor_code_invalid" }), "passkey"), { kind: "banner", message: "That passkey didn't work. Try again." });
  assert.deepEqual(copy(refusal(503, { error: "passkeys_unavailable" }), "passkey"), { kind: "banner", message: en["auth.secondFactor.unavailable"] });
  assert.deepEqual(copy(refusal(409, { error: "something_else" }), "totp"), { kind: "banner", message: en["pages.login.failed"] });
});

test("a refused recovery email: the sentence, else too many (429) or didn't go out", () => {
  assert.equal(recoveryRequestFailure(refusal(429, { error: "Too many requests. Please try again later.", code: "rate_limited" }), intl.formatMessage), "Too many requests. Please try again later.");
  assert.equal(recoveryRequestFailure(refusal(429, { error: "rate_limited" }), intl.formatMessage), en["auth.recovery.tooManyRequests"]);
  assert.equal(recoveryRequestFailure(refusal(500, { error: "Failed" }), intl.formatMessage), en["auth.recovery.requestFailed"]);
});

test("Delete Account's steps: a typed code refused under the field (by status), the rest the sentence", () => {
  const { result } = renderHook(() => useStepFailure(), { wrapper });
  const step = (err: unknown) => result.current({ kind: "failed", err }, "totp");
  assert.deepEqual(step(refusal(400, { error: "That code didn't work. Check the email or ask for a new code.", code: "email_code_invalid" })), { failure: { field: "That code didn't work. Check the email or ask for a new code." }, signInAgain: false });
  assert.deepEqual(step(refusal(400, { error: "email_code_invalid" })), { failure: { field: en["settings.twoStep.codeInvalid"] }, signInAgain: false });
  const emailStep = (err: unknown) => result.current({ kind: "failed", err }, "email_code");
  assert.deepEqual(emailStep(refusal(400, { error: "email_code_invalid" })), { failure: { field: en["accountDeletion.emailCodeInvalid"] }, signInAgain: false }, "an emailed code's own line");
  assert.deepEqual(step(refusal(409, { error: "You still own servers with other members. Transfer or delete them first.", code: "sole_owner_servers" })), { failure: { banner: "You still own servers with other members. Transfer or delete them first." }, signInAgain: false });
  assert.deepEqual(step(refusal(409, { error: "sole_owner_servers" })), { failure: { banner: en["accountDeletion.failed"] }, signInAgain: false });
});

test("an account-link sign-in ends only on listed codes (and the client's own), not on any pending_link_ prefix", () => {
  assert.equal(endsAccountLink("pending_link_expired"), true);
  assert.equal(endsAccountLink("pending_link_account_mismatch"), false, "unlisted: its sentence, as any other refusal");
  assert.equal(endsAccountLink("provider_conflict"), true);
  assert.equal(endsAccountLink("account_link_unconfirmed"), true);
  assert.equal(endsAccountLink("pending_link_token_invalid"), false, "unlisted: its sentence");
  assert.equal(endsAccountLink(null), false);
});

test("a passkey rename refused: a 400 on the name field, the rest in the banner; the sentence first", () => {
  assert.deepEqual(passkeyRenameFailure(refusal(400, { error: "Give the passkey a name of up to 64 characters.", code: "invalid_request" }), intl.formatMessage), { field: "Give the passkey a name of up to 64 characters." });
  assert.deepEqual(passkeyRenameFailure(refusal(400, { error: "invalid_request" }), intl.formatMessage), { field: en["settings.passkeys.nameInvalid"] });
  assert.deepEqual(passkeyRenameFailure(refusal(503, { error: "passkeys_unavailable" }), intl.formatMessage), { banner: en["common.confirm.somethingWentWrong"] });
});

test("app login and revoke links: the words by status (one to one), whatever the code or its shape", () => {
  assert.equal(appLoginUnusableMessageId(410), "pages.appLogin.expired");
  assert.equal(appLoginUnusableMessageId(409), "pages.appLogin.alreadyUsed");
  assert.equal(appLoginUnusableMessageId(404), "pages.appLogin.invalid");
  assert.equal(appLoginUnusableMessageId(undefined), "pages.appLogin.invalid");
  assert.equal(revokeFailureMessageId(409, false), "pages.deviceLoginRevoke.linkUsed");
  assert.equal(revokeFailureMessageId(409, true), "pages.deviceLoginRevoke.computerLinkUsed");
  assert.equal(revokeFailureMessageId(410, false), "pages.deviceLoginRevoke.linkExpired");
  assert.equal(revokeFailureMessageId(404, true), "pages.deviceLoginRevoke.linkInvalid");
  assert.equal(revokeFailureMessageId(500, true), "pages.deviceLoginRevoke.computerFailedFallback");
});
