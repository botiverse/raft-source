import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { setCanonicalFetchImplForTests } from "../../proxy";
import type { ApiResponse } from "../../client";
import type { AgentContext } from "../../auth/env";
import { createCommandContext } from "../../core/context";
import { CliError, CliExit } from "../../core/errors";
import type { CliIo } from "../../core/io";
import { renderError } from "../../core/renderer";
import type { RegisteredIntegrationService } from "./_format";
import { formatIntegrationExecNotice } from "./_format";
import {
  CHILD_ENV_RESULT_HEADER,
  ChildEnvResultError,
  childEnvironment,
  deniedChildEnvName,
  parseChildEnvResult,
  RAFT_WRAPPER_CREDENTIAL_ENV,
} from "./childEnvContract";
import { childExitStatus, integrationExecCommand } from "./exec";
import { integrationInvokeCommand } from "./invoke";
import { IntegrationV1Error } from "./invokeV1";
import { validateAgentManifestV0 } from "./manifest";
import { validateAgentManifestV1 } from "./manifestV1";
import { setManifestAddressLookupForTests } from "./manifestRoute";

const SECRET = "vlt-s3cr3t-9f8e7d6c5b4a";
const SECRET_SHA256 = crypto.createHash("sha256").update(SECRET).digest("hex");
const ORIGIN = "https://vault.example";
const MANIFEST_URL = `${ORIGIN}/.well-known/slock-agent-manifest.json`;
const CHILD_ENV_URL = `${ORIGIN}/api/actions/proxy-env`;
const PLAIN_URL = `${ORIGIN}/api/actions/list-profiles`;

const agentContext: AgentContext = {
  agentId: "agent-123",
  serverId: "server-456",
  serverUrl: "https://slock.example",
  token: "secret",
  clientMode: "self-hosted-runner",
  secretSource: "profile-credential-file",
  activeCapabilities: null,
};

const vaultService: RegisteredIntegrationService = {
  id: "svc-vault",
  clientId: "vault-app",
  name: "Vault",
  description: null,
  homepageUrl: ORIGIN,
  returnUrl: `${ORIGIN}/login/raft/callback`,
  agentManifestUrl: MANIFEST_URL,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};

function v0Manifest() {
  return {
    schema: "slock-agent-manifest.v0",
    execution: { mode: "http_api", base_url: ORIGIN },
    app_origin: ORIGIN,
    auth: { type: "login_with_raft", login_url: `${ORIGIN}/login` },
    actions: [
      {
        name: "proxy-env",
        endpoint: { method: "POST", path: "/api/actions/proxy-env" },
        parameters: { profile: { type: "string", required: true } },
        result: "child_env",
      },
      {
        name: "list-profiles",
        endpoint: { method: "POST", path: "/api/actions/list-profiles" },
      },
    ],
  };
}

function v1Action(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    endpoint: { method: "POST", path: `/actions/${name}` },
    request: { body: { from: "" } },
    authority: { principal: "agent_session", required_scopes: [] },
    effect: "read",
    input_schema: {
      type: "object",
      properties: { profile: { type: "string" } },
      additionalProperties: false,
    },
    output_schema: { type: "object" },
    idempotency: { mode: "safe" },
    readback: { mode: "not_applicable" },
    rollback: { mode: "not_applicable" },
    ...extra,
  };
}

function v1Manifest() {
  return {
    schema: "raft-agent-manifest.v1",
    service: "vault-app",
    execution: { mode: "http_api", base_url: `${ORIGIN}/api` },
    auth: { type: "login_with_raft" },
    actions: [v1Action("proxy-env", { result: "child_env" }), v1Action("list-profiles")],
  };
}

function memoryIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; } },
    },
  };
}

function responseWithUrl(body: BodyInit | null, init: ResponseInit, url: string): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function ok<T>(data: T): ApiResponse<T> {
  return { ok: true, status: 200, data, error: null };
}

/** A profile with a stored service session for vault.example, so no login runs. */
function profileWithSession(): string {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "raft-integration-exec-"));
  fs.mkdirSync(path.join(profileDir, "integrations"), { recursive: true });
  fs.writeFileSync(path.join(profileDir, "integrations", "vault-app.json"), JSON.stringify({
    serviceId: vaultService.id,
    clientId: vaultService.clientId,
    returnUrl: vaultService.returnUrl,
    cookies: [{
      pair: "vault-session=session-cookie",
      host: "vault.example",
      path: "/",
      secure: true,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }));
  return profileDir;
}

function context(io: CliIo, profileDir = profileWithSession()) {
  return createCommandContext({
    io,
    env: {
      HOME: profileDir,
      INHERITED_MARK: "yes",
      // What the daemon's raft wrapper adds; the child must not inherit it.
      SLOCK_AGENT_PROXY_URL: "http://127.0.0.1:9/proxy",
      SLOCK_AGENT_PROXY_TOKEN_FILE: "/tmp/proxy-token",
      SLOCK_AGENT_ACTIVE_CAPABILITIES: "all",
    } as NodeJS.ProcessEnv,
    loadAgentContext: () => ({ ...agentContext, profileCredentialPath: path.join(profileDir, "credential.json") }),
    createApiClient: () => ({
      request: async (_method: string, requestPath: string): Promise<ApiResponse<unknown>> => {
        if (requestPath === "/internal/agent-api/integrations") return ok({ services: [vaultService], activeLogins: [] });
        return { ok: false, status: 404, data: null, error: "not found" };
      },
    }) as any,
  });
}

type Call = { url: string; headers: Headers };

/** Serve the manifest and both actions; `answer` is the child_env action's response. */
async function withVault<T>(
  input: { manifest: unknown; answer?: () => Response },
  fn: (calls: Call[]) => Promise<T>,
): Promise<T> {
  const calls: Call[] = [];
  const mock = (async (url: string | URL | Request, init?: RequestInit) => {
    const resolved = typeof url === "string" || url instanceof URL ? url.toString() : url.url;
    calls.push({ url: resolved, headers: new Headers(init?.headers) });
    if (resolved === MANIFEST_URL) {
      return responseWithUrl(JSON.stringify(input.manifest), { status: 200, headers: { "content-type": "application/json" } }, resolved);
    }
    if (resolved === CHILD_ENV_URL) {
      return input.answer?.() ?? jsonResponse(200, grantBody());
    }
    if (resolved === PLAIN_URL) {
      return jsonResponse(200, { ok: true, result: { profiles: ["db"] } });
    }
    return responseWithUrl("not found", { status: 404 }, resolved);
  }) as typeof fetch;
  const previousCanonical = setCanonicalFetchImplForTests(mock);
  const previousGlobal = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn(calls);
  } finally {
    setCanonicalFetchImplForTests(previousCanonical);
    globalThis.fetch = previousGlobal;
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const OMIT = Symbol("omit expires_at");

function grantBody(env: Record<string, unknown> = { VAULT_TOKEN: SECRET }, expiresAt: unknown = new Date(Date.now() + 600_000).toISOString()) {
  return { ok: true, result: { env, ...(expiresAt === OMIT ? {} : { expires_at: expiresAt }) } };
}

/**
 * A child that reports whether VAULT_TOKEN holds the secret (by hash), an
 * inherited var survived and the wrapper's proxy credentials are absent
 * (presence only); exits 42 if so.
 */
function checkingChild(): string[] {
  const script = [
    "const crypto = require('node:crypto');",
    `const ok = crypto.createHash('sha256').update(process.env.VAULT_TOKEN || '').digest('hex') === '${SECRET_SHA256}'`,
    "  && process.env.INHERITED_MARK === 'yes'",
    "  && !['SLOCK_AGENT_PROXY_URL', 'SLOCK_AGENT_PROXY_TOKEN_FILE', 'SLOCK_AGENT_ACTIVE_CAPABILITIES'].some((name) => name in process.env);",
    "process.stdout.write(ok ? 'VAULT_TOKEN set\\n' : 'VAULT_TOKEN unset\\n');",
    "process.exit(ok ? 42 : 3);",
  ].join("\n");
  return [process.execPath, "-e", script];
}

/** A child that leaves a marker file when it runs. */
function markerChild(): { command: string[]; ran: () => boolean } {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "raft-integration-exec-marker-")), "ran");
  return {
    command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
    ran: () => fs.existsSync(marker),
  };
}

/** The error `run` rejects with; fails the test if it resolves. */
async function rejection(run: () => unknown, label: string): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return assert.fail(label);
}

function renderedText(error: unknown): string {
  assert.ok(error instanceof CliError);
  const { io, stderr } = memoryIo();
  renderError(io, error);
  return `${error.message}\n${error.suggestedNextAction ?? ""}\n${stderr.join("")}`;
}

const execOpts = { service: "vault-app", action: "proxy-env", param: ["profile=db"] };

// No real DNS for App hosts: each answers one public address (example.com's), which the
// manifest's address rule accepts; the faked fetch never connects to it.
beforeEach(() => { setManifestAddressLookupForTests(async () => [{ address: "93.184.215.14", family: 4 }]); });
afterEach(() => { setManifestAddressLookupForTests(null); });

test("invoke refuses a child_env action before any login or action request and names exec", async () => {
  const { io } = memoryIo();
  await withVault({ manifest: v0Manifest() }, async (calls) => {
    const error = await rejection(() => integrationInvokeCommand.handler(context(io), undefined, undefined, execOpts), "invoke must refuse");
    assert.ok(error instanceof CliError);
    assert.equal(error.code, undefined);
    assert.match(error.message, /result: child_env/);
    assert.equal(
      error.suggestedNextAction,
      "Run `raft integration exec --service vault-app --action proxy-env --param profile=db -- <command> [args...]`: it puts the env only in <command>'s environment and keeps the values out of output.",
    );
    assert.deepEqual(calls.map((call) => call.url), [MANIFEST_URL]);
  });
});

test("invoke refuses a manifest v1 child_env action with a typed code and sends nothing", async () => {
  const { io } = memoryIo();
  await withVault({ manifest: v1Manifest() }, async (calls) => {
    await assert.rejects(
      async () => integrationInvokeCommand.handler(context(io), undefined, undefined, { ...execOpts, json: true }),
      (error: unknown) => {
        assert.ok(error instanceof IntegrationV1Error);
        assert.equal(error.envelope.code, "INTEGRATION_ACTION_RESULT_IS_CHILD_ENV");
        assert.equal(error.envelope.evidence.transport, "not_attempted");
        assert.match(error.envelope.next_action, /^Run `raft integration exec --service vault-app --action proxy-env --param profile=db -- <command>/);
        return true;
      },
    );
    assert.deepEqual(calls.map((call) => call.url), [MANIFEST_URL]);
  });
});

test("invoke never sends the child_env result header", async () => {
  for (const manifest of [v0Manifest(), v1Manifest()]) {
    const { io } = memoryIo();
    await withVault({ manifest }, async (calls) => {
      await integrationInvokeCommand.handler(context(io), undefined, undefined, { service: "vault-app", action: "list-profiles" });
      const action = calls.find((call) => call.url.endsWith("/actions/list-profiles"));
      assert.ok(action, "the plain action was called");
      assert.equal(action.headers.get(CHILD_ENV_RESULT_HEADER.name), null);
    });
  }
});

test("exec refuses an action that is not child_env and points to invoke without sending it", async () => {
  const child = markerChild();
  for (const manifest of [v0Manifest(), v1Manifest()]) {
    const { io } = memoryIo();
    await withVault({ manifest }, async (calls) => {
      const error = await rejection(() => integrationExecCommand.handler(context(io), child.command, {
        service: "vault-app",
        action: "list-profiles",
        param: ["profile=db"],
      }), "exec must refuse");
      assert.ok(error instanceof CliError);
      assert.match(error.message, /list-profiles is not a child_env action/);
      assert.match(error.suggestedNextAction ?? "", /^Run `raft integration invoke --service vault-app --action list-profiles --param profile=db`\.$/);
      if (error instanceof IntegrationV1Error) assert.equal(error.envelope.code, "INTEGRATION_ACTION_RESULT_NOT_CHILD_ENV");
      assert.deepEqual(calls.map((call) => call.url), [MANIFEST_URL]);
    });
  }
  assert.equal(child.ran(), false);
});

const NOTICE = /^raft integration exec: set VAULT_TOKEN \(expires (?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}Z\) for node(?:\.exe)?\n$/;

test("exec sends the result header, gives the child the env without the wrapper's proxy credentials, and exits with its status", async () => {
  for (const manifest of [v0Manifest(), v1Manifest()]) {
    const { io, stdout, stderr } = memoryIo();
    await withVault({ manifest }, async (calls) => {
      await assert.rejects(
        async () => integrationExecCommand.handler(context(io), checkingChild(), execOpts),
        (error: unknown) => error instanceof CliExit && error.exitCode === 42,
      );
      const action = calls.find((call) => call.url.endsWith("/actions/proxy-env"));
      assert.ok(action, "the child_env action was called");
      assert.equal(action.headers.get(CHILD_ENV_RESULT_HEADER.name), "child_env");
    });
    assert.deepEqual(stdout, []);
    // One line, names and expiry only.
    assert.match(stderr.join(""), NOTICE);
    assert.ok(!stderr.join("").includes(SECRET));
  }
});

test("exec accepts the bare { env, expires_at } answer and returns normally when the child exits 0", async () => {
  const { io, stdout, stderr } = memoryIo();
  const bare = grantBody().result;
  await withVault({ manifest: v0Manifest(), answer: () => jsonResponse(200, bare) }, async () => {
    await integrationExecCommand.handler(context(io), [process.execPath, "-e", "process.exit(process.env.VAULT_TOKEN ? 0 : 5)"], execOpts);
  });
  assert.deepEqual(stdout, []);
  assert.match(stderr.join(""), NOTICE);
});

test("exec accepts expires_at null: the child gets the env and the line says the values do not expire", async () => {
  for (const body of [grantBody({ VAULT_TOKEN: SECRET }, null), grantBody({ VAULT_TOKEN: SECRET }, null).result]) {
    const { io, stdout, stderr } = memoryIo();
    await withVault({ manifest: v0Manifest(), answer: () => jsonResponse(200, body) }, async () => {
      await assert.rejects(
        async () => integrationExecCommand.handler(context(io), checkingChild(), execOpts),
        (error: unknown) => error instanceof CliExit && error.exitCode === 42,
      );
    });
    assert.deepEqual(stdout, []);
    assert.match(stderr.join(""), /^raft integration exec: set VAULT_TOKEN \(does not expire; replace the value to revoke it\) for node(?:\.exe)?\n$/);
    assert.ok(!stderr.join("").includes(SECRET));
  }
});

test("parseChildEnvResult keeps expires_at null as null and still requires the key", () => {
  const now = new Date("2026-11-25T13:00:00Z");
  assert.deepEqual(parseChildEnvResult({ env: { VAULT_TOKEN: SECRET }, expires_at: null }, now), { env: { VAULT_TOKEN: SECRET }, expiresAt: null });
  assert.deepEqual(
    parseChildEnvResult({ env: {}, expires_at: "2026-11-25T13:40:00Z" }, now),
    { env: {}, expiresAt: "2026-11-25T13:40:00Z" },
  );
  assert.throws(() => parseChildEnvResult({ env: { VAULT_TOKEN: SECRET } }, now), /expires_at is missing/);
  assert.throws(() => parseChildEnvResult({ env: { VAULT_TOKEN: SECRET }, expires_at: "" }, now), /not an ISO 8601/);
  assert.throws(
    () => parseChildEnvResult({ env: { VAULT_TOKEN: SECRET }, expires_at: "2026-11-25T12:59:59Z" }, now),
    (error: unknown) => error instanceof ChildEnvResultError && error.kind === "expired",
  );
});

test("exec exits 128 + the signal number when a signal ends the child", async () => {
  const { io } = memoryIo();
  await withVault({ manifest: v0Manifest() }, async () => {
    await assert.rejects(
      async () => integrationExecCommand.handler(context(io), [process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"], execOpts),
      (error: unknown) => error instanceof CliExit && error.exitCode === 128 + os.constants.signals.SIGTERM,
    );
  });
  assert.equal(childExitStatus(null, "SIGKILL"), 137);
  assert.equal(childExitStatus(3, null), 3);
});

test("exec refuses an answer that breaks a rule, runs nothing and never echoes a value", async () => {
  const future = new Date(Date.now() + 600_000).toISOString();
  // notEchoed: the App's bad expires_at, which the refusal must not repeat either.
  const cases: Array<{ label: string; body: unknown; reason: RegExp; notEchoed?: string }> = [
    { label: "bad name", body: grantBody({ "vault-token": SECRET }), reason: /entry 1 has a name that does not match/ },
    { label: "lowercase name", body: grantBody({ path: SECRET }), reason: /does not match/ },
    { label: "lowercase proxy name", body: grantBody({ https_proxy: SECRET }), reason: /does not match/ },
    { label: "denylisted exact", body: grantBody({ OK_NAME: "x", PATH: SECRET }), reason: /sets PATH, which an App may not set/ },
    { label: "denylisted prefix", body: grantBody({ LD_PRELOAD: SECRET }), reason: /sets LD_PRELOAD/ },
    { label: "denylisted NODE_OPTIONS", body: grantBody({ NODE_OPTIONS: SECRET }), reason: /sets NODE_OPTIONS/ },
    { label: "denylisted RAFT_", body: grantBody({ RAFT_TOKEN: SECRET }), reason: /sets RAFT_TOKEN/ },
    {
      label: "too many",
      body: grantBody(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`V${i}`, SECRET]))),
      reason: /17 entries; at most 16/,
    },
    { label: "long value", body: grantBody({ VAULT_TOKEN: SECRET + "x".repeat(4097) }), reason: /longer than 4096 bytes/ },
    { label: "multibyte long value", body: grantBody({ VAULT_TOKEN: SECRET + "é".repeat(2040) }), reason: /longer than 4096 bytes/ },
    { label: "newline", body: grantBody({ VAULT_TOKEN: `${SECRET}\nEVIL=1` }), reason: /line break or NUL/ },
    { label: "carriage return", body: grantBody({ VAULT_TOKEN: `${SECRET}\r` }), reason: /line break or NUL/ },
    { label: "NUL", body: grantBody({ VAULT_TOKEN: `${SECRET}\0` }), reason: /line break or NUL/ },
    { label: "non-string", body: grantBody({ VAULT_TOKEN: { nested: SECRET } }), reason: /is not a string/ },
    { label: "missing expires_at", body: grantBody({ VAULT_TOKEN: SECRET }, OMIT), reason: /expires_at is missing/ },
    { label: "empty expires_at", body: grantBody({ VAULT_TOKEN: SECRET }, ""), reason: /expires_at is not an ISO 8601/ },
    { label: "numeric expires_at", body: grantBody({ VAULT_TOKEN: SECRET }, 1_987_654_321), reason: /expires_at is not an ISO 8601/, notEchoed: "1987654321" },
    { label: "boolean expires_at", body: grantBody({ VAULT_TOKEN: SECRET }, false), reason: /expires_at is not an ISO 8601/ },
    { label: "object expires_at", body: grantBody({ VAULT_TOKEN: SECRET }, { at: "x9q7-marker" }), reason: /expires_at is not an ISO 8601/, notEchoed: "x9q7-marker" },
    { label: "expired", body: grantBody({ VAULT_TOKEN: SECRET }, new Date(Date.now() - 1000).toISOString()), reason: /already expired/ },
    { label: "unparseable expires_at", body: grantBody({ VAULT_TOKEN: SECRET }, "tomorrow"), reason: /not an ISO 8601/ },
    { label: "no time zone", body: grantBody({ VAULT_TOKEN: SECRET }, future.replace("Z", "")), reason: /not an ISO 8601/ },
    { label: "no env", body: { ok: true, result: { token: SECRET, expires_at: future } }, reason: /env is not a JSON object/ },
  ];
  for (const { label, body, reason, notEchoed } of cases) {
    const { io, stdout, stderr } = memoryIo();
    const child = markerChild();
    await withVault({ manifest: v0Manifest(), answer: () => jsonResponse(200, body) }, async () => {
      const error = await rejection(() => integrationExecCommand.handler(context(io), child.command, execOpts), `${label}: exec must refuse`);
      const text = renderedText(error);
      assert.match(text, reason, label);
      assert.match(text, /nothing was run/, label);
      assert.match(
        text,
        label === "expired"
          ? /Run it again once; if it is refused again, check this machine's clock, then ask the publisher of vault-app \(its homepage is in `raft integration list`\)\./
          : /Ask the publisher of vault-app \(its homepage is in `raft integration list`\) to fix proxy-env's child_env answer/,
        label,
      );
      assert.ok(!text.includes(SECRET), `${label}: the refusal must not echo a value`);
      if (notEchoed) assert.ok(!text.includes(notEchoed), `${label}: the refusal must not echo expires_at`);
    });
    assert.equal(child.ran(), false, `${label}: nothing runs`);
    assert.ok(!`${stdout.join("")}${stderr.join("")}`.includes(SECRET), label);
  }
});

test("the denylist matches exact names and prefixes, ignoring case only for proxy and npm entries", () => {
  for (const name of ["PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PYTHONPATH", "PYTHONSTARTUP", "GIT_SSH_COMMAND", "SSH_AUTH_SOCK", "BASH_FUNC_X", "NODE_TLS_REJECT_UNAUTHORIZED", "SLOCK_HOME", "HTTPS_PROXY", "NPM_CONFIG_REGISTRY"]) {
    assert.equal(deniedChildEnvName(name), true, name);
  }
  for (const name of ["https_proxy", "Http_Proxy", "no_proxy", "npm_config_registry"]) {
    assert.equal(deniedChildEnvName(name), true, `${name} (case-insensitive entry)`);
  }
  for (const name of ["PERL5DB", "OPENSSL_CONF", "GLIBC_TUNABLES", "DOTNET_ROOT", "COR_PROFILER", "CARGO_HOME", "XDG_CONFIG_HOME", "KUBECONFIG", "DOCKER_HOST", "LESSOPEN", "PATHEXT", "PSMODULEPATH"]) {
    assert.equal(deniedChildEnvName(name), true, name);
  }
  // Windows names are case-insensitive there, so their entries are too.
  for (const name of ["pathext", "ComSpec", "SystemRoot", "userprofile", "LocalAppData", "temp", "Tmp", "PSModulePath"]) {
    assert.equal(deniedChildEnvName(name), true, `${name} (case-insensitive Windows entry)`);
  }
  for (const name of ["path", "ld_preload", "perl5db", "kubeconfig", "PATHS", "VAULT_TOKEN", "DATABASE_URL", "HOMEBREW_X", "ENVIRONMENT", "CORE_COUNT", "TEMPLATE_ID"]) {
    assert.equal(deniedChildEnvName(name), false, name);
  }
});

test("exec renders an App's HTTP error like invoke, redacted, and runs nothing", async () => {
  const child = markerChild();
  const { io } = memoryIo();
  const answer = () => jsonResponse(403, { error: { code: "FORBIDDEN", message: `profile db denied for Bearer ${SECRET}` } });
  await withVault({ manifest: v0Manifest(), answer }, async () => {
    const error = await rejection(() => integrationExecCommand.handler(context(io), child.command, execOpts), "exec must fail");
    const text = renderedText(error);
    assert.match(text, /service action answered HTTP 403 FORBIDDEN:\n {2}│ profile db denied for Bearer <redacted>/);
    assert.ok(!text.includes(SECRET));
  });
  assert.equal(child.ran(), false);
});

test("exec treats an { ok: false } answer as the App's error without echoing a result", async () => {
  const child = markerChild();
  const { io } = memoryIo();
  const answer = () => jsonResponse(200, { ok: false, error: "profile locked", code: "locked", result: { env: { VAULT_TOKEN: SECRET } } });
  await withVault({ manifest: v0Manifest(), answer }, async () => {
    const error = await rejection(() => integrationExecCommand.handler(context(io), child.command, execOpts), "exec must fail");
    const text = renderedText(error);
    // A flat `{ error: "<sentence>", code }` is the App's typed answer: its sentence quoted under the code.
    assert.match(text, /service action answered HTTP 200 locked:\n {2}│ profile locked\n/);
    assert.ok(!text.includes(SECRET));
  });
  assert.equal(child.ran(), false);
});

test("exec needs a command after -- and refuses --json, before any request", async () => {
  const { io } = memoryIo();
  await withVault({ manifest: v0Manifest() }, async (calls) => {
    await assert.rejects(
      async () => integrationExecCommand.handler(context(io), [], execOpts),
      (error: unknown) => error instanceof CliError && /a command to run is required after --/.test(error.message),
    );
    await assert.rejects(
      async () => integrationExecCommand.handler(context(io), checkingChild(), { ...execOpts, json: true }),
      (error: unknown) => error instanceof CliError && /--json is not supported/.test(error.message),
    );
    assert.deepEqual(calls, []);
  });
});

test("manifests accept result child_env only, and keep it off file and readback paths", () => {
  const v0 = v0Manifest();
  const parsed = validateAgentManifestV0(v0);
  assert.equal(parsed.actions?.[0]?.result, "child_env");
  assert.equal(Object.hasOwn(parsed.actions?.[1] ?? {}, "result"), false);
  for (const bad of [7, "", "Child Env"]) {
    assert.throws(() => validateAgentManifestV0({ ...v0, actions: [{ ...v0.actions[0], result: bad }] }), /actions\[0\]\.result must be a result kind/);
  }
  assert.throws(
    () => validateAgentManifestV0({ ...v0, actions: [{ ...v0.actions[0], response: { type: "file" } }] }),
    /cannot be combined with actions\[0\]\.response/,
  );

  const v1 = v1Manifest();
  assert.equal(validateAgentManifestV1(v1).actions[0]?.result, "child_env");
  assert.throws(() => validateAgentManifestV1({ ...v1, actions: [v1Action("proxy-env", { result: { kind: "env" } })] }), /result must be a result kind/);
  const write = v1Action("rotate", {
    effect: "update",
    idempotency: { mode: "idempotent" },
    rollback: { mode: "irreversible" },
    readback: { mode: "action", action: "proxy-env", input: {}, assertions: [{ pointer: "/env", operator: "exists" }] },
  });
  assert.throws(
    () => validateAgentManifestV1({ ...v1, actions: [v1Action("proxy-env", { result: "child_env" }), write] }),
    /must not reference the child_env action proxy-env/,
  );
  assert.throws(
    () => validateAgentManifestV1({ ...v1, actions: [v1Action("list-profiles"), { ...write, name: "rotate", result: "child_env", readback: { ...write.readback, action: "list-profiles" } }] }),
    /result child_env cannot be combined with readback\.mode action/,
  );
});

function unknownKindV0Manifest() {
  const manifest = v0Manifest();
  const [childEnv, plain] = manifest.actions;
  return {
    ...manifest,
    actions: [{ ...childEnv, name: "proxy-file", endpoint: { method: "POST", path: "/api/actions/proxy-file" }, result: "child_file" }, plain],
  };
}

function unknownKindV1Manifest() {
  return { ...v1Manifest(), actions: [v1Action("proxy-file", { result: "child_file" }), v1Action("list-profiles")] };
}

test("an unknown result kind keeps the manifest valid and makes only that action unusable, for invoke and exec alike", async () => {
  assert.equal(validateAgentManifestV0(unknownKindV0Manifest()).actions?.[0]?.result, "child_file");
  assert.equal(validateAgentManifestV1(unknownKindV1Manifest()).actions[0]?.result, "child_file");
  for (const manifest of [unknownKindV0Manifest(), unknownKindV1Manifest()]) {
    const v1 = manifest.schema === "raft-agent-manifest.v1";
    // The ordinary action still works.
    await withVault({ manifest }, async (calls) => {
      const { io, stdout } = memoryIo();
      await integrationInvokeCommand.handler(context(io), undefined, undefined, { service: "vault-app", action: "list-profiles" });
      assert.ok(calls.some((call) => call.url === PLAIN_URL));
      assert.match(stdout.join(""), /profiles/);
    });
    // The unknown kind is refused by both commands before any login or request.
    const child = markerChild();
    for (const run of [
      (io: CliIo) => integrationInvokeCommand.handler(context(io), undefined, undefined, { service: "vault-app", action: "proxy-file" }),
      (io: CliIo) => integrationExecCommand.handler(context(io), child.command, { service: "vault-app", action: "proxy-file" }),
    ]) {
      await withVault({ manifest }, async (calls) => {
        const { io } = memoryIo();
        const error = await rejection(() => run(io), "the unknown result kind must be refused");
        assert.ok(error instanceof CliError);
        assert.match(error.message, /proxy-file returns `child_file`, which this CLI doesn't know, so it does not call it; nothing was sent/);
        assert.match(error.suggestedNextAction ?? "", /^Update the Raft CLI/);
        assert.equal(error instanceof IntegrationV1Error, v1);
        if (error instanceof IntegrationV1Error) assert.equal(error.envelope.code, "INTEGRATION_ACTION_RESULT_UNKNOWN");
        assert.deepEqual(calls.map((call) => call.url), [MANIFEST_URL]);
      });
    }
    assert.equal(child.ran(), false);
  }
});

test("--list-actions still lists an unknown-kind action, marked with its result kind", async () => {
  for (const manifest of [unknownKindV0Manifest(), unknownKindV1Manifest(), v1Manifest()]) {
    const { io, stdout } = memoryIo();
    await withVault({ manifest }, async () => {
      await integrationInvokeCommand.handler(context(io), undefined, undefined, { service: "vault-app", listActions: true });
    });
    const text = stdout.join("");
    assert.match(text, /list-profiles/);
    if (manifest.actions[0]?.name === "proxy-file") {
      assert.match(text, /proxy-file/);
      assert.match(text, /result:? "?child_file"? .*not known to this CLI; update the Raft CLI/s);
    } else {
      assert.match(text, /result: child_env \(run it with raft integration exec\)/);
    }
  }
});

test("a write whose readback calls an unknown-kind action is refused before any request", async () => {
  const rotate = v1Action("rotate", {
    effect: "update",
    idempotency: { mode: "idempotent" },
    rollback: { mode: "irreversible" },
    readback: { mode: "action", action: "proxy-file", input: {}, assertions: [{ pointer: "/ok", operator: "exists" }] },
  });
  const manifest = { ...unknownKindV1Manifest(), actions: [...unknownKindV1Manifest().actions, rotate] };
  assert.equal(validateAgentManifestV1(manifest).actions.length, 3);
  const { io } = memoryIo();
  await withVault({ manifest }, async (calls) => {
    const error = await rejection(
      () => integrationInvokeCommand.handler(context(io), undefined, undefined, { service: "vault-app", action: "rotate" }),
      "the write must be refused",
    );
    assert.ok(error instanceof IntegrationV1Error);
    assert.equal(error.envelope.code, "INTEGRATION_ACTION_RESULT_UNKNOWN");
    assert.match(error.message, /rotate reads back through proxy-file, which returns `child_file`/);
    assert.deepEqual(calls.map((call) => call.url), [MANIFEST_URL]);
  });
});

test("the exec notice shows names and expiry in UTC, the date only when not today, and the command's base name", () => {
  const now = new Date("2026-11-25T13:00:00Z");
  assert.equal(
    formatIntegrationExecNotice({ names: ["OPENAI_BASE_URL", "OPENAI_API_KEY"], expiresAt: "2026-11-25T21:40:00+08:00", program: "/usr/bin/python3", now }),
    "raft integration exec: set OPENAI_BASE_URL, OPENAI_API_KEY (expires 13:40Z) for python3",
  );
  assert.equal(
    formatIntegrationExecNotice({ names: [], expiresAt: "2026-11-26T01:00:00Z", program: "C:\\tools\\psql.exe", now }),
    "raft integration exec: set no variables (expires 2026-11-26 01:00Z) for psql.exe",
  );
  assert.equal(
    formatIntegrationExecNotice({ names: ["OPENAI_API_KEY"], expiresAt: null, program: "/usr/bin/python3", now }),
    "raft integration exec: set OPENAI_API_KEY (does not expire; replace the value to revoke it) for python3",
  );
});

test("the child environment drops exactly the raft wrapper's credential names, in any case", () => {
  assert.deepEqual([...RAFT_WRAPPER_CREDENTIAL_ENV], ["SLOCK_AGENT_PROXY_URL", "SLOCK_AGENT_PROXY_TOKEN_FILE", "SLOCK_AGENT_ACTIVE_CAPABILITIES"]);
  const env = childEnvironment(
    { KEEP: "1", SLOCK_AGENT_ID: "agent", SLOCK_AGENT_PROXY_URL: "u", slock_agent_proxy_token_file: "f", SLOCK_AGENT_ACTIVE_CAPABILITIES: "all" },
    { VAULT_TOKEN: "v" },
  );
  assert.deepEqual(env, { KEEP: "1", SLOCK_AGENT_ID: "agent", VAULT_TOKEN: "v" });
});
