// `raft agent login claim --card <id>` (#raft-architecture:#62): the proposer
// of an agent:create_external card claims the new agent's login with its own
// identity and saves it as a profile. The key is never printed, traced or
// echoed in an error; a refusal saves nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { afterEach, beforeEach, test } from "vitest";

import { EXTERNAL_AGENT_LOGIN_CLAIM_REFUSALS } from "@botiverse/raft-shared";

import type { AgentContext } from "../../auth/env";
import type { ApiResponse } from "../../client";
import { buildRaftProgram, runRaftArgv } from "../../program";
import { __setCliTraceSinkForTest, __setCliTransportTraceSinkForTest } from "../../transportTrace";
import { PIN_AGENT, PIN_MANAGED_AGENT, runPinned, runPinnedSequence, type FakeRoute, type PinRun } from "../registryPin/harness";

const NEW_AGENT = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const KEY = "sk_agent_claimedSecretValue_0123456789abcdef";
const CLAIM = /^\/internal\/agent-api\/actions\/[^/]+\/external-agent-login\/claim$/;
const SELF_REVOKE = /^\/internal\/agent-api\/credentials\/self\/revoke$/;

const CLAIMED = {
  credentialId: "cred-claimed-1",
  apiKey: KEY,
  scopes: ["send", "read"],
  agentId: NEW_AGENT,
  agentName: "deploy-bot",
  serverId: "server-1",
};

const claimed = (data: Record<string, unknown> = CLAIMED): FakeRoute => ({ method: "POST", path: CLAIM, data });
const revoked: FakeRoute = { method: "POST", path: SELF_REVOKE, data: { revoked: true } };

function refused(status: number, code: string, error: string, suggestedNextAction?: string): FakeRoute {
  const body = { error, code, ...(suggestedNextAction ? { suggestedNextAction } : {}) };
  const response: ApiResponse<unknown> = {
    ok: false, status, data: null, error, errorCode: code, ...(suggestedNextAction ? { suggestedNextAction } : {}), errorBody: body,
  };
  return { method: "POST", path: CLAIM, response };
}

/** Where the harness's fresh Raft home keeps profiles (it sets RAFT_HOME per run). */
function profilesRoot(): string {
  return path.join(process.env.RAFT_HOME as string, "profiles");
}

let traced: string[] = [];
beforeEach(() => {
  traced = [];
  __setCliTraceSinkForTest((record) => { traced.push(JSON.stringify(record)); });
  __setCliTransportTraceSinkForTest((name, attrs) => { traced.push(JSON.stringify({ name, attrs })); });
});
afterEach(() => {
  __setCliTraceSinkForTest(null);
  __setCliTransportTraceSinkForTest(null);
});

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

function assertKeyNowhere(run: PinRun): void {
  assert.ok(!run.stdout.includes(KEY), `stdout holds the key: ${run.stdout}`);
  assert.ok(!run.stderr.includes(KEY), `stderr holds the key: ${run.stderr}`);
  assert.ok(!/sk_agent_/.test(run.stdout + run.stderr), "no sk_agent_ text in the output");
  for (const record of traced) assert.ok(!record.includes(KEY), `a trace record holds the key: ${record}`);
}

test("claim: saves the new agent's profile (0600) as login wait does, prints where and how to use it, never the key", async () => {
  await runPinnedSequence(async (run) => {
    const result = await run(["agent", "login", "claim", "--card", " 1a2b3c4d "], [claimed()]);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr, "");
    // As the proposer itself, no body.
    assert.deepEqual(result.requests, [{ method: "POST", path: "/internal/agent-api/actions/1a2b3c4d/external-agent-login/claim" }]);
    const credentialPath = path.join(profilesRoot(), NEW_AGENT, "credential.json");
    const saved = JSON.parse(fs.readFileSync(credentialPath, "utf-8")) as Record<string, unknown>;
    assert.equal(saved.apiKey, KEY);
    assert.equal(saved.agentId, NEW_AGENT);
    assert.equal(saved.agentName, "deploy-bot");
    assert.equal(saved.serverId, "server-1");
    assert.equal(saved.credentialId, "cred-claimed-1");
    assert.equal(saved.serverUrl, "https://raft.example");
    assert.deepEqual(saved.scopes, ["send", "read"]);
    if (process.platform !== "win32") assert.equal(fs.statSync(credentialPath).mode & 0o777, 0o600);
    assert.equal(
      result.stdout,
      "state: authorized\n"
        + `Claimed the login of 'deploy-bot' (agent ${NEW_AGENT}) on https://raft.example. Its key is saved to ${credentialPath} (profile '${NEW_AGENT}') and is not printed.\n`
        + `Next: start the program that runs 'deploy-bot' with RAFT_PROFILE=${NEW_AGENT} in its environment, or run \`raft --profile ${NEW_AGENT} …\` as 'deploy-bot'.\n`
        + "Next: to run it elsewhere, put the apiKey from that file into that environment's secret store yourself; never post the key in a message or card.\n"
        + "Next: tell the person who confirmed the card that 'deploy-bot' is set up and how it runs.\n",
    );
    assertKeyNowhere(result);
  });
});

test("claim --profile-slug: saved under that slug", async () => {
  await runPinnedSequence(async (run) => {
    const result = await run(["agent", "login", "claim", "--card", "1a2b3c4d", "--profile-slug", "deploy-bot"], [claimed()]);
    assert.equal(result.exitCode, 0, result.stderr);
    const saved = JSON.parse(fs.readFileSync(path.join(profilesRoot(), "deploy-bot", "credential.json"), "utf-8")) as Record<string, unknown>;
    assert.equal(saved.agentId, NEW_AGENT);
    assert.match(result.stdout, /\(profile 'deploy-bot'\)/);
    assertKeyNowhere(result);
  });
});

test("claim from a hosted agent: the call goes through its proxy; the profile names the Server (SLOCK_SERVER_URL) and its directory", async () => {
  const result = await runPinned(["agent", "login", "claim", "--card", "1a2b3c4d"], [claimed()], undefined, {
    agent: PIN_MANAGED_AGENT,
    env: { SLOCK_SERVER_URL: "https://app.raft.example" },
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /on https:\/\/app\.raft\.example\./);
  assert.match(result.stdout, new RegExp(`with RAFT_PROFILE=${NEW_AGENT} RAFT_PROFILE_DIR=\\S+${NEW_AGENT} in its environment \\(outside your own Raft runtime, which refuses another profile\\)\\.`));
  assertKeyNowhere(result);
});

test("claim from a hosted agent without SLOCK_SERVER_URL: nothing is claimed", async () => {
  const result = await runPinned(["agent", "login", "claim", "--card", "1a2b3c4d"], [claimed()], undefined, { agent: PIN_MANAGED_AGENT });
  assert.equal(result.exitCode, 1);
  assert.equal(result.requests.length, 0);
  assert.match(result.stderr, /Nothing was claimed\./);
});

// Every refusal the contract lists: the Server's sentence and step as sent, "No profile was saved.", and no file.
const REFUSALS: Record<(typeof EXTERNAL_AGENT_LOGIN_CLAIM_REFUSALS)[number], { status: number; error: string; next?: string }> = {
  handoff_not_found: { status: 404, error: "No login of yours is waiting on that card." },
  ambiguous_card_id: { status: 409, error: "More than one of your cards has an id starting with 1a2b3c4d.", next: "Pass more characters of the card's id, or all of it." },
  feature_disabled: { status: 409, error: "External agent cards are off on this server right now, so the login can't be claimed.", next: "Ask a server owner; the login can be claimed once they are on again, within its 24 hours." },
  handoff_claimed: { status: 409, error: "This login was already claimed; it is handed over only once." },
  handoff_cancelled: { status: 409, error: "A person cancelled this login before it was claimed.", next: "Ask them to sign the agent in from its page, or to confirm a new card." },
  handoff_expired: { status: 409, error: "This login was not claimed within 24 hours of the confirm, so it can't be claimed now.", next: "Ask a person to sign the agent in from its page." },
  proposer_not_on_server: { status: 409, error: "You are no longer an active agent on this server, so the login can't be handed to you." },
  agent_deleted: { status: 409, error: "The agent this card created was deleted, so it has no login to claim." },
  confirmer_lost_access: { status: 409, error: "The person who confirmed this card can no longer create agents on this server, so the login can't be issued." },
  confirmer_signed_out: { status: 409, error: "The person who confirmed this card has signed out of where they confirmed it, so the login can't be issued.", next: "Ask them to sign the agent in from its page." },
  mint_rate_limited: { status: 429, error: "Too many agent keys were issued in the confirming person's name in the last 10 minutes, so the login can't be issued right now.", next: "Wait 7 minutes, then claim again; the login stays waiting until its 24 hours are up." },
  agent_key_limit_reached: { status: 409, error: "The new agent already holds the most keys a person may issue it, so another can't be issued.", next: "Tell the person who confirmed: revoke an unused key on the agent's page, then claim again within the 24 hours." },
};

for (const code of EXTERNAL_AGENT_LOGIN_CLAIM_REFUSALS) {
  test(`claim refused (${code}): the Server's sentence and next step, nothing saved`, async () => {
    await runPinnedSequence(async (run) => {
      const refusal = REFUSALS[code];
      const result = await run(["agent", "login", "claim", "--card", "1a2b3c4d"], [refused(refusal.status, code, refusal.error, refusal.next)]);
      assert.equal(result.exitCode, 1);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(`${refusal.error} No profile was saved.`), result.stderr);
      // The Server's own step, or: a person signs the agent in themselves.
      assert.ok(
        result.stderr.includes(refusal.next ?? "Tell the person who confirmed the card: they can sign the agent in from its page in Raft (External setup)."),
        result.stderr,
      );
      assert.equal(fs.existsSync(profilesRoot()), false, "no profile directory was made");
      assertKeyNowhere(result);
    });
  });
}

test("claim: a 5xx says the login may be used up and how to tell", async () => {
  const response: ApiResponse<unknown> = { ok: false, status: 503, data: null, error: "Service Unavailable", errorCode: null };
  await runPinnedSequence(async (run) => {
    const result = await run(["agent", "login", "claim", "--card", "1a2b3c4d"], [{ method: "POST", path: CLAIM, response }]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /No profile was saved\./);
    assert.match(result.stderr, /If it then says the login was already claimed, the key was lost on the way/);
    assert.equal(fs.existsSync(profilesRoot()), false);
  });
});

test("claim --profile-slug naming an existing profile: refused before the claim, so the login is not used up", async () => {
  await runPinnedSequence(async (run) => {
    const dir = path.join(profilesRoot(), "taken");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "credential.json"), JSON.stringify({ agentId: "other", serverUrl: "https://raft.example", apiKey: "sk_agent_other" }));
    const result = await run(["agent", "login", "claim", "--card", "1a2b3c4d", "--profile-slug", "taken"], [claimed()]);
    assert.equal(result.exitCode, 1);
    assert.equal(result.requests.length, 0);
    assert.match(result.stderr, /A profile already exists at .*Nothing was claimed\./);
    assert.match(result.stderr, /--profile-slug <slug>/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "credential.json"), "utf-8")).agentId, "other");
  });
});

test("claim: a profile that appears at the default slug after the claim is not overwritten; the key revokes itself and is never shown", async () => {
  await runPinnedSequence(async (run) => {
    const dir = path.join(profilesRoot(), NEW_AGENT);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "credential.json"), JSON.stringify({ agentId: "other" }));
    const result = await run(["agent", "login", "claim", "--card", "1a2b3c4d"], [claimed(), revoked]);
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.requests.map((r) => r.path), [
      "/internal/agent-api/actions/1a2b3c4d/external-agent-login/claim",
      "/internal/agent-api/credentials/self/revoke",
    ]);
    assert.match(result.stderr, /The new key for 'deploy-bot' was revoked\./);
    assert.match(result.stderr, /sign the agent in from its page/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "credential.json"), "utf-8")).agentId, "other");
    assertKeyNowhere(result);
  });
});

test("claim: an answer that is not a valid login is not saved, and its key revokes itself", async () => {
  await runPinnedSequence(async (run) => {
    const result = await run(["agent", "login", "claim", "--card", "1a2b3c4d"], [claimed({ ...CLAIMED, agentId: "../escape" }), revoked]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /was not a valid agent login, so it was not saved\. The new key for 'deploy-bot' was revoked\./);
    assert.equal(fs.existsSync(profilesRoot()), false);
    assertKeyNowhere(result);
  });
});

test("claim --card: required, and at least 8 characters, before anything is sent", async () => {
  const missing = await runPinned(["agent", "login", "claim"], [claimed()]);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.requests.length, 0);
  assert.match(missing.stderr, /--card <messageId> is required/);
  const short = await runPinned(["agent", "login", "claim", "--card", "1a2b"], [claimed()]);
  assert.equal(short.exitCode, 1);
  assert.equal(short.requests.length, 0);
  assert.match(short.stderr, /--card 1a2b is not a message id/);
  const badSlug = await runPinned(["agent", "login", "claim", "--card", "1a2b3c4d", "--profile-slug", "../x"], [claimed()]);
  assert.equal(badSlug.exitCode, 1);
  assert.equal(badSlug.requests.length, 0);
});

test("claim --help: how it runs, that the key is saved and never printed", async () => {
  const help = await runPinned(["agent", "login", "claim", "--help"], []);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /--card <messageId>/);
  assert.match(help.stdout, /within 24 hours of the person confirming the/);
  assert.match(help.stdout, /never printed/);
});

/**
 * The real ApiClient against a local Server: what reaches the CLI's own
 * sinks (stdout, stderr, its trace files where a daemon collects them, its
 * state and ledger files) on a claim that succeeds and on one whose answer is
 * cut off. Only the profile's credential.json holds the key.
 */
test("claim over the real HTTP client: the key lands only in the profile; no output, trace file or state file holds it", async () => {
  const requests: Array<{ method: string; url: string; authorization: string | undefined; body: string }> = [];
  let cutOff = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization, body });
      if (cutOff) {
        res.socket?.destroy();
        return;
      }
      res.writeHead(201, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(CLAIMED));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "raft-claim-http-"));
  const STATE_ENV = ["SLOCK_HOME", "RAFT_HOME", "SLOCK_CLI_CONSUMED_SEQ_STATE_DIR", "SLOCK_CLI_DRAFT_STATE_DIR", "SLOCK_CLI_STATE_DIR", "SLOCK_CLI_TRANSPORT_TRACE_DIR"] as const;
  const saved = STATE_ENV.map((key) => [key, process.env[key]] as const);
  for (const key of STATE_ENV) process.env[key] = path.join(root, key.toLowerCase());
  const agent: AgentContext = { ...PIN_AGENT, token: "sk_agent_proposer_own", serverUrl: `http://127.0.0.1:${address.port}` };
  const runOnce = async (): Promise<PinRun> => {
    const run: PinRun = { requests: [], stdout: "", stderr: "", exitCode: 0 };
    const io = {
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      stdout: { write: (chunk: string) => { run.stdout += chunk; return true; } },
      stderr: { write: (chunk: string) => { run.stderr += chunk; return true; } },
    };
    const program = buildRaftProgram({ io: io as never, env: {}, loadAgentContext: () => agent, helpWidth: 80 });
    run.exitCode = await runRaftArgv(program, ["node", "raft", "agent", "login", "claim", "--card", "1a2b3c4d"], io as never);
    return run;
  };
  try {
    const ok = await runOnce();
    assert.equal(ok.exitCode, 0, ok.stderr);
    assertKeyNowhere(ok);
    // As the proposer, with its own key, no body.
    assert.deepEqual(requests[0], {
      method: "POST",
      url: "/internal/agent-api/actions/1a2b3c4d/external-agent-login/claim",
      authorization: "Bearer sk_agent_proposer_own",
      body: requests[0]!.body,
    });
    assert.ok(requests[0]!.body === "" || requests[0]!.body === "{}", requests[0]!.body);

    // The answer cut off: the CLI's transport error trace is written, and says nothing of a key.
    cutOff = true;
    fs.rmSync(path.join(process.env.RAFT_HOME as string, "profiles"), { recursive: true, force: true });
    const lost = await runOnce();
    assert.equal(lost.exitCode, 1);
    assert.match(lost.stderr, /No profile was saved\./);
    assertKeyNowhere(lost);
    const traceFiles = filesUnder(process.env.SLOCK_CLI_TRANSPORT_TRACE_DIR as string);
    assert.ok(traceFiles.length > 0, "the cut-off claim left a CLI trace file");

    const credentialPath = path.join(process.env.RAFT_HOME as string, "profiles", NEW_AGENT, "credential.json");
    for (const file of filesUnder(root)) {
      if (file === credentialPath) continue;
      assert.ok(!fs.readFileSync(file).includes(KEY), `${file} holds the key`);
    }
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
