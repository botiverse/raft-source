import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import FormField from "../src/components/ui/FormField";
import { createIntl } from "react-intl";
import {
  AUTH_MESSAGE_IDS,
  authServerErrorMessage,
  isValidEmailFormat,
} from "../src/components/auth/authErrors";
import { en } from "../src/i18n/messages/en";

// AUTH_COPY held five English sentences shared by four auth pages, so each page
// could migrate, scan clean, and still show English the moment a field failed.
// It is now a table of MessageIds and the mapper takes formatMessage.
const enMessages = en as Record<string, string>;
const intl = createIntl({ locale: "en", messages: enMessages });
const fmt = intl.formatMessage;

test("auth email format validation trims input and rejects malformed addresses", () => {
  assert.equal(isValidEmailFormat(" user@example.com "), true);
  assert.equal(isValidEmailFormat("not-an-email"), false);
  assert.equal(isValidEmailFormat("missing-domain@"), false);
});

// Refusal P3 slice B4 (#wg-ax:#13): AUTH_INVALID_CREDENTIALS only picked
// wording, and matching the English sentence is gone; the refusal's own
// sentence is shown (the server's is the same for every rejection reason).
test("auth server error mapper shows the refusal's sentence, else the fallback", () => {
  const refusal = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });
  assert.equal(authServerErrorMessage(refusal(401, { code: "AUTH_INVALID_CREDENTIALS", error: "Invalid email or password" }), "fallback"), "Invalid email or password");
  assert.equal(authServerErrorMessage(refusal(409, { error: "Email is already registered" }), "fallback"), "Email is already registered");
  // #triage:#814: a verified password on a Terms of Service suspension is a 403
  // with its own sentence; the login form shows it like any other refusal.
  assert.equal(
    authServerErrorMessage(refusal(403, { code: "account_suspended_tos", error: "This account has been suspended for violating the Terms of Service.", errorCode: "account_suspended_tos" }), "fallback"),
    "This account has been suspended for violating the Terms of Service.",
  );
  // The old shape (a code as error), a 5xx and no answer: the caller's fallback.
  assert.equal(authServerErrorMessage(refusal(401, { error: "AUTH_INVALID_CREDENTIALS" }), "fallback"), "fallback");
  assert.equal(authServerErrorMessage(refusal(500, { error: "Login failed" }), "fallback"), "fallback");
  assert.equal(authServerErrorMessage({}, "fallback"), "fallback");
});

test("FormField renders inline red errors next to the input", () => {
  const html = renderToStaticMarkup(
    createElement(FormField, { label: "Email", error: fmt({ id: AUTH_MESSAGE_IDS.invalidEmail }) },
      createElement("input", { type: "email" }),
    ),
  );

  assert.match(html, /Email/);
  assert.match(html, /role="alert"/);
  assert.match(html, /text-danger/);
  assert.match(html, /Invalid email format/);
});
