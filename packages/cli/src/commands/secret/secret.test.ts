// `raft secret` against Vault's secret-* actions through the real
// invokeAppAction / exec path (service lookup, official check, manifest,
// Agent Login, the HTTP call): only the Server API and Vault's HTTP answers
// are faked, in the shapes of botiverse/vault-app worker/src/store.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "vitest";

import type { ApiResponse } from "../../client";
import type { AgentContext } from "../../auth/env";
import { createCommandContext } from "../../core/context";
import { CliError, CliExit } from "../../core/errors";
import type { CliIo } from "../../core/io";
import { renderError } from "../../core/renderer";
import { setCanonicalFetchImplForTests } from "../../proxy";
import type { RegisteredIntegrationService } from "../integration/_format";
import type { AgentManifestV0 } from "../integration/manifest";
import {
  secretCreateCommand,
  secretFreezeCommand,
  secretHistoryCommand,
  secretListCommand,
  secretRenameCommand,
  secretRevokeCommand,
  secretRowsCommand,
  secretRunCommand,
  secretSetValueCommand,
  secretShareCommand,
} from "./secret";

const VAULT = "https://vault.example";
const VALUE = "sk-live-0123456789abcdef";
const SECRET_ID = "1a2b3c4d-0000-4000-8000-000000000001";
const SHARE_ID = "9f8e7d6c-0000-4000-8000-000000000002";

const service: RegisteredIntegrationService = {
  id: "svc-vault",
  clientId: "vault",
  name: "Vault",
  description: null,
  homepageUrl: VAULT,
  returnUrl: `${VAULT}/auth/raft/callback`,
  agentManifestUrl: `${VAULT}/.well-known/slock-agent-manifest.json`,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  official: true,
};

const SECRET_ACTIONS = [
  "secret-list", "secret-rows", "secret-env", "secret-share", "secret-revoke", "secret-create",
  "secret-set-value", "secret-rename", "secret-delete", "secret-freeze", "secret-history",
];

/** Vault's manifest: every action takes {source, data} (secretmanifest.ts); secret-env is child_env. */
function manifest(actions = SECRET_ACTIONS, childEnv = ["secret-env"]): AgentManifestV0 {
  return {
    schema: "slock-agent-manifest.v0",
    execution: { mode: "http_api" },
    name: "Vault",
    app_origin: VAULT,
    auth: { type: "login_with_raft", login_url: `${VAULT}/login` },
    actions: ["identity", ...actions].map((name) => ({
      name,
      description: "-",
      endpoint: { method: "POST" as const, path: `/api/actions/${name}` },
      parameters: { source: { type: "string" as const, required: true }, data: { type: "object" as const, required: true } },
      ...(childEnv.includes(name) ? { result: "child_env" } : {}),
    })),
  } as AgentManifestV0;
}

function respond(body: BodyInit | null, init: ResponseInit, url: string): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

type Call = { action: string; body: Record<string, unknown>; headers: Headers };

/** Vault's HTTP answers per action, in order; every action call is recorded. */
async function withVault<T>(
  answers: Record<string, Array<{ status: number; body: unknown }>>,
  fn: (calls: Call[]) => Promise<T>,
  actions?: string[],
  childEnv?: string[],
): Promise<T> {
  const calls: Call[] = [];
  const previous = setCanonicalFetchImplForTests((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/.well-known/slock-agent-manifest.json")) {
      return respond(JSON.stringify(manifest(actions, childEnv)), { status: 200, headers: { "content-type": "application/json" } }, url);
    }
    if (url === `${VAULT}/login`) {
      return respond("", { status: 302, headers: { "set-cookie": "oauth-state=s; HttpOnly; Path=/", location: "https://raft.example/setup" } }, url);
    }
    if (url === `${VAULT}/auth/raft/callback?code=agent-login-request`) {
      const headers = new Headers({ location: "/" });
      headers.append("set-cookie", "vault-session=session-1; HttpOnly; Path=/; Max-Age=604800");
      return respond("", { status: 302, headers }, url);
    }
    const action = /\/api\/actions\/([a-z-]+)(?:\?|$)/.exec(url)?.[1];
    if (action && answers[action]?.length) {
      calls.push({ action, body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
      const next = answers[action].shift()!;
      return respond(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json" } }, url);
    }
    return respond("not found", { status: 404 }, url);
  }) as typeof fetch);
  try {
    return await fn(calls);
  } finally {
    setCanonicalFetchImplForTests(previous);
  }
}

const ok = (data: unknown): ApiResponse<unknown> => ({ ok: true, status: 200, error: null, data });

function harness(options: { services?: RegisteredIntegrationService[]; stdin?: string | "tty" } = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const stdin = options.stdin === "tty" || options.stdin === undefined
    ? Object.assign(Readable.from([]), { isTTY: true })
    : Readable.from([Buffer.from(options.stdin, "utf8")]);
  const io: CliIo = {
    stdin,
    stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } },
    stderr: { write: (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; } },
  };
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "raft-secret-"));
  const agentContext: AgentContext = {
    agentId: "agent-1",
    serverId: "server-1",
    serverUrl: "https://raft.example",
    token: "secret",
    clientMode: "self-hosted-runner",
    secretSource: "profile-credential-file",
    activeCapabilities: null,
    profileCredentialPath: path.join(profileDir, "credential.json"),
  };
  const raftCalls: string[] = [];
  const ctx = createCommandContext({
    io,
    env: { HOME: profileDir } as NodeJS.ProcessEnv,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (_method: string, requestPath: string): Promise<ApiResponse<unknown>> => {
        raftCalls.push(requestPath);
        if (requestPath === "/internal/agent-api/integrations") return ok({ services: options.services ?? [service], activeLogins: [] });
        if (requestPath === "/internal/agent-api/integrations/login") {
          return ok({ status: "already_logged_in", service, scopes: ["identity"], requestId: "agent-login-request" });
        }
        if (requestPath.startsWith("/internal/agent-api/server")) {
          return ok({
            runtimeContext: { agentId: "agent-1", serverId: "server-1" },
            channels: [],
            agents: [{ name: "atlas", role: "member" }, { name: "skyzh", role: "member" }],
            humans: [{ name: "alice", role: "member" }, { name: "skyzh", role: "member" }],
          });
        }
        return { ok: false, status: 404, data: null, error: "not found" };
      },
    }) as never,
  });
  return { ctx, stdout, stderr, raftCalls };
}

const answered = (result: unknown) => ({ status: 200, body: { ok: true, result, status: 200 } });
/** A refusal as Vault's store answers it (call(): HTTP status = the refusal's status). */
const refused = (status: number, body: Record<string, unknown>) => ({ status, body: { ok: false, status, ...body } });

async function failure(run: () => unknown): Promise<CliError> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof CliError, `expected a CliError, got ${String(error)}`);
    return error;
  }
  return assert.fail("the command must fail");
}

function rendered(error: CliError): string {
  const stderr: string[] = [];
  renderError({ stdout: { write: () => true }, stderr: { write: (c: string | Uint8Array) => { stderr.push(String(c)); return true; } } }, error);
  return stderr.join("");
}

const row = (extra: Record<string, unknown>) => ({
  share_id: SHARE_ID,
  grantee: { kind: "agent", id: "a1" },
  name: "Atlas",
  username: "atlas",
  level: "view",
  expires: "7d",
  expires_at: "2026-12-03T02:00:00.000Z",
  shared_by: { kind: "human", id: "u1", name: "Alice", username: "alice" },
  shared_at: "2026-11-26T02:00:00.000Z",
  parent_id: null,
  state: "active",
  valid: true,
  ...extra,
});

const rowsResult = (rows: unknown[], fields = [{ name: "api_key", env_var: "OPENAI_API_KEY" }]) => ({
  secret: { id: SECRET_ID, ref: "app:vault/1a2b3c4d", name: "OpenAI prod", type: "openai", fields, revision: 3, frozen: null },
  my_level: "owner",
  rows,
  recently_ended: [],
});

test("list calls secret-list on the official Vault with this server as source and prints names and levels", async () => {
  const { ctx, stdout } = harness();
  await withVault({
    "secret-list": [answered({ secrets: [
      { id: SECRET_ID, name: "OpenAI prod", type: "openai", my_level: "view", forwardable: false },
      { id: "5e6f7a8b-0000-4000-8000-000000000002", name: "Deploy key", type: "generic", my_level: null, forwardable: false },
    ] })],
  }, async (calls) => {
    await secretListCommand.handler(ctx, {});
    assert.deepEqual(calls.map((call) => [call.action, call.body]), [["secret-list", { source: "server-1", data: {} }]]);
  });
  assert.equal(
    stdout.join(""),
    "Secrets you can use or keep (2):\n"
      + "- \"OpenAI prod\" (openai) app:vault/1a2b3c4d: can view\n"
      + "- \"Deploy key\" (generic) app:vault/5e6f7a8b: in your custody: you cannot read its value\n",
  );
});

test("list --all sends all:true and a secret without your level reads as no level", async () => {
  const { ctx, stdout } = harness();
  await withVault({ "secret-list": [answered({ secrets: [{ id: SECRET_ID, name: "OpenAI prod", type: "openai", my_level: null, forwardable: false }] })] }, async (calls) => {
    await secretListCommand.handler(ctx, { all: true });
    assert.deepEqual(calls[0]!.body, { source: "server-1", data: { all: true } });
  });
  assert.equal(stdout.join(""), "Secrets on this server (1):\n- \"OpenAI prod\" (openai) app:vault/1a2b3c4d: no level\n");
});

test("a Vault whose manifest has no secret actions yet (switched off) says so and calls nothing", async () => {
  const { ctx } = harness();
  const error = await withVault({}, async (calls) => {
    const e = await failure(() => secretListCommand.handler(ctx, {}));
    assert.equal(calls.length, 0);
    return e;
  }, []);
  assert.equal(error.message, "Vault on this server does not offer secrets yet, so nothing was listed.");
  assert.equal(error.suggestedNextAction, "Keep the value out of chat; ask a person to share it another way until Vault offers secrets.");
  assert.doesNotMatch(error.message, /manifest|secret-list/);
});

test("only the official Vault is called: a look-alike service named vault is never sent anything", async () => {
  const { ctx } = harness({ services: [{ ...service, official: false }], stdin: VALUE });
  const error = await withVault({ "secret-create": [answered({})] }, async (calls) => {
    const e = await failure(() => secretCreateCommand.handler(ctx, "OpenAI prod", { field: ["api_key=OPENAI_API_KEY"] }));
    assert.equal(calls.length, 0);
    return e;
  });
  assert.equal(error.message, "Vault is not installed on this server, so nothing was created");
  assert.match(error.suggestedNextAction ?? "", /raft integration list/);
});

test("rows prints the secret, its fields, your level and each share with its id; never a value", async () => {
  const { ctx, stdout } = harness();
  await withVault({ "secret-rows": [answered({
    ...rowsResult([row({})]),
    recently_ended: [row({ share_id: "9f8e7d6c-0000-4000-8000-000000000003", username: "carl", name: "Carl", grantee: { kind: "user", id: "u3" }, expires: "once", expires_at: null, state: "ended", valid: false, ended: { at: "2026-11-25T08:00:00.000Z", reason: "used", cascade_of: null } })],
  })] }, async (calls) => {
    await secretRowsCommand.handler(ctx, "OpenAI prod", {});
    assert.deepEqual(calls[0]!.body, { source: "server-1", data: { secret: "OpenAI prod" } });
  });
  assert.equal(
    stdout.join(""),
    "\"OpenAI prod\" app:vault/1a2b3c4d (openai, revision 3): your level owner\n"
      + "Fields: api_key as OPENAI_API_KEY\n"
      + "Shares (1):\n"
      + `- @atlas (agent): can view, until 2026-12-03T02:00Z (7d); shared by @alice at 2026-11-26T02:00Z; share_id ${SHARE_ID}\n`
      + "Ended in the last 30 days (1):\n"
      + "- @carl (person): can view, once; shared by @alice at 2026-11-26T02:00Z; ended 2026-11-25T08:00Z (used); share_id 9f8e7d6c-0000-4000-8000-000000000003\n",
  );
});

test("history passes --before and prints the command for the next page", async () => {
  const { ctx, stdout } = harness();
  await withVault({ "secret-history": [answered({
    secret: { id: SECRET_ID, ref: "app:vault/1a2b3c4d", name: "OpenAI prod" },
    events: [{ seq: 41, action: "secret-share", at: Date.parse("2026-11-26T02:00:00.000Z"), actor: { kind: "human", id: "u1", name: "Alice", username: "alice" }, secretId: SECRET_ID, level: "view", expires: "7d" }],
    next_before: 41,
  })] }, async (calls) => {
    await secretHistoryCommand.handler(ctx, "OpenAI prod", { before: "90" });
    assert.deepEqual(calls[0]!.body, { source: "server-1", data: { secret: "OpenAI prod", before: 90 } });
  });
  assert.equal(
    stdout.join(""),
    "- 2026-11-26T02:00Z secret-share by @alice: level=view expires=7d\n"
      + "Older: raft secret history \"OpenAI prod\" --before 41\n",
  );
  const { ctx: other } = harness();
  const error = await failure(() => secretHistoryCommand.handler(other, "OpenAI prod", { before: "-1" }));
  assert.equal(error.code, undefined, "nothing acts on an argument error's code, so it has none");
  assert.match(error.message, /--before must be a positive whole number/);
  assert.match(error.suggestedNextAction ?? "", /^Run raft secret history "OpenAI prod"/);
});

test("share names the member by kind and username, sends level and duration, and prints the receipt and undo", async () => {
  const { ctx, stdout, raftCalls } = harness();
  await withVault({ "secret-share": [answered({
    share_id: SHARE_ID,
    receipt: "Shared \"OpenAI prod\" with @atlas: can view, until 2026-12-03T02:00Z (7d). Anyone who can run code on this agent's Computer, including its other agents, can act as it.",
    undo: "raft secret revoke \"OpenAI prod\" @atlas",
  })] }, async (calls) => {
    await secretShareCommand.handler(ctx, "OpenAI prod", "@atlas~agent", { level: "view", for: "7d" });
    assert.deepEqual(calls[0]!.body, {
      source: "server-1",
      data: { secret: "OpenAI prod", member: { kind: "agent", username: "atlas" }, level: "view", expires: "7d" },
    });
  });
  assert.ok(!raftCalls.some((call) => call.startsWith("/internal/agent-api/server")), "~agent needs no lookup");
  assert.equal(
    stdout.join(""),
    "Shared \"OpenAI prod\" with @atlas: can view, until 2026-12-03T02:00Z (7d). Anyone who can run code on this agent's Computer, including its other agents, can act as it.\n"
      + "Undo: raft secret revoke \"OpenAI prod\" @atlas\n",
  );
});

test("share @name refuses a name a person and an agent both have, and a name Raft does not list, before calling Vault", async () => {
  await withVault({}, async (calls) => {
    const both = await failure(() => secretShareCommand.handler(harness().ctx, "OpenAI prod", "@skyzh", { level: "view", for: "7d" }));
    assert.equal(both.message, "A person and an agent are both named @skyzh, so nothing was shared");
    assert.equal(both.suggestedNextAction, "Write @skyzh~human or @skyzh~agent and run it again.");
    const nobody = await failure(() => secretShareCommand.handler(harness().ctx, "OpenAI prod", "@zed", { level: "view", for: "7d" }));
    assert.equal(nobody.message, "No one named @zed is listed to you on this server, so nothing was shared");
    assert.equal(calls.length, 0);
  });
});

test("share @name asks Raft whether it is a person or an agent; --server and --cascade-of send Vault's own fields", async () => {
  const { ctx } = harness();
  await withVault({ "secret-share": [answered({ receipt: "ok", undo: null }), answered({ receipt: "ok", undo: null }), answered({ receipt: "ok", undo: null })] }, async (calls) => {
    await secretShareCommand.handler(ctx, "OpenAI prod", "@alice", { level: "owner", for: "forever" });
    await secretShareCommand.handler(ctx, "OpenAI prod", undefined, { server: true, level: "owner", for: "forever" });
    await secretShareCommand.handler(ctx, "OpenAI prod", undefined, { cascadeOf: SHARE_ID });
    assert.deepEqual(calls.map((call) => call.body.data), [
      { secret: "OpenAI prod", member: { kind: "human", username: "alice" }, level: "owner", expires: "forever" },
      { secret: "OpenAI prod", server: true, level: "owner", expires: "forever" },
      { secret: "OpenAI prod", cascade_of: SHARE_ID },
    ]);
  });
});

test("share refuses a missing or unknown --level / --for and more or fewer than one target, before calling Vault", async () => {
  const cases: Array<[string | undefined, Record<string, unknown>, RegExp]> = [
    ["@atlas~agent", { for: "7d" }, /--level is required: view, share, owner/],
    ["@atlas~agent", { level: "use", for: "7d" }, /--level must be one of view, share, owner/],
    ["@atlas~agent", { level: "view", for: "1h" }, /--for must be one of once, 7d, forever/],
    [undefined, { level: "view", for: "7d" }, /name exactly one of/],
    ["@atlas~agent", { server: true, level: "owner", for: "forever" }, /name exactly one of/],
    [undefined, { cascadeOf: SHARE_ID, level: "view" }, /leave out --level and --for/],
  ];
  await withVault({}, async (calls) => {
    for (const [who, opts, message] of cases) {
      const { ctx } = harness();
      const error = await failure(() => secretShareCommand.handler(ctx, "OpenAI prod", who, opts));
      assert.match(error.message, message);
    }
    assert.equal(calls.length, 0);
  });
});

test("revoke @who finds the share's kind in rows; --share-id and --server need no lookup", async () => {
  const { ctx, stdout } = harness();
  await withVault({
    "secret-rows": [answered(rowsResult([row({})]))],
    "secret-revoke": [
      answered({ receipt: "Revoked @atlas's access to \"OpenAI prod\" (can view).", undo: "raft secret share \"OpenAI prod\" @atlas --level view --for 7d" }),
      answered({ receipt: "ok", undo: null }),
      answered({ receipt: "ok", undo: null }),
    ],
  }, async (calls) => {
    await secretRevokeCommand.handler(ctx, "OpenAI prod", "@atlas", {});
    await secretRevokeCommand.handler(ctx, undefined, undefined, { shareId: SHARE_ID });
    await secretRevokeCommand.handler(ctx, "OpenAI prod", undefined, { server: true });
    assert.deepEqual(calls.map((call) => [call.action, call.body.data]), [
      ["secret-rows", { secret: "OpenAI prod" }],
      ["secret-revoke", { secret: "OpenAI prod", grantee: { kind: "agent", username: "atlas" } }],
      ["secret-revoke", { share_id: SHARE_ID }],
      ["secret-revoke", { secret: "OpenAI prod", grantee: { kind: "server" } }],
    ]);
  });
  assert.match(stdout.join(""), /^Revoked @atlas's access to "OpenAI prod" \(can view\)\.\nUndo: raft secret share "OpenAI prod" @atlas --level view --for 7d\n/);
});

test("revoke --reason goes to Vault with every form; without it nothing is added", async () => {
  const { ctx } = harness();
  await withVault({
    "secret-rows": [answered(rowsResult([row({})]))],
    "secret-revoke": [answered({ receipt: "ok", undo: null }), answered({ receipt: "ok", undo: null }), answered({ receipt: "ok", undo: null })],
  }, async (calls) => {
    await secretRevokeCommand.handler(ctx, "OpenAI prod", "@atlas", { reason: "  leaked in a log  " });
    await secretRevokeCommand.handler(ctx, undefined, undefined, { shareId: SHARE_ID, reason: "leaked" });
    await secretRevokeCommand.handler(ctx, "OpenAI prod", undefined, { server: true, reason: "leaked" });
    assert.deepEqual(calls.map((call) => [call.action, call.body.data]), [
      ["secret-rows", { secret: "OpenAI prod" }],
      ["secret-revoke", { secret: "OpenAI prod", grantee: { kind: "agent", username: "atlas" }, reason: "leaked in a log" }],
      ["secret-revoke", { share_id: SHARE_ID, reason: "leaked" }],
      ["secret-revoke", { secret: "OpenAI prod", grantee: { kind: "server" }, reason: "leaked" }],
    ]);
  });
});

test("revoke refuses an empty or over-long --reason before calling Vault", async () => {
  const { ctx } = harness();
  await withVault({}, async (calls) => {
    const empty = await failure(() => secretRevokeCommand.handler(ctx, "OpenAI prod", "@atlas", { reason: "   " }));
    assert.match(empty.message, /--reason is empty/);
    const long = await failure(() => secretRevokeCommand.handler(ctx, "OpenAI prod", "@atlas", { reason: "x".repeat(301) }));
    assert.match(long.message, /at most 300 characters; got 301/);
    assert.equal(calls.length, 0);
  });
});

test("revoke refuses a name that a person and an agent both hold before calling secret-revoke", async () => {
  const { ctx } = harness();
  const both = rowsResult([row({}), row({ share_id: "9f8e7d6c-0000-4000-8000-000000000004", grantee: { kind: "user", id: "u9" }, name: "Atlas" })]);
  await withVault({ "secret-rows": [answered(both)] }, async (calls) => {
    const ambiguous = await failure(() => secretRevokeCommand.handler(ctx, "OpenAI prod", "@atlas", {}));
    assert.match(ambiguous.message, /A person and an agent named @atlas both have a share/);
    assert.equal(ambiguous.suggestedNextAction, "Run raft secret revoke \"OpenAI prod\" @atlas~human or @atlas~agent.");
    assert.ok(calls.every((call) => call.action === "secret-rows"));
  });
});

test("revoke @who that no share row shows by name (renamed since) asks Raft for the kind and lets Vault match the identity", async () => {
  const { ctx, stdout } = harness();
  const receipt = "Vault could not find @alice on this server now, so it ended the share saved under that name. Check with raft secret rows \"OpenAI prod\"; to end one specific share, run raft secret revoke --share-id <id>. Revoked @alice's access to \"OpenAI prod\" (can view).";
  await withVault({
    "secret-rows": [answered(rowsResult([]))],
    "secret-revoke": [answered({ matched_by: "saved_name", receipt, undo: null })],
  }, async (calls) => {
    await secretRevokeCommand.handler(ctx, "OpenAI prod", "@alice", {});
    assert.deepEqual(calls.map((call) => [call.action, call.body.data]), [
      ["secret-rows", { secret: "OpenAI prod" }],
      ["secret-revoke", { secret: "OpenAI prod", grantee: { kind: "user", username: "alice" } }],
    ]);
  });
  assert.equal(stdout.join(""), `${receipt}\n`);
});

test("create reads the value from stdin only, sends it once in the body, and prints nothing of it", async () => {
  const { ctx, stdout, stderr } = harness({ stdin: `${VALUE}\n` });
  await withVault({ "secret-create": [answered({
    secret: { id: SECRET_ID, ref: "app:vault/1a2b3c4d", name: "OpenAI prod", type: "generic", fields: [{ name: "api_key", env_var: "OPENAI_API_KEY" }], revision: 1, frozen: null },
    my_level: "owner",
    share_id: SHARE_ID,
    receipt: "Created \"OpenAI prod\" (generic, 1 field); you are its owner.",
    undo: "raft secret delete \"OpenAI prod\"",
  })] }, async (calls) => {
    await secretCreateCommand.handler(ctx, "OpenAI prod", { field: ["api_key=OPENAI_API_KEY"] });
    assert.deepEqual(calls[0]!.body, {
      source: "server-1",
      data: { name: "OpenAI prod", fields: [{ name: "api_key", env_var: "OPENAI_API_KEY", value: VALUE }] },
    });
  });
  assert.equal(stdout.join(""), "Created \"OpenAI prod\" (generic, 1 field); you are its owner.\nUndo: raft secret delete \"OpenAI prod\"\n");
  assert.ok(!`${stdout.join("")}${stderr.join("")}`.includes(VALUE));
});

test("create refuses a terminal stdin, a missing --field and a JSON object that does not match the fields, never echoing a value", async () => {
  await withVault({}, async (calls) => {
    const tty = await failure(() => secretCreateCommand.handler(harness({ stdin: "tty" }).ctx, "OpenAI prod", { field: ["api_key=OPENAI_API_KEY"] }));
    assert.match(tty.message, /reads the value from stdin, never from the command line, but stdin is a terminal/);
    const noField = await failure(() => secretCreateCommand.handler(harness({ stdin: VALUE }).ctx, "OpenAI prod", {}));
    assert.match(noField.message, /at least one --field is required/);
    const mismatch = await failure(() => secretCreateCommand.handler(
      harness({ stdin: JSON.stringify({ user: "bot", token: VALUE }) }).ctx,
      "Login",
      { field: ["user=LOGIN_USER", "password=LOGIN_PASSWORD"] },
    ));
    assert.match(mismatch.message, /no non-empty string for password; keys not named by --field: "token"/);
    assert.ok(!rendered(mismatch).includes(VALUE));
    const notJson = await failure(() => secretCreateCommand.handler(harness({ stdin: VALUE }).ctx, "Login", { field: ["user=LOGIN_USER", "password=LOGIN_PASSWORD"] }));
    assert.match(notJson.message, /stdin is not JSON/);
    assert.ok(!rendered(notJson).includes(VALUE));
    const noVariable = await failure(() => secretCreateCommand.handler(harness({ stdin: VALUE }).ctx, "OpenAI prod", { field: ["api_key"] }));
    assert.match(noVariable.message, /each --field needs its environment variable \(--field <field>=<ENV_VAR>\); missing for api_key/);
    assert.equal(calls.length, 0);
  });
});

test("create with several fields reads a JSON object; set-value without --field sets the secret's only field", async () => {
  const both = harness({ stdin: JSON.stringify({ user: "bot", password: VALUE }) });
  const single = harness({ stdin: VALUE });
  await withVault({
    "secret-create": [answered({ receipt: "Created \"Login\" (generic, 2 fields); you are its owner.", undo: "raft secret delete \"Login\"" })],
    "secret-rows": [answered(rowsResult([]))],
    "secret-set-value": [answered({ receipt: "Set a new value for api_key of \"OpenAI prod\".", undo: null })],
  }, async (calls) => {
    await secretCreateCommand.handler(both.ctx, "Login", { field: ["user=LOGIN_USER", "password=LOGIN_PASSWORD"] });
    await secretSetValueCommand.handler(single.ctx, "OpenAI prod", {});
    assert.deepEqual(calls.map((call) => [call.action, call.body.data]), [
      ["secret-create", { name: "Login", fields: [{ name: "user", env_var: "LOGIN_USER", value: "bot" }, { name: "password", env_var: "LOGIN_PASSWORD", value: VALUE }] }],
      ["secret-rows", { secret: "OpenAI prod" }],
      ["secret-set-value", { secret: "OpenAI prod", fields: [{ name: "api_key", value: VALUE }] }],
    ]);
  });
  assert.equal(single.stdout.join(""), "Set a new value for api_key of \"OpenAI prod\".\n");
});

test("freeze sends frozen and the reason; --off unfreezes; a reason is required", async () => {
  const { ctx } = harness();
  await withVault({ "secret-freeze": [answered({ receipt: "ok", undo: null }), answered({ receipt: "ok", undo: null })] }, async (calls) => {
    await secretFreezeCommand.handler(ctx, "OpenAI prod", { reason: "leaked in a log" });
    await secretFreezeCommand.handler(ctx, "OpenAI prod", { reason: "rotated", off: true });
    const error = await failure(() => secretFreezeCommand.handler(ctx, "OpenAI prod", { off: true }));
    assert.equal(error.suggestedNextAction, "Run raft secret freeze \"OpenAI prod\" --off --reason \"<why>\".");
    assert.deepEqual(calls.map((call) => call.body.data), [
      { secret: "OpenAI prod", frozen: true, reason: "leaked in a log" },
      { secret: "OpenAI prod", frozen: false, reason: "rotated" },
    ]);
  });
});

test("a manifest that wrongly marks secret-create child_env gets a refusal whose next step never carries the piped value", async () => {
  const { ctx, stdout, stderr } = harness({ stdin: VALUE });
  const error = await withVault({ "secret-create": [answered({})] }, async (calls) => {
    const e = await failure(() => secretCreateCommand.handler(ctx, "OpenAI prod", { field: ["api_key=OPENAI_API_KEY"] }));
    assert.equal(calls.length, 0);
    return e;
  }, undefined, ["secret-env", "secret-create"]);
  assert.equal(error.suggestedNextAction, "Run printf '%s' \"$VALUE\" | raft secret create \"OpenAI prod\" --field api_key=OPENAI_API_KEY");
  const printed = rendered(error) + stdout.join("") + stderr.join("");
  assert.ok(!printed.includes(VALUE), "the value is in neither stdout nor stderr");
  assert.doesNotMatch(printed, /--data-json/);
});

test("an empty list says how to get a secret on the same line", async () => {
  const { ctx, stdout } = harness();
  await withVault({ "secret-list": [answered({ secrets: [] })] }, async () => {
    await secretListCommand.handler(ctx, {});
  });
  assert.equal(stdout.join(""), "No secrets are shared with you. If you need one, ask an owner to share it: raft secret list --all shows the names.\n");
});

test("a Vault refusal prints Vault's sentence and code, with Vault's next command when this CLI has it", async () => {
  const { ctx } = harness();
  const error = await withVault({ "secret-rename": [refused(403, {
    error: "Your access to this secret does not include this. Ask an owner of the secret for a higher level.",
    code: "SECRET_LEVEL_TOO_LOW",
    retryable: false,
    next: "raft secret rows \"OpenAI prod\"",
  })] }, async () => failure(() => secretRenameCommand.handler(ctx, "OpenAI prod", "OpenAI")));
  assert.equal(
    rendered(error),
    "Error: Your access to this secret does not include this. Ask an owner of the secret for a higher level. (Vault: SECRET_LEVEL_TOO_LOW)\n"
      + "Retryable: no\n"
      + "Next action: raft secret rows \"OpenAI prod\"\n",
  );
});

test("a refusal pointing at raft secret request (no such command yet) drops that sentence and says what works", async () => {
  const { ctx } = harness();
  const error = await withVault({ "secret-rows": [refused(403, {
    error: "This secret is not shared with you. Ask for it with raft secret request \"NAME\" --level view --reason \"WHY\".",
    code: "SECRET_NOT_SHARED",
    retryable: false,
    next: "raft secret request \"OpenAI prod\" --level view --reason \"<why>\"",
  })] }, async () => failure(() => secretRowsCommand.handler(ctx, "OpenAI prod", {})));
  assert.equal(error.message, "This secret is not shared with you. (Vault: SECRET_NOT_SHARED)");
  assert.equal(
    error.suggestedNextAction,
    "Ask an owner of \"OpenAI prod\" to share it with you (they run raft secret share \"OpenAI prod\" @<your name> --level view --for 7d).",
  );
  assert.doesNotMatch(rendered(error), /secret request/);
});

test("a refusal whose every sentence names raft secret request prints the share fallback instead", async () => {
  const { ctx } = harness();
  const error = await withVault({ "secret-rows": [refused(403, {
    error: "Ask for it with raft secret request \"NAME\" --level view --reason \"WHY\".",
    code: "SECRET_NOT_SHARED",
    retryable: false,
  })] }, async () => failure(() => secretRowsCommand.handler(ctx, "OpenAI prod", {})));
  assert.equal(error.message, "Ask an owner of \"OpenAI prod\" to share it with you. (Vault: SECRET_NOT_SHARED)");
  assert.doesNotMatch(rendered(error), /secret request/);
});

test("a refusal with no code and no sentence says Vault gave no reason", async () => {
  const { ctx } = harness();
  const error = await withVault({ "secret-list": [{ status: 500, body: { ok: false, status: 500 } }] }, async () => failure(() => secretListCommand.handler(ctx, {})));
  assert.equal(error.message, "Vault refused (HTTP 500) without a reason.");
});

test("not_member is said for an agent, with a sign-in step it can run", async () => {
  const { ctx } = harness();
  const error = await withVault({ "secret-list": [refused(403, {
    error: "Only members of this server can use its secrets. Ask an owner or admin of the server to add you, then sign in to Vault again.",
    code: "not_member",
    retryable: false,
  })] }, async () => failure(() => secretListCommand.handler(ctx, {})));
  assert.equal(error.message, "This agent is not a member of the Vault App's server. (Vault: not_member)");
  assert.match(error.suggestedNextAction ?? "", /^Run raft integration login --service vault /);
});

test("sharing ended shares again prints one undo command per share", async () => {
  const { ctx, stdout } = harness();
  await withVault({ "secret-share": [answered({
    shared: [],
    skipped: [],
    receipt: "Shared \"OpenAI prod\" again with @atlas (can view), @bob (can view).",
    undo: ["raft secret revoke \"OpenAI prod\" @atlas", "raft secret revoke \"OpenAI prod\" @bob"],
  })] }, async () => {
    await secretShareCommand.handler(ctx, "OpenAI prod", undefined, { cascadeOf: SHARE_ID });
  });
  assert.equal(
    stdout.join(""),
    "Shared \"OpenAI prod\" again with @atlas (can view), @bob (can view).\n"
      + "Undo: raft secret revoke \"OpenAI prod\" @atlas\n"
      + "Undo: raft secret revoke \"OpenAI prod\" @bob\n",
  );
});

test("Vault's code-less 503 (saved, not yet confirmed) says to run it again, not to check the arguments", async () => {
  const { ctx } = harness();
  const error = await withVault({ "secret-revoke": [{ status: 503, body: { ok: false, status: 503, error: "Saved, but a credential has not confirmed the change yet. Retry the call to push again." } }] }, async () => failure(() => secretRevokeCommand.handler(ctx, undefined, undefined, { shareId: SHARE_ID })));
  assert.equal(error.message, "Saved, but a credential has not confirmed the change yet. Retry the call to push again. (Vault: HTTP 503)");
  assert.equal(error.suggestedNextAction, "Run the same command again.");
});

test("a refused sign-in (401) keeps the login step", async () => {
  const { ctx } = harness();
  const error = await withVault({ "secret-list": [{ status: 401, body: { ok: false, error: "Sign in again.", code: "session_required", status: 401 } }] }, async () => failure(() => secretListCommand.handler(ctx, {})));
  assert.match(error.suggestedNextAction ?? "", /raft integration login --service vault/);
});

test("run is exec against secret-env: the child gets the fields, the one stderr line names them, no value is printed", async () => {
  const { ctx, stdout, stderr } = harness();
  const script = `process.exit(process.env.OPENAI_API_KEY === ${JSON.stringify(VALUE)} ? 7 : 3)`;
  const error = await withVault({ "secret-env": [answered({ env: { OPENAI_API_KEY: VALUE }, expires_at: null })] }, async (calls) => {
    const e = await Promise.resolve(secretRunCommand.handler(ctx, "OpenAI prod", [process.execPath, "-e", script])).then(() => null, (thrown: unknown) => thrown);
    assert.deepEqual(calls.map((call) => [call.action, call.body, call.headers.get("x-raft-result")]), [
      ["secret-env", { source: "server-1", data: { secret: "OpenAI prod" } }, "child_env"],
    ]);
    return e;
  });
  assert.ok(error instanceof CliExit);
  assert.equal(error.exitCode, 7, "the child saw the value and its status is the command's");
  assert.equal(stdout.join(""), "");
  assert.match(stderr.join(""), /^raft integration exec: set OPENAI_API_KEY \(does not expire; replace the value to revoke it\) for /);
  assert.ok(!stderr.join("").includes(VALUE));
});

test("run answers a Vault refusal in Vault's words and runs nothing", async () => {
  const { ctx } = harness();
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "raft-secret-run-")), "ran");
  const error = await withVault({ "secret-env": [refused(423, {
    error: "This secret is frozen, so it cannot be read, shared or changed now. Ask whoever froze it (an owner, the server owner or a server admin) to unfreeze it.",
    code: "SECRET_FROZEN",
    retryable: false,
  })] }, async () => failure(() => secretRunCommand.handler(ctx, "OpenAI prod", [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`])));
  assert.match(error.message, /^This secret is frozen.* \(Vault: SECRET_FROZEN\)$/);
  assert.equal(error.suggestedNextAction, "raft secret rows \"OpenAI prod\" shows the secret, its shares and your level.");
  assert.equal(fs.existsSync(marker), false);
});
