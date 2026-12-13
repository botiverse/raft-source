/**
 * The server's own sentence in a failed billing request (`{ error }` in the body), if it sent one.
 * An unexpected server error (a body with `correlationId`, from sendJsonServerError) carries only a
 * generic English line such as "Failed to update pack quantity": the caller's localized fallback
 * says it better, with the trace id beside it (traceIdFromError).
 */
export function billingServerError(err: unknown): string | undefined {
  const data = (err as { response?: { data?: { error?: string; correlationId?: string } } }).response?.data;
  return data?.correlationId ? undefined : data?.error;
}
