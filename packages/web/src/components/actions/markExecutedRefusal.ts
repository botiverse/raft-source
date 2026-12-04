/**
 * A refused mark-executed that must be shown, not swallowed (actionCardIntentFlows): for
 * `integration:connect_mcp` the listed MCP_CONNECTION_NOT_AUTHORIZED / _RESULT_MISMATCH mean
 * nothing was created. The actions route answers `{ error, code, errorCode }` (routes/actions.ts
 * handleError); a Server from before P4 sends `errorCode` only, so both are read. Null: swallow it
 * (the resource exists).
 */
export function shownMarkExecutedRefusal(err: unknown): { text: string | null } | null {
  const data = (err as { response?: { data?: { error?: unknown; code?: unknown; errorCode?: unknown } } } | null)?.response?.data;
  const code = data?.code ?? data?.errorCode;
  if (code !== "MCP_CONNECTION_NOT_AUTHORIZED" && code !== "MCP_CONNECTION_RESULT_MISMATCH") return null;
  return { text: typeof data?.error === "string" && data.error ? data.error : null };
}
