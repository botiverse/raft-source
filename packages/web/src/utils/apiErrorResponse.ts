import { showableRefusalSentence } from "@botiverse/raft-shared";

export interface ApiErrorResponse {
  status?: number;
  code?: string;
  error?: string;
}

export function getApiErrorResponse(error: unknown): ApiErrorResponse | undefined {
  if (!error || typeof error !== "object" || !("response" in error)) return undefined;
  const response = error.response;
  if (!response || typeof response !== "object") return undefined;

  const status = "status" in response && typeof response.status === "number"
    ? response.status
    : undefined;
  const data = "data" in response ? response.data : undefined;
  const message = data && typeof data === "object" && "error" in data && typeof data.error === "string"
    ? data.error
    : undefined;

  const code = data && typeof data === "object" && "code" in data && typeof data.code === "string"
    ? data.code
    : undefined;
  return { status, error: message, ...(code ? { code } : {}) };
}

/**
 * A refusal's code in both shapes (#wg-ax:#13 P3): `code` as refuse() sends
 * it (`{ error: <sentence>, code, errorCode }`), else `error` from a route
 * that still sends the code there (the old shape, e.g. `{ error:
 * "agreement_required" }`). Compare it only with listed codes (REFUSAL_CODES).
 */
export function refusalCodeOf(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const { code, error } = data as { code?: unknown; error?: unknown };
  if (typeof code === "string" && code) return code;
  return typeof error === "string" && error ? error : undefined;
}

/**
 * A 4xx refusal's sentence as the server wrote it, for a person to read
 * instead of local copy picked by its code (#wg-ax:#13 P3: a code that only
 * picks wording is off the list). Null for the old shape that sends a code as
 * `error`, a 5xx's "Failed to ...", no answer at all, or text a client may not
 * show (showableRefusalSentence): the caller keeps a short local line for those.
 */
export function refusalSentenceOf(err: unknown): string | null {
  const response = getApiErrorResponse(err);
  const status = response?.status;
  if (status === undefined || status < 400 || status >= 500) return null;
  return showableRefusalSentence(response?.error);
}
