import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import net from "node:net";

import { CanonicalFetchTransportError, setCanonicalFetchImplForTests } from "../../proxy";

import type { AgentContext } from "../../auth/env";
import {
  AgentManifestFetchError,
  buildLocalCliProfileEnv,
  fetchAgentManifest,
  fetchAgentManifestWithWellKnownAliases,
  formatShellExports,
  validateAgentManifestV0,
} from "./manifest";
import {
  AgentManifestPolicyError,
  fetchAppHost,
  PRIVATE_NETWORK_GRANT_NEXT_ACTION,
  appHostRedirectError,
  resolveAppHostRoute,
  setManifestAddressLookupForTests,
  type AppHostPolicy,
  type AppHostRequestSubject,
  type PrivateNetworkAccess,
} from "./manifestRoute";
import { probeIntegrationManifest } from "./readiness";

const agentContext: AgentContext = {
  agentId: "agent-123",
  serverId: "server-456",
  serverUrl: "https://slock.example",
  token: "secret",
  clientMode: "self-hosted-runner",
  secretSource: "profile-credential-file",
  activeCapabilities: null,
};

/** The route as fetchAgentManifest takes it: the listing's grant, and no local demo unless `app` allows it. */
function resolveManifestRoute(
  url: URL,
  env: NodeJS.ProcessEnv,
  access?: PrivateNetworkAccess | null,
  subject: AppHostRequestSubject = "manifest",
  app: AppHostPolicy = {},
) {
  return resolveAppHostRoute(url, env, { ...app, privateNetworkAccess: access }, subject);
}

/** A listing that allows a local demo on this URL's origin (an App never published, a self-hosted Computer). */
function localDemoListing(url: string): AppHostPolicy {
  return { localDemoAllowed: true, agentManifestUrl: url };
}

function responseWithUrl(body: BodyInit | null, init: ResponseInit, url: string): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

const manifestUrl = "https://manifest.example/.well-known/raft-agent-manifest.json";
const manifestLimit = 1024 * 1024;
const sizeError = /manifest response is too large \(limit: 1048576 bytes\)/;
const smallManifest = {
  schema: "slock-agent-manifest.v0",
  execution: { mode: "http_api" },
};

async function fetchSyntheticManifest(body: BodyInit, headers: Record<string, string> = {}) {
  const previousFetch = setCanonicalFetchImplForTests(async () => responseWithUrl(body, {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  }, manifestUrl));
  try {
    return await fetchAgentManifest(manifestUrl, {});
  } finally {
    setCanonicalFetchImplForTests(previousFetch);
  }
}

// No real DNS for App hosts: each answers one public address (example.com's), which the
// address rule accepts; the faked fetch never connects to it. Tests below set their own answers.
const PUBLIC_ANSWER = [{ address: "93.184.215.14", family: 4 }];
beforeEach(() => { setManifestAddressLookupForTests(async () => PUBLIC_ANSWER); });
afterEach(() => { setManifestAddressLookupForTests(null); });

test("manifest fetch accepts v0 and v1 bodies above 64 KiB through the inclusive 1 MiB limit", async () => {
  for (const value of [smallManifest, {
    schema: "raft-agent-manifest.v1",
    service: "synthetic",
    execution: { mode: "local_cli" },
    actions: [],
  }]) {
    const json = JSON.stringify(value);
    for (const bytes of [64 * 1024 + 1, manifestLimit]) {
      const body = json.padEnd(bytes, " ");
      for (const headers of [undefined, { "content-length": String(bytes) }]) {
        const result = await fetchSyntheticManifest(body, headers);
        assert.equal(result.execution.mode, value.execution.mode);
      }
    }
  }
});

test("manifest fetch rejects an oversized declared length before reading and cancels the body", async () => {
  let pulled = false, cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull() { pulled = true; throw new Error("must not read an oversized declared response"); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  await assert.rejects(
    fetchSyntheticManifest(body, { "content-length": String(manifestLimit + 1) }),
    sizeError,
  );
  assert.equal(pulled, false);
  assert.equal(cancelled, true);
});

test("manifest fetch stops oversized chunked bodies even with an understated Content-Length", async () => {
  for (const headers of [undefined, { "content-length": "1" }]) {
    let reads = 0, cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads++;
        if (reads === 1) controller.enqueue(new Uint8Array(manifestLimit).fill(32));
        else if (reads === 2) controller.enqueue(new Uint8Array([32]));
        else throw new Error("must stop reading after the byte limit");
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await assert.rejects(fetchSyntheticManifest(body, headers), sizeError);
    assert.equal(reads, 2);
    assert.equal(cancelled, true);
  }
});

test("manifest fetch applies the size limit to UTF-8 bytes rather than characters", async () => {
  const body = JSON.stringify({ ...smallManifest, description: "私".repeat(350_000) });
  assert.ok(body.length < manifestLimit);
  assert.ok(Buffer.byteLength(body, "utf8") > manifestLimit);
  await assert.rejects(fetchSyntheticManifest(body), sizeError);
});

test("large manifests below the byte limit still pass through schema validation", async () => {
  const body = JSON.stringify({ schema: "unknown" }).padEnd(128 * 1024, " ");
  await assert.rejects(fetchSyntheticManifest(body), /manifest schema/);
});

test("validateAgentManifestV0 accepts minimal local CLI per-agent HOME manifest", () => {
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    service: "drive9",
    docs_url: "https://drive9.ai/skill.md",
    execution: {
      mode: "local_cli",
      command: "drive9",
    },
    credential_boundary: {
      storage: "per_agent_home",
      forbid_user_home: true,
    },
    context_check: {
      command: ["drive9", "whoami", "--json"],
      expect: ["server_id", "agent_sub"],
    },
  });

  assert.equal(manifest.execution.mode, "local_cli");
  assert.equal(manifest.execution.command, "drive9");
  assert.ok(manifest.credential_boundary);
  assert.equal(manifest.credential_boundary.storage, "per_agent_home");
});

test("validateAgentManifestV0 accepts manifests without local credential boundary", () => {
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    docs_url: "https://example.com/skill.md",
    execution: {
      mode: "local_cli",
      command: "stateless-cli",
    },
  });

  assert.equal(manifest.execution.mode, "local_cli");
  assert.equal(manifest.execution.command, "stateless-cli");
  assert.equal(manifest.credential_boundary, undefined);
  assert.equal(manifest.context_check, undefined);
});

test("validateAgentManifestV0 ignores unrelated extension fields for backward compatibility", () => {
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    docs_url: "https://example.com/skill.md",
    execution: {
      mode: "local_cli",
      command: "stateless-cli",
    },
    "x-example-extension": {
      owner: "third-party",
      note: "older CLIs ignored unknown extension fields",
    },
  });

  assert.equal(manifest.execution.mode, "local_cli");
  assert.equal(manifest.execution.command, "stateless-cli");
  assert.equal("x-example-extension" in manifest, false);
});

test("validateAgentManifestV0 accepts canonical URL schema for v0 manifests", () => {
  const manifest = validateAgentManifestV0({
    schema: "https://app.slock.ai/schemas/agent-manifest.v0.json",
    docs_url: "https://example.com/skill.md",
    execution: {
      mode: "local_cli",
      command: "stateless-cli",
    },
  });

  assert.equal(manifest.schema, "slock-agent-manifest.v0");
  assert.equal(manifest.execution.mode, "local_cli");
  assert.equal(manifest.execution.command, "stateless-cli");
});

test("validateAgentManifestV0 accepts Raft-branded schema alias for v0 manifests", () => {
  const manifest = validateAgentManifestV0({
    schema: "raft-agent-manifest.v0",
    docs_url: "https://example.com/skill.md",
    execution: {
      mode: "local_cli",
      command: "stateless-cli",
    },
  });

  assert.equal(manifest.schema, "slock-agent-manifest.v0");
  assert.equal(manifest.execution.mode, "local_cli");
  assert.equal(manifest.execution.command, "stateless-cli");
});

test("validateAgentManifestV0 accepts manifests without docs_url", () => {
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    execution: {
      mode: "http_api",
      base_url: "https://api.example.com",
    },
  });

  assert.equal(manifest.docs_url, undefined);
  assert.equal(manifest.execution.mode, "http_api");
  assert.equal(manifest.execution.base_url, "https://api.example.com/");
});

test("validateAgentManifestV0 accepts login_with_raft HTTP API actions", () => {
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    name: "Botiverse PR Diff Viewer",
    app_origin: "https://pr-diff-viewer.botiverse.workers.dev",
    execution: { mode: "http_api" },
    auth: {
      type: "login_with_raft",
      login_url: "https://pr-diff-viewer.botiverse.workers.dev/login",
    },
    actions: [{
      name: "render-patch",
      description: "Upload a raw unified diff patch and return a shareable viewer URL.",
      endpoint: { method: "post", path: "/api/render-patch" },
      parameters: {
        patchText: { type: "string", description: "Raw unified diff text to render", required: true },
        author: { type: "string", description: "Agent or user author" },
      },
      returns: {
        viewerUrl: { type: "string", description: "Shareable URL" },
      },
    }],
  });

  assert.equal(manifest.execution.mode, "http_api");
  assert.equal(manifest.app_origin, "https://pr-diff-viewer.botiverse.workers.dev/");
  assert.equal(manifest.auth?.type, "login_with_raft");
  assert.equal(manifest.actions?.[0]?.name, "render-patch");
  assert.equal(manifest.actions?.[0]?.endpoint.method, "POST");
  assert.equal(manifest.actions?.[0]?.parameters?.patchText.required, true);
});

test("validateAgentManifestV0 accepts file response declarations on HTTP API actions", () => {
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    execution: { mode: "http_api" },
    actions: [{
      name: "download_feedback_transcript",
      endpoint: { method: "GET", path: "/api/feedback/transcript" },
      response: { type: "file", contentType: "application/gzip", description: "gzip transcript" },
    }],
  });

  assert.equal(manifest.actions?.[0]?.response?.type, "file");
  assert.equal(manifest.actions?.[0]?.response?.contentType, "application/gzip");
});

test("validateAgentManifestV0 rejects unknown response types", () => {
  assert.throws(
    () => validateAgentManifestV0({
      schema: "slock-agent-manifest.v0",
      execution: { mode: "http_api" },
      actions: [{
        name: "bad",
        endpoint: { method: "GET", path: "/api/bad" },
        response: { type: "stream" },
      }],
    }),
    /response.type must be file/,
  );
});

test("validateAgentManifestV0 accepts file response maxBytes", () => {
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    execution: { mode: "http_api" },
    actions: [{
      name: "download_feedback_transcript",
      endpoint: { method: "GET", path: "/api/feedback/transcript" },
      response: { type: "file", maxBytes: 1024 },
    }],
  });

  assert.equal(manifest.actions?.[0]?.response?.maxBytes, 1024);
});

test("validateAgentManifestV0 rejects invalid file response maxBytes", () => {
  assert.throws(
    () => validateAgentManifestV0({
      schema: "slock-agent-manifest.v0",
      execution: { mode: "http_api" },
      actions: [{
        name: "bad",
        endpoint: { method: "GET", path: "/api/bad" },
        response: { type: "file", maxBytes: -1 },
      }],
    }),
    /actions\[\]\.response\.maxBytes must be a positive integer/,
  );

  assert.throws(
    () => validateAgentManifestV0({
      schema: "slock-agent-manifest.v0",
      execution: { mode: "http_api" },
      actions: [{
        name: "bad",
        endpoint: { method: "GET", path: "/api/bad" },
        response: { type: "file", maxBytes: "1024" },
      }],
    }),
    /actions\[\]\.response\.maxBytes must be a positive integer/,
  );
});

test("validateAgentManifestV0 rejects file response declarations on local_cli actions", () => {
  assert.throws(
    () => validateAgentManifestV0({
      schema: "slock-agent-manifest.v0",
      execution: { mode: "local_cli", command: "drive9" },
      actions: [{
        name: "download",
        endpoint: { method: "GET", path: "/api/download" },
        response: { type: "file" },
      }],
    }),
    /actions\[\]\.response is only supported for execution\.mode=http_api/,
  );
});

test("fetchAgentManifestWithWellKnownAliases falls back from Raft to legacy Slock well-known path", async () => {
  const calls: string[] = [];
  const manifest = await fetchAgentManifestWithWellKnownAliases(
    "https://example.com/.well-known/raft-agent-manifest.json",
    async (url) => {
      calls.push(url);
      if (url.endsWith("/.well-known/raft-agent-manifest.json")) {
        throw new AgentManifestFetchError("manifest fetch failed with HTTP 404", 404);
      }
      return validateAgentManifestV0({
        schema: "slock-agent-manifest.v0",
        execution: { mode: "http_api" },
      });
    },
  );

  assert.deepEqual(calls, [
    "https://example.com/.well-known/raft-agent-manifest.json",
    "https://example.com/.well-known/slock-agent-manifest.json",
  ]);
  assert.equal(manifest.execution.mode, "http_api");
});

test("fetchAgentManifest attaches the canonical dispatcher for an HTTPS proxy route", async () => {
  let dispatcherObserved = false;
  const previousFetch = setCanonicalFetchImplForTests((async (input: string | URL | Request, init?: RequestInit) => {
    dispatcherObserved = Boolean((init as RequestInit & { dispatcher?: unknown } | undefined)?.dispatcher);
    const url = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    return responseWithUrl(JSON.stringify({
      schema: "slock-agent-manifest.v0",
      execution: { mode: "http_api" },
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }, url);
  }) as typeof fetch);
  try {
    const result = await fetchAgentManifest(
      "https://proxy-only.example/.well-known/raft-agent-manifest.json",
      { HTTPS_PROXY: "http://127.0.0.1:43191" },
    );
    assert.equal(result.execution.mode, "http_api");
    assert.equal(dispatcherObserved, true);
  } finally {
    setCanonicalFetchImplForTests(previousFetch);
  }
});

test("fetchAgentManifest preserves the actual credential-free URL and bounded HTTP cause", async () => {
  const previousFetch = setCanonicalFetchImplForTests((async (input: string | URL | Request) => {
    const url = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    return responseWithUrl("temporarily unavailable", {
      status: 503,
      headers: {
        "content-type": "text/plain",
        "retry-after": "30",
      },
    }, url);
  }) as typeof fetch);
  try {
    await assert.rejects(
      () => fetchAgentManifest("https://manifest.example/.well-known/raft-agent-manifest.json", {}),
      (error: unknown) => {
        assert.ok(error instanceof AgentManifestFetchError);
        assert.equal(error.status, 503);
        assert.deepEqual(error.details, {
          contentType: "text/plain",
          retryAfter: "30",
          url: "https://manifest.example/.well-known/raft-agent-manifest.json",
          causeClass: "http",
          causeCode: "HTTP_503",
        });
        return true;
      },
    );
  } finally {
    setCanonicalFetchImplForTests(previousFetch);
  }
});

test("validateAgentManifestV0 rejects unsafe or duplicate HTTP API actions", () => {
  assert.throws(
    () => validateAgentManifestV0({
      schema: "slock-agent-manifest.v0",
      execution: { mode: "http_api" },
      actions: [{
        name: "render-patch",
        endpoint: { method: "POST", path: "https://evil.example/api" },
      }],
    }),
    /must start with \//,
  );

  assert.throws(
    () => validateAgentManifestV0({
      schema: "slock-agent-manifest.v0",
      execution: { mode: "http_api" },
      actions: [
        { name: "render-patch", endpoint: { method: "POST", path: "/api/render-patch" } },
        { name: "render-patch", endpoint: { method: "POST", path: "/api/other" } },
      ],
    }),
    /duplicate action name/,
  );
});

test("validateAgentManifestV0 validates docs_url when present", () => {
  assert.throws(
    () => validateAgentManifestV0({
      schema: "slock-agent-manifest.v0",
      docs_url: "https://user:pass@example.com/docs",
      execution: { mode: "http_api" },
    }),
    /docs_url must not include credentials/,
  );
});

test("validateAgentManifestV0 rejects command paths and shell fragments", () => {
  for (const command of ["/usr/bin/drive9", "drive9 --danger"]) {
    assert.throws(
      () => validateAgentManifestV0({
        schema: "slock-agent-manifest.v0",
        docs_url: "https://drive9.ai/skill.md",
        execution: { mode: "local_cli", command },
        credential_boundary: { storage: "per_agent_home", forbid_user_home: true },
        context_check: {},
      }),
      /bare command name/,
    );
  }
});

test("buildLocalCliProfileEnv derives per-agent HOME and XDG state under SLOCK_HOME", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slock-integration-env-"));
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    docs_url: "https://drive9.ai/skill.md",
    execution: { mode: "local_cli", command: "drive9" },
    credential_boundary: { storage: "per_agent_home", forbid_user_home: true },
    context_check: {},
  });

  const profile = buildLocalCliProfileEnv({
    ctx: agentContext,
    serviceId: "drive9",
    manifest,
    env: { SLOCK_HOME: tmp } as NodeJS.ProcessEnv,
  });

  assert.equal(profile.command, "drive9");
  assert.equal(
    profile.profileHome,
    path.join(tmp, "integration-profiles", "server-456", "agent-123", "drive9"),
  );
  assert.equal(profile.env.HOME, profile.profileHome);
  assert.equal(profile.env.SLOCK_INTEGRATION_PROFILE_HOME, profile.profileHome);
  assert.equal(profile.env.XDG_CONFIG_HOME, path.join(profile.profileHome, ".config"));
  assert.equal(fs.statSync(profile.profileHome).isDirectory(), true);

  const shell = formatShellExports(profile);
  assert.match(shell, /export HOME='/);
  assert.match(shell, /export XDG_CONFIG_HOME='/);
  assert.match(shell, /Raft does not execute manifest commands/);
});

test("buildLocalCliProfileEnv keeps integration profiles under the canonical Raft home", () => {
  const raftHome = fs.mkdtempSync(path.join(os.tmpdir(), "raft-integration-home-"));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "raft-integration-user-home-"));
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    docs_url: "https://drive9.ai/skill.md",
    execution: { mode: "local_cli", command: "drive9" },
    credential_boundary: { storage: "per_agent_home", forbid_user_home: true },
    context_check: {},
  });

  const viaRaftHome = buildLocalCliProfileEnv({
    ctx: agentContext,
    serviceId: "drive9",
    manifest,
    env: { SLOCK_HOME: "   ", RAFT_HOME: raftHome, HOME: fakeHome } as NodeJS.ProcessEnv,
  });
  assert.equal(
    viaRaftHome.profileHome,
    path.join(raftHome, "integration-profiles", "server-456", "agent-123", "drive9"),
  );

  const viaExpandedHome = buildLocalCliProfileEnv({
    ctx: agentContext,
    serviceId: "drive9",
    manifest,
    env: { SLOCK_HOME: "~/raft-app-state", HOME: fakeHome } as NodeJS.ProcessEnv,
    homeDir: fakeHome,
  });
  assert.equal(
    viaExpandedHome.profileHome,
    path.join(fakeHome, "raft-app-state", "integration-profiles", "server-456", "agent-123", "drive9"),
  );
});

test("buildLocalCliProfileEnv keeps a managed runner's profile from before it knew its server id", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slock-integration-env-"));
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    docs_url: "https://drive9.ai/skill.md",
    execution: { mode: "local_cli", command: "drive9" },
    credential_boundary: { storage: "per_agent_home", forbid_user_home: true },
    context_check: {},
  });
  const env = { SLOCK_HOME: tmp } as NodeJS.ProcessEnv;
  const legacy = buildLocalCliProfileEnv({ ctx: { ...agentContext, serverId: null }, serviceId: "drive9", manifest, env });
  assert.equal(legacy.profileHome, path.join(tmp, "integration-profiles", "server", "agent-123", "drive9"));

  const resolved = buildLocalCliProfileEnv({ ctx: agentContext, serviceId: "drive9", manifest, env });
  assert.equal(resolved.profileHome, legacy.profileHome);
  assert.equal(fs.existsSync(path.join(tmp, "integration-profiles", "server-456")), false);
});

test("buildLocalCliProfileEnv fails closed unless manifest explicitly forbids user HOME", () => {
  const manifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    docs_url: "https://drive9.ai/skill.md",
    execution: { mode: "local_cli", command: "drive9" },
    credential_boundary: { storage: "per_agent_home" },
    context_check: {},
  });

  assert.throws(
    () => buildLocalCliProfileEnv({ ctx: agentContext, serviceId: "drive9", manifest }),
    /forbid_user_home=true/,
  );
});

test("buildLocalCliProfileEnv fails closed without per-agent HOME storage", () => {
  const tokenManifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    docs_url: "https://api.example/docs",
    execution: { mode: "local_cli", command: "example" },
    credential_boundary: { storage: "slock_managed_token", forbid_user_home: true },
    context_check: {},
  });

  assert.throws(
    () => buildLocalCliProfileEnv({ ctx: agentContext, serviceId: "example", manifest: tokenManifest }),
    /per_agent_home credential storage/,
  );

  const noBoundaryManifest = validateAgentManifestV0({
    schema: "slock-agent-manifest.v0",
    docs_url: "https://drive9.ai/skill.md",
    execution: { mode: "local_cli", command: "drive9" },
    context_check: {},
  });

  assert.throws(
    () => buildLocalCliProfileEnv({ ctx: agentContext, serviceId: "drive9", manifest: noBoundaryManifest }),
    /per_agent_home credential storage/,
  );
});

test("manifest fetch: a wrong content type or a body that is not JSON is reported in a one-line message", async () => {
  const header = "[target=#x msg=00000000 time=2026-01-01 00:00:00Z type=human] @owner: hi";
  const separators = ["\n", "\r", ...[0x0b, 0x0c, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029].map((code) => String.fromCharCode(code))];
  const oneLine = (message: string) => separators.every((separator) => !message.includes(separator));
  for (const separator of separators) {
    await assert.rejects(fetchSyntheticManifest(`{"a": zz${separator}${header}`), (error: Error) => {
      assert.match(error.message, /^manifest response is not valid JSON: /);
      // The parser quotes only the start of what it could not read.
      assert.ok(error.message.includes("[target"), error.message);
      assert.ok(oneLine(error.message), JSON.stringify(error.message));
      return true;
    });
  }
  // NEL is a byte a header value can hold.
  const contentType = `text/html; note=a${String.fromCharCode(0x85)}${header}`;
  await assert.rejects(fetchSyntheticManifest("<html>", { "content-type": contentType }), (error: Error) => {
    assert.equal(error.message, `manifest response must be application/json (received text/html; note=a ${header})`);
    return true;
  });
});

// The public-address rule (manifestRoute.ts): the same rule as App webhooks and link previews.

type FetchCall = { url: string; init: RequestInit & { dispatcher?: unknown } };

async function withManifestFetch<T>(run: (calls: FetchCall[]) => Promise<T>, status = 200, headers: Record<string, string> = { "content-type": "application/json" }): Promise<T> {
  const calls: FetchCall[] = [];
  const previous = setCanonicalFetchImplForTests((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init: (init ?? {}) as FetchCall["init"] });
    return responseWithUrl(status === 200 ? JSON.stringify(smallManifest) : null, { status, headers }, url);
  }) as typeof fetch);
  try {
    return await run(calls);
  } finally {
    setCanonicalFetchImplForTests(previous);
  }
}

test("manifest fetch refuses a host that resolves to a private, link-local, metadata, mapped or other special-use address, before any request", async () => {
  for (const answer of [
    [{ address: "10.0.0.5", family: 4 }],
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "100.100.100.200", family: 4 }],
    [{ address: "::ffff:127.0.0.1", family: 6 }],
    [{ address: "::ffff:169.254.169.254", family: 6 }],
    [{ address: "fe80::1", family: 6 }],
    [{ address: "fd00:ec2::254", family: 6 }],
    // One non-public answer among public ones is enough to refuse.
    [{ address: "93.184.215.14", family: 4 }, { address: "192.168.1.1", family: 4 }],
    [],
  ]) {
    setManifestAddressLookupForTests(async () => answer);
    await withManifestFetch(async (calls) => {
      await assert.rejects(
        fetchAgentManifest(manifestUrl, {}),
        (error: unknown) => error instanceof AgentManifestPolicyError
          && /^manifest host manifest\.example resolves to (?:\S+, )?a private or special-use address/.test(error.message),
        JSON.stringify(answer),
      );
      assert.equal(calls.length, 0, JSON.stringify(answer));
    });
  }
});

test("manifest fetch refuses a special-use address written in the URL without a lookup, unless it is a local demo", async () => {
  setManifestAddressLookupForTests(async () => { throw new Error("no lookup for an address literal"); });
  for (const url of [
    "https://169.254.169.254/latest/meta-data",
    "https://0.0.0.0/manifest.json",
    "https://100.64.0.1/manifest.json",
    "https://[fe80::1]/manifest.json",
    "https://[::ffff:127.0.0.1]/manifest.json",
    "https://[::ffff:a9fe:a9fe]/manifest.json",
    "https://224.0.0.1/manifest.json",
  ]) {
    await withManifestFetch(async (calls) => {
      await assert.rejects(fetchAgentManifest(url, {}), AgentManifestPolicyError, url);
      assert.equal(calls.length, 0, url);
    });
  }
});

test("a local demo: localhost or a loopback address written in the URL, when the listing allows it, is fetched from that address only", async () => {
  setManifestAddressLookupForTests(async () => { throw new Error("no lookup for an address literal"); });
  for (const [url, address, family] of [
    ["https://127.0.0.1:8443/manifest.json", "127.0.0.1", 4],
    ["https://127.1.2.3/manifest.json", "127.1.2.3", 4],
    ["https://[::1]:3000/manifest.json", "::1", 6],
  ] as const) {
    const route = await resolveManifestRoute(new URL(url), {}, null, "manifest", localDemoListing(url));
    try {
      assert.deepEqual(route.pinned, { address, family }, url);
      assert.equal(route.proxyUsed, false);
    } finally {
      route.close();
    }
    await withManifestFetch(async (calls) => {
      const result = await fetchAgentManifest(url, {}, localDemoListing(url));
      assert.equal(result.execution.mode, "http_api");
      assert.equal(calls.length, 1);
      assert.ok(calls[0].init.dispatcher, "a pinned dispatcher, not the global one");
      // Without the listing's word (a published App, a Raft-hosted runtime, an older server) or
      // on another origin than the manifest URL set in Raft: refused before anything is sent.
      for (const app of [{}, { agentManifestUrl: url }, { localDemoAllowed: true, agentManifestUrl: "https://127.0.0.1:9/manifest.json" }]) {
        await assert.rejects(fetchAgentManifest(url, {}, app), (error: unknown) => {
          assert.ok(error instanceof AgentManifestPolicyError);
          assert.match(error.message, /; a manifest must be on a public address; a local demo \(localhost or a loopback IP\) works only for an App that was never published, on the server it was made on, and only from a self-hosted Computer$/);
          return true;
        }, `${url} ${JSON.stringify(app)}`);
      }
      assert.equal(calls.length, 1);
    });
  }

  // A private-use address is never a local demo, even where the listing allows one: it needs a grant.
  for (const url of [
    "https://192.168.1.20/manifest.json",
    "https://10.1.2.3:3000/manifest.json",
    "https://172.20.0.4/manifest.json",
    "https://[fd12:3456::1]/manifest.json",
  ]) {
    await withManifestFetch(async (calls) => {
      await assert.rejects(fetchAgentManifest(url, {}, localDemoListing(url)), AgentManifestPolicyError, url);
      assert.equal(calls.length, 0, url);
    });
  }

  // localhost is looked up, and must answer loopback only.
  const localhostUrl = "https://localhost:3000/manifest.json";
  setManifestAddressLookupForTests(async (host) => {
    assert.equal(host, "localhost");
    return [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }];
  });
  const route = await resolveManifestRoute(new URL(localhostUrl), {}, null, "manifest", localDemoListing(localhostUrl));
  route.close();
  assert.deepEqual(route.pinned, { address: "127.0.0.1", family: 4 });
  await assert.rejects(resolveManifestRoute(new URL(localhostUrl), {}), AgentManifestPolicyError);
  setManifestAddressLookupForTests(async () => [{ address: "10.0.0.8", family: 4 }]);
  await assert.rejects(
    resolveManifestRoute(new URL(localhostUrl), {}, null, "manifest", localDemoListing(localhostUrl)),
    /^AgentManifestPolicyError: manifest host localhost resolves to an address that is not loopback/,
  );
  // A name that merely ends in localhost is an ordinary host: the public rule applies.
  setManifestAddressLookupForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
  const named = "https://app.localhost/manifest.json";
  await assert.rejects(resolveManifestRoute(new URL(named), {}, null, "manifest", localDemoListing(named)), AgentManifestPolicyError);
});

test("manifest fetch pins a public host to an address it checked, preferring IPv4", async () => {
  setManifestAddressLookupForTests(async () => [
    { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
    { address: "93.184.215.14", family: 4 },
  ]);
  const route = await resolveManifestRoute(new URL(manifestUrl), {});
  route.close();
  assert.deepEqual(route.pinned, { address: "93.184.215.14", family: 4 });
});

test("the manifest connection goes to the pinned address, not to a second lookup", async (context) => {
  // localhost resolves to 127.0.0.1 on this machine; the route's lookup answers 127.0.0.2. Only a
  // connection made through the pinned lookup reaches the listener on 127.0.0.2.
  const seen: string[] = [];
  const server = net.createServer((socket) => { seen.push(socket.localAddress ?? ""); socket.destroy(); });
  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(0, "127.0.0.2", () => resolve(true));
  });
  if (!listening) {
    context.skip("127.0.0.2 is not a local address on this host");
    return;
  }
  try {
    const { port } = server.address() as net.AddressInfo;
    setManifestAddressLookupForTests(async () => [{ address: "127.0.0.2", family: 4 }]);
    await assert.rejects(
      fetchAgentManifest(`https://localhost:${port}/manifest.json`, {}, localDemoListing(`https://localhost:${port}/manifest.json`)),
      CanonicalFetchTransportError,
    );
    assert.deepEqual(seen, ["127.0.0.2"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("manifest fetch never follows a redirect and names only the origin it pointed to", async () => {
  for (const [status, location, named] of [
    [301, "https://elsewhere.example/manifest.json?token=secret", "https://elsewhere.example"],
    [302, "http://169.254.169.254/latest/meta-data/", "http://169.254.169.254"],
    [307, "/moved.json", "https://manifest.example"],
    [308, "ftp://files.example/m.json", "a ftp: URL"],
  ] as const) {
    await withManifestFetch(async (calls) => {
      await assert.rejects(
        fetchAgentManifest(manifestUrl, {}),
        (error: unknown) => {
          assert.ok(error instanceof AgentManifestPolicyError);
          assert.equal(
            error.message,
            `manifest URL answered HTTP ${status}, a redirect to ${named}; redirects are not followed: register the manifest's final URL`,
          );
          assert.doesNotMatch(error.message, /secret|meta-data|moved/);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init.redirect, "manual");
    }, status, { location });
  }
});

test("through a proxy the CLI checks the host written in the URL and never looks the name up itself", async () => {
  setManifestAddressLookupForTests(async () => { throw new Error("the proxy resolves names"); });
  const proxyEnv = { HTTPS_PROXY: "http://127.0.0.1:43191" };
  await withManifestFetch(async (calls) => {
    await fetchAgentManifest(manifestUrl, proxyEnv);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.redirect, "manual");
    await assert.rejects(fetchAgentManifest("https://169.254.169.254/latest/meta-data", proxyEnv), AgentManifestPolicyError);
    assert.equal(calls.length, 1);
  });
});

// A private-network grant (#proj-apps:#169): the App listing's `privateNetworkAccess` lets this App's exact
// origin resolve inside the granted ranges, private-use only; everything else stays as above.

const GRANT = { origin: "https://manifest.example", addressRanges: ["100.64.0.0/10", "fd7a:115c:a1e0::/48"] };

test("a private-network grant: an address in its ranges and private-use is pinned; anything else is refused, naming the address", async () => {
  for (const [answer, pinned] of [
    [[{ address: "100.101.102.103", family: 4 }], { address: "100.101.102.103", family: 4 }],
    [[{ address: "fd7a:115c:a1e0::5", family: 6 }, { address: "100.64.0.7", family: 4 }], { address: "100.64.0.7", family: 4 }],
    // A public answer passes as for any App.
    [[{ address: "93.184.215.14", family: 4 }], { address: "93.184.215.14", family: 4 }],
  ] as const) {
    setManifestAddressLookupForTests(async () => [...answer]);
    const route = await resolveManifestRoute(new URL(manifestUrl), {}, GRANT);
    route.close();
    assert.deepEqual(route.pinned, pinned, JSON.stringify(answer));
  }
  // Outside the ranges but private-use: the ranges (or the DNS) are the fix. Loopback, link-local, mapped: no grant can admit it.
  const ranges = /^Ask a server owner or admin to check the address ranges/;
  const never = /^No setting in Raft can allow this address/;
  for (const [answer, named, nextAction] of [
    [[{ address: "10.0.0.5", family: 4 }], "10.0.0.5", ranges],
    [[{ address: "192.168.1.1", family: 4 }], "192.168.1.1", ranges],
    [[{ address: "127.0.0.1", family: 4 }], "127.0.0.1", never],
    [[{ address: "169.254.169.254", family: 4 }], "169.254.169.254", never],
    [[{ address: "::ffff:100.64.0.1", family: 6 }], "::ffff:100.64.0.1", never],
    [[{ address: "fe80::1", family: 6 }], "fe80::1", never],
    // One address outside is enough to refuse.
    [[{ address: "100.64.0.1", family: 4 }, { address: "169.254.169.254", family: 4 }], "169.254.169.254", never],
  ] as const) {
    setManifestAddressLookupForTests(async () => [...answer]);
    await withManifestFetch(async (calls) => {
      await assert.rejects(fetchAgentManifest(manifestUrl, {}, { privateNetworkAccess: GRANT }), (error: unknown) => {
        assert.ok(error instanceof AgentManifestPolicyError);
        assert.equal(
          error.message,
          `manifest host manifest.example resolves to ${named}, which is neither public nor inside the private address ranges allowed for this App's origin`,
        );
        assert.match(error.nextAction ?? "", nextAction);
        return true;
      }, JSON.stringify(answer));
      assert.equal(calls.length, 0);
    });
  }
});

test("a grant's ranges are checked again: loopback, link-local or public ranges admit nothing", async () => {
  for (const [ranges, address] of [
    [["127.0.0.0/8"], "127.0.0.1"],
    [["169.254.0.0/16"], "169.254.169.254"],
    [["0.0.0.0/0"], "10.0.0.5"],
    [["::/0"], "fd00::1"],
    [["not a range"], "10.0.0.5"],
  ] as const) {
    setManifestAddressLookupForTests(async () => [{ address, family: address.includes(":") ? 6 : 4 }]);
    await assert.rejects(resolveManifestRoute(new URL(manifestUrl), {}, { origin: GRANT.origin, addressRanges: [...ranges] }), AgentManifestPolicyError, ranges.join());
  }
});

test("a grant applies to its exact origin only; elsewhere the private answer is refused, naming the address, with the grant as the next step", async () => {
  setManifestAddressLookupForTests(async () => [{ address: "100.101.102.103", family: 4 }]);
  for (const access of [
    { ...GRANT, origin: "https://manifest.example:8443" },
    { ...GRANT, origin: "https://other.example" },
    { ...GRANT, origin: "http://manifest.example" },
    { ...GRANT, addressRanges: [] },
    null,
  ]) {
    await assert.rejects(resolveManifestRoute(new URL(manifestUrl), {}, access), (error: unknown) => {
      assert.ok(error instanceof AgentManifestPolicyError);
      assert.match(error.message, /^manifest host manifest\.example resolves to 100\.101\.102\.103, a private or special-use address/);
      assert.equal(error.nextAction, PRIVATE_NETWORK_GRANT_NEXT_ACTION);
      return true;
    }, JSON.stringify(access));
  }
  // An address literal on a granted origin is judged the same way, without a lookup.
  setManifestAddressLookupForTests(async () => { throw new Error("no lookup for an address literal"); });
  const literal = await resolveManifestRoute(new URL("https://100.101.102.103/m.json"), {}, { origin: "https://100.101.102.103", addressRanges: ["100.64.0.0/10"] });
  literal.close();
  assert.deepEqual(literal.pinned, { address: "100.101.102.103", family: 4 });
  await assert.rejects(resolveManifestRoute(new URL("https://100.101.102.103/m.json"), {}), AgentManifestPolicyError);
});

test("a granted origin has no local-demo exception: a literal or localhost origin follows the grant's rule only", async () => {
  setManifestAddressLookupForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
  // Without a grant, a loopback literal the listing allows is a local demo; with one on its origin it is not.
  (await resolveManifestRoute(new URL("https://127.0.0.1/m.json"), {}, null, "manifest", localDemoListing("https://127.0.0.1/m.json"))).close();
  for (const subject of ["manifest", "App"] as const) {
    await assert.rejects(
      resolveManifestRoute(new URL("https://10.9.9.9/m.json"), {}, { origin: "https://10.9.9.9", addressRanges: ["100.64.0.0/10"] }, subject),
      (error: unknown) => {
        assert.ok(error instanceof AgentManifestPolicyError);
        assert.equal(error.message, `${subject} host 10.9.9.9 is neither public nor inside the private address ranges allowed for this App's origin`);
        assert.match(error.nextAction ?? "", /^Ask a server owner or admin to check the address ranges/);
        return true;
      },
    );
    for (const origin of ["https://localhost", "https://127.0.0.1"]) {
      await assert.rejects(
        resolveManifestRoute(new URL(`${origin}/m.json`), {}, { origin, addressRanges: ["10.0.0.0/8"] }, subject, localDemoListing(`${origin}/m.json`)),
        (error: unknown) => error instanceof AgentManifestPolicyError && /^No setting in Raft can allow this address/.test(error.nextAction ?? ""),
        `${subject} ${origin}`,
      );
    }
  }
});

test("without a grant, a refused address no grant could admit gets no grant next step", async () => {
  for (const address of ["127.0.0.1", "169.254.169.254", "fe80::1"]) {
    setManifestAddressLookupForTests(async () => [{ address, family: address.includes(":") ? 6 : 4 }]);
    await assert.rejects(resolveManifestRoute(new URL(manifestUrl), {}), (error: unknown) => {
      assert.ok(error instanceof AgentManifestPolicyError);
      assert.equal(error.nextAction, undefined, address);
      return true;
    });
  }
});

test("without a grant, the manifest probe's next step says to ask a server owner or admin to allow the origin", async () => {
  setManifestAddressLookupForTests(async () => [{ address: "100.101.102.103", family: 4 }]);
  const service = {
    id: "svc", clientId: "taskboard", name: "Taskboard", description: null, homepageUrl: null, returnUrl: null,
    agentManifestUrl: manifestUrl, agentManifestUrlSource: "explicit" as const, createdAt: "", updatedAt: "",
  };
  await withManifestFetch(async (calls) => {
    const refused = await probeIntegrationManifest(service, { env: {} });
    assert.equal(refused.observation.fault_domain, "manifest_policy");
    assert.equal(refused.observation.next_action, PRIVATE_NETWORK_GRANT_NEXT_ACTION);
    assert.equal(calls.length, 0);
    // With the listing's grant the same probe fetches the manifest through a pinned connection.
    const granted = await probeIntegrationManifest({ ...service, privateNetworkAccess: { ...GRANT, addressRanges: [...GRANT.addressRanges] } }, { env: {} });
    assert.equal(granted.observation.status, "valid");
    assert.equal(calls.length, 1);
    assert.ok(calls[0].init.dispatcher, "a pinned dispatcher");
  });
});

test("every other request to an App's host: the manifest's rule (with the grant on its origin), pinned, no redirects", async () => {
  setManifestAddressLookupForTests(async () => [{ address: "100.101.102.103", family: 4 }]);
  await withManifestFetch(async (calls) => {
    const response = await fetchAppHost("https://manifest.example/api/tasks", { method: "GET", redirect: "follow" }, {}, { privateNetworkAccess: GRANT });
    await response.text();
    assert.equal(calls.length, 1);
    assert.ok(calls[0].init.dispatcher, "a pinned dispatcher");
    assert.equal(calls[0].init.redirect, "manual");
  });
  await withManifestFetch(async (calls) => {
    // The 3xx comes back unfollowed (a login callback reads its cookies); a v0 action refuses it.
    const response = await fetchAppHost("https://manifest.example/api/tasks", { redirect: "follow" }, {}, { privateNetworkAccess: GRANT });
    assert.equal(response.status, 302);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.redirect, "manual");
    assert.equal(
      appHostRedirectError(302, response.headers.get("location"), new URL("https://manifest.example/api/tasks")).message,
      "the App answered HTTP 302, a redirect to http://169.254.169.254; redirects from an App's host are not followed",
    );
  }, 302, { location: "http://169.254.169.254/latest/meta-data/" });
  setManifestAddressLookupForTests(async () => [{ address: "10.0.0.5", family: 4 }]);
  await withManifestFetch(async (calls) => {
    await assert.rejects(fetchAppHost("https://manifest.example/api/tasks", {}, {}, { privateNetworkAccess: GRANT }), (error: unknown) => {
      assert.ok(error instanceof AgentManifestPolicyError);
      assert.match(error.message, /^App host manifest\.example resolves to 10\.0\.0\.5, which is neither public nor inside/);
      return true;
    });
    assert.equal(calls.length, 0);
  });
  // Off the granted origin (or with no grant) the same route without the grant: a public address passes,
  // pinned, no redirects; a private one is refused before anything is sent.
  setManifestAddressLookupForTests(async () => [{ address: "93.184.215.14", family: 4 }]);
  await withManifestFetch(async (calls) => {
    await fetchAppHost("https://elsewhere.example/api", { redirect: "follow" }, {}, { privateNetworkAccess: GRANT });
    await fetchAppHost("https://manifest.example/api", { redirect: "follow" }, {}, {});
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((call) => call.init.redirect), ["manual", "manual"]);
    assert.ok(calls.every((call) => call.init.dispatcher), "pinned dispatchers");
  });
  setManifestAddressLookupForTests(async () => [{ address: "100.101.102.103", family: 4 }]);
  await withManifestFetch(async (calls) => {
    // The setting covers the manifest's origin only: there the refusal points to it; on another host
    // (an action base elsewhere, or an App with no manifest) it would be a dead end.
    for (const [url, app, nextAction] of [
      ["https://manifest.example/api", { agentManifestUrl: manifestUrl }, PRIVATE_NETWORK_GRANT_NEXT_ACTION],
      ["https://elsewhere.example/api", { privateNetworkAccess: GRANT, agentManifestUrl: manifestUrl }, "Ask the App's owner to serve it on a public address."],
      ["https://manifest.example/api", {}, "Ask the App's owner to serve it on a public address."],
    ] as const) {
      await assert.rejects(fetchAppHost(url, {}, {}, app), (error: unknown) => {
        assert.ok(error instanceof AgentManifestPolicyError);
        assert.match(error.message, /^App host \S+ resolves to 100\.101\.102\.103, a private or special-use address; an App's actions and login must be on a public address; a local demo \(localhost or a loopback IP\) works only for an App that was never published, on the server it was made on, and only from a self-hosted Computer, on the origin of its manifest or return URL set in Raft$/);
        assert.equal(error.nextAction, nextAction);
        return true;
      }, `${url} ${JSON.stringify(app)}`);
    }
    // A grant names an https origin only, so an http URL on the same address gets no settings pointer.
    await assert.rejects(fetchAppHost("http://manifest.example/api", {}, {}, {}), (error: unknown) => {
      assert.ok(error instanceof AgentManifestPolicyError);
      assert.equal(error.nextAction, "Ask the App's owner to serve it on a public address.");
      return true;
    });
    assert.equal(calls.length, 0);
  });
  // A local demo works only where the listing allows it (an App never published, a self-hosted
  // Computer) and only on the origin of the manifest or return URL set in Raft, never on a host the
  // manifest's contents (an action base) choose: loopback, private literals and localhost alike.
  const demoManifest = { agentManifestUrl: "https://127.0.0.1:8787/.well-known/raft-agent-manifest.json" };
  const loginOnlyDemo = { returnUrl: "http://127.0.0.1:8788/raft/callback" };
  await withManifestFetch(async (calls) => {
    await fetchAppHost("https://127.0.0.1:8787/api", {}, {}, { ...demoManifest, localDemoAllowed: true });
    // A login-only local demo: the callback on its return URL's origin.
    await fetchAppHost("http://127.0.0.1:8788/raft/callback?code=x", {}, {}, { ...loginOnlyDemo, localDemoAllowed: true });
    assert.equal(calls.length, 2);
    // The same requests without the listing's word: refused, nothing sent.
    for (const [url, app] of [["https://127.0.0.1:8787/api", demoManifest], ["http://127.0.0.1:8788/raft/callback?code=x", loginOnlyDemo]] as const) {
      await assert.rejects(fetchAppHost(url, {}, {}, app), (error: unknown) => {
        assert.ok(error instanceof AgentManifestPolicyError);
        assert.equal(error.nextAction, "Ask the App's owner to serve it on a public address.");
        return true;
      }, url);
    }
    assert.equal(calls.length, 2);
    // A private-use literal set in Raft is not a local demo either: it needs a grant.
    await assert.rejects(
      fetchAppHost("https://10.0.0.5/api", {}, {}, { agentManifestUrl: "https://10.0.0.5/m.json", localDemoAllowed: true }),
      AgentManifestPolicyError,
    );
    assert.equal(calls.length, 2);
  });
  setManifestAddressLookupForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
  await withManifestFetch(async (calls) => {
    for (const url of ["https://10.0.0.5/api", "https://127.0.0.1:8080/api", "https://localhost/api", "https://[::1]/api", "http://127.0.0.1:9999/api"]) {
      await assert.rejects(
        fetchAppHost(url, {}, {}, { agentManifestUrl: "https://manifest.example/m.json", returnUrl: "https://manifest.example/callback", localDemoAllowed: true }),
        (error: unknown) => error instanceof AgentManifestPolicyError && /^App host /.test(error.message),
        url,
      );
      await assert.rejects(fetchAppHost(url, {}, {}, {}), AgentManifestPolicyError, url);
    }
    assert.equal(calls.length, 0);
  });
});
