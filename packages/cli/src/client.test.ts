import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { AgentContext } from "./auth/env";
import { hasColumnZeroCapability, hasForwardedResolveCapability, hasMessageFramesCapability, hasPlanUpgradeCardCapability, MANUAL_CONTEXT_CAPABILITY, MESSAGE_FRAMES_CAPABILITY, PLAN_UPGRADE_CARD_CAPABILITY, RAFT_CLIENT_CAPABILITIES_HEADER } from "@botiverse/raft-shared";
import { readRefusal } from "@botiverse/raft-shared/src/refusal";
import { createAgentApiSurfaceClient } from "./agentApiPath";
import { ApiClient, cliDeclaresMessageFrames } from "./client";
import { CliError } from "./core/errors";
import {
  __setCliTransportTraceSinkForTest,
  routeFamilyForPath,
  upstreamLayerForFetchError,
  type CliTransportNormalizedErrorAttrs,
} from "./transportTrace";
import { globalFetchJsonTransport, setJsonTransportForTests } from "./client";
import { setCanonicalFetchImplForTests } from "./proxy";
import { afterEach, beforeEach } from "vitest";
// These tests stub globalThis.fetch; route the client's JSON transport (node:http
// in production) through it.
let previousJsonTransport: ReturnType<typeof setJsonTransportForTests>;
beforeEach(() => { previousJsonTransport = setJsonTransportForTests(globalFetchJsonTransport); });
afterEach(() => { setJsonTransportForTests(previousJsonTransport); });
// A refused profile key is remembered on disk (state/credentialRefusalMemory.ts):
// each test gets its own state directory, never the host's Raft home.
let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(path.join(tmpdir(), "raft-client-test-"));
  process.env.SLOCK_CLI_STATE_DIR = stateDir;
});
afterEach(() => {
  delete process.env.SLOCK_CLI_STATE_DIR;
  rmSync(stateDir, { recursive: true, force: true });
});

const ctx: AgentContext = {
  agentId: "agent-1",
  serverUrl: "http://localhost:9999",
  serverId: "server-1",
  token: "token-1",
  clientMode: "self-hosted-runner",
  secretSource: "profile-credential-file",
  activeCapabilities: null,
};

test("ApiClient marks requests as slock CLI traffic", async () => {
  const original = globalThis.fetch;
  const calls: RequestInit[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(init ?? {});
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    const response = await client.request("POST", "/internal/agent-api/send", { content: "hi" });
    assert.equal(response.ok, true);
  } finally {
    globalThis.fetch = original;
  }

  assert.equal(calls.length, 1);
  const headers = new Headers(calls[0].headers);
  assert.equal(headers.get("X-Raft-Client"), "cli");
  // The Manual context contract, that it posts plan:upgrade cards, `inbox read`, `message resolve --forwarded`, then the first-party app entries this CLI carries (artifacts).
  assert.equal(headers.get(RAFT_CLIENT_CAPABILITIES_HEADER), `${MANUAL_CONTEXT_CAPABILITY},action-card:plan:upgrade@1,inbox-items@1,message-resolve-forwarded@1,message-resolve-body-pages@1,reminder-app-cli@1,message-ui@1,guide-app:artifacts@6,message-frames@1,column-zero@1`);
  assert.equal(hasForwardedResolveCapability(headers.get(RAFT_CLIENT_CAPABILITIES_HEADER)), true);
  // This CLI is built with the frames writing on, so it declares that it prints and reads it (derived from the switch: clientMessageFramesOff.test.ts).
  assert.equal(hasMessageFramesCapability(headers.get(RAFT_CLIENT_CAPABILITIES_HEADER)), true);
  // What a command that composes its own text prints in (`raft task view`): the writing declared here.
  assert.equal(cliDeclaresMessageFrames(), true);
  // `column-zero@1`: this CLI's printers never put someone else's text at the start of a line (the output of a program run by
  // `raft integration exec` excepted, by name). Declared while no row of columnZeroGuard.test.ts is open
  // (that file ties the two); the Server then writes the guide's sentence about where a `[Raft …]` notice counts, and answers
  // `task convert` / `task claim --message-id` in two parts.
  assert.equal(hasColumnZeroCapability(headers.get(RAFT_CLIENT_CAPABILITIES_HEADER)), true);
  assert.equal(headers.get("X-Agent-Id"), "agent-1");
  assert.equal(headers.get("X-Server-Id"), "server-1");
});

test("ApiClient declares it can post plan:upgrade cards on JSON and multipart requests (an upload's Free-limit refusal hints the card only then)", async () => {
  const original = globalThis.fetch;
  const calls: RequestInit[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(init ?? {});
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    await client.request("GET", "/internal/agent-api/history?channel=%23general");
    const form = new FormData();
    form.append("channelId", "channel-1");
    await client.requestMultipart("POST", "/internal/agent-api/upload", form);
  } finally {
    globalThis.fetch = original;
  }

  assert.equal(calls.length, 2);
  for (const call of calls) {
    const declared = new Headers(call.headers).get(RAFT_CLIENT_CAPABILITIES_HEADER);
    assert.ok(declared?.split(",").includes(PLAN_UPGRADE_CARD_CAPABILITY), String(declared));
    assert.equal(hasPlanUpgradeCardCapability(declared), true);
    assert.ok(declared?.split(",").includes(MESSAGE_FRAMES_CAPABILITY), String(declared));
  }
});

test("ApiClient rewrites supported legacy paths when using sk_agent credential", async () => {
  const original = globalThis.fetch;
  const inputs: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    inputs.push(String(input));
    return new Response(JSON.stringify({ state: "sent", messageId: "msg-1" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      clientMode: "self-hosted-runner",
      secretSource: "profile-credential-file",
      token: "sk_agent_1",
    });
    const response = await client.request("POST", "/internal/agent/agent-1/send", { target: "#general", content: "hi" });
    assert.equal(response.ok, true);
  } finally {
    globalThis.fetch = original;
  }

  assert.equal(inputs.length, 1);
  assert.equal(new URL(inputs[0]).pathname, "/internal/agent-api/send");
});

test("ApiClient sends explicit agent-api paths through the local agent proxy without rewriting", async () => {
  const original = globalThis.fetch;
  const inputs: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    inputs.push(String(input));
    return new Response(JSON.stringify({ state: "sent", messageId: "msg-1" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      serverUrl: "http://127.0.0.1:45678",
      clientMode: "managed-runner",
      secretSource: "agent-proxy-token-env",
      token: "sap_1",
    });
    const response = await client.request("POST", "/internal/agent-api/send", { target: "#general", content: "hi" });
    assert.equal(response.ok, true);
  } finally {
    globalThis.fetch = original;
  }

  assert.equal(inputs.length, 1);
  const url = new URL(inputs[0]);
  assert.equal(url.origin, "http://127.0.0.1:45678");
  assert.equal(url.pathname, "/internal/agent-api/send");
});

test("ApiClient exposes a binary request helper without choosing attachment routes", async () => {
  const original = globalThis.fetch;
  const inputs: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    inputs.push(String(input));
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      clientMode: "self-hosted-runner",
      secretSource: "profile-credential-file",
      token: "sk_agent_1",
    });
    const response = await client.requestBinary("GET", "/internal/agent-api/attachments/attachment-1");
    assert.equal(response.ok, true);
    assert.deepEqual([...response.body], [1, 2, 3]);
  } finally {
    globalThis.fetch = original;
  }

  assert.equal(inputs.length, 1);
  assert.equal(new URL(inputs[0]).pathname, "/internal/agent-api/attachments/attachment-1");
});

test("ApiClient follows one HTTPS attachment redirect without forwarding Raft credentials", async () => {
  const original = globalThis.fetch;
  const signedUrl = "https://objects.example.test/private/file?X-Amz-Signature=do-not-leak";
  const objectBytes = new Uint8Array([9, 8, 7, 6]);
  const calls: Array<{ input: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input: String(input), init: init ?? {} });
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { Location: signedUrl },
      });
    }
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(objectBytes.slice(0, 2));
        controller.enqueue(objectBytes.slice(2));
        controller.close();
      },
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      clientMode: "self-hosted-runner",
      secretSource: "profile-credential-file",
      token: "sk_agent_direct_download",
      activeCapabilities: ["read"],
    });
    const response = await client.requestBinary("GET", "/internal/agent-api/attachments/attachment-1");
    assert.equal(response.ok, true);
    assert.equal(response.status, 200);
    assert.equal(response.body.byteLength, objectBytes.byteLength);
    assert.equal(
      createHash("sha256").update(response.body).digest("hex"),
      createHash("sha256").update(objectBytes).digest("hex"),
    );
  } finally {
    globalThis.fetch = original;
  }

  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0]!.input).pathname, "/internal/agent-api/attachments/attachment-1");
  assert.equal(calls[0]!.init.redirect, "manual");
  const firstHeaders = new Headers(calls[0]!.init.headers);
  assert.equal(firstHeaders.get("authorization"), "Bearer sk_agent_direct_download");
  assert.equal(firstHeaders.get("x-agent-id"), "agent-1");
  assert.equal(firstHeaders.get("x-server-id"), "server-1");
  assert.equal(firstHeaders.get("x-slock-agent-active-capabilities"), "read");

  assert.equal(calls[1]!.input, signedUrl);
  assert.equal(calls[1]!.init.redirect, "error");
  assert.equal(calls[1]!.init.credentials, "omit");
  const objectHeaders = new Headers(calls[1]!.init.headers);
  for (const credentialHeader of [
    "authorization",
    "cookie",
    "x-agent-id",
    "x-server-id",
    "x-raft-client",
    "x-slock-agent-active-capabilities",
  ]) {
    assert.equal(objectHeaders.has(credentialHeader), false, `${credentialHeader} must not reach object storage`);
  }
});

test("ApiClient sends a proxied attachment redirect through the package fetch with its dispatcher", async () => {
  // Node's built-in fetch is another undici major than the package ProxyAgent;
  // paired, they fail before connecting (UND_ERR_INVALID_ARG). The object GET
  // behind HTTPS_PROXY must use the package fetch.
  const originalFetch = globalThis.fetch;
  const originalProxy = process.env.HTTPS_PROXY;
  const signedUrl = "https://objects.example.test/private/file?X-Amz-Signature=proxy-secret";
  const objectBytes = new Uint8Array([4, 3, 2, 1]);
  const globalCalls: string[] = [];
  const packageCalls: Array<{ input: string; init: RequestInit & { dispatcher?: unknown } }> = [];
  process.env.HTTPS_PROXY = "http://127.0.0.1:3128";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    globalCalls.push(String(input));
    return new Response(null, { status: 302, headers: { Location: signedUrl } });
  }) as typeof fetch;
  const previousImpl = setCanonicalFetchImplForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
    packageCalls.push({ input: String(input), init: init ?? {} });
    return new Response(objectBytes, { status: 200 });
  }) as typeof fetch);

  try {
    const client = new ApiClient(ctx);
    const response = await client.requestBinary("GET", "/internal/agent-api/attachments/attachment-1");
    assert.equal(response.ok, true);
    assert.deepEqual([...response.body], [...objectBytes]);
  } finally {
    setCanonicalFetchImplForTests(previousImpl);
    globalThis.fetch = originalFetch;
    if (originalProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = originalProxy;
  }

  assert.equal(globalCalls.length, 1, "only the plain-http server request uses the built-in fetch");
  assert.equal(packageCalls.length, 1);
  assert.equal(packageCalls[0]!.input, signedUrl);
  assert.ok(packageCalls[0]!.init.dispatcher, "the proxy dispatcher rides the package fetch");
  assert.equal(packageCalls[0]!.init.redirect, "error");
  assert.equal(new Headers(packageCalls[0]!.init.headers).has("authorization"), false);
});

test("ApiClient fails closed on expired or unapproved attachment redirects without exposing the signed URL", async () => {
  const original = globalThis.fetch;
  const signedUrl = "https://objects.example.test/private/file?X-Amz-Signature=expired-secret";
  let mode: "expired" | "same-origin" = "expired";
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    if (calls.length === 1 || (mode === "same-origin" && calls.length === 3)) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: mode === "expired"
            ? signedUrl
            : "http://localhost:9999/internal/agent-api/attachments/other",
        },
      });
    }
    return new Response("<Error><Code>ExpiredToken</Code></Error>", { status: 403 });
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    const expired = await client.requestBinary("GET", "/internal/agent-api/attachments/attachment-1");
    assert.equal(expired.ok, false);
    assert.equal(expired.status, 403);
    assert.equal(expired.error, "HTTP 403");
    assert.doesNotMatch(expired.error ?? "", /objects\.example|X-Amz|expired-secret/);

    mode = "same-origin";
    const unsafe = await client.requestBinary("GET", "/internal/agent-api/attachments/attachment-2");
    assert.equal(unsafe.ok, false);
    assert.equal(unsafe.status, 502);
    assert.match(unsafe.error ?? "", /redirect target was rejected/i);
    assert.doesNotMatch(unsafe.error ?? "", /internal\/agent-api|attachment-2/);
  } finally {
    globalThis.fetch = original;
  }

  assert.equal(calls.length, 3, "the rejected same-origin redirect must not receive a second request");
});

test("ApiClient reads a refused answer's sentence and next step from the fields the shared readRefusal reads, in its order", async () => {
  // The Server's guard (packages/server/src/services/columnZeroRefusalGuard.test.ts) prints a body through readRefusal as the
  // envelope would. This holds the client's own reading (client.ts parseJsonResponse) to it: `error` before `message`,
  // `suggestedNextAction` before `suggested_next_action`.
  const original = globalThis.fetch;
  const bodies = [
    { error: "E sentence.", message: "M sentence.", suggestedNextAction: "S step.", suggested_next_action: "T step.", code: "X" },
    { message: "M sentence.", suggested_next_action: "T step.", code: "X" },
    { error: "E sentence.", code: "X" },
  ];
  try {
    for (const body of bodies) {
      globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 409, headers: { "content-type": "application/json" } })) as typeof fetch;
      const response = await new ApiClient(ctx).request("POST", "/internal/agent-api/send", { content: "hi" });
      const shared = readRefusal(body);
      assert.equal(response.ok, false);
      assert.equal(response.error, shared.error, JSON.stringify(body));
      assert.equal(response.suggestedNextAction ?? undefined, shared.suggestedNextAction, JSON.stringify(body));
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient keeps a binary route's JSON refusal body and its step, as the JSON path does", async () => {
  const original = globalThis.fetch;
  const refusal = { error: "That file isn't in this version: list the files to find it.", code: "FILE_NOT_FOUND", errorCode: "FILE_NOT_FOUND", suggestedNextAction: "List the files, then download one of them.", details: { path: "a.png", version: 3 } };
  globalThis.fetch = (async () => new Response(JSON.stringify(refusal), { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    const client = new ApiClient(ctx);
    const response = await client.requestBinary("GET", "/internal/agent-api/artifacts/pt_abc/files/a.png");
    assert.equal(response.ok, false);
    assert.equal(response.status, 404);
    assert.equal(response.error, refusal.error);
    assert.equal(response.errorCode, "FILE_NOT_FOUND");
    assert.equal(response.suggestedNextAction, refusal.suggestedNextAction);
    assert.deepEqual(response.errorBody, refusal);
  } finally {
    globalThis.fetch = original;
  }
});

test("an attachment object download that cannot connect names the storage host and layer in the command's error", async () => {
  const original = globalThis.fetch;
  const signedUrl = "https://media.example.test/private/file?X-Amz-Signature=cs103-secret";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (!url.startsWith("https://media.example.test/")) {
      return new Response(null, { status: 302, headers: { Location: signedUrl } });
    }
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:443"), { code: "ECONNREFUSED", syscall: "connect" });
    throw new TypeError("fetch failed", { cause: refused });
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    await assert.rejects(
      () => createAgentApiSurfaceClient(client).attachments.view({ attachmentId: "attachment-1" }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        // The old sentence stays the prefix (scripts match it); the host and layer follow.
        assert.equal(
          err.message,
          "Agent API attachmentDownload transport request failed: could not connect to media.example.test (tcp, ECONNREFUSED)",
        );
        assert.doesNotMatch(err.message, /private\/file|X-Amz|cs103-secret/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient scrubs a signed object URL from attachment transport traces and errors", async () => {
  const original = globalThis.fetch;
  const signedUrl = "https://objects.example.test/private/file?X-Amz-Signature=trace-secret";
  const traces: CliTransportNormalizedErrorAttrs[] = [];
  let calls = 0;
  __setCliTransportTraceSinkForTest((_name, attrs) => traces.push(attrs));
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(null, { status: 302, headers: { Location: signedUrl } });
    }
    throw new Error(`GET ${signedUrl} failed`);
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    await assert.rejects(
      () => client.requestBinary("GET", "/internal/agent-api/attachments/attachment-1"),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        // The storage host and the nested failure stay diagnosable; the signed
        // path and query never appear.
        assert.match(message, /objects\.example\.test direct: unknown/);
        assert.doesNotMatch(message, /private\/file|X-Amz|trace-secret/);
        return true;
      },
    );
  } finally {
    __setCliTransportTraceSinkForTest(null);
    globalThis.fetch = original;
  }

  assert.equal(traces.length, 1);
  assert.equal(traces[0]!.route_family, "agent-api/attachments");
  assert.equal(traces[0]!.original_message, "GET [url] failed");
  assert.doesNotMatch(JSON.stringify(traces), /objects\.example|X-Amz|trace-secret/);
});

test("ApiClient rewrites server info and channel membership paths for sk_agent credential", async () => {
  const original = globalThis.fetch;
  const inputs: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    inputs.push(String(input));
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      clientMode: "self-hosted-runner",
      secretSource: "profile-credential-file",
      token: "sk_agent_1",
    });
    await client.request("GET", "/internal/agent/agent-1/server");
    await client.request("PATCH", "/internal/agent/agent-1/server", { name: "Runtime" });
    await client.requestMultipart("POST", "/internal/agent/agent-1/server/avatar", new FormData());
    await client.request("POST", "/internal/agent/agent-1/channels/channel-1/join");
    await client.request("POST", "/internal/agent/agent-1/channels/channel-1/leave");
    await client.request("POST", "/internal/agent/agent-1/channels/channel-1/mute");
    await client.request("POST", "/internal/agent/agent-1/channels/channel-1/unmute");
    await client.request("PATCH", "/internal/agent/agent-1/channels/channel-1", { name: "runtime" });
    await client.request("POST", "/internal/agent/agent-1/channels/channel-1/members", { user: "alice" });
    await client.request("DELETE", "/internal/agent/agent-1/channels/channel-1/members", { user: "alice" });
  } finally {
    globalThis.fetch = original;
  }

  assert.deepEqual(inputs.map((input) => new URL(input).pathname), [
    "/internal/agent-api/server",
    "/internal/agent-api/server",
    "/internal/agent-api/server/avatar",
    "/internal/agent-api/channels/channel-1/join",
    "/internal/agent-api/channels/channel-1/leave",
    "/internal/agent-api/channels/channel-1/mute",
    "/internal/agent-api/channels/channel-1/unmute",
    "/internal/agent-api/channels/channel-1",
    "/internal/agent-api/channels/channel-1/members",
    "/internal/agent-api/channels/channel-1/members",
  ]);
});

test("ApiClient rewrites mention action paths for sk_agent credential", async () => {
  const original = globalThis.fetch;
  const inputs: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    inputs.push(String(input));
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      clientMode: "self-hosted-runner",
      secretSource: "profile-credential-file",
      token: "sk_agent_1",
    });
    await client.request("GET", "/internal/agent/agent-1/mention-actions/pending");
    await client.request("POST", "/internal/agent/agent-1/mention-actions/execute", { action: "notify", resolutionIds: ["r-1"] });
  } finally {
    globalThis.fetch = original;
  }

  assert.deepEqual(inputs.map((input) => new URL(input).pathname), [
    "/internal/agent-api/mention-actions/pending",
    "/internal/agent-api/mention-actions/execute",
  ]);
});

test("ApiClient maps agent-api events response to legacy message check shape", async () => {
  const original = globalThis.fetch;
  const inputs: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    inputs.push(String(input));
    return new Response(JSON.stringify({ events: [{ seq: 1, content: "hello" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      clientMode: "self-hosted-runner",
      secretSource: "profile-credential-file",
      token: "sk_agent_1",
    });
    const response = await client.request<{ messages?: unknown[] }>("GET", "/internal/agent/agent-1/receive");
    assert.equal(response.ok, true);
    assert.deepEqual(response.data?.messages, [{ seq: 1, content: "hello" }]);
  } finally {
    globalThis.fetch = original;
  }

  const url = new URL(inputs[0]);
  assert.equal(url.pathname, "/internal/agent-api/events");
  assert.equal(url.searchParams.get("since"), "latest");
});

test("ApiClient shows a 403 scope deny's sentence with the scope it names, then the human remediation", async () => {
  // Server middleware shape: { error, requiredScope, reason }. The Server's
  // sentence is shown as sent (#wg-ax:#13 P3), with the scope from
  // `requiredScope`, then the step in the same line: many commands print only `error`.
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        error: "missing required scope",
        requiredScope: "message:send",
        reason: "missing_scope",
      }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    const response = await client.request("POST", "/internal/agent-api/send", { content: "hi" });
    assert.equal(response.ok, false);
    assert.equal(response.status, 403);
    assert.equal(response.errorCode, "SCOPE_DENIED");
    assert.equal(response.error, "missing required scope: `message:send`. Ask a human with editAgents authority to extend this agent's scopes.");
    assert.equal(response.suggestedNextAction, undefined, "the step is not printed twice");
    assert.doesNotMatch(response.suggestedNextAction ?? "", /Permissions tab|toggle/);
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient leaves non-scope 403s untouched", async () => {
  // Other 403 paths (e.g. requireServer, channel membership) don't include
  // `requiredScope`. They should pass through as-is — only scope denies get
  // the rewrite treatment.
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({ error: "Not a member of this channel" }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    const response = await client.request("POST", "/internal/agent-api/send", { content: "hi" });
    assert.equal(response.ok, false);
    assert.equal(response.status, 403);
    assert.equal(response.errorCode, null);
    assert.equal(response.error, "Not a member of this channel");
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient preserves server code and suggested next action from error bodies", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        ok: false,
        code: "knowledge_not_found",
        error: "Manual topic not found. Run `raft manual get index --intent \"Learn available Raft workflows\" --reason \"Need the topic catalog after a missing Manual topic\"`.",
        suggested_next_action: "Run `raft manual get index --intent \"Learn available Raft workflows\" --reason \"Need the topic catalog after a missing Manual topic\"` to see all available topics.",
      }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    const response = await client.request("GET", "/internal/agent-api/knowledge?topic=missing");
    assert.equal(response.ok, false);
    assert.equal(response.status, 404);
    assert.equal(response.errorCode, "knowledge_not_found");
    assert.match(response.error ?? "", /manual get index --intent/);
    assert.match(response.suggestedNextAction ?? "", /--reason/);
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient reads a contract-shaped error's message when it has no error field", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ code: "UPLOAD_FORBIDDEN", message: "The monthly upload quota is exhausted.", retryable: false }),
    { status: 403, headers: { "content-type": "application/json" } },
  )) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    const response = await client.request("POST", "/internal/agent-api/attachment-upload-sessions", {});
    assert.equal(response.ok, false);
    assert.equal(response.errorCode, "UPLOAD_FORBIDDEN");
    assert.equal(response.error, "The monthly upload quota is exhausted.");
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient surfaces invalid JSON responses instead of returning null data", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response("not-json", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    const response = await client.request("GET", "/internal/agent-api/server");
    assert.equal(response.ok, false);
    assert.equal(response.status, 200);
    assert.equal(response.errorCode, "INVALID_JSON_RESPONSE");
    assert.match(response.error ?? "", /Invalid JSON response/);
    assert.equal(response.data, null);
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient traces HTTP 5xx before command-level SERVER_5XX normalization", async () => {
  const original = globalThis.fetch;
  const events: Array<{ name: string; attrs: CliTransportNormalizedErrorAttrs }> = [];
  __setCliTransportTraceSinkForTest((name, attrs) => events.push({ name, attrs }));
  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({ error: "upstream failed" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    const response = await client.request("POST", "/internal/agent-api/tasks/claim?message_id=msg-private", {});
    assert.equal(response.ok, false);
    assert.equal(response.status, 503);
  } finally {
    globalThis.fetch = original;
    __setCliTransportTraceSinkForTest(null);
  }

  assert.equal(events.length, 1);
  assert.equal(events[0].name, "cli.transport.normalized_error");
  assert.deepEqual(events[0].attrs, {
    producer: "cli",
    normalized_code: "server_5xx",
    route_family: "tasks/claim",
    response_started: true,
    upstream_layer: "http_status",
    upstream_status: 503,
    serverId: "server-1",
    agentId: "agent-1",
    target_host_class: "local_daemon",
  });
});

test("CLI transport traces keep bare ETIMEDOUT distinct from explicit read timeouts", () => {
  const upstreamUrl = new URL("https://api.raft.build/internal/agent-api/tasks");
  const bareTimeout = Object.assign(new Error("request timeout while waiting for upstream"), { code: "ETIMEDOUT" });
  assert.equal(upstreamLayerForFetchError(upstreamUrl, bareTimeout), "unknown");

  const headersTimeout = Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" });
  assert.equal(upstreamLayerForFetchError(upstreamUrl, headersTimeout), "read_timeout");

  const bodyTimeout = Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT" });
  assert.equal(upstreamLayerForFetchError(upstreamUrl, bodyTimeout), "read_timeout");
});

test("ApiClient centrally raises local daemon proxy diagnostics from 5xx envelopes", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({
      error: "failed to proxy local agent request",
      code: "agent_proxy_failed",
      detail: "fetch failed",
      proxy: {
        layer: "local_daemon_proxy",
        correlation_id: "0123456789abcdef",
        route_family: "tasks/claim",
        failure_class: "pre_response_transport",
        cause_code: "UND_ERR_CONNECT_TIMEOUT",
        upstream_layer: "tcp",
        response_started: false,
        response_complete: false,
        target_host_class: "api.raft.build",
        launch_id: "launch-1",
        downstream_caller: "cli",
        upstream: "server",
      },
    }), {
      status: 502,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient(ctx);
    await assert.rejects(
      () => client.request("POST", "/internal/agent-api/tasks/claim", {}),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, "PROXY_5XX");
        assert.equal(err.message, "failed to proxy local agent request");
        assert.equal(err.layer, "local_daemon_proxy");
        assert.equal(err.correlationId, "0123456789abcdef");
        assert.equal(err.proxyRouteFamily, "tasks/claim");
        assert.equal(err.proxyFailureClass, "pre_response_transport");
        assert.equal(err.proxyCauseCode, "UND_ERR_CONNECT_TIMEOUT");
        assert.equal(err.proxyUpstreamLayer, "tcp");
        assert.equal(err.proxyResponseStarted, false);
        assert.equal(err.proxyResponseComplete, false);
        return true;
      },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient centrally raises marked streaming body failures as mid-response proxy diagnostics", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{\"events\":"));
        controller.error(new Error("socket closed after headers"));
      },
    }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-raft-correlation-id": "fedcba9876543210",
        "x-raft-proxy-stream-carrier": "1",
        "x-raft-proxy-route-family": "agent-api/events",
        "x-raft-proxy-target-host-class": "api.raft.build",
        "x-raft-proxy-launch-id": "launch-stream-carrier",
      },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      serverUrl: "http://127.0.0.1:45678",
      clientMode: "managed-runner",
      secretSource: "agent-proxy-token-env",
      token: "sap_1",
    });
    await assert.rejects(
      () => client.request("GET", "/internal/agent-api/history?channel=%23private"),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, "PROXY_5XX");
        assert.equal(err.layer, "local_daemon_proxy");
        assert.equal(err.correlationId, "fedcba9876543210");
        assert.equal(err.proxyFailureClass, "mid_response_transport");
        assert.equal(err.proxyCauseCode, "RESPONSE_BODY_STREAM_FAILED");
        assert.equal(err.proxyRouteFamily, "agent-api/events");
        assert.equal(err.proxyUpstreamLayer, "body_stream");
        assert.equal(err.proxyResponseStarted, true);
        assert.equal(err.proxyResponseComplete, false);
        assert.doesNotMatch(JSON.stringify(err), /private|socket closed|127\.0\.0\.1/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient keeps complete malformed marked JSON as INVALID_JSON_RESPONSE", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response("{ malformed json", {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-raft-correlation-id": "fedcba9876543210",
        "x-raft-proxy-stream-carrier": "1",
        "x-raft-proxy-route-family": "agent-api/events",
      },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      serverUrl: "http://127.0.0.1:45678",
      clientMode: "managed-runner",
      secretSource: "agent-proxy-token-env",
      token: "sap_1",
    });
    const response = await client.request("GET", "/internal/agent-api/history?channel=%23private");
    assert.equal(response.ok, false);
    assert.equal(response.status, 200);
    assert.equal(response.errorCode, "INVALID_JSON_RESPONSE");
    assert.equal(response.proxy, undefined);
    assert.match(response.error ?? "", /Invalid JSON response/);
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient preserves successful marked binary streams", async () => {
  const original = globalThis.fetch;
  const bytes = new Uint8Array([4, 5, 6]);
  globalThis.fetch = (async () => {
    return new Response(bytes, {
      status: 200,
      headers: {
        "x-raft-correlation-id": "fedcba9876543210",
        "x-raft-proxy-stream-carrier": "1",
        "x-raft-proxy-route-family": "agent-api/attachments",
      },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      serverUrl: "http://127.0.0.1:45678",
      clientMode: "managed-runner",
      secretSource: "agent-proxy-token-env",
      token: "sap_1",
    });
    const response = await client.requestBinary("GET", "/internal/agent-api/attachments/attachment-1");
    assert.equal(response.ok, true);
    assert.equal(response.errorCode, undefined);
    assert.equal(response.proxy, undefined);
    assert.deepEqual([...response.body], [...bytes]);
  } finally {
    globalThis.fetch = original;
  }
});

test("ApiClient traces local daemon loopback failures without leaking raw URL", async () => {
  const original = globalThis.fetch;
  const events: Array<{ name: string; attrs: CliTransportNormalizedErrorAttrs }> = [];
  __setCliTransportTraceSinkForTest((name, attrs) => events.push({ name, attrs }));
  globalThis.fetch = (async () => {
    throw new Error("fetch failed for http://127.0.0.1:45678/internal/agent-api/send?target=dm:@alice sk_agent_secret");
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      serverUrl: "http://127.0.0.1:45678",
      clientMode: "managed-runner",
      secretSource: "agent-proxy-token-file",
      token: "sap_1",
    });
    await assert.rejects(() => client.request("POST", "/internal/agent-api/send", { content: "hi" }));
  } finally {
    globalThis.fetch = original;
    __setCliTransportTraceSinkForTest(null);
  }

  assert.equal(events.length, 1);
  assert.equal(events[0].attrs.normalized_code, "transport_failure");
  assert.equal(events[0].attrs.producer, "cli");
  assert.equal(events[0].attrs.route_family, "agent-api/send");
  assert.equal(events[0].attrs.response_started, false);
  assert.equal(events[0].attrs.upstream_layer, "local_daemon_loopback");
  assert.equal(events[0].attrs.target_host_class, "local_daemon");
  assert.match(events[0].attrs.original_message ?? "", /\[url\]/);
  assert.doesNotMatch(events[0].attrs.original_message ?? "", /127\.0\.0\.1|target=|sk_agent_secret/);
});

test("ApiClient classifies api.slock.ai proxy connect failures as transport failures", async () => {
  const original = globalThis.fetch;
  const events: Array<{ name: string; attrs: CliTransportNormalizedErrorAttrs }> = [];
  __setCliTransportTraceSinkForTest((name, attrs) => events.push({ name, attrs }));
  globalThis.fetch = (async () => {
    throw new Error("proxy CONNECT failed before upstream response");
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      serverUrl: "https://api.slock.ai",
    });
    await assert.rejects(() => client.request("POST", "/internal/agent-api/send", { content: "hi" }));
  } finally {
    globalThis.fetch = original;
    __setCliTransportTraceSinkForTest(null);
  }

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].attrs, {
    producer: "cli",
    normalized_code: "transport_failure",
    route_family: "agent-api/send",
    response_started: false,
    upstream_layer: "proxy_connect",
    original_message: "proxy CONNECT failed before upstream response",
    serverId: "server-1",
    agentId: "agent-1",
    target_host_class: "api.slock.ai",
  });
});

test("ApiClient classifies api.raft.build as the Raft API host", async () => {
  const original = globalThis.fetch;
  const events: Array<{ name: string; attrs: CliTransportNormalizedErrorAttrs }> = [];
  __setCliTransportTraceSinkForTest((name, attrs) => events.push({ name, attrs }));
  globalThis.fetch = (async () => {
    throw new Error("proxy CONNECT failed before upstream response");
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      ...ctx,
      serverUrl: "https://api.raft.build",
    });
    await assert.rejects(() => client.request("POST", "/internal/agent-api/send", { content: "hi" }));
  } finally {
    globalThis.fetch = original;
    __setCliTransportTraceSinkForTest(null);
  }

  assert.equal(events.length, 1);
  assert.equal(events[0].attrs.target_host_class, "api.raft.build");
  assert.equal(events[0].attrs.route_family, "agent-api/send");
  assert.equal(events[0].attrs.upstream_layer, "proxy_connect");
});

test("transport route family classifier returns only closed route families", () => {
  assert.equal(routeFamilyForPath("/internal/agent-api/tasks/claim?message_id=msg-private"), "tasks/claim");
  assert.equal(routeFamilyForPath("/internal/agent-api/threads"), "threads");
  assert.equal(routeFamilyForPath("/api/attachments/attachment-secret"), "attachments/download");
  assert.equal(routeFamilyForPath("/internal/agent-api/unclassified/sk_agent_secret?target=dm:@alice"), "unknown");
});

test("ApiClient forwards the caller abort signal to canonical JSON transport", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.signal, controller.signal);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await new ApiClient(ctx).request("POST", "/internal/agent-api/integrations/token", { service: "test-rp" }, { signal: controller.signal });
  } finally { globalThis.fetch = original; }
});

// #proj-o11y:#47: a key the Server will not take again stops every command the
// same way: not retryable, its own exit status, the Server's code kept.
async function refusedCredentialError(
  clientCtx: AgentContext,
  status: number,
  body: Record<string, unknown>,
  call: (client: ApiClient) => Promise<unknown> = (client) => client.request("GET", "/internal/agent-api/server"),
): Promise<CliError | null> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
  try {
    await call(new ApiClient(clientCtx));
    return null;
  } catch (err) {
    if (err instanceof CliError) return err;
    throw err;
  } finally {
    globalThis.fetch = original;
  }
}

test("a revoked or unknown agent key stops the command: not retryable, exit 77, the Server's code", async () => {
  for (const code of ["agent_credential_revoked", "agent_credential_unknown"]) {
    // A key of its own per code: a refused key is answered from memory after (client.credentialRefusalMemory.test.ts).
    const err = await refusedCredentialError(
      { ...ctx, token: `token-${code}`, profileSlug: "my-bot" },
      401,
      { error: "Invalid agent credential", code, errorCode: code },
    );
    assert.ok(err, code);
    assert.equal(err.code, code);
    assert.equal(err.exitCode, 77);
    assert.equal(err.retryable, false);
    assert.equal(err.effect, "not_executed");
    assert.match(err.suggestedNextAction ?? "", /Do not retry/);
    assert.match(err.suggestedNextAction ?? "", /raft agent login --profile-slug my-bot/);
  }
});

test("a managed runner's refused key points at a restart by its owner, not at a login", async () => {
  const err = await refusedCredentialError(
    { ...ctx, clientMode: "managed-runner", secretSource: "agent-proxy-token-file" },
    401,
    { error: "Invalid agent credential", code: "agent_credential_revoked" },
  );
  assert.ok(err);
  assert.equal(err.exitCode, 77);
  assert.match(err.suggestedNextAction ?? "", /restart it/);
  assert.doesNotMatch(err.suggestedNextAction ?? "", /raft agent login/);
});

test("a key refused so often it is no longer checked (429) stops too, with the Server's wait in details", async () => {
  const err = await refusedCredentialError(ctx, 429, {
    error: "This agent credential has been refused too many times in a row and is no longer checked for a while: stop retrying it and use a valid credential.",
    code: "agent_credential_refusals_limited",
    retryAfterSeconds: 600,
  });
  assert.ok(err);
  assert.equal(err.code, "agent_credential_refusals_limited");
  assert.equal(err.exitCode, 77);
  assert.equal(err.retryable, false);
  assert.deepEqual(err.details, { retryAfterSeconds: 600 });
});

test("the wake-hint stream (a body route) stops on a refused key as well", async () => {
  const err = await refusedCredentialError(
    ctx,
    401,
    { error: "Invalid agent credential", code: "agent_credential_unknown" },
    (client) => client.streamWakeHints(new URLSearchParams()),
  );
  assert.ok(err);
  assert.equal(err.code, "agent_credential_unknown");
  assert.equal(err.exitCode, 77);
});

test("an expired key and a plain 401 are not this refusal (the daemon renews the one, the command explains the other)", async () => {
  const expired = await refusedCredentialError(ctx, 401, { error: "expired", code: "agent_credential_expired" });
  assert.equal(expired, null);
  const plain = await refusedCredentialError(ctx, 401, { error: "Agent no longer exists" });
  assert.equal(plain, null);
});
