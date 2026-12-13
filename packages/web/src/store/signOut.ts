import axios from "axios";
import type { IntlShape } from "react-intl";
import api from "../api/client";
import { isPrimaryUnavailableError } from "../api/primaryUnavailable";
import { parseRetryAfterMs } from "../api/retryAfter";
import { showToast } from "../components/toastBridge";
import { RUNTIME_API_BASE } from "../runtimeEndpoints";
import { useAuthStore } from "./authStore";
import { noteServiceAnswered } from "./serviceNotice";

/**
 * Settings › Log out (#proj-deploy:#50, Tenny's decision): this device is
 * ALWAYS signed out, like every other sign-out entry point. It asks the server
 * to end the session first (`POST /auth/logout`), then clears it here
 * (authStore `logout`, which then does not send it again).
 *
 * On `503 primary_unavailable` the server could not say whether the session
 * ended, so only that half is unconfirmed: the session is still cleared here,
 * a notice says so, and `/auth/logout` is retried with that refresh token held
 * IN MEMORY ONLY (`retryServerSignOut`), never in localStorage, sessionStorage,
 * IndexedDB or any other store: a stored one would be a live credential left
 * on a shared device. A closed page retries no more (accepted: the token
 * expires by itself).
 */
export async function signOutOnThisDevice(formatMessage: IntlShape["formatMessage"]): Promise<void> {
  const { refreshToken } = useAuthStore.getState();
  let unconfirmed: { retryAfterMs: number | null } | null = null;
  if (refreshToken) {
    try {
      await api.post("/auth/logout", { refreshToken });
    } catch (err) {
      // Any other failure signs out here as `logout` always has (it never waited for the server).
      if (isPrimaryUnavailableError(err)) {
        unconfirmed = { retryAfterMs: parseRetryAfterMs((err as { response?: { headers?: unknown } }).response?.headers) };
      }
    }
  }
  useAuthStore.getState().logout("explicit_user_logout", { serverAsked: true });
  if (!refreshToken || !unconfirmed) return;
  retryServerSignOut(refreshToken, unconfirmed.retryAfterMs);
  showToast({
    title: formatMessage({ id: "app.serviceNotice.signedOutServerUnconfirmed" }),
    type: "warning",
    // It stays until closed: the one place the person learns the server has not confirmed yet.
    timeout: 0,
  });
}

/** How the server sign-out is retried after `503 primary_unavailable`. */
export const SERVER_SIGN_OUT_RETRY = {
  /** Sends after the first one; then the token is dropped. */
  maxAttempts: 10,
  /** From the first answer; a retry that would go past it is not made. */
  maxTotalMs: 15 * 60_000,
  /** Without a usable `Retry-After`. */
  defaultDelayMs: 5_000,
  minDelayMs: 1_000,
  /** Each wait doubles the one before (or is the server's `Retry-After`, if longer), up to this, before jitter. */
  maxDelayMs: 60_000,
  maxJitterMs: 1_000,
} as const;

/**
 * Its own client: no interceptors, so it carries no `Authorization`. The
 * app's client attaches whatever access token this device holds at the time,
 * which after a new sign-in is the next person's, and `/auth/logout` falls
 * back to the Bearer session when the body's refresh token is unrecognized.
 * The retry must only ever revoke the token it holds.
 */
export const serverSignOutClient = axios.create({ baseURL: RUNTIME_API_BASE });

type PendingServerSignOut = { timer: ReturnType<typeof setTimeout> | null };
let pending: PendingServerSignOut | null = null;

function retryServerSignOut(refreshToken: string, firstRetryAfterMs: number | null): void {
  stopServerSignOutRetry();
  // The token lives only in this closure; it goes with `own` on success or give-up.
  const own: PendingServerSignOut = { timer: null };
  pending = own;
  const startedAt = Date.now();
  let attempts = 0;
  let lastDelayMs = 0;

  const schedule = (retryAfterMs: number | null): void => {
    if (pending !== own) return;
    const hinted = Math.max(SERVER_SIGN_OUT_RETRY.minDelayMs, retryAfterMs ?? SERVER_SIGN_OUT_RETRY.defaultDelayMs);
    const base = Math.min(SERVER_SIGN_OUT_RETRY.maxDelayMs, Math.max(hinted, lastDelayMs * 2));
    lastDelayMs = base;
    const delayMs = base + Math.floor(Math.random() * SERVER_SIGN_OUT_RETRY.maxJitterMs);
    if (attempts >= SERVER_SIGN_OUT_RETRY.maxAttempts || Date.now() + delayMs - startedAt > SERVER_SIGN_OUT_RETRY.maxTotalMs) {
      pending = null; // give up: the token is dropped
      return;
    }
    own.timer = setTimeout(() => void send(), delayMs);
  };

  const send = async (): Promise<void> => {
    own.timer = null;
    if (pending !== own) return;
    attempts += 1;
    try {
      await serverSignOutClient.post("/auth/logout", { refreshToken });
    } catch (err) {
      const response = (err as { response?: { status?: number; headers?: unknown } }).response;
      // No answer, or the server still could not: again later. Any other answer
      // (a 4xx: the token is already gone) ends it like a success.
      if (!response || (response.status ?? 0) >= 500) {
        schedule(response?.status === 503 ? parseRetryAfterMs(response.headers) : null);
        return;
      }
    }
    // The server answered: the app's outage notice can go too (store/serviceNotice).
    noteServiceAnswered();
    if (pending === own) pending = null;
  };

  schedule(firstRetryAfterMs);
}

/** Drops a pending server sign-out and its token. */
export function stopServerSignOutRetry(): void {
  if (pending?.timer) clearTimeout(pending.timer);
  pending = null;
}

/** Whether a server sign-out is still being retried (tests). */
export function hasPendingServerSignOut(): boolean {
  return pending !== null;
}
