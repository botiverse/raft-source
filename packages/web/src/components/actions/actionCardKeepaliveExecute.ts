// A question card's answer sent as the page goes away (question-card spec
// §5.10, questionSubmitUndo.ts): pagehide, or the tab hidden (mobile Safari
// may never fire pagehide). An axios request started then is routinely
// cancelled with the page, so this is a `fetch` with `keepalive`, which the
// browser completes after unload. The same request as executeActionCard
// (actionCardCommon.tsx) through the api client (api/client.ts): the same URL
// under RUNTIME_API_BASE, the bearer token, the current server, the client
// headers, the same body; the browser's default `same-origin` credentials, as
// axios sends without withCredentials. What it cannot do, the page being
// gone: ask "Verify it's you"; such a failure is read as any other
// (readActionCardFormSubmitFailure). It keeps what the api client's
// interceptors do for every request: a `traceparent` span
// (startWebHttpClientSpan), a failure's trace id for the next error toast
// (recordFailedRequestTraceId), the pending-deletion page on 403
// account_deletion_pending; and a 401 while the page is still shown (the tab
// was hidden, not closed) is sent once more through the api client, which
// refreshes the token. The execute route itself is not keyed: one send per
// answer is the caller's (the undo hook takes the waiting answer before
// sending it, so it goes once). Closing a question card without answering
// waits for the same Undo and leaves the same way (questionCardClose.ts, through
// postActionCardKeepalive).

import type { ActionCardFormSubmission } from "@botiverse/raft-shared";
import { RUNTIME_API_BASE } from "../../runtimeEndpoints";
import { noteAccountDeletionPendingFrom } from "../../store/accountDeletionPending";
import { useServerStore } from "../../store/serverStore";
import { clientRequestHeaders } from "../../utils/clientPlatformHint";
import { recordFailedRequestTraceId } from "../../utils/requestTraceId";
import { startWebHttpClientSpan } from "../../utils/webHttpClientTrace";
import type { WebHttpClientSpan } from "../../utils/webHttpClientTrace";
import { executeActionCard } from "./actionCardCommon";
import type { ActionCardMutationResponse } from "./actionCardCommon";

export function executeActionCardKeepalive(
  messageId: string,
  confirmationVersion: number | undefined,
  form: ActionCardFormSubmission,
): Promise<ActionCardMutationResponse> {
  // As axios writes it: an undefined version is left out.
  return postActionCardKeepalive(messageId, "execute", { expectedState: "prepared", expectedConfirmationVersion: confirmationVersion, form },
    () => executeActionCard(messageId, confirmationVersion, form));
}

/** `POST /actions/:messageId/<action>` with `keepalive`; `throughApiClient` sends it again after a 401 on a page still shown. */
export function postActionCardKeepalive(
  messageId: string,
  action: "execute" | "close",
  body: object,
  throughApiClient: () => Promise<ActionCardMutationResponse>,
): Promise<ActionCardMutationResponse> {
  return postKeepalive<ActionCardMutationResponse>(`/actions/${messageId}/${action}`, body, throughApiClient);
}

/**
 * `POST <path>` (under the API base) with `keepalive`, as above, for any card's answer that leaves with
 * the page (an account-request card's Not now: mcpAccountRequestCard.tsx). A body-less answer (204) is null.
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
 * the current one.
 */
export async function sendKeepalive<T>(
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body: object | undefined,
  throughApiClient: () => Promise<T>,
  serverId?: string | null,
): Promise<T> {
  const headers: Record<string, string> = { ...(body ? { "Content-Type": "application/json" } : {}), ...clientRequestHeaders() };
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
  // Not once the session is gone (signed out meanwhile): there is no token to refresh.
  if (response.status === 401 && document.visibilityState === "visible" && localStorage.getItem("slock_access_token")) return throughApiClient();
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
