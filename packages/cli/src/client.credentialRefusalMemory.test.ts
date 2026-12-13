// #proj-o11y:#47: a profile key the Server refused for good is remembered
// across `raft` processes (state/credentialRefusalMemory.ts), so a caller that
// loops on `raft` stops sending it. Each `new ApiClient` stands for a new process.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";

import type { AgentContext } from "./auth/env";
import { ApiClient, globalFetchJsonTransport, setJsonTransportForTests } from "./client";
import { CliError } from "./core/errors";
import { CREDENTIAL_REFUSAL_RECHECK_MS, credentialKeyHash, rememberCredentialRefusal, rememberedCredentialRefusal } from "./state/credentialRefusalMemory";

const KEY = "sk_agent_test_secret_value_0123456789";

const ctx: AgentContext = {
  agentId: "agent-1",
  serverUrl: "http://localhost:9999",
  serverId: "server-1",
  token: KEY,
  clientMode: "self-hosted-runner",
  secretSource: "profile-credential-file",
  activeCapabilities: null,
  profileSlug: "my-bot",
};

let stateDir: string;
let previousJsonTransport: ReturnType<typeof setJsonTransportForTests>;
let originalFetch: typeof fetch;
let calls = 0;
let answer: () => Response;

beforeEach(() => {
  stateDir = mkdtempSync(path.join(tmpdir(), "raft-cred-refusal-"));
  process.env.SLOCK_CLI_STATE_DIR = stateDir;
  previousJsonTransport = setJsonTransportForTests(globalFetchJsonTransport);
  originalFetch = globalThis.fetch;
  calls = 0;
  answer = () => json(200, { ok: true });
  globalThis.fetch = (async () => {
    calls += 1;
    return answer();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setJsonTransportForTests(previousJsonTransport);
  delete process.env.SLOCK_CLI_STATE_DIR;
  vi.useRealTimers();
  rmSync(stateDir, { recursive: true, force: true });
});

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function refusal(code: string): Response {
  if (code === "agent_credential_refusals_limited") {
    return json(429, { error: "refused too often", code, retryAfterSeconds: 1800 }, { "retry-after": "1800" });
  }
  return json(401, { error: "Invalid agent credential", code, errorCode: code });
}

async function run(clientCtx: AgentContext = ctx): Promise<CliError | null> {
  try {
    await new ApiClient(clientCtx).request("GET", "/internal/agent-api/server");
    return null;
  } catch (err) {
    if (err instanceof CliError) return err;
    throw err;
  }
}

function recordFile(): string {
  return path.join(stateDir, "slock-cli-ledger", "agent-1", "credential-refusal.json");
}

function allFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? allFiles(full) : [full];
  });
}

test("each refusal code is remembered by a hash of the key (mode 0600, never the key), and the next process sends nothing", async () => {
  for (const code of ["agent_credential_revoked", "agent_credential_unknown", "agent_credential_refusals_limited"]) {
    rmSync(recordFile(), { force: true });
    calls = 0;
    answer = () => refusal(code);
    const before = Date.now();
    const first = await run();
    assert.equal(first?.code, code);
    assert.equal(calls, 1);

    const record = JSON.parse(readFileSync(recordFile(), "utf8")) as Record<string, unknown>;
    assert.equal(record.keyHash, credentialKeyHash(KEY));
    assert.equal(record.code, code);
    const wait = code === "agent_credential_refusals_limited" ? 1800_000 : CREDENTIAL_REFUSAL_RECHECK_MS;
    assert.ok((record.untilMs as number) >= before + wait && (record.untilMs as number) <= Date.now() + wait, code);
    assert.equal(statSync(recordFile()).mode & 0o777, 0o600);
    for (const file of allFiles(stateDir)) assert.doesNotMatch(readFileSync(file, "utf8"), /sk_agent_test_secret/);

    const second = await run();
    assert.equal(calls, 1, `${code}: answered locally`);
    assert.ok(second);
    assert.equal(second.code, first?.code);
    assert.equal(second.exitCode, 77);
    assert.equal(second.retryable, false);
    assert.equal(second.suggestedNextAction, first?.suggestedNextAction);
  }
});

test("body and binary routes are answered locally too", async () => {
  answer = () => refusal("agent_credential_revoked");
  await run();
  assert.equal(calls, 1);
  await assert.rejects(new ApiClient(ctx).streamWakeHints(new URLSearchParams()), (err: unknown) => err instanceof CliError && err.exitCode === 77);
  await assert.rejects(new ApiClient(ctx).requestRawBody("PUT", "/internal/agent-api/uploads/x", new Uint8Array([1])), (err: unknown) => err instanceof CliError && err.exitCode === 77);
  assert.equal(calls, 1);
});

test("once the wait is over one request checks again; concurrent processes stay local; still refused is remembered again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
  answer = () => refusal("agent_credential_revoked");
  await run();
  assert.equal(calls, 1);

  vi.setSystemTime(Date.now() + CREDENTIAL_REFUSAL_RECHECK_MS - 1000);
  await run();
  assert.equal(calls, 1);

  vi.setSystemTime(Date.now() + 2000);
  const recheck = await run();
  assert.equal(calls, 2, "the check after the wait reaches the Server");
  assert.equal(recheck?.code, "agent_credential_revoked");
  await run();
  assert.equal(calls, 2, "and the answer is remembered again");
});

test("a check the Server accepts forgets the refusal", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
  answer = () => refusal("agent_credential_unknown");
  await run();
  vi.setSystemTime(Date.now() + CREDENTIAL_REFUSAL_RECHECK_MS + 1);
  answer = () => json(200, { ok: true });
  assert.equal(await run(), null);
  assert.equal(calls, 2);
  assert.throws(() => statSync(recordFile()));
  assert.equal(await run(), null);
  assert.equal(calls, 3);

  // A 404 is the Server answering an agent it authenticated: forgotten too. A 5xx proves nothing: kept.
  answer = () => refusal("agent_credential_unknown");
  await run();
  vi.setSystemTime(Date.now() + CREDENTIAL_REFUSAL_RECHECK_MS + 1);
  answer = () => json(503, { error: "unavailable" });
  await run();
  assert.equal(calls, 5);
  statSync(recordFile());
  vi.setSystemTime(Date.now() + CREDENTIAL_REFUSAL_RECHECK_MS + 1);
  answer = () => json(404, { error: "not found" });
  await run();
  assert.equal(calls, 6);
  assert.throws(() => statSync(recordFile()));
});

test("another key (a new login), a corrupt record, an expired key and a managed runner are sent as before", async () => {
  answer = () => refusal("agent_credential_revoked");
  await run();
  answer = () => json(200, { ok: true });
  assert.equal(await run({ ...ctx, token: "sk_agent_new_key" }), null);
  assert.equal(calls, 2);

  mkdirSync(path.dirname(recordFile()), { recursive: true });
  writeFileSync(recordFile(), "{not json", { mode: 0o600 });
  assert.equal(await run(), null);
  assert.equal(calls, 3);

  rmSync(recordFile(), { force: true });
  answer = () => json(401, { error: "expired", code: "agent_credential_expired" });
  await run();
  assert.throws(() => statSync(recordFile()));

  // Through the daemon proxy the daemon remembers it; the CLI writes nothing.
  answer = () => refusal("agent_credential_revoked");
  const managed = { ...ctx, clientMode: "managed-runner" as const, secretSource: "agent-proxy-token-file" as const };
  await run(managed);
  await run(managed);
  assert.equal(calls, 6);
  assert.throws(() => statSync(recordFile()));
});

test("a record further ahead than a day (written under a wrong clock) is checked again at once", () => {
  rememberCredentialRefusal("agent-1", KEY, { status: 401, code: "agent_credential_revoked" }, process.env, Date.now() + 3 * 24 * 60 * 60_000);
  assert.equal(rememberedCredentialRefusal("agent-1", KEY), null);
  // The recheck moved the next check to a normal 10 minutes ahead.
  const again = rememberedCredentialRefusal("agent-1", KEY);
  assert.ok(again && again.retryAfterSeconds <= CREDENTIAL_REFUSAL_RECHECK_MS / 1000);
});
