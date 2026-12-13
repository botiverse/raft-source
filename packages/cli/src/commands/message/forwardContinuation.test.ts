// The continuation pilot for `raft message forward` (the Server's
// continuations_pilot_v0 flag and a Claude runtime, the same gate as `raft
// message send`), through the real `raft` program against a fake Server that
// holds for a wider audience when asked to, holds for unread messages while
// its script says so, and writes each target once per request id. Off, a held
// forward is today's "nothing was forwarded, run it again"; on, it asks:
// the audience first, unread messages second.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { CONTINUATION_RUN_LEASE_MS, parseContinuationId } from "@botiverse/raft-shared/src/continuations/index";

import type { AgentContext } from "../../auth/env";
import type { ApiResponse } from "../../client";
import { CliExit } from "../../core/errors";
import { buildRaftProgram } from "../../program";
import { createCliContinuationStore } from "../../state/continuationStore";
import { __setCliTraceSinkForTest, type CliTraceSpanRecord } from "../../transportTrace";
import { formatForwardExternalAudienceHold, formatForwardUnreadHold } from "./_format";

/** Reaches the command or the server's reply; none of it may reach a span. */
const PRIVATE = { note: "PRIVATE-FORWARD-NOTE", held: "PRIVATE-HELD-CONTEXT" };
const T0 = Date.UTC(2026, 9, 26, 13, 2);
const PROGRAM = { name: "raft", version: "1.0.0" };
const TARGET = "#general";
const MSG = "aaaaaaaa";
const SOURCE = { channelId: "11111111-1111-4111-8111-111111111111", target: "#leads", channelType: "private", visibility: "private", itemCount: 1 };
const WIDER = { outsideSourceHumanCount: 3, outsideSourceAgentCount: 1, crossServer: false, expandsAudience: true };

let root = "";
let agents = 0;
let agentId = "";
let now = T0;
let spans: CliTraceSpanRecord[] = [];
const savedEnv = { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "raft-cli-forward-continuation-"));
  process.env.SLOCK_CLI_STATE_DIR = path.join(root, "state");
  process.env.RAFT_HOME = path.join(root, "home");
  agentId = `agent-forward-continuation-${++agents}`;
  now = T0;
  spans = [];
  __setCliTraceSinkForTest((record) => spans.push(record));
});

afterEach(() => {
  __setCliTraceSinkForTest(null);
  const shipped = JSON.stringify(spans);
  for (const [what, value] of Object.entries(PRIVATE)) assert.ok(!shipped.includes(value), `a span carries the ${what}: ${shipped}`);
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

const ok = (data: unknown): ApiResponse<unknown> => ({ ok: true, status: 200, error: null, errorCode: null, data });

type PilotFlag = "on" | "off" | "older-server";

function contextBody(pilot: PilotFlag): Record<string, unknown> {
  return {
    agent: { id: agentId, name: "pilot", displayName: "Pilot", description: null, runtime: "claude", external: false },
    server: { id: "server-pilot", slug: "pilot", name: "Pilot" },
    credential: { capabilities: ["read", "send"] },
    prompt: null,
    ...(pilot === "older-server" ? {} : {
      features: { reminderApp: false, vaultApp: false, enabledApps: [], ...(pilot === "on" ? { continuationsPilot: true } : {}) },
    }),
  };
}

const externalHeld = { ok: true, state: "held", holdReason: "external_audience", source: SOURCE, externalAudienceTargets: [{ target: TARGET, canonicalTarget: TARGET, channelId: null, audience: WIDER }] };

function unreadHeld(seq: number) {
  return {
    ok: true,
    state: "held",
    holdReason: "unread_messages",
    source: SOURCE,
    unreadTargets: [{
      target: TARGET,
      canonicalTarget: TARGET,
      conversationId: "22222222-2222-4222-8222-222222222222",
      hold: { ok: true, state: "held", newMessageCount: 1, shownMessageCount: 1, seenUpToSeq: seq, heldMessages: [{ seq, id: `m${seq}`, senderName: "richard", content: PRIVATE.held }] },
    }],
  };
}

/**
 * A forward Server: holds for the wider audience whenever the request asks
 * (`holdOnExternalAudience`; the target is wider than the source), for unread
 * messages while `unread` says so and the request has not seen up to them,
 * and writes the target once per request id, replaying after.
 */
function fakeServer(unread: number = 0, pilot: PilotFlag = "on") {
  const server = {
    pilot,
    contextReads: 0,
    bodies: [] as Array<Record<string, unknown>>,
    written: new Map<string, string>(),
    /** Runs after the target is written, before the reply (a hang there). */
    afterWrite: undefined as (() => Promise<void>) | undefined,
    /** A target that fails (archived) when the forward is written. */
    failing: undefined as string | undefined,
    request: async (_method: string, requestPath: string, body?: Record<string, unknown>): Promise<ApiResponse<unknown>> => {
      if (requestPath === "/internal/agent-api/context") {
        server.contextReads += 1;
        return ok(contextBody(server.pilot));
      }
      if (!requestPath.endsWith("/messages/forward")) return { ok: false, status: 404, error: "not stubbed", errorCode: null, data: null };
      const sent = body ?? {};
      server.bodies.push(sent);
      if (sent.holdOnExternalAudience === true) return ok(externalHeld);
      if (unread > 0) {
        unread -= 1;
        return ok(unreadHeld(80 + server.bodies.length));
      }
      const results = (sent.targets as string[]).map((target) => {
        if (target === server.failing) return { target, status: "failed", error: "This channel is archived." };
        const key = `${String(sent.requestId)}:${target}`;
        const replayed = server.written.has(key);
        if (!replayed) server.written.set(key, `msg-${server.written.size + 1}`);
        return { target, canonicalTarget: target, channelId: SOURCE.channelId, status: "sent", messageId: server.written.get(key), audience: WIDER, ...(replayed ? { replayed: true } : {}) };
      });
      await server.afterWrite?.();
      return ok({ ok: true, state: "sent", source: SOURCE, results });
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

/** A managed launch with passive AX on (model context `ctx-1`), so the audience explanation is new to it and asked for. */
function managedEnv(): NodeJS.ProcessEnv {
  const transportDir = path.join(root, "cli-transport", agentId, "launch-1");
  fs.mkdirSync(transportDir, { recursive: true, mode: 0o700 });
  const generation = path.join(transportDir, "context-generation");
  if (!fs.existsSync(generation)) {
    fs.writeFileSync(generation, JSON.stringify({ contextId: "ctx-1", reason: "spawn", compactionReported: true, runtime: "claude", writtenAt: "t", passiveAx: true }), { mode: 0o600 });
  }
  return { SLOCK_AGENT_ID: agentId, SLOCK_CLI_TRANSPORT_DIR: transportDir };
}

async function runRaft(argv: string[], server: Server, options: { stdin?: string; runtime?: string } = {}): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = buildRaftProgram({
    io: {
      stdin: Readable.from(options.stdin === undefined ? [] : [options.stdin]),
      // Calls back, as a terminal does: the audience question counts as delivered once stdout took it.
      stdout: {
        write: (chunk: string | Uint8Array, ...rest: unknown[]) => {
          stdout.push(String(chunk));
          (rest.find((arg) => typeof arg === "function") as ((error?: Error | null) => void) | undefined)?.(null);
          return true;
        },
      },
      stderr: { write: (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; } },
    },
    env: {
      SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR,
      RAFT_HOME: process.env.RAFT_HOME,
      RAFT_CURRENT_RUNTIME: options.runtime ?? "claude",
      ...managedEnv(),
    },
    loadAgentContext: agentContext,
    createApiClient: () => ({ request: server.request }) as never,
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

const forward = (server: Server, options: { runtime?: string } = {}) =>
  runRaft(["message", "forward", "--message-id", MSG, "--target", TARGET], server, { stdin: `${PRIVATE.note}\n`, ...options });
const cont = (server: Server, id: string, choice: string) => runRaft(["__continue", id, choice], server);

function continuationIdOf(run: Run): string {
  assert.equal(run.exitCode, 10, run.stderr);
  const id = /\(continuation ([0-9a-z]{10}), expires at/.exec(run.stdout)?.[1];
  assert.ok(id, run.stdout);
  return id;
}

const spansNamed = (name: string) => spans.filter((span) => span.name === name);

const AUDIENCE_QUESTION = `Forwarding this shows it to people who can't see it now: 3 people and 1 agent in ${TARGET}.`;
const UNREAD_QUESTION = `New messages arrived in ${TARGET} since you last read it.`;
const SENT = (id: string) => `Forwarded 1 message from #leads to ${TARGET}. Message ID: ${id}\n${TARGET}: 3 people and 1 agent here could not see #leads before.\n`;

async function journalOf(raw: string) {
  const id = parseContinuationId(raw);
  assert.ok(id, raw);
  const record = await createCliContinuationStore(agentId, { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME }).get(id);
  assert.ok(record, `no record ${id}`);
  return record;
}

test("pilot off, an older Server, another runtime: a held forward keeps today's text and error, byte for byte", async () => {
  const off = fakeServer(0, "off");
  const audience = await forward(off);
  assert.equal(audience.exitCode, 1);
  assert.equal(audience.stdout, formatForwardExternalAudienceHold(externalHeld as never));
  assert.match(audience.stderr, /Forward held; nothing was forwarded\./);
  assert.equal(off.contextReads, 1, "read once, when the forward was held");

  // The explanation was delivered: the same command now holds for unread messages only, today's way.
  const unread = fakeServer(1, "off");
  const unreadRun = await forward(unread);
  assert.equal(unreadRun.exitCode, 1);
  assert.equal(unreadRun.stdout, formatForwardUnreadHold(unreadHeld(81) as never));
  assert.match(unreadRun.stderr, /Forward held for unread messages; nothing was forwarded\./);

  for (const [label, server, runtime] of [["older-server", fakeServer(0, "older-server"), "claude"], ["codex", fakeServer(0, "on"), "codex"]] as const) {
    agentId = `${agentId}-${label}`;
    const run = await forward(server, { runtime });
    assert.deepEqual(run, audience, `${label}: today's held text and error`);
    assert.equal(server.contextReads, runtime === "codex" ? 0 : 1, `${label}: the runtime decides before the flag is read`);
  }
  assert.equal(spansNamed("cli.continuation.created").length, 0);
});

test("on: a forward to a wider audience asks first (exit 10), naming who can't see it now; nothing is forwarded", async () => {
  const server = fakeServer();
  const run = await forward(server);
  const id = continuationIdOf(run);
  assert.equal(run.stdout, [
    AUDIENCE_QUESTION,
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    "  a) Forward it (someone asked you to)",
    `     cont ${id} a`,
    "  b) Don't forward it",
    `     cont ${id} b`,
    "",
  ].join("\n"));
  assert.equal(run.stderr, "");
  assert.equal(server.bodies.length, 1, "the held request was not sent again");
  assert.equal(server.bodies[0]!.holdOnExternalAudience, true);
  assert.equal(server.written.size, 0);
  const [created] = spansNamed("cli.continuation.created");
  assert.equal(created?.attrs.command, "message forward");
  assert.equal(created?.attrs.pilot, true);
  assert.equal(created?.attrs.cause, "external_audience");
});

test("audience a forwards it once, as today's rerun asks, marked confirmed for the Server; b forwards nothing", async () => {
  const server = fakeServer();
  const id = continuationIdOf(await forward(server));
  const sent = await cont(server, id, "a");
  assert.equal(sent.exitCode, 0, sent.stderr);
  assert.equal(sent.stdout, SENT("msg-1"));
  const answer = server.bodies[1]!;
  assert.equal(answer.holdOnExternalAudience, undefined, "the request today's rerun sends");
  assert.equal(answer.externalAudienceConfirmed, true, "the Server logs who confirmed");
  assert.equal(answer.requestId, server.bodies[0]!.requestId, "the forward's own request id");
  assert.equal(answer.note, `${PRIVATE.note}\n`);
  assert.equal(server.written.size, 1);

  // Asked once per context: a new agent (context) is asked again.
  agentId = `${agentId}-b`;
  const quiet = fakeServer();
  const dropped = continuationIdOf(await forward(quiet));
  const none = await cont(quiet, dropped, "b");
  assert.equal(none.exitCode, 0, none.stderr);
  assert.equal(none.stdout, "Not forwarded: nothing was sent.\n");
  assert.equal(quiet.bodies.length, 1, "no second request");
});

test("unread: the same question and preview as a held send's; a forwards nothing, c forwards it as is, attesting what was shown", async () => {
  // The explanation already delivered in this context: the forward holds for unread messages only.
  const warm = fakeServer();
  await cont(warm, continuationIdOf(await forward(warm)), "b");

  const server = fakeServer(1);
  const run = await forward(server);
  const id = continuationIdOf(run);
  assert.equal(server.bodies[0]!.holdOnExternalAudience, undefined, "asked once per context, as today");
  assert.equal(run.stdout, [
    UNREAD_QUESTION,
    "  1 unread message.",
    "  ├ Latest 1 ────────────────────────────",
    `  │ @richard  ${PRIVATE.held}`,
    "  └ ────────────────────────────────────────",
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    "  a) Don't forward it",
    `     cont ${id} a`,
    "  c) Forward it as is",
    `     cont ${id} c`,
    "",
  ].join("\n"));
  assert.equal(spansNamed("cli.continuation.created").at(-1)?.attrs.cause, "unread_messages");

  const sent = await cont(server, id, "c");
  assert.equal(sent.exitCode, 0, sent.stderr);
  assert.equal(sent.stdout, SENT("msg-1"));
  assert.deepEqual(server.bodies[1]!.seenByTarget, { [TARGET]: { seenUpToSeq: 81 } }, "what the question showed counts as read");
  assert.equal(server.bodies[1]!.externalAudienceConfirmed, undefined, "never confirmed: not asked");

  const other = fakeServer(1);
  const dropped = continuationIdOf(await forward(other));
  const none = await cont(other, dropped, "a");
  assert.equal(none.stdout, "Not forwarded: nothing was sent.\n");
  assert.equal(other.bodies.length, 1);
});

test("audience then unread in one chain: two asks with their own ids, journaled; the replay never asks the audience again", async () => {
  const server = fakeServer(1);
  const first = continuationIdOf(await forward(server));
  const second = await cont(server, first, "a");
  const unreadId = continuationIdOf(second);
  assert.ok(second.stdout.startsWith(`${UNREAD_QUESTION}\n`), second.stdout);
  assert.ok(!second.stdout.includes("Forwarding this shows it"), "not merged with the audience question");
  assert.equal(server.bodies[1]!.externalAudienceConfirmed, true);

  const record = await journalOf(unreadId);
  assert.deepEqual(record.journal.filter((entry) => entry.kind === "ask").map((entry) => entry.id), ["audience"]);
  assert.equal(record.pending.askId, "fresh#1");

  const done = await cont(server, unreadId, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.equal(done.stdout, SENT("msg-1"), "no question replayed");
  assert.equal(server.bodies.length, 3, "the first request, after the audience, after the unread messages");
  assert.equal(server.bodies[2]!.externalAudienceConfirmed, true, "the confirmation stays with the chain");
  assert.equal(server.bodies[2]!.holdOnExternalAudience, undefined);
  assert.equal(new Set(server.bodies.map((body) => body.requestId)).size, 1, "one request id for the whole forward");
  assert.equal(server.written.size, 1);
});

test("the same answer again forwards nothing more: it reports the outcome; a step taken over and run again is written once", async () => {
  const server = fakeServer();
  const id = continuationIdOf(await forward(server));
  assert.equal((await cont(server, id, "a")).exitCode, 0);
  const again = await cont(server, id, "a");
  assert.equal(again.exitCode, 0, again.stderr);
  assert.equal(again.stdout, `Forwarded to ${TARGET}. Message ID: msg-1\n`);
  assert.equal(server.bodies.length, 2, "nothing was sent again");

  // A run that hangs after the write is taken over: the step runs twice, under the same request id.
  agentId = `${agentId}-takeover`;
  const slow = fakeServer();
  const slowId = continuationIdOf(await forward(slow));
  let reached!: () => void;
  const atWrite = new Promise<void>((resolve) => { reached = resolve; });
  let release!: () => void;
  const hang = new Promise<void>((resolve) => { release = resolve; });
  slow.afterWrite = async () => {
    slow.afterWrite = undefined;
    reached();
    await hang;
  };
  const stale = cont(slow, slowId, "a");
  await atWrite;
  now += CONTINUATION_RUN_LEASE_MS;
  const takeover = await cont(slow, slowId, "a");
  assert.equal(takeover.exitCode, 0, takeover.stderr);
  release();
  assert.equal((await stale).exitCode, 1, "the run taken over can no longer write its outcome");
  assert.equal(slow.bodies.filter((body) => body.externalAudienceConfirmed === true).length, 2, "the step ran twice");
  assert.equal(slow.written.size, 1, "and the target was written once");
  assert.match(takeover.stdout, /an identical earlier run already forwarded it; not sent again/);
}, 10_000);

test("past its deadline: nothing was forwarded, so EXPIRED gives the forward to run again, the note a placeholder", async () => {
  const server = fakeServer();
  const id = continuationIdOf(await forward(server));
  now += 10 * 60_000 + 1;
  const expired = await cont(server, id, "a");
  assert.equal(expired.exitCode, 1);
  assert.ok(expired.stderr.includes(`raft message forward --message-id ${MSG} --target '${TARGET}' <<'RAFTMSG'\n  <the same note>\n  RAFTMSG`), expired.stderr);
  assert.ok(!expired.stderr.includes(PRIVATE.note));
  assert.equal(server.bodies.length, 1);
});

test("a target that fails once the answer forwards: today's partial-failure error (exit 1), and the same answer again ends the same way", async () => {
  const args = ["message", "forward", "--message-id", MSG, "--target", TARGET, "--target", "#ops"];
  // Today's error, outside the pilot (no hold: the explanation already delivered).
  const off = fakeServer(0, "off");
  off.failing = "#ops";
  await runRaft(args, off, { stdin: `${PRIVATE.note}\n` });
  const today = await runRaft(args, off, { stdin: `${PRIVATE.note}\n` });
  assert.equal(today.exitCode, 1);

  agentId = `${agentId}-pilot`;
  const server = fakeServer();
  server.failing = "#ops";
  const id = continuationIdOf(await runRaft(args, server, { stdin: `${PRIVATE.note}\n` }));
  const answered = await cont(server, id, "a");
  assert.equal(answered.exitCode, 1);
  assert.ok(answered.stdout.startsWith(`Forwarded 1 message from #leads to ${TARGET}. Message ID: msg-1\n`), answered.stdout);
  assert.ok(answered.stdout.includes(`Not forwarded to #ops: This channel is archived.`), answered.stdout);
  assert.equal(answered.stderr, today.stderr, "today's error and next step, byte for byte");

  const again = await cont(server, id, "a");
  assert.equal(again.exitCode, 1);
  assert.equal(again.stdout, `Forwarded to ${TARGET}. Message ID: msg-1\nNot forwarded to #ops: This channel is archived.\n`);
  assert.equal(again.stderr, today.stderr);
  assert.equal(server.written.size, 1, "nothing forwarded again");
});
