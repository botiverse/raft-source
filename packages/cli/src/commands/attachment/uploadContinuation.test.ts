// The continuation pilot for `raft attachment upload` of an HTML or Markdown
// file (the Server's continuations_pilot_v0 flag and a Claude runtime, the
// same gate as `raft message send`), through the real `raft` program against
// a fake Server. Off, the upload is held once (today's text, the same command
// again uploads it); on, it asks: don't upload (a: the push to make instead)
// or upload it anyway (c: the file asked about, uploaded once, journaled).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { formatAttachmentPreferArtifactHold } from "@botiverse/raft-shared/src/agentCliSurface";
import { parseContinuationId } from "@botiverse/raft-shared/src/continuations/index";

import type { AgentContext } from "../../auth/env";
import { CliExit } from "../../core/errors";
import { buildRaftProgram } from "../../program";
import { createCliContinuationStore } from "../../state/continuationStore";
import { MAX_ATTACHMENT_UPLOAD_BYTES } from "./upload";

const T0 = Date.UTC(2026, 10, 27, 10, 0);
const PROGRAM = { name: "raft", version: "1.0.0" };
/** The file's content: it may reach the Server, never the continuation's record. */
const PLAN = "# PRIVATE-PLAN-CONTENT\n";

let root = "";
let file = "";
let agents = 0;
let agentId = "";
let now = T0;
const savedEnv = { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "raft-cli-upload-continuation-"));
  process.env.SLOCK_CLI_STATE_DIR = path.join(root, "state");
  process.env.RAFT_HOME = path.join(root, "home");
  agentId = `agent-upload-continuation-${++agents}`;
  now = T0;
  fs.mkdirSync(path.join(root, "work"));
  file = path.join(root, "work", "plan.md");
  fs.writeFileSync(file, PLAN);
  fs.writeFileSync(path.join(root, "work", "notes.txt"), "other work");
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const agentContext = (): AgentContext => ({
  agentId,
  serverUrl: "http://stub.local",
  serverId: "server-pilot",
  token: "secret-token",
  clientMode: "self-hosted-runner",
  secretSource: "profile-credential-file",
  activeCapabilities: null,
});

type PilotFlag = "on" | "off" | "older-server";

function fakeServer(pilot: PilotFlag = "on") {
  const server = {
    pilot,
    requests: [] as string[],
    uploads: 0,
    request: async (method: string, pathname: string) => {
      if (pathname === "/internal/agent-api/context") {
        return {
          ok: true, status: 200, error: null, errorCode: null,
          data: {
            agent: { id: agentId, name: "pilot", displayName: "Pilot", description: null, runtime: "claude", external: false },
            server: { id: "server-pilot", slug: "pilot", name: "Pilot" },
            credential: { capabilities: ["read", "send"] },
            prompt: null,
            ...(server.pilot === "older-server" ? {} : { features: { reminderApp: false, vaultApp: false, enabledApps: [], ...(server.pilot === "on" ? { continuationsPilot: true } : {}) } }),
          },
        };
      }
      server.requests.push(`${method} ${pathname}`);
      if (pathname === "/internal/agent-api/attachment-upload-capabilities") {
        return { ok: true, status: 200, data: { directUploadEnabled: false, directUploadThresholdBytes: null, maxBytes: MAX_ATTACHMENT_UPLOAD_BYTES, sessionExpiresInSeconds: null }, error: null };
      }
      return { ok: true, status: 200, data: { channelId: "channel-1" }, error: null };
    },
    requestMultipart: async (method: string, pathname: string, form: FormData) => {
      server.requests.push(`${method} ${pathname}`);
      server.uploads += 1;
      const uploaded = form.get("file") as File;
      return { ok: true, status: 200, data: { id: `attachment-${server.uploads}`, filename: uploaded.name, mimeType: uploaded.type, sizeBytes: uploaded.size, thumbnailUrl: null }, error: null };
    },
  };
  return server;
}
type Server = ReturnType<typeof fakeServer>;

interface Run {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runRaft(argv: string[], server: Server, options: { runtime?: string } = {}): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = buildRaftProgram({
    io: {
      stdin: Readable.from([]),
      stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; } },
    },
    env: {
      SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR,
      RAFT_HOME: process.env.RAFT_HOME,
      RAFT_CURRENT_RUNTIME: options.runtime ?? "claude",
      RAFT_ENABLED_APPS: "artifacts,tasks",
    },
    now: () => now,
    loadAgentContext: agentContext,
    createApiClient: () => ({ request: server.request, requestMultipart: server.requestMultipart }) as never,
    continuations: { program: PROGRAM, now: () => now, stdinWindowMs: 50 },
  });
  let exitCode = 0;
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (!(error instanceof CliExit)) throw error;
    exitCode = error.exitCode;
  }
  return { stdout: stdout.join(""), stderr: stderr.join(""), exitCode };
}

const UPLOAD = () => ["attachment", "upload", "--path", file, "--target", "#proj-workspace"];
const UPLOADED = ["GET /internal/agent-api/attachment-upload-capabilities", "POST /internal/agent-api/resolve-channel", "POST /internal/agent-api/upload"];
const cont = (server: Server, id: string, choice: string) => runRaft(["__continue", id, choice], server);

function continuationIdOf(run: Run): string {
  assert.equal(run.exitCode, 10, run.stderr || run.stdout);
  const id = /\(continuation ([0-9a-z]{10}), expires at/.exec(run.stdout)?.[1];
  assert.ok(id, run.stdout);
  return id;
}

const hold = () => formatAttachmentPreferArtifactHold({ file: "plan.md", target: "#proj-workspace", title: "plan", dir: path.join(root, "work", "plan"), copyFrom: file });

test("pilot off, an older Server, another runtime: held once as today (exit 1, the same command again uploads it)", async () => {
  for (const [label, server, runtime] of [["off", fakeServer("off"), "claude"], ["older-server", fakeServer("older-server"), "claude"], ["codex", fakeServer("on"), "codex"]] as const) {
    const held = await runRaft(UPLOAD(), server, { runtime });
    assert.equal(held.exitCode, 1, label);
    assert.equal(held.stderr, `Error: ${hold().message}\nNext action: ${hold().nextAction}\n`, label);
    assert.deepEqual(server.requests, [], `${label}: nothing sent`);
    const again = await runRaft(UPLOAD(), server, { runtime });
    assert.equal(again.exitCode, 0, again.stderr);
    assert.deepEqual(server.requests, UPLOADED, `${label}: the same command again uploads it`);
  }
});

test("on: asks instead (exit 10, nothing sent); c uploads the file once and prints today's output; the same answer again uploads nothing", async () => {
  const server = fakeServer();
  const run = await runRaft(UPLOAD(), server);
  const id = continuationIdOf(run);
  assert.equal(run.stderr, "");
  // The push the question tells the agent to make is in the ask (not only after answer a), and running it needs no answer.
  const alternatives = hold().nextAction.split("\n").slice(0, -1);
  assert.ok(alternatives.some((line) => line.includes("raft artifact push ")), "the alternative's commands");
  assert.equal(run.stdout, [
    hold().message,
    ...alternatives.map((line) => `  ${line}`),
    `Answer with one of these (continuation ${id}, expires at 10:10 UTC):`,
    "  a) Don't upload",
    `     cont ${id} a`,
    "  c) Upload it anyway",
    `     cont ${id} c`,
    "If you run those instead, this question needs no answer: nothing was uploaded.",
    "",
  ].join("\n"));
  assert.deepEqual(server.requests, [], "nothing sent before the question");
  const record = await createCliContinuationStore(agentId, { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME }).get(parseContinuationId(id)!);
  assert.ok(record && !JSON.stringify(record).includes("PRIVATE-PLAN-CONTENT"), "the record keeps the path and sha256, never the content");

  const done = await cont(server, id, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.match(done.stdout, /Attachment ID: attachment-1/);
  assert.deepEqual(server.requests, UPLOADED);

  // An upload has no idempotency key: the journal answers the same answer again.
  const again = await cont(server, id, "c");
  assert.deepEqual(again, done);
  assert.equal(server.uploads, 1, "uploaded once");

  // What a refusal prints after "check before running anything again:" once the upload may have run (kept on the
  // tombstone): an upload posts nothing, so it is no read of the conversation, and a second upload is harmless.
  const tombstone = await createCliContinuationStore(agentId, { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME }).getTombstone(parseContinuationId(id)!);
  assert.equal(tombstone?.check, "An upload posts nothing, so there is nothing to check: running raft attachment upload again only makes another attachment id.");

  // The ledger kept no hold: the same upload again asks again.
  continuationIdOf(await runRaft(UPLOAD(), server));
});

test("on: a prints the push to make instead; nothing is uploaded", async () => {
  const server = fakeServer();
  const id = continuationIdOf(await runRaft(UPLOAD(), server));
  const none = await cont(server, id, "a");
  assert.equal(none.exitCode, 0, none.stderr);
  assert.equal(none.stdout, `Not uploaded: nothing was sent. Instead:\n${hold().nextAction.split("\n").slice(0, -1).join("\n")}\n`);
  assert.ok(none.stdout.includes(`  raft artifact push ${root}/work/plan --target "#proj-workspace" --title "plan"\n`), none.stdout);
  assert.ok(!none.stdout.includes("run the same command again"), none.stdout);
  assert.deepEqual(server.requests, []);
});

test("on: the file changed (or is gone) after the question: not uploaded, and says so", async () => {
  for (const change of [() => fs.writeFileSync(file, "# Plan, edited\n"), () => fs.rmSync(file)]) {
    fs.writeFileSync(file, PLAN);
    const server = fakeServer();
    const id = continuationIdOf(await runRaft(UPLOAD(), server));
    change();
    const stopped = await cont(server, id, "c");
    assert.equal(stopped.exitCode, 1);
    assert.equal(stopped.stderr, `Error: Not uploaded: ${file} changed after the question. Run raft attachment upload again.\n`);
    assert.deepEqual(server.requests, []);
  }
});
