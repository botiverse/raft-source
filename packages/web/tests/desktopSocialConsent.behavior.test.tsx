import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createIntl, createIntlCache } from "react-intl";
import { MemoryRouter } from "react-router-dom";
import { CURRENT_LEGAL_ACCEPTANCE } from "@botiverse/raft-shared";

// A new account through a provider in Raft Desktop (#proj-analytics:#53): the
// server refuses the first exchange (422) without spending the code; the app
// asks for the terms and sends the same code again with the acceptance.

const toast = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn() }));
vi.mock("../src/components/message/forwardToast", () => ({ forwardToast: toast }));

import { clearSignupCampaign, rememberSignupCampaign } from "../src/analytics/signupCampaign";
import { AppShell } from "../src/App";
import api from "../src/api/client";
import { PendingDesktopSocialConsentStep } from "../src/components/auth/DesktopSocialConsentStep";
import { clearDesktopSocialConsent, useDesktopSocialConsent } from "../src/components/auth/desktopSocialConsent";
import { clearSecondFactorSignIn, useSecondFactorSignIn } from "../src/components/auth/secondFactorSignIn";
import { en } from "../src/i18n/messages/en";
import { useAuthStore } from "../src/store/authStore";
import { runDesktopSocialSignIn } from "../src/utils/desktopOAuth";
import { PENDING_INVITE_STORAGE_KEY } from "../src/utils/socialAuth";
import { TestIntlProvider } from "./helpers/intl";

const intl = createIntl({ locale: "en", messages: en }, createIntlCache());
const originalPost = api.post;
const original = useAuthStore.getState();
const COMPLETE = "/auth/mobile/oauth/complete";
type Answer = { status: number; data: Record<string, unknown> } | { tokens: Record<string, unknown> } | "offline";
let answers: Answer[] = [];
let completes: Array<Record<string, unknown>> = [];
const setTokens = vi.fn();
const loadUser = vi.fn(async () => {});

const refused = (status: number, data: Record<string, unknown>): Answer => ({ status, data });
const REQUIRED = refused(422, { error: "LEGAL_ACCEPTANCE_REQUIRED" });
const CHANGED = refused(409, { error: "TERMS_CHANGED" });
// refuse()'s shape (#wg-ax:#13 P3 slice B1): the code in `code`, a sentence in `error`.
const REQUIRED_CODED = refused(422, { code: "LEGAL_ACCEPTANCE_REQUIRED", errorCode: "LEGAL_ACCEPTANCE_REQUIRED", error: "Accept the terms to create your account.", legal: {} });
const SIGNED_IN: Answer = { tokens: { accessToken: "access-1", refreshToken: "refresh-1" } };

beforeEach(() => {
  localStorage.clear();
  answers = [];
  completes = [];
  toast.error.mockClear();
  toast.info.mockClear();
  setTokens.mockClear();
  loadUser.mockClear();
  useAuthStore.setState({ setTokens, loadUser } as never);
  let state = "";
  (window as { raftDesktop?: unknown }).raftDesktop = {
    isDesktop: true,
    auth: {
      beginLoopback: async (request: { state: string }) => {
        state = request.state;
        return { attemptId: "attempt-1", redirectUri: "http://127.0.0.1:49152/auth/done" };
      },
      openAuthorizationUrl: async () => {},
      awaitCallback: async () => ({ code: "handoff-code", state }),
      cancel: () => {},
    },
  };
  api.post = (async (path: string, body: Record<string, unknown>) => {
    if (path.endsWith("/start")) return { data: { authorizationUrl: "https://accounts.example/o" } };
    assert.equal(path, COMPLETE);
    completes.push(body);
    const answer = answers.shift();
    assert.ok(answer, "an exchange the test did not expect");
    if (answer === "offline") throw new Error("Network Error");
    if ("tokens" in answer) return { data: answer.tokens };
    throw Object.assign(new Error("Request failed"), { response: { status: answer.status, data: answer.data } });
  }) as typeof api.post;
});

afterEach(() => {
  cleanup();
  clearDesktopSocialConsent();
  clearSecondFactorSignIn();
  api.post = originalPost;
  useAuthStore.setState({ setTokens: original.setTokens, loadUser: original.loadUser } as never);
  delete (window as { raftDesktop?: unknown }).raftDesktop;
  localStorage.clear();
});

async function signIn(first: Answer) {
  answers.push(first);
  render(<MemoryRouter><TestIntlProvider><PendingDesktopSocialConsentStep /></TestIntlProvider></MemoryRouter>);
  await act(() => runDesktopSocialSignIn("google", intl.formatMessage));
}

async function agreeAndContinue() {
  const box = screen.getByRole("checkbox");
  if (box.getAttribute("aria-checked") !== "true") fireEvent.click(box);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Continue" })); });
}

test("a new account: nothing is accepted until the person agrees, then the same code finishes the sign-up", async () => {
  await signIn(REQUIRED);
  assert.equal(completes.length, 1);
  assert.equal("acceptTerms" in completes[0], false);
  assert.ok(screen.getByText("Google sign-in"));
  assert.ok(screen.getByTestId("legal-acceptance-usage-data-notice"));
  const proceed = screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
  assert.equal(proceed.disabled, true);

  answers.push(SIGNED_IN);
  await agreeAndContinue();
  assert.deepEqual(completes[1], {
    code: completes[0].code,
    codeVerifier: completes[0].codeVerifier,
    acceptTerms: true,
    termsVersion: CURRENT_LEGAL_ACCEPTANCE.termsVersion,
    privacyVersion: CURRENT_LEGAL_ACCEPTANCE.privacyVersion,
    legalAcceptanceSource: "oauth",
  });
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-social-consent") === null));
  assert.deepEqual(setTokens.mock.calls, [["access-1", "refresh-1"]]);
  assert.equal(loadUser.mock.calls.length, 1);
  assert.equal(toast.error.mock.calls.length, 0);
});

test("the download this install came from goes with the acceptance, not with the first exchange", async () => {
  rememberSignupCampaign("utm_source=newsletter&ref_domain=example.com");
  await signIn(REQUIRED);
  answers.push(SIGNED_IN);
  await agreeAndContinue();
  clearSignupCampaign();
  assert.equal("utm_source" in completes[0], false);
  assert.equal(completes[1].utm_source, "newsletter");
  assert.equal(completes[1].referrer_domain, "example.com");
});

test("a sign-up from an invite says so", async () => {
  localStorage.setItem(PENDING_INVITE_STORAGE_KEY, "invite-token");
  await signIn(REQUIRED);
  answers.push(SIGNED_IN);
  await agreeAndContinue();
  assert.equal(completes[1].legalAcceptanceSource, "invite");
});

test("changed terms ask again, with the notice", async () => {
  await signIn(REQUIRED);
  assert.ok(screen.queryByText(en["pages.socialCallback.legalChanged"]) === null);
  answers.push(CHANGED);
  await agreeAndContinue();
  assert.ok(screen.getByText(en["pages.socialCallback.legalChanged"]));
  assert.equal(setTokens.mock.calls.length, 0);
});

test("Back drops the sign-in: no account, nothing sent", async () => {
  await signIn(REQUIRED);
  const stale = useDesktopSocialConsent.getState().pending;
  fireEvent.click(screen.getByText("Back to sign in"));
  assert.ok(screen.queryByTestId("desktop-social-consent") === null);
  await act(async () => { await stale?.accept(); });
  assert.equal(completes.length, 1);
});

test("an expired code goes back to sign-in and says so; a lost connection keeps the step", async () => {
  await signIn(REQUIRED);
  answers.push("offline");
  await agreeAndContinue();
  assert.ok(screen.getByTestId("desktop-social-consent"));
  assert.equal(toast.error.mock.calls.length, 1);
  answers.push(refused(410, { code: "handoff_code_expired", error: "Mobile OAuth code has expired" }));
  await agreeAndContinue();
  assert.ok(screen.queryByTestId("desktop-social-consent") === null);
  assert.equal(toast.error.mock.calls[1][0], en["auth.desktopSignIn.expired"]);
});

test("an existing account signs in with no consent step; its second step and other refusals are as before", async () => {
  await signIn(SIGNED_IN);
  assert.equal(useDesktopSocialConsent.getState().pending, null);
  assert.equal(setTokens.mock.calls.length, 1);
  cleanup();
  await signIn({ tokens: { secondFactorRequired: true, challenge: "c".repeat(43), expiresAt: new Date(Date.now() + 60_000).toISOString(), methods: ["totp"], maskedEmail: "o***@example.com" } });
  assert.ok(useSecondFactorSignIn.getState().pending);
  assert.equal(useDesktopSocialConsent.getState().pending, null);
  cleanup();
  await signIn(refused(409, { code: "something_else", error: "Conflict" }));
  assert.equal(useDesktopSocialConsent.getState().pending, null);
  assert.equal(toast.error.mock.calls.length, 1);
});

test("the signed-out app shows the step in place of sign-in, and sign-in again after Back", async () => {
  useAuthStore.setState({ user: null, initialized: true, restoreState: "anonymous", accessToken: null, refreshToken: null, loadUser: async () => {} } as never);
  render(<TestIntlProvider><MemoryRouter initialEntries={["/login"]}><AppShell /></MemoryRouter></TestIntlProvider>);
  await waitFor(() => assert.ok(document.querySelector('input[type="email"]'), "the sign-in form"));
  answers.push(REQUIRED);
  await act(() => runDesktopSocialSignIn("github", intl.formatMessage));
  assert.ok(await screen.findByTestId("desktop-social-consent"));
  assert.ok(document.querySelector('input[type="email"]') === null, "not the sign-in form");
  fireEvent.click(screen.getByText("Back to sign in"));
  await waitFor(() => assert.ok(document.querySelector('input[type="email"]'), "the sign-in form again"));
});

test("refuse()'s shape (code, with a sentence in error) asks for the terms the same way", async () => {
  await signIn(REQUIRED_CODED);
  assert.ok(screen.getByTestId("desktop-social-consent"));
  answers.push(SIGNED_IN);
  await agreeAndContinue();
  assert.equal(completes[1].acceptTerms, true);
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-social-consent") === null));
});
