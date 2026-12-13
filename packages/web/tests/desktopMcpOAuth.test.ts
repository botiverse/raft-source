// A managed MCP sign-in finished by Raft Desktop (#proj-desktop:#63): the flow in
// src/components/settings/mcpApps/desktopMcpOAuth.ts against a fake shell and fake HTTP.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, vi } from "vitest";

vi.mock("../src/api/client", () => ({ default: { post: vi.fn() } }));
vi.mock("../src/store/authStore", () => ({ useAuthStore: { getState: () => ({}) } }));
vi.mock("../src/components/message/forwardToast", () => ({ forwardToast: { info: vi.fn(), error: vi.fn() } }));

import { MANAGED_MCP_APP_CODE_CHALLENGE_PATTERN, MANAGED_MCP_APP_CODE_VERIFIER_PATTERN } from "@botiverse/raft-shared";
import type { DesktopAuthBridge, ManagedMcpOAuthAppCompletionInput } from "@botiverse/raft-shared";
import {
  desktopMcpAuth,
  isMcpDesktopCompletionUnavailable,
  isMcpLaunchUrlRefused,
  isMcpLoopbackEnded,
  isMcpLoopbackTimeout,
  McpDesktopCompletionUnavailableError,
  mcpLoopbackFailure,
  runDesktopMcpSignIn,
} from "../src/components/settings/mcpApps/desktopMcpOAuth";
import type { DesktopMcpAuth } from "../src/components/settings/mcpApps/desktopMcpOAuth";

const MCP_ATTEMPT_ID = "3b241101-e2bb-4255-8caf-4136c566a962";
const LAUNCH_URL = "https://api.raft.build/api/mcp/oauth/launch/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

function fakeShell(callback: { code: string; state?: string } | Error = { code: "completion-code" }) {
  const calls: string[] = [];
  const opened: Array<{ attemptId: string; mcpAttemptId: string; launchUrl: string }> = [];
  const cancelled: string[] = [];
  const auth: DesktopMcpAuth = {
    beginMcpLoopback: async () => { calls.push("begin"); return { attemptId: "loopback-1", port: 49152 }; },
    openMcpLaunchUrl: async (attemptId, request) => { calls.push("open"); opened.push({ attemptId, ...request }); },
    awaitCallback: async () => {
      calls.push("await");
      if (callback instanceof Error) throw callback;
      return { code: callback.code, state: callback.state ?? opened.at(-1)?.mcpAttemptId ?? "" };
    },
    cancel: (attemptId) => { calls.push("cancel"); cancelled.push(attemptId); },
  };
  return { auth, calls, opened, cancelled };
}

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function refusal(status: number, code: string) {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { error: "refused", code } } });
}

test("starts with appCompletion (S256, the loopback port), opens the launch URL for that attempt, and completes with the code and the verifier", async () => {
  const shell = fakeShell();
  const starts: ManagedMcpOAuthAppCompletionInput[] = [];
  const completions: Array<{ id: string; body: { code: string; codeVerifier: string } }> = [];
  const events: string[] = [];
  const result = await runDesktopMcpSignIn({
    auth: shell.auth,
    start: async (appCompletion) => { starts.push(appCompletion); return { attemptId: MCP_ATTEMPT_ID, connectionId: "conn-1", launchUrl: LAUNCH_URL }; },
    complete: async (id, body) => { completions.push({ id, body }); return { attemptId: id, status: "connected", connectionId: "conn-1" }; },
    onLoopback: (id) => events.push(`loopback:${id}`),
    onStarted: (started) => events.push(`started:${started.attemptId}`),
    onCompleting: () => events.push("completing"),
  });
  assert.deepEqual(result, { attemptId: MCP_ATTEMPT_ID, status: "connected", connectionId: "conn-1" });
  assert.deepEqual(shell.calls, ["begin", "open", "await"], "nothing cancelled on success");
  assert.deepEqual(events, ["loopback:loopback-1", `started:${MCP_ATTEMPT_ID}`, "completing"]);
  assert.equal(starts.length, 1);
  const [appCompletion] = starts;
  assert.equal(appCompletion.codeChallengeMethod, "S256");
  assert.deepEqual(appCompletion.loopback, { host: "127.0.0.1", port: 49152 });
  assert.match(appCompletion.codeChallenge, MANAGED_MCP_APP_CODE_CHALLENGE_PATTERN);
  assert.deepEqual(shell.opened, [{ attemptId: "loopback-1", mcpAttemptId: MCP_ATTEMPT_ID, launchUrl: LAUNCH_URL }]);
  assert.equal(completions.length, 1);
  assert.equal(completions[0].id, MCP_ATTEMPT_ID);
  assert.equal(completions[0].body.code, "completion-code");
  assert.match(completions[0].body.codeVerifier, MANAGED_MCP_APP_CODE_VERIFIER_PATTERN);
  assert.equal(s256(completions[0].body.codeVerifier), appCompletion.codeChallenge, "the verifier proves the challenge the start sent");
});

test("the server does not finish desktop sign-ins (flag off): a typed error, the loopback ended, nothing opened", async () => {
  const shell = fakeShell();
  await assert.rejects(
    runDesktopMcpSignIn({
      auth: shell.auth,
      start: async () => { throw refusal(409, "managed_mcp_app_completion_unavailable"); },
      complete: async () => { throw new Error("never"); },
    }),
    (error: unknown) => error instanceof McpDesktopCompletionUnavailableError && isMcpDesktopCompletionUnavailable(error),
  );
  assert.deepEqual(shell.calls, ["begin", "cancel"]);
  assert.deepEqual(shell.cancelled, ["loopback-1"]);
});

test("another refused start, a declined sign-in, a callback for another attempt: the loopback is ended and nothing is completed", async () => {
  const cases: Array<{ shell: ReturnType<typeof fakeShell>; start?: () => Promise<never>; expected: (error: unknown) => boolean }> = [
    { shell: fakeShell(), start: async () => { throw refusal(403, "permission_denied"); }, expected: (error) => !isMcpDesktopCompletionUnavailable(error) && (error as { response?: { status?: number } }).response?.status === 403 },
    { shell: fakeShell(new Error("oauth_provider_error:denied")), expected: (error) => mcpLoopbackFailure(error) === "denied" },
    { shell: fakeShell(new Error("Error invoking remote method 'auth:await-callback': Error: oauth_loopback_timeout")), expected: isMcpLoopbackTimeout },
    { shell: fakeShell({ code: "c", state: "7c9e6679-7425-40de-944b-e07fc1f90ae7" }), expected: (error) => (error as Error).message === "oauth_state_mismatch" },
  ];
  for (const { shell, start, expected } of cases) {
    let completed = false;
    await assert.rejects(runDesktopMcpSignIn({
      auth: shell.auth,
      start: start ?? (async () => ({ attemptId: MCP_ATTEMPT_ID, connectionId: "conn-1", launchUrl: LAUNCH_URL })),
      complete: async () => { completed = true; throw new Error("never"); },
    }), expected);
    assert.equal(completed, false);
    assert.deepEqual(shell.cancelled, ["loopback-1"]);
  }
});

test("a completion the server refuses reaches the caller as its HTTP error (the browser leg already ended the loopback)", async () => {
  const shell = fakeShell();
  await assert.rejects(runDesktopMcpSignIn({
    auth: shell.auth,
    start: async () => ({ attemptId: MCP_ATTEMPT_ID, connectionId: "conn-1", launchUrl: LAUNCH_URL }),
    complete: async () => { throw refusal(400, "managed_mcp_oauth_invalid_state"); },
  }), (error: unknown) => (error as { response?: { status?: number } }).response?.status === 400 && !isMcpDesktopCompletionUnavailable(error));
  assert.deepEqual(shell.cancelled, []);
});

test("the bridge is used only when the shell has the MCP loopback; failure reasons are read through Electron's IPC wrapping", () => {
  assert.equal(desktopMcpAuth(null), null);
  const older = { beginLoopback: async () => ({ attemptId: "a", redirectUri: "x" }), openAuthorizationUrl: async () => {}, awaitCallback: async () => ({ code: "c", state: "s" }), cancel: () => {} } satisfies DesktopAuthBridge;
  assert.equal(desktopMcpAuth(older), null, "an older Desktop keeps Open in Browser");
  const current = { ...older, beginMcpLoopback: async () => ({ attemptId: "a", port: 1 }), openMcpLaunchUrl: async () => {} } satisfies DesktopAuthBridge;
  assert.equal(desktopMcpAuth(current), current);
  assert.equal(isMcpDesktopCompletionUnavailable(refusal(409, "managed_mcp_app_completion_unavailable")), true);
  assert.equal(isMcpDesktopCompletionUnavailable(refusal(409, "managed_mcp_oauth_busy")), false);
  assert.equal(isMcpDesktopCompletionUnavailable(refusal(400, "managed_mcp_app_completion_unavailable")), false);
  assert.equal(mcpLoopbackFailure(new Error("oauth_provider_error:failed")), "failed");
  assert.equal(mcpLoopbackFailure(new Error("oauth_provider_error:access_denied")), null);
  assert.equal(isMcpLoopbackEnded(new Error("Error invoking remote method 'auth:await-callback': Error: oauth_superseded")), true);
  assert.equal(isMcpLoopbackEnded(new Error("oauth_cancelled")), true);
  assert.equal(isMcpLoopbackEnded(new Error("Error invoking remote method 'auth:await-callback': Error: oauth_not_armed")), true);
  assert.equal(isMcpLoopbackEnded(new Error("oauth_loopback_timeout")), false);
  assert.equal(isMcpLaunchUrlRefused(new Error("Error invoking remote method 'auth:open-mcp-launch-url': Error: oauth_bad_mcp_launch_url")), true);
  assert.equal(isMcpLaunchUrlRefused(new Error("oauth_bad_authorization_url")), false);
});
