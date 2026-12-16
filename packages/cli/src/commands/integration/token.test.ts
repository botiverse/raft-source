import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildRaftProgram } from "../../program";
import type { ApiClient, ApiResponse } from "../../client";
import type { CliIo } from "../../core/io";
import { deliverAgentTokenToProcess } from "./token";

function memoryIo() {
  const stdout: string[] = []; const stderr: string[] = [];
  const io: CliIo = {
    stdout: { write: (value: string | Uint8Array) => { stdout.push(String(value)); return true; } },
    stderr: { write: (value: string | Uint8Array) => { stderr.push(String(value)); return true; } },
  };
  return { io, stdout, stderr };
}
const token = "synthetic-jwt-secret-abcdefghijklmnopqrstuvwxyz-0123456789";
const issued = { access_token: token, audience: "test-rp", expires_in: 300, expires_at: "2026-10-05T01:05:00Z" };

test("JWT process delivery uses FD 3, strips credential environment and redacts split child output", async () => {
  const output = memoryIo();
  const program = `
    const fs = require('node:fs');
    if (process.env.RAFT_INTEGRATION_TOKEN_FD !== '3') process.exit(2);
    for (const key of ['HOME', 'SLOCK_AGENT_PROXY_TOKEN_FILE', 'AWS_SECRET_ACCESS_KEY', 'RAFT_AGENT_TOKEN']) {
      if (process.env[key] !== undefined) process.exit(3);
    }
    const token = fs.readFileSync(3, 'utf8').trim();
    if (!token || process.argv.some(arg => arg.includes(token))) process.exit(4);
    process.stdout.write('received:');
    process.stdout.write(token.slice(0, 20));
    setTimeout(() => { process.stdout.write(token.slice(20) + ':done'); process.stderr.write(token); }, 10);
  `;
  const result = await deliverAgentTokenToProcess({
    program: process.execPath, args: ["-e", program], timeoutMs: 5000,
    env: { PATH: process.env.PATH, HOME: "/private-home", SLOCK_AGENT_PROXY_TOKEN_FILE: "/private-credential", AWS_SECRET_ACCESS_KEY: "cloud-secret", RAFT_AGENT_TOKEN: "agent-secret" },
    io: output.io, issue: async () => issued,
  });
  assert.deepEqual(result, { audience: "test-rp", expiresAt: issued.expires_at });
  assert.equal(output.stdout.join(""), "  │ received:<redacted>:done\n");
  assert.equal(output.stderr.join(""), "  │ <redacted>\n");
});

test("a JWT split across two pieces after a line break is still redacted, and the finished line before it is written at once", async () => {
  // A token holds no line break, so the start of one cannot reach back across a break: the line before it is not held.
  const output = memoryIo();
  const program = `
    const token = require('node:fs').readFileSync(3, 'utf8').trim();
    process.stdout.write('finished line\\n' + token.slice(0, 20));
    setTimeout(() => { process.stdout.write(token.slice(20) + ':done\\n' + token.slice(0, 5)); }, 60);
  `;
  await deliverAgentTokenToProcess({ program: process.execPath, args: ["-e", program], timeoutMs: 5000, env: { PATH: process.env.PATH }, io: output.io, issue: async () => issued });
  assert.equal(output.stdout.join(""), `  │ finished line\n  │ <redacted>:done\n  │ ${token.slice(0, 5)}\n`);
  assert.equal(output.stdout[0], "  │ finished line\n", "the finished line is written before the rest arrives");
  assert.equal(output.stdout.join("").includes(token), false);
});

test("JWT process launch failure does not issue a token", async () => {
  let calls = 0;
  await assert.rejects(deliverAgentTokenToProcess({
    program: "/no-such-raft-jwt-receiver", args: [], timeoutMs: 1000, env: {}, io: memoryIo().io,
    issue: async () => { calls++; return issued; },
  }), { code: undefined, message: "Could not start the JWT receiving program" });
  assert.equal(calls, 0);
});

test("JWT issuance failure terminates the waiting receiver and does not print its credential", async () => {
  const output = memoryIo();
  await assert.rejects(deliverAgentTokenToProcess({
    program: process.execPath, args: ["-e", "require('node:fs').readFileSync(3);setInterval(()=>{},1000)"],
    timeoutMs: 1000, env: {}, io: output.io, issue: async () => { throw new Error("issuance-denied"); },
  }), /issuance-denied/);
  assert.equal(output.stdout.join(""), "");
});

test("JWT receiver nonzero exit and timeout are failures rather than successful delivery receipts", async () => {
  await assert.rejects(deliverAgentTokenToProcess({
    program: process.execPath, args: ["-e", "require('node:fs').readFileSync(3);process.exit(7)"],
    timeoutMs: 2000, env: {}, io: memoryIo().io, issue: async () => issued,
  }), { code: undefined, message: "The JWT receiving program did not complete successfully" });
  await assert.rejects(deliverAgentTokenToProcess({
    program: process.execPath, args: ["-e", "require('node:fs').readFileSync(3);setInterval(()=>{},1000)"],
    timeoutMs: 100, env: {}, io: memoryIo().io, issue: async () => issued,
  }), { code: undefined, message: "The JWT receiving program was cancelled or timed out" });
});


test("integration token parser uses the canonical route and passes receiver arguments without a shell", async () => {
  const output = memoryIo();
  let requests = 0;
  const program = buildRaftProgram({
    io: output.io, env: {},
    loadAgentContext: () => ({ agentId: "agent-fixture", serverId: "server-fixture", serverUrl: "https://raft.test", token: "agent-fixture-secret", clientMode: "self-hosted-runner", secretSource: "profile-credential-file", activeCapabilities: null }),
    createApiClient: () => ({
      request: async <T>(method: string, requestPath: string, body: unknown): Promise<ApiResponse<T>> => {
        requests++;
        assert.equal(method, "POST");
        assert.equal(requestPath, "/internal/agent-api/integrations/token");
        assert.deepEqual(body, { service: "test-rp" });
        return { ok: true, status: 200, error: null, data: { ...issued, token_type: "Bearer" } } as ApiResponse<T>;
      },
    }) as unknown as ApiClient,
  });
  const receiver = "require('node:fs').readFileSync(3);process.stdout.write(process.argv.slice(1).join('|'))";
  await program.parseAsync(["integration", "token", "--service", "test-rp", "--exec", process.execPath, "--", "-e", receiver, "--", "value with spaces", "--literal"], { from: "user" });
  assert.equal(requests, 1);
  assert.equal(output.stdout.join(""), "  │ value with spaces|--literal\n");
  assert.match(output.stderr.join(""), /Agent JWT delivered for test-rp/);
  assert.equal(output.stderr.join("").includes(token), false);
});

test("JWT timeout aborts an in-flight issuance request and terminates the receiver", async () => {
  let aborted = false;
  await assert.rejects(deliverAgentTokenToProcess({
    program: process.execPath, args: ["-e", "require('node:fs').readFileSync(3);setInterval(()=>{},1000)"],
    timeoutMs: 100, env: {}, io: memoryIo().io,
    issue: async (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => {
      aborted = true; reject(new Error("request-aborted"));
    }, { once: true })),
  }), { code: undefined, message: /cancelled or timed out/ });
  assert.equal(aborted, true);
});

describe("--stdout-file", () => {
  let dir = "";
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "raft-token-stdout-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  /** Runs `raft integration token --service test-rp --stdout-file <file> --exec node -- -e <receiver>` and reports what it printed. */
  async function runToken(file: string, receiver: string, extra: { onIssue?: () => void } = {}) {
    const output = memoryIo();
    let issues = 0;
    const program = buildRaftProgram({
      io: output.io, env: {},
      loadAgentContext: () => ({ agentId: "agent-fixture", serverId: "server-fixture", serverUrl: "https://raft.test", token: "agent-fixture-secret", clientMode: "self-hosted-runner", secretSource: "profile-credential-file", activeCapabilities: null }),
      createApiClient: () => ({
        request: async <T>(): Promise<ApiResponse<T>> => {
          issues++;
          extra.onIssue?.();
          return { ok: true, status: 200, error: null, data: { ...issued, token_type: "Bearer" } } as ApiResponse<T>;
        },
      }) as unknown as ApiClient,
    });
    let exitCode = 0;
    try {
      await program.parseAsync(["integration", "token", "--service", "test-rp", "--stdout-file", file, "--exec", process.execPath, "--", "-e", receiver], { from: "user" });
    } catch (error) {
      exitCode = (error as { exitCode?: number }).exitCode ?? -1;
    }
    return { stdout: output.stdout.join(""), stderr: output.stderr.join(""), issues, exitCode };
  }
  const leftovers = () => fs.readdirSync(dir).filter((name) => name.startsWith(".raft-stdout-"));

  test("a JSON child's stdout round-trips byte for byte into a new 0600 file; raft's stdout says only where it went", async () => {
    const json = JSON.stringify({ ok: true, items: [{ id: 1, name: "naïve ✓ 🚀", text: "line one\nline two" }], nested: { empty: [], n: null } }, null, 2);
    const file = path.join(dir, "result.json");
    const receiver = `require('node:fs').readFileSync(3); const j = ${JSON.stringify(json)}; process.stdout.write(j.slice(0, 7)); setTimeout(() => process.stdout.write(j.slice(7)), 20); process.stderr.write('progress\\n');`;
    const ran = await runToken(file, receiver);
    assert.equal(ran.exitCode, 0, ran.stderr);
    const bytes = fs.readFileSync(file);
    assert.deepEqual(bytes, Buffer.from(json, "utf8"));
    assert.deepEqual(JSON.parse(bytes.toString("utf8")), JSON.parse(json));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(ran.stdout, `child stdout written to ${file} (${bytes.length} bytes)\n`);
    // stderr is unchanged: the child's stderr behind the gutter, then the receipt.
    assert.match(ran.stderr, /^ {2}│ progress\nAgent JWT delivered for test-rp/);
    assert.deepEqual(leftovers(), []);
  });

  test("the JWT the child echoes, whole or split across writes, comes out redacted in the file", async () => {
    const file = path.join(dir, "out.txt");
    const receiver = "const t = require('node:fs').readFileSync(3, 'utf8').trim(); process.stdout.write('{\"token\":\"' + t.slice(0, 9)); setTimeout(() => process.stdout.write(t.slice(9) + '\",\"again\":\"' + t + '\"}'), 20);";
    const ran = await runToken(file, receiver);
    assert.equal(ran.exitCode, 0, ran.stderr);
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text, '{"token":"<redacted>","again":"<redacted>"}');
    assert.equal(`${text}${ran.stdout}${ran.stderr}`.includes(token), false);
  });

  test("an existing file, a symlink (to a file or to nothing) and a missing directory are refused before the child runs", async () => {
    const marker = path.join(dir, "child-ran");
    const receiver = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`;
    const existing = path.join(dir, "existing.json");
    fs.writeFileSync(existing, "keep me");
    const link = path.join(dir, "link.json");
    fs.symlinkSync(existing, link);
    const dangling = path.join(dir, "dangling.json");
    fs.symlinkSync(path.join(dir, "nowhere.json"), dangling);
    const cases: Array<[string, RegExp]> = [
      [existing, /already exists; nothing was run/],
      [link, /is a symlink; nothing was run/],
      [dangling, /is a symlink; nothing was run/],
      [path.join(dir, "no-such-dir", "out.json"), /is in a directory that does not exist; nothing was run/],
      [`${dir}/`, /names a directory, not a file; nothing was run/],
    ];
    for (const [target, refusal] of cases) {
      const ran = await runToken(target, receiver);
      assert.notEqual(ran.exitCode, 0, target);
      assert.match(ran.stderr, refusal);
      assert.equal(ran.stdout, "");
      assert.equal(ran.issues, 0, "no token is issued");
      assert.equal(fs.existsSync(marker), false, `the child did not run for ${target}`);
    }
    assert.equal(fs.readFileSync(existing, "utf8"), "keep me");
    assert.equal(fs.readlinkSync(dangling), path.join(dir, "nowhere.json"));
    assert.equal(fs.existsSync(path.join(dir, "nowhere.json")), false);
    assert.deepEqual(leftovers(), []);
  });

  test("a path created while the child runs is not replaced", async () => {
    const file = path.join(dir, "late.json");
    const ran = await runToken(file, "require('node:fs').readFileSync(3); process.stdout.write('mine');", { onIssue: () => fs.writeFileSync(file, "theirs") });
    assert.notEqual(ran.exitCode, 0);
    assert.match(ran.stderr, /The program's stdout was not written to .*late\.json: a file appeared there while it ran\.\nNext action: The program did run and its stdout was not kept\. If running the program twice is safe, run the command again with a --stdout-file path that does not exist\./);
    assert.equal(fs.readFileSync(file, "utf8"), "theirs");
    assert.deepEqual(leftovers(), []);
  });

  test("a child that fails after it got the token still leaves its stdout in the file; the failure stays raft's exit and stderr", async () => {
    const file = path.join(dir, "failed.json");
    const ran = await runToken(file, "require('node:fs').readFileSync(3); process.stdout.write('{\"error\":\"denied\"}'); process.exitCode = 3;");
    assert.notEqual(ran.exitCode, 0);
    assert.match(ran.stderr, /The JWT receiving program did not complete successfully/);
    assert.equal(fs.readFileSync(file, "utf8"), '{"error":"denied"}');
    assert.equal(ran.stdout, `child stdout written to ${file} (18 bytes)\n`);
  });
});
