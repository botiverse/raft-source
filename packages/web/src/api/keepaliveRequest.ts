// Generic `fetch(..., { keepalive: true })` transport for requests that must
// survive page unload (`pagehide` / `visibilitychange`, e.g. message delete
// undo flush or action-card answer undo flush). Kept separate from
// `components/actions/actionCardKeepaliveExecute.ts` so boot-path callers such
// as `messageMutationClient.ts` do not pull the deferred ActionCard runtime
// into the initial bundle.

import { RUNTIME_API_BASE } from "../runtimeEndpoints";
import { noteAccountDeletionPendingFrom } from "../store/accountDeletionPending";
import { useServerStore } from "../store/serverStore";
import { clientRequestHeaders } from "../utils/clientPlatformHint";
import { accessTokenSubject } from "../utils/hostAccessTokenSync";
import { recordFailedRequestTraceId } from "../utils/requestTraceId";
import { startWebHttpClientSpan } from "../utils/webHttpClientTrace";
import type { WebHttpClientSpan } from "../utils/webHttpClientTrace";

/**
 * `POST <path>` (under the API base) with `keepalive`, for any answer that
 * leaves with the page (e.g. action-card execute/close or account-request
 * Not now). A body-less answer (204) is null.
 */
export function postKeepalive<T>(path: string, body: object, throughApiClient: () => Promise<T>): Promise<T> {
  return sendKeepalive<T>("POST", path, body, throughApiClient);
}

/**
 * `<method> <path>` with `keepalive`, as `postKeepalive`; without a body for a
 * request that has none (a message's delete waiting for its Undo:
 * components/message/messageDeleteUndo.ts). `serverId` names the request's
 * server, as the api client's `X-Server-Id` header does (that delete goes to
 * the server it was made on, whatever server is current when it goes); none:
 * the current one. `extraHeaders` go with it too (a link card execute's
 * Accept-Language: components/message/linkCardExecute.tsx).
 */
export async function sendKeepalive<T>(
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body: object | undefined,
  throughApiClient: () => Promise<T>,
  serverId?: string | null,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const headers: Record<string, string> = { ...(body ? { "Content-Type": "application/json" } : {}), ...clientRequestHeaders(), ...extraHeaders };
  const token = localStorage.getItem("slock_access_token");
  if (token) headers.Authorization = `Bearer ${token}`;
  const server = serverId || useServerStore.getState().current?.id;
  if (server) headers["X-Server-Id"] = server;
  let span: WebHttpClientSpan | null = null;
  try {
    span = startWebHttpClientSpan(method, path, undefined, RUNTIME_API_BASE);
    headers.traceparent = span.traceparent;
  } catch {
    // Tracing is diagnostic only: the answer goes without it.
  }
  const url = `${RUNTIME_API_BASE.replace(/\/$/, "")}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      keepalive: true,
      credentials: "same-origin",
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    endSpan(span, { requestUrl: url, failure: err });
    throw err;
  }
  const data: unknown = await response.json().catch(() => null);
  endSpan(span, { statusCode: response.status, responseData: data, requestUrl: url });
  if (response.ok) return data as T;
  // The shape the api client's helpers and readActionCardFormSubmitFailure read from an axios error.
  const error = Object.assign(new Error(`Request failed with status code ${response.status}`), {
    response: { status: response.status, data, headers: { "x-trace-id": response.headers.get("x-trace-id") ?? undefined } },
    config: { headers },
  });
  noteAccountDeletionPendingFrom(error);
  // Not once the session is gone (signed out meanwhile): there is no token to refresh. Nor once
  // another person signed in meanwhile (another tab): the api client would send it as them, with
  // the token stored now (#triage:#826). A sent token that names no person can't be compared;
  // a stored one that names none counts as someone else's.
  const stored = localStorage.getItem("slock_access_token");
  const sentAs = accessTokenSubject(token);
  if (
    response.status === 401 && document.visibilityState === "visible" && stored
    && (sentAs === null || accessTokenSubject(stored) === sentAs)
  ) return throughApiClient();
  if (response.status !== 401) recordFailedRequestTraceId(error);
  throw error;
}

function endSpan(span: WebHttpClientSpan | null, input: Parameters<WebHttpClientSpan["end"]>[0]) {
  try {
    span?.end(input);
  } catch {
    // As startWebHttpClientSpan: failure-isolated.
  }
}
