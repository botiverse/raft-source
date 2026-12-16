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
// refreshes the token, unless another person signed in meanwhile. The execute route itself is not keyed: one send per
// answer is the caller's (the undo hook takes the waiting answer before
// sending it, so it goes once). Closing a question card without answering
// waits for the same Undo and leaves the same way (questionCardClose.ts, through
// postActionCardKeepalive).

import type { ActionCardFormSubmission } from "@botiverse/raft-shared";
import { postKeepalive, sendKeepalive } from "../../api/keepaliveRequest";
import { executeActionCard } from "./actionCardCommon";
import type { ActionCardMutationResponse } from "./actionCardCommon";

export { postKeepalive, sendKeepalive };

export function executeActionCardKeepalive(
  messageId: string,
  confirmationVersion: number | undefined,
  form: ActionCardFormSubmission,
): Promise<ActionCardMutationResponse> {
  // As axios writes it: an undefined version is left out.
  return postActionCardKeepalive(messageId, "execute", { expectedState: "prepared", expectedConfirmationVersion: confirmationVersion, form },
    () => executeActionCard(messageId, confirmationVersion, form));
}

/** `POST /actions/:messageId/<action>` with `keepalive`; `throughApiClient` sends it again after a 401 on a page still shown, as the same person. */
export function postActionCardKeepalive(
  messageId: string,
  action: "execute" | "close",
  body: object,
  throughApiClient: () => Promise<ActionCardMutationResponse>,
): Promise<ActionCardMutationResponse> {
  return postKeepalive<ActionCardMutationResponse>(`/actions/${messageId}/${action}`, body, throughApiClient);
}
