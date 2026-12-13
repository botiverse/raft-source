import assert from "node:assert/strict";

import type { fetch as undiciFetch } from "undici";

import {
  authorizeDeviceCode,
  DeviceCodeLoginError,
  describeDeviceCodeLoginError,
  pollAgentKey,
} from "./deviceAuthClient";

type UndiciFetch = typeof undiciFetch;

const AGENT_KEY_GRANT = { kind: "agent_key" as const, machineName: "raft-cli", hostname: "host", os: "Linux", agentId: "11111111-2222-3333-4444-555555555555" };
type FetchInput = Parameters<UndiciFetch>[0];
type FetchInit = Parameters<UndiciFetch>[1];

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("authorizeDeviceCode returns the handle + absolutized verificationUri, never a link with the code in it", async () => {
  const bodies: unknown[] = [];
  const fakeFetch = (async (input: FetchInput, init?: FetchInit) => {
    const url = typeof input === "string" ? input : String(input);
    if (url.endsWith("/api/auth/device/authorize")) {
      bodies.push(JSON.parse(String(init?.body)));
      // An older server still sends verification_uri_complete: ignored.
      return makeJsonResponse(201, {
        deviceCode: "dc-9",
        userCode: "WXYZ-7777",
        verificationUri: "/device",
        verificationUriComplete: "/device?user_code=WXYZ-7777",
        expiresIn: 600,
        interval: 5,
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as UndiciFetch;

  const auth = await authorizeDeviceCode({
    serverUrl: "https://server.example.com/",
    grant: AGENT_KEY_GRANT,
    fetchImpl: fakeFetch,
  });

  assert.deepEqual(auth, {
    deviceCode: "dc-9",
    userCode: "WXYZ-7777",
    verificationUri: "https://server.example.com/device",
    expiresInSeconds: 600,
    intervalMs: 5000,
  });
  // The approval page names the program: the CLI's own name unless the caller gives one.
  assert.deepEqual(bodies, [{ clientName: "raft-cli", grant: AGENT_KEY_GRANT }]);
});

test("authorizeDeviceCode always sends the agent_key grant (with or without an agent id): never a plain device session", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fakeFetch = (async (_input: FetchInput, init?: FetchInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return makeJsonResponse(201, { deviceCode: "dc", userCode: "UC", verificationUri: "/login/device", expiresIn: 600, interval: 5 });
  }) as unknown as UndiciFetch;
  const picked = { kind: "agent_key" as const, machineName: "raft-cli", hostname: "host", os: "Linux" };
  await authorizeDeviceCode({ serverUrl: "https://server.example.com", grant: AGENT_KEY_GRANT, fetchImpl: fakeFetch });
  await authorizeDeviceCode({ serverUrl: "https://server.example.com", grant: picked, fetchImpl: fakeFetch });
  assert.deepEqual(bodies[0], { clientName: "raft-cli", grant: AGENT_KEY_GRANT });
  assert.deepEqual(bodies[1], { clientName: "raft-cli", grant: picked });
});

test("pollAgentKey returns the agent key, reads a session only from an older server's non-grant answer, and refuses anything else", async () => {
  const poll = (body: unknown) => pollAgentKey({
    serverUrl: "https://server.example.com",
    deviceCode: "dc",
    pollIntervalMs: 0,
    deadlineMs: Date.now() + 60_000,
    fetchImpl: (async () => makeJsonResponse(200, body)) as unknown as UndiciFetch,
  });
  const key = { credentialId: "cred-1", apiKey: "sk_agent_abc", scopes: ["read"], agentId: "agent-1", agentName: "Keyed", serverId: "server-1" };
  assert.deepEqual(await poll({ kind: "agent_key", ...key }), { kind: "agent_key", credential: key });

  const session = { accessToken: "a", refreshToken: "r", userId: "u" };
  assert.deepEqual(await poll(session), { kind: "legacy_session", session });

  for (const bad of [
    { kind: "agent_key", ...key, apiKey: "not-a-key" },
    { kind: "agent_key", ...key, serverId: undefined },
    { kind: "agent_key", ...session },
    { kind: "computer_attach", ...session },
    {},
  ]) {
    await assert.rejects(poll(bad), (err: unknown) => err instanceof DeviceCodeLoginError && err.code === "token_response_invalid");
  }
});

test("authorizeDeviceCode and pollAgentKey throw DeviceCodeLoginError with the server's code (device_login_disabled, access_denied)", async () => {
  const disabled = (async () => makeJsonResponse(404, { code: "device_login_disabled", error: "..." })) as unknown as UndiciFetch;
  await assert.rejects(
    () => authorizeDeviceCode({ serverUrl: "https://server.example.com", grant: AGENT_KEY_GRANT, fetchImpl: disabled }),
    (err: unknown) => err instanceof DeviceCodeLoginError && err.code === "device_login_disabled",
  );
  const denied = (async () => makeJsonResponse(403, { code: "access_denied" })) as unknown as UndiciFetch;
  await assert.rejects(
    () => pollAgentKey({ serverUrl: "https://server.example.com", deviceCode: "dc", pollIntervalMs: 0, deadlineMs: Date.now() + 60_000, fetchImpl: denied }),
    (err: unknown) =>
      err instanceof DeviceCodeLoginError && err.code === "access_denied" && err.message === describeDeviceCodeLoginError("access_denied"),
  );
});
