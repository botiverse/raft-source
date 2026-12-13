// A managed MCP sign-in finished by Raft Desktop (#proj-desktop:#63; server
// services/managedMcpOAuthAppCompletion.ts). Desktop's page (app://raft) is
// cross-site to the API, so the start's browser-binding cookie is never stored
// there and the browser callback would refuse the sign-in. Instead:
//   1. the shell binds 127.0.0.1 (raftDesktop.auth.beginMcpLoopback → port);
//   2. POST /mcp/apps/:appId/connections/oauth/start with `appCompletion`
//      (a PKCE S256 challenge and the loopback port) → { attemptId, launchUrl }:
//      no authorization URL, no state reaches this page;
//   3. the shell opens launchUrl (the API's one-time redirect to the provider)
//      in the system browser; the provider sends the browser to the API's
//      callback, which holds the provider's code and sends the browser to the
//      loopback with a one-time completion code;
//   4. POST /mcp/oauth/attempts/:attemptId/complete { code, codeVerifier }:
//      only now are tokens obtained, on the server; none reach the browser,
//      the shell or this page.
// While the server's flag is off, start answers
// `managed_mcp_app_completion_unavailable` and the caller keeps Open in Browser.
//
// The flow takes the bridge and the HTTP calls as arguments so it is tested
// with fakes; useMcpOAuthSignIn wires it to the app.

import { MANAGED_MCP_APP_COMPLETION_UNAVAILABLE_CODE } from "@botiverse/raft-shared";
import type {
  DesktopAuthBridge,
  ManagedMcpOAuthAppCompleteResponse,
  ManagedMcpOAuthAppCompletionInput,
  ManagedMcpOAuthAppStartResponse,
} from "@botiverse/raft-shared";
import { getApiErrorResponse, refusalCodeOf } from "../../../utils/apiErrorResponse";
import { pkceChallenge, randomBase64Url } from "../../../utils/pkce";

/** The shell's half of the MCP sign-in: present on Raft Desktop builds that have it. */
export type DesktopMcpAuth = Pick<DesktopAuthBridge, "awaitCallback" | "cancel">
  & Required<Pick<DesktopAuthBridge, "beginMcpLoopback" | "openMcpLaunchUrl">>;

/** The bridge when this Raft Desktop can finish an MCP sign-in itself; null elsewhere (a browser, an older Desktop). */
export function desktopMcpAuth(auth: DesktopAuthBridge | null): DesktopMcpAuth | null {
  if (!auth || typeof auth.beginMcpLoopback !== "function" || typeof auth.openMcpLaunchUrl !== "function") return null;
  return auth as DesktopMcpAuth;
}

/** The server does not finish desktop sign-ins (its flag is off): the caller keeps Open in Browser. */
export class McpDesktopCompletionUnavailableError extends Error {
  constructor() {
    super(MANAGED_MCP_APP_COMPLETION_UNAVAILABLE_CODE);
    this.name = "McpDesktopCompletionUnavailableError";
  }
}

/** Whether a start was refused because the server does not finish desktop sign-ins. */
export function isMcpDesktopCompletionUnavailable(error: unknown): boolean {
  if (error instanceof McpDesktopCompletionUnavailableError) return true;
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data;
  return getApiErrorResponse(error)?.status === 409 && refusalCodeOf(data) === MANAGED_MCP_APP_COMPLETION_UNAVAILABLE_CODE;
}

export interface DesktopMcpSignInDeps {
  auth: DesktopMcpAuth;
  /** The start request with `appCompletion` added to the caller's body; resolves the JSON body. */
  start: (appCompletion: ManagedMcpOAuthAppCompletionInput) => Promise<ManagedMcpOAuthAppStartResponse>;
  /** POST /mcp/oauth/attempts/:attemptId/complete; resolves the JSON body. */
  complete: (mcpAttemptId: string, body: { code: string; codeVerifier: string }) => Promise<ManagedMcpOAuthAppCompleteResponse>;
  /**
   * Told the shell's loopback attempt id as soon as it is armed (so it can be cancelled), and the
   * MCP attempt once started. Throwing ends the flow there (cancelled meanwhile).
   */
  onLoopback?: (loopbackAttemptId: string) => void;
  onStarted?: (started: ManagedMcpOAuthAppStartResponse) => void;
  /** The browser came back: the completion is running (Cancel no longer stops it). */
  onCompleting?: () => void;
}

/**
 * The whole desktop MCP sign-in: resolves with the completion's answer once the account is
 * connected. Rejects with McpDesktopCompletionUnavailableError when the server does not finish
 * desktop sign-ins, with `oauth_provider_error:denied|failed` when the sign-in ended in the
 * browser, `oauth_loopback_timeout` when the browser never came back, or the HTTP error of a
 * refused start or completion. The loopback is ended on every failure.
 */
export async function runDesktopMcpSignIn(deps: DesktopMcpSignInDeps): Promise<ManagedMcpOAuthAppCompleteResponse> {
  const codeVerifier = randomBase64Url(32); // 43 base64url chars (RFC 7636 §4.1)
  const codeChallenge = await pkceChallenge(codeVerifier);
  const { attemptId: loopbackAttemptId, port } = await deps.auth.beginMcpLoopback();
  let code: string;
  let mcpAttemptId: string;
  try {
    deps.onLoopback?.(loopbackAttemptId);
    let started: ManagedMcpOAuthAppStartResponse;
    try {
      started = await deps.start({ codeChallenge, codeChallengeMethod: "S256", loopback: { host: "127.0.0.1", port } });
    } catch (error) {
      throw isMcpDesktopCompletionUnavailable(error) ? new McpDesktopCompletionUnavailableError() : error;
    }
    if (typeof started?.attemptId !== "string" || typeof started.launchUrl !== "string") throw new Error("oauth_bad_start_response");
    mcpAttemptId = started.attemptId;
    deps.onStarted?.(started);
    await deps.auth.openMcpLaunchUrl(loopbackAttemptId, { mcpAttemptId, launchUrl: started.launchUrl });
    const callback = await deps.auth.awaitCallback(loopbackAttemptId);
    // Defence in depth only: main settles this attempt only for the MCP attempt it opened.
    if (callback.state !== mcpAttemptId) throw new Error("oauth_state_mismatch");
    code = callback.code;
  } catch (error) {
    deps.auth.cancel(loopbackAttemptId);
    throw error;
  }
  deps.onCompleting?.();
  return deps.complete(mcpAttemptId, { code, codeVerifier });
}

/** The browser leg ended without a code: `denied` (the person declined) or `failed`; null for any other failure. */
export function mcpLoopbackFailure(error: unknown): "denied" | "failed" | null {
  const message = error instanceof Error ? error.message : "";
  const match = /(?:^|[\s:])oauth_provider_error:(denied|failed)\s*$/.exec(message);
  return match ? (match[1] as "denied" | "failed") : null;
}

/** The loopback waited out its time (the browser never came back). Also read at the end of Electron's IPC wrapping. */
export function isMcpLoopbackTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /(?:^|[\s:])oauth_loopback_timeout\s*$/.test(message);
}

/**
 * The shell ended the attempt for a newer one or a cancel (the person moved on), or no longer has
 * it (`oauth_not_armed`: another window's sign-in took the shell's one slot meanwhile).
 */
export function isMcpLoopbackEnded(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /(?:^|[\s:])oauth_(superseded|cancelled|not_armed)\s*$/.test(message);
}

/**
 * The shell refused the launch URL (`oauth_bad_mcp_launch_url`): the server's launch origin is not
 * this build's API origin. Nothing was opened; the caller falls back to Open in Browser.
 */
export function isMcpLaunchUrlRefused(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /(?:^|[\s:])oauth_bad_mcp_launch_url\s*$/.test(message);
}
