import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import axios from "axios";
import { vi } from "vitest";

import api from "../src/api/client";
import { AuthBootstrapStatus } from "../src/components/auth/AuthBootstrapStatus";
import { clearAccountDeletionPending, useAccountDeletionPendingStore } from "../src/store/accountDeletionPending";
import { useAuthStore } from "../src/store/authStore";
import { TestIntlProvider } from "./helpers/intl";

// Refusal P3 slice B2 (#wg-ax:#13, Warden's rule): what a "who am I" read
// (GET /auth/me) does with the session. Any 401 signs out, a known code or
// not. A 403 never does: account_deletion_pending opens the deletion gate,
// SSO_REQUIRED leaves for that Server's sign-in (and POST /auth/logout still
// works), and any other 403 keeps the session and shows the server's sentence.

const SERVER_ID = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";

// Records each SSO sign-in the API client left for (jsdom only logs the navigation).
const ssoRedirects = vi.hoisted(() => [] as unknown[]);
vi.mock("../src/utils/ssoSignIn", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/ssoSignIn")>();
  return {
    ...actual,
    redirectForSsoRequired: (error: unknown) => {
      const left = actual.redirectForSsoRequired(error);
      if (left) ssoRedirects.push((error as { response: { data: { signInUrl: unknown } } }).response.data.signInUrl);
      return left;
    },
  };
});

type Reply = { status: number; data: unknown };
type Call = { method: string; path: string; body?: unknown };
let calls: Call[] = [];

function installAdapter(routes: Record<string, Reply> | ((route: string) => Reply)) {
  const adapter = async (config: any) => {
    const path = String(config.url).replace(/^.*\/api/, "");
    const method = String(config.method).toUpperCase();
    calls.push({ method, path, body: config.data ? JSON.parse(String(config.data)) : undefined });
    const route = `${method} ${path}`;
    const reply = (typeof routes === "function" ? routes(route) : routes[route]) ?? { status: 404, data: {} };
    const response = { data: reply.data, status: reply.status, statusText: String(reply.status), headers: {}, config, request: {} };
    if (reply.status >= 400) {
      throw Object.assign(new Error(`status ${reply.status}`), { config, response, isAxiosError: true });
    }
    return response;
  };
  axios.defaults.adapter = adapter as never;
  api.defaults.adapter = adapter as never;
}

function accessToken(): string {
  // Not expired, so the boot goes straight to /auth/me.
  const payload = Buffer.from(JSON.stringify({ sub: "user-1", type: "access", exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url");
  return `e30.${payload}.sig`;
}

function storeSession() {
  const access = accessToken();
  localStorage.setItem("slock_access_token", access);
  localStorage.setItem("slock_refresh_token", "refresh-1");
  useAuthStore.setState({ user: null, accessToken: access, refreshToken: "refresh-1", initialized: false, restoreState: "restoring_auth", restoreRefusal: null });
}

/** An open app: signed in, and /auth/me asked again (a recovery check). */
function signedIn() {
  storeSession();
  useAuthStore.setState({ user: { id: "user-1", emailVerified: true } as never, initialized: true, restoreState: "authenticated" });
}

function requested(): string[] {
  return calls.map((call) => `${call.method} ${call.path}`);
}

function sessionKept(): boolean {
  return localStorage.getItem("slock_refresh_token") === "refresh-1" && useAuthStore.getState().refreshToken === "refresh-1";
}

beforeEach(() => {
  calls = [];
  ssoRedirects.length = 0;
  localStorage.clear();
  clearAccountDeletionPending();
});

afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null, initialized: false, restoreRefusal: null });
});

test("a 401 from /auth/me, then a refused refresh, signs out", async () => {
  storeSession();
  installAdapter({
    "GET /auth/me": { status: 401, data: { code: "session_revoked", error: "This sign-in was ended. Sign in again." } },
    "POST /auth/refresh": { status: 401, data: { code: "refresh_token_invalid", error: "Invalid or expired refresh token" } },
  });

  await useAuthStore.getState().loadUser();

  assert.deepEqual(requested().slice(0, 2), ["GET /auth/me", "POST /auth/refresh"]);
  assert.equal(localStorage.getItem("slock_refresh_token"), null, "the stored session is dropped");
  assert.equal(useAuthStore.getState().refreshToken, null);
  assert.equal(useAuthStore.getState().restoreState, "signed_out");
});

test("a 401 with a code the web doesn't know signs out too: a revoked sign-in can't linger", async () => {
  storeSession();
  installAdapter({
    "GET /auth/me": { status: 401, data: { code: "a_code_from_a_newer_server", error: "Something new." } },
    "POST /auth/refresh": { status: 401, data: {} },
  });

  await useAuthStore.getState().loadUser();

  assert.equal(localStorage.getItem("slock_refresh_token"), null);
  assert.equal(useAuthStore.getState().refreshToken, null);
  assert.equal(useAuthStore.getState().restoreState, "signed_out");
});

test("403 account_deletion_pending opens the deletion gate and keeps the session (cancelling uses it)", async () => {
  storeSession();
  installAdapter({
    "GET /auth/me": { status: 403, data: { code: "account_deletion_pending", error: "This account is scheduled for deletion.", scheduledFor: "2026-12-10T00:00:00.000Z" } },
  });

  await useAuthStore.getState().loadUser();

  assert.deepEqual(requested(), ["GET /auth/me"], "no refresh, no sign-out request");
  assert.equal(useAccountDeletionPendingStore.getState().pending, true);
  assert.equal(useAccountDeletionPendingStore.getState().scheduledFor, "2026-12-10T00:00:00.000Z");
  assert.equal(sessionKept(), true);
  assert.equal(useAuthStore.getState().restoreRefusal, null, "the gate page is the answer, not a sentence");
});

test("403 SSO_REQUIRED leaves for that Server's SSO, keeps the session, and sign-out still works", async () => {
  storeSession();
  installAdapter({
    "GET /auth/me": { status: 403, data: { code: "SSO_REQUIRED", error: "This server requires single sign-on.", signInUrl: `/api/auth/sso/servers/${SERVER_ID}/start` } },
    "POST /auth/logout": { status: 200, data: { ok: true } },
  });

  await useAuthStore.getState().loadUser();

  assert.deepEqual(requested(), ["GET /auth/me"], "no refresh: a 403 is not a sign-out");
  assert.deepEqual(ssoRedirects, [`/api/auth/sso/servers/${SERVER_ID}/start`], "left for that Server's SSO sign-in");
  assert.equal(sessionKept(), true);
  // Shown while the page leaves, or if the redirect is paused (ssoSignIn.ts: once a minute).
  assert.equal(useAuthStore.getState().restoreRefusal, "This server requires single sign-on.");

  // POST /auth/logout is exempt from the SSO gate: signing out from here still ends the session.
  useAuthStore.getState().logout();
  assert.deepEqual(calls.at(-1), { method: "POST", path: "/auth/logout", body: { refreshToken: "refresh-1" } });
  assert.equal(localStorage.getItem("slock_refresh_token"), null);
});

test("any other 403 keeps the session and shows the server's sentence", async () => {
  storeSession();
  installAdapter({
    "GET /auth/me": { status: 403, data: { code: "a_refusal_with_no_page", error: "Your organization paused this account." } },
  });

  await useAuthStore.getState().loadUser();

  assert.deepEqual(requested(), ["GET /auth/me"], "no refresh, no sign-out request");
  assert.equal(sessionKept(), true);
  assert.equal(useAuthStore.getState().restoreState, "restoring_auth");
  assert.equal(useAuthStore.getState().restoreRefusal, "Your organization paused this account.");

  render(<TestIntlProvider><AuthBootstrapStatus view="restoring" reload={() => {}} /></TestIntlProvider>);
  assert.equal(screen.getByTestId("auth-restore-refusal").textContent, "Your organization paused this account.");
  assert.equal(screen.getByTestId("auth-restore-sign-out").textContent, "Sign out", "the way out, right away");
  assert.equal(screen.getByTestId("auth-restore-retry").textContent, "Try again");
});

test("a 403 on the open app's re-check, or after a refresh, keeps the person signed in", async () => {
  signedIn();
  installAdapter({ "GET /auth/me": { status: 403, data: { code: "a_refusal_with_no_page", error: "Not now." } } });
  await useAuthStore.getState().loadUser();
  assert.equal(useAuthStore.getState().user?.id, "user-1");
  assert.equal(sessionKept(), true);

  // /auth/me 401, the refresh works, then /auth/me 403: this used to sign an open app out.
  signedIn();
  calls = [];
  const refreshed = accessToken();
  let meCalls = 0;
  installAdapter((route) => route === "POST /auth/refresh"
    ? { status: 200, data: { accessToken: refreshed, refreshToken: "refresh-2" } }
    : (meCalls += 1) === 1
      ? { status: 401, data: { code: "token_expired", error: "expired" } }
      : { status: 403, data: { code: "a_refusal_with_no_page", error: "Not now." } });
  await useAuthStore.getState().loadUser();
  assert.deepEqual(requested(), ["GET /auth/me", "POST /auth/refresh", "GET /auth/me"]);
  assert.equal(useAuthStore.getState().user?.id, "user-1");
  assert.equal(localStorage.getItem("slock_refresh_token"), "refresh-2", "the refreshed session is kept");
});

test("a 403 from the refresh keeps the session and shows its sentence", async () => {
  storeSession();
  installAdapter({
    "GET /auth/me": { status: 401, data: { code: "token_expired", error: "expired" } },
    "POST /auth/refresh": { status: 403, data: { code: "a_refusal_with_no_page", error: "Refreshing is paused for this account." } },
  });

  await useAuthStore.getState().loadUser();

  assert.equal(sessionKept(), true);
  assert.equal(useAuthStore.getState().restoreRefusal, "Refreshing is paused for this account.");
});

test("the sentence goes once /auth/me answers, or new tokens arrive", async () => {
  storeSession();
  installAdapter({ "GET /auth/me": { status: 403, data: { code: "a_refusal_with_no_page", error: "Not now." } } });
  await useAuthStore.getState().loadUser();
  assert.equal(useAuthStore.getState().restoreRefusal, "Not now.");

  useAuthStore.getState().setTokens(accessToken(), "refresh-1");
  assert.equal(useAuthStore.getState().restoreRefusal, null, "new tokens: ask again");

  await useAuthStore.getState().loadUser();
  assert.equal(useAuthStore.getState().restoreRefusal, "Not now.");
  installAdapter({ "GET /auth/me": { status: 200, data: { id: "user-1", emailVerified: true } } });
  await useAuthStore.getState().loadUser();
  assert.equal(useAuthStore.getState().restoreRefusal, null);
  assert.equal(useAuthStore.getState().user?.id, "user-1");
});
