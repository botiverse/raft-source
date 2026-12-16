import axios, { AxiosHeaders, CanceledError } from "axios";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import { useServerStore } from "../store/serverStore";
import { clearAllLastCounts } from "../store/lastCounts";
import { purgeStoredMachineKeys } from "../store/machineKeyStorage";
import { clientRequestHeaders } from "../utils/clientPlatformHint";
import {
  authRefreshAttemptIdFromError,
  isMissingRefreshTokenError,
} from "../utils/authErrors";
import { getProtectedRequestAuthFailureAction } from "../utils/protectedRequestAuthPolicy";
import { accessTokenSubject, isAccessTokenExpired } from "../utils/hostAccessTokenSync";
import { refreshTokensWithDedupe } from "../utils/refreshCoordinator";
import { getAuthRuntimeSnapshot } from "../utils/authSessionRuntime";
import { emitAuthTraceAndFlushBeforeUnload } from "../utils/webAuthTrace";
import {
  attachWebHttpClientTrace,
  continueWebHttpClientTrace,
  markWebHttpBootVia,
  finishWebHttpClientTrace,
} from "../utils/webHttpClientTrace";
import { bootServerWait, readBootFetch, takeBootFetch } from "../boot/bootPrefetch";
import { RUNTIME_API_BASE } from "../runtimeEndpoints";
import { recordFailedRequestTraceId } from "../utils/requestTraceId";
import { forgetLocalUser } from "../store/localTables/persistence";
import { localTableSession } from "../store/localTables/storeWriters";
import { forgetDrafts } from "../store/draftStorage";
import { purgeVoiceDictationDictionaryLearningStorage } from "../store/voiceDictationDictionaryPurge";
import { notifyVoiceDictationSessionCleared } from "../store/voiceDictationReusablePoolSignals";
import { noteAccountDeletionPendingFrom } from "../store/accountDeletionPending";
import { redirectForSsoRequired } from "../utils/ssoSignIn";
import { noteWriteSent, noteWriteSettled } from "../utils/inFlightWrites";
import { authTokenSync } from "../utils/authTokenSync";
import { notifyRootServerSignedOut } from "../host/serverViews";
import {
  isPrimaryUnavailableError,
  isReplicaConflictError,
  isRepeatableMethod,
  primaryReadRetryDelayMs,
} from "./primaryUnavailable";
import type { PrimaryReadRetryState } from "./primaryUnavailable";
import { isReadMutationBusyError, readMutationBusyRetryDelayMs } from "./readMutationBusy";
import type { ReadMutationBusyRetryState } from "./readMutationBusy";
import { parseRetryAfterMs, waitUnlessAborted } from "./retryAfter";
import { notePrimaryUnavailable, noteServiceAnswered } from "../store/serviceNotice";

const api = axios.create({
  baseURL: RUNTIME_API_BASE,
});

/**
 * A GET the boot script already sent (boot/bootPrefetch.ts, the same URL and
 * headers) takes its answer instead of going out again; anything else, or a
 * boot request that failed, goes to the network. After the request
 * interceptor, so the headers compared are the ones that would be sent; before
 * the response interceptors, which see an adopted answer as any other.
 */
const networkAdapter = api.defaults.adapter;
const bootPrefetchAdapter: AxiosAdapter = async (config) => {
  const toNetwork = () => axios.getAdapter(networkAdapter)(config);
  if ((config.method ?? "get").toLowerCase() !== "get" || config.signal?.aborted) return toNetwork();
  const url = api.getUri(config);
  const headers = AxiosHeaders.from(config.headers).toJSON();
  const taken = takeBootFetch(url, headers);
  // Only a boot server read on a cold device waits; everything else stays synchronous.
  const waiting = taken ? null : bootServerWait(url, headers, config.signal);
  const early = taken ?? (waiting ? await waiting : null);
  const answer = early ? await readBootFetch(early) : null;
  if (!early || !answer || config.signal?.aborted || (config.validateStatus && !config.validateStatus(answer.status))) {
    // Proxy on: main's answer not taken = direct_fallback (the proxy's failure rate); the script's own
    // direct send not taken stays direct (the app's request is direct too).
    if (early?.v) markWebHttpBootVia(config, early.v === "main" ? "direct_fallback" : "direct");
    return toNetwork();
  }
  continueWebHttpClientTrace(config, early.h.traceparent, early.t, early.v === "main" ? "desktop_main" : early.v === "direct" ? "direct" : undefined);
  return {
    data: answer.data,
    status: answer.status,
    statusText: answer.statusText,
    headers: AxiosHeaders.from(answer.headers),
    config,
    request: {},
  };
};
api.defaults.adapter = bootPrefetchAdapter;

// A config-less third-party rejection cannot be correlated back to an attempt.
// Model it as already terminal so it never enters auth retry logic.
const CONFIGLESS_REQUEST = { _retry: true };

// Request interceptor — attach token and server ID. Synchronous (it awaits
// nothing): axios then sends the request inside the api.get call. Otherwise it
// goes out a microtask later, after React has rendered and run the effects of
// any synchronous update made in the same input handler, so a read sent at a
// click (conversationPrefetch, openThread) left only after the view rendered.
// So it reads the token and the server at the api.* call itself: logout's
// api.post (before its storage is cleared) carries the current access token
// and server header, which lets POST /api/auth/logout fall back to the Bearer
// token to revoke the same session family if the body refresh token is absent
// or unrecognized. And the request is already sent when the call returns: aborting its
// signal in the same tick cancels it in flight, it no longer keeps it unsent.
api.interceptors.request.use((config) => {
  const token = localStorage.getItem("slock_access_token");
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }

  // A request that names its server explicitly (e.g. a top-level page acting
  // on a server other than the current one) keeps it. `false` sends none (a
  // route that reads no server, e.g. a public Artifact's; axios drops a false
  // header). Naming nothing (undefined, or a caller's null or empty id) gets
  // the current server. Read here, at the api.* call (this interceptor is
  // synchronous): a server switch after the call doesn't move the request, and
  // the 401 retry below resends the header it was made with (#triage:#664;
  // tests/apiClientServerHeader.test.ts).
  const named = config.headers["X-Server-Id"];
  const serverId = useServerStore.getState().current?.id;
  if (named !== false && !named && serverId) {
    config.headers["X-Server-Id"] = serverId;
  }
  // Which client this is, for a signup's account_created (task #13), and its
  // versions, for the request's trace (task #15 in #proj-analytics).
  for (const [name, value] of Object.entries(clientRequestHeaders())) config.headers[name] = value;

  // Attach only after synchronous request preparation succeeds. If preparation
  // rejects, no adapter/network attempt exists and therefore no span should be
  // left waiting for a response interceptor that Axios cannot associate.
  attachWebHttpClientTrace(config);
  // A write in flight holds a reload onto a new Web release (utils/reloadSafety).
  noteWriteSent(config, config.method);
  return config;
}, undefined, { synchronous: true });

export async function clearAuthAndRedirect() {
  try {
    await emitAuthTraceAndFlushBeforeUnload("slock.auth.session_cleared", {
      clearSessionCaller: "clearAuthAndRedirect",
      logoutTrigger: "terminal_verdict",
    });
  } finally {
    // The session's local tables (store/localTables); the next boot finishes the delete if the page leaves first.
    forgetLocalUser(localTableSession());
    // And its composer drafts, with any pending write dropped so the unload flush cannot restore them.
    forgetDrafts(localTableSession());
    // And any local personal-dictionary edit-learning candidates (#wg-live:#47) or cached reusable dictation tokens (#wg-live:#62).
    purgeVoiceDictationDictionaryLearningStorage({ userId: localTableSession() });
    notifyVoiceDictationSessionCleared("session_cleared");
    localStorage.removeItem("slock_access_token");
    localStorage.removeItem("slock_refresh_token");
    authTokenSync.publishCleared();
    notifyRootServerSignedOut();
    // Task #164: the saved unread counts and Activity rows belong to the
    // session that just ended (401, refresh refused), not to whoever signs in next.
    clearAllLastCounts();
    purgeStoredMachineKeys();
    window.location.href = "/";
  }
}

type PrimaryRetryConfig = InternalAxiosRequestConfig & {
  _primaryRetry?: PrimaryReadRetryState;
  _readMutationBusyRetry?: ReadMutationBusyRetryState;
  _retry?: boolean;
  _primaryProbe?: boolean;
};

/**
 * A read answered `503 primary_unavailable` (api/primaryUnavailable.ts) is
 * sent again after the server's `Retry-After` plus jitter, up to the retry and
 * total-wait caps; the promise it returns settles as the retried request does.
 * Null when it is not sent again: a write (its 503 may follow a commit whose
 * answer was lost), a request without config, an aborted one, or the caps
 * reached, or the service notice's probe (api/primaryProbe.ts: one send, its
 * own backoff); the caller then sees the 503 as any other failure. The resend is
 * a new attempt: a 401 on it (a token that expired during the wait) may
 * refresh again.
 */
function retryPrimaryUnavailableRead(config: PrimaryRetryConfig | undefined, error: unknown): Promise<unknown> | null {
  if (!config || config._primaryProbe || !isRepeatableMethod(config.method)) return null;
  const signal = config.signal as AbortSignal | undefined;
  if (signal?.aborted) return null;
  const state = config._primaryRetry ?? { retries: 0, waitedMs: 0 };
  const delayMs = primaryReadRetryDelayMs(error, state);
  if (delayMs === null) return null;
  config._primaryRetry = { retries: state.retries + 1, waitedMs: state.waitedMs + delayMs };
  return waitUnlessAborted(delayMs, signal).then(
    () => {
      // Another person signed in during the wait: the caller gets the 503.
      if (!storedTokenIsSentPerson(config)) return Promise.reject(error);
      config._retry = false;
      return api(config);
    },
    // Aborted while waiting: what the caller would have seen had the request itself been aborted.
    () => Promise.reject(new CanceledError(undefined, config)),
  );
}

/**
 * A read write answered `429 read_mutation_busy` (api/readMutationBusy.ts):
 * nothing was written, so it is sent again after `Retry-After` plus jitter, up
 * to the retry and total-wait caps, whatever its method. Null when it is not
 * resent (no config, aborted, the caps reached); the caller then sees the 429.
 */
function retryReadMutationBusy(config: PrimaryRetryConfig | undefined, error: unknown): Promise<unknown> | null {
  if (!config) return null;
  const signal = config.signal as AbortSignal | undefined;
  if (signal?.aborted) return null;
  const state = config._readMutationBusyRetry ?? { retries: 0, waitedMs: 0 };
  const delayMs = readMutationBusyRetryDelayMs(error, state);
  if (delayMs === null) return null;
  config._readMutationBusyRetry = { retries: state.retries + 1, waitedMs: state.waitedMs + delayMs };
  // Still an unsent write while it waits: a reload onto a new release would drop it (utils/reloadSafety).
  noteWriteSent(config, config.method);
  return waitUnlessAborted(delayMs, signal).then(
    () => {
      // Another person signed in during the wait: the caller gets the 429.
      if (!storedTokenIsSentPerson(config)) {
        noteWriteSettled(config);
        return Promise.reject(error);
      }
      config._retry = false;
      // The resend is a new request config, counted on its own when it goes out.
      noteWriteSettled(config);
      return api(config);
    },
    () => {
      noteWriteSettled(config);
      return Promise.reject(new CanceledError(undefined, config));
    },
  );
}

function bearerTokenFromHeaders(headers: unknown): string | null {
  let raw: unknown;
  if (headers instanceof AxiosHeaders) {
    raw = headers.get("Authorization");
  } else if (typeof headers === "object" && headers !== null) {
    const record = headers as Record<string, unknown>;
    raw = record.Authorization ?? record.authorization;
  }
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match?.[1] ?? null;
}

/**
 * Whether a resend of `config` would go out as the person it was sent as. The
 * request interceptor stamps the access token stored at the resend, and tokens
 * are shared by every tab: after another tab signs in as someone else, a resend
 * would make the request as them, on the server it was made for
 * (#triage:#826). Then it is not resent; nothing is cleared, as their session
 * is valid. A stored token with no readable subject counts as another person's;
 * a request sent with none (an opaque token, or no token) can't be compared and
 * is resent as before.
 */
function storedTokenIsSentPerson(config: InternalAxiosRequestConfig): boolean {
  const sentSubject = accessTokenSubject(bearerTokenFromHeaders(config.headers));
  return sentSubject === null || accessTokenSubject(localStorage.getItem("slock_access_token")) === sentSubject;
}

// Response interceptor — handle 401 with deduplicated token refresh
api.interceptors.response.use(
  (response) => {
    noteWriteSettled(response.config);
    // The server answered: an app notice that it is unavailable can go (store/serviceNotice).
    noteServiceAnswered();
    finishWebHttpClientTrace(response.config, {
      statusCode: response.status,
      responseData: response.data,
      responseHeaders: response.headers,
    });
    return response;
  },
  async (error) => {
    const originalRequest = error.config ?? CONFIGLESS_REQUEST;
    noteWriteSettled(error.config);
    finishWebHttpClientTrace(originalRequest, {
      statusCode: error.response?.status,
      cancelled: axios.isCancel(error),
      failure: error,
      responseData: error.response?.data,
      responseHeaders: error.response?.headers,
    });
    // An error toast raised right after this failure shows its trace id (#proj-o11y:#18).
    // Not for a cancelled request, nor a 401, which is refreshed and retried below.
    if (!axios.isCancel(error) && error.response?.status !== 401) recordFailedRequestTraceId(error);

    // A scheduled account deletion refuses every other API (403
    // `account_deletion_pending`): App then shows the pending-deletion page
    // in place of the app (store/accountDeletionPending.ts).
    noteAccountDeletionPendingFrom(error);
    // A Server that requires its single sign-on (403 SSO_REQUIRED): sign in with it and come back.
    redirectForSsoRequired(error);

    // The main database is down (503 `primary_unavailable`, api/primaryUnavailable.ts):
    // the app notice shows, and a read is sent again after Retry-After. A write
    // is not: the caller keeps the person's input and says it is unconfirmed.
    // A replica's replay conflict (same code, `reason: "replica_conflict"`) is
    // not an outage: one resend of the read, and no notice.
    if (isPrimaryUnavailableError(error)) {
      if (!isReplicaConflictError(error)) notePrimaryUnavailable(Date.now(), parseRetryAfterMs(error.response?.headers));
      return retryPrimaryUnavailableRead(error.config, error) ?? Promise.reject(error);
    }
    // A read write the server refused before writing anything (429
    // `read_mutation_busy`): sent again after Retry-After, silently.
    if (isReadMutationBusyError(error)) {
      return retryReadMutationBusy(error.config, error) ?? Promise.reject(error);
    }

    // Don't retry auth endpoints or already-retried requests. A wrong password
    // sent inline (POST /me/account/deletion's `password`) is a 401 too, but
    // not about this sign-in: refreshing and resending it would count it twice.
    if (
      error.response?.status === 401 &&
      error.response?.data?.code !== "password_incorrect" &&
      !originalRequest._retry &&
      !originalRequest.url?.includes("/auth/")
    ) {
      originalRequest._retry = true;

      // If another tab or a native host WebView already rotated `slock_access_token`
      // for the same account while this request was in flight, retry once with the
      // newer token instead of running a refresh (which throws MissingRefreshTokenError
      // in access-only host WebViews and would clear the freshly rotated token).
      const sentToken = bearerTokenFromHeaders(originalRequest.headers);
      const latestToken = localStorage.getItem("slock_access_token");
      const sentSubject = accessTokenSubject(sentToken);
      if (
        sentToken
        && latestToken
        && latestToken !== sentToken
        && sentSubject !== null
        && accessTokenSubject(latestToken) === sentSubject
        && !isAccessTokenExpired(latestToken, Date.now())
      ) {
        originalRequest.headers.Authorization = `Bearer ${latestToken}`;
        return api(originalRequest);
      }

      try {
        const { accessToken: newToken } = await refreshTokensWithDedupe();
        // The refresh answers with whoever is signed in by then: a session
        // another tab stored meanwhile wins (utils/refreshCoordinator.ts).
        // Another person's: the caller gets this request's 401, nothing cleared.
        if (!storedTokenIsSentPerson(originalRequest)) return Promise.reject(error);

        originalRequest.headers.Authorization = `Bearer ${newToken}`;
        return api(originalRequest);
      } catch (refreshError: any) {
        // The refresh itself met the database outage. That says nothing about
        // the session (only a 401 ends it, utils/authVerdict.ts): keep it, never
        // log out here. A read is tried again, refresh included, after
        // Retry-After; anything else rejects with the 503 for its caller.
        if (isPrimaryUnavailableError(refreshError)) {
          notePrimaryUnavailable(Date.now(), parseRetryAfterMs(refreshError.response?.headers));
          return retryPrimaryUnavailableRead(error.config, refreshError) ?? Promise.reject(refreshError);
        }
        const status = refreshError?.response?.status as number | undefined;
        const noRefreshToken = isMissingRefreshTokenError(refreshError);
        const action = getProtectedRequestAuthFailureAction({
          status,
          hasRefreshToken: !noRefreshToken,
          // task #632: a visitor who never signed in holds neither token, and a
          // 401 for them means "this needs a login", not "your session ended".
          // Read at failure time, which can race a concurrent logout that has
          // already cleared storage — but that request is redirecting anyway, so
          // the page outcome is the same.
          hasAccessToken: localStorage.getItem("slock_access_token") !== null,
          authRefreshAttemptId: authRefreshAttemptIdFromError(refreshError),
          ...getAuthRuntimeSnapshot(),
        });
        if (action === "logout") {
          void clearAuthAndRedirect();
          return;
        }

        // "no-session" joins "keep-session" / "defer-to-auth-restore" here: the
        // caller sees the 401 and decides for itself. Nothing is cleared and the
        // page is not navigated.
        return Promise.reject(refreshError);
      }
    }

    return Promise.reject(error);
  }
);

export default api;
