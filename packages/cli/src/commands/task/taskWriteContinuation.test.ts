// The continuation pilot for task writes (the Server's continuations_pilot_v0
// flag and a Claude runtime, the same gate as `raft message send`), through
// the real `raft` program against a fake Server that holds each task write
// while its script says so. Off, a held write is today's hold and
// TASK_WRITE_HELD; on, it asks: don't do it (a) or do it as given (c), and
// "as given" sends the identical request again.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { parseContinuationId } from "@botiverse/raft-shared/src/continuations/index";

import type { AgentContext } from "../../auth/env";
import type { ApiResponse } from "../../client";
import { CliExit } from "../../core/errors";
import { buildRaftProgram } from "../../program";
import { createCliContinuationStore } from "../../state/continuationStore";
import { __setCliTraceSinkForTest, type CliTraceSpanRecord } from "../../transportTrace";

/** The held messages' text: it may reach the question, never a span. */
const PRIVATE_HELD = "PRIVATE-HELD-CONTEXT";
const T0 = Date.UTC(2026, 9, 26, 13, 2);
const PROGRAM = { name: "raft", version: "1.0.0" };
const BOARD = "#proj";
const SOURCE = "aaaaaaaa";

let root = "";
let agents = 0;
let agentId = "";
let spans: CliTraceSpanRecord[] = [];
let now = T0;
const savedEnv = { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "raft-cli-task-write-continuation-"));
  process.env.SLOCK_CLI_STATE_DIR = path.join(root, "state");
  process.env.RAFT_HOME = path.join(root, "home");
  agentId = `agent-task-write-continuation-${++agents}`;
  spans = [];
  now = T0;
  __setCliTraceSinkForTest((record) => spans.push(record));
});

afterEach(() => {
  __setCliTraceSinkForTest(null);
  assert.ok(!JSON.stringify(spans).includes(PRIVATE_HELD), "a span carries the held messages");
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

function held(seq: number) {
  return { ok: true, state: "held", newMessageCount: 1, shownMessageCount: 1, seenUpToSeq: seq, heldMessages: [{ seq, id: `m${seq}`, senderName: "ana", content: PRIVATE_HELD }] };
}

const createdTask = (taskNumber: number, title: string) => ({
  taskNumber,
  messageId: `#${taskNumber}`,
  title,
  status: "todo",
  claimedByType: null,
  claimedById: null,
  claimedByName: null,
  claimedAt: null,
  requiresResourceReceipt: false,
  conversationAnchored: true,
  sourceMessageId: SOURCE,
});

/** What each task write answers when it is not held. */
function applied(requestPath: string, body: Record<string, unknown>): unknown {
  const ref = `${BOARD}:#7`;
  switch (requestPath) {
    case "/internal/agent-api/tasks":
      return { tasks: (body.tasks as Array<{ title: string }>).map((task, index) => createdTask(7 + index, task.title)) };
    case "/internal/agent-api/tasks/claim":
      return { results: [{ taskNumber: 7, success: true, taskRef: ref }] };
    case "/internal/agent-api/tasks/unclaim":
      return { ok: true, taskRef: ref };
    case "/internal/agent-api/tasks/assign":
      return { ok: true, assignee: body.assignee, revision: 4, taskRef: ref };
    case "/internal/agent-api/tasks/update-status":
      return { ok: true, status: body.status, taskRef: ref };
    case "/internal/agent-api/tasks/amend":
      return { task: { taskNumber: 7, title: body.title, description: null, revision: 3 }, event: { id: "11111111-1111-4111-8111-111111111111", seq: 5, eventType: "amended", actorType: "agent", actorName: "pilot", payload: {}, createdAt: "2026-10-26T13:02:00.000Z" } };
    default:
      throw new Error(`not stubbed: ${requestPath}`);
  }
}

/**
 * A task Server: holds the next `holds` writes (each showing a newer
 * message), then applies them. `then` replaces the applied answer (an
 * ordinary failure meanwhile). Task create answers a repeated key with the
 * first response.
 */
function fakeServer(holds = 0, pilot: PilotFlag = "on") {
  const server = {
    pilot,
    contextReads: 0,
    writes: [] as Array<{ path: string; body: Record<string, unknown> }>,
    created: new Map<string, unknown>(),
    then: undefined as ApiResponse<unknown> | undefined,
    /** Holds show no messages (reviewer isolation). */
    withheld: false,
    request: async (_method: string, requestPath: string, body?: Record<string, unknown>): Promise<ApiResponse<unknown>> => {
      if (requestPath === "/internal/agent-api/context") {
        server.contextReads += 1;
        return ok(contextBody(server.pilot));
      }
      const sent = body ?? {};
      server.writes.push({ path: requestPath, body: sent });
      if (holds > 0) {
        holds -= 1;
        return ok(server.withheld
          ? { ok: true, state: "held", newMessageCount: 1, withheldMessageCount: 1, freshnessContextMode: "withheld" }
          : held(40 + server.writes.length));
      }
      if (server.then) return server.then;
      if (requestPath === "/internal/agent-api/tasks" && typeof sent.idempotencyKey === "string") {
        const first = server.created.get(sent.idempotencyKey) ?? applied(requestPath, sent);
        server.created.set(sent.idempotencyKey, first);
        return ok(first);
      }
      return ok(applied(requestPath, sent));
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

async function runRaft(argv: string[], server: Server, options: { runtime?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = buildRaftProgram({
    io: {
      stdin: Readable.from([]),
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
      ...options.env,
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

const cont = (server: Server, id: string, choice: string) => runRaft(["__continue", id, choice], server);

function continuationIdOf(run: Run): string {
  assert.equal(run.exitCode, 10, run.stderr);
  const id = /\(continuation ([0-9a-z]{10}), expires at/.exec(run.stdout)?.[1];
  assert.ok(id, run.stdout);
  return id;
}

async function journalOf(raw: string) {
  const id = parseContinuationId(raw);
  assert.ok(id, raw);
  const record = await createCliContinuationStore(agentId, { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME }).get(id);
  assert.ok(record, `no record ${id}`);
  return record;
}

const spansNamed = (name: string) => spans.filter((span) => span.name === name);

const CLAIM = ["task", "claim", `${BOARD}:#7`];

/** Every command that asks, the question's verbs, and what it prints when applied. */
const WRITES = [
  { command: "task create", argv: ["task", "create", "--target", BOARD, "--message-id", SOURCE, "--title", "Ship it"], verb: ["create", "Create", "created", "it"], landing: `${BOARD}:${SOURCE}`, applied: /^Created 1 task\(s\) in #proj:\n#proj:#7 /m },
  { command: "task claim", argv: CLAIM, verb: ["claim", "Claim", "claimed", "task #7"], landing: `${BOARD}:#7`, applied: /^#proj:#7: claimed$/m },
  { command: "task assign", argv: ["task", "assign", `${BOARD}:#7`, "@akko", "--reason", "Your call on the copy"], verb: ["assign", "Assign", "assigned", "task #7"], landing: `${BOARD}:#7`, applied: /@akko/ },
  { command: "task unassign", argv: ["task", "unassign", `${BOARD}:#7`], verb: ["unassign", "Unassign", "unassigned", "task #7"], landing: `${BOARD}:#7`, applied: /unassigned|no assignee|Unassigned/i },
  { command: "task unclaim", argv: ["task", "unclaim", `${BOARD}:#7`], verb: ["release", "Release", "released", "task #7"], landing: `${BOARD}:#7`, applied: /#7/ },
  { command: "task update", argv: ["task", "update", `${BOARD}:#7`, "--status", "in_progress"], verb: ["update", "Update", "updated", "task #7"], landing: `${BOARD}:#7`, applied: /in_progress/ },
  { command: "task amend", argv: ["task", "amend", `${BOARD}:#7`, "--title", "Renamed"], verb: ["amend", "Amend", "amended", "task #7"], landing: `${BOARD}:#7`, applied: /#7|Renamed/ },
] as const;

test("pilot off, an older Server, another runtime: a held task write is today's hold and TASK_WRITE_HELD", async () => {
  const off = fakeServer(1, "off");
  const today = await runRaft(CLAIM, off);
  assert.equal(today.exitCode, 1);
  assert.match(today.stdout, /^Held — 1 unread message in #proj:#7\./);
  assert.match(today.stdout, /rerun the task claim command if it is still correct/);
  assert.match(today.stderr, /TASK_WRITE_HELD/);
  assert.equal(off.contextReads, 1, "read once, when the write was held");
  assert.equal(off.writes.length, 1);

  for (const [label, server, runtime] of [["older-server", fakeServer(1, "older-server"), "claude"], ["codex", fakeServer(1, "on"), "codex"]] as const) {
    const run = await runRaft(CLAIM, server, { runtime });
    assert.deepEqual(run, today, `${label}: today's hold and error`);
    assert.equal(server.contextReads, runtime === "codex" ? 0 : 1, `${label}: the runtime decides before the flag is read`);
  }
  assert.equal(spansNamed("cli.continuation.created").length, 0);
});

test("on: a held claim asks with a held send's question and preview (exit 10); nothing is sent again", async () => {
  const server = fakeServer(1);
  const run = await runRaft(CLAIM, server);
  const id = continuationIdOf(run);
  assert.equal(run.stdout, [
    "Not claimed yet: new messages arrived in #proj:#7 since you last read it.",
    "  1 unread message.",
    "  ├ Latest 1 ────────────────────────────",
    `  │ @ana  ${PRIVATE_HELD}`,
    "  └ ────────────────────────────────────────",
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    "  a) Don't claim task #7",
    `     cont ${id} a`,
    "  c) Claim it as given",
    `     cont ${id} c`,
    "To do something else first, don't answer: nothing was changed.",
    "",
  ].join("\n"));
  assert.equal(run.stderr, "");
  assert.equal(server.writes.length, 1, "the held request was not sent again");
  const [created] = spansNamed("cli.continuation.created");
  assert.equal(created?.attrs.command, "task claim");
  assert.equal(created?.attrs.pilot, true);
  assert.equal(created?.attrs.cause, "held");
});

for (const write of WRITES) {
  test(`${write.command}: held asks "${write.verb[0]}"; a applies nothing, c sends the identical request and prints today's output`, async () => {
    const server = fakeServer(1);
    const run = await runRaft([...write.argv], server);
    const id = continuationIdOf(run);
    // The question names what was held, the options the task, and the last line the way out that is neither.
    assert.ok(run.stdout.startsWith(`Not ${write.verb[2]} yet: new messages arrived in ${write.landing} since you last read it.\n`), run.stdout);
    assert.ok(run.stdout.includes(`  a) Don't ${write.verb[0]} ${write.verb[3]}\n`), run.stdout);
    assert.ok(run.stdout.includes(`  c) ${write.verb[1]} it as given\n`), run.stdout);
    assert.ok(run.stdout.endsWith("\nTo do something else first, don't answer: nothing was changed.\n"), run.stdout);
    assert.ok(!/\n {2}b\)/.test(run.stdout), "no b");
    assert.equal(spansNamed("cli.continuation.created").at(-1)?.attrs.command, write.command);

    const done = await cont(server, id, "c");
    assert.equal(done.exitCode, 0, done.stderr);
    assert.match(done.stdout, write.applied);
    const unheld = await runRaft([...write.argv], fakeServer(0));
    assert.deepEqual(done, unheld, "today's output for the write");
    assert.equal(server.writes.length, 2);
    assert.deepEqual(server.writes[1], server.writes[0], "the identical request");

    const other = fakeServer(1);
    const dropped = continuationIdOf(await runRaft([...write.argv], other));
    const none = await cont(other, dropped, "a");
    assert.equal(none.exitCode, 0, none.stderr);
    // By the command's own verb (an unassign is "Not unassigned", never the assignment's sentence), as the agent's choice.
    assert.equal(none.stdout, `Not ${write.verb[2]}: nothing was changed.\n`);
    assert.equal(other.writes.length, 1, "no second request");
  });
}

test("held again: asks again (fresh#2), journaled; the same answer again replays without asking or writing", async () => {
  const server = fakeServer(2);
  const first = continuationIdOf(await runRaft(CLAIM, server));
  const again = await cont(server, first, "c");
  const second = continuationIdOf(again);
  assert.notEqual(second, first);
  assert.match(again.stdout, /^Not claimed yet: new messages arrived in #proj:#7 since you last read it\./);
  const record = await journalOf(second);
  assert.deepEqual(record.journal.map((entry) => `${entry.kind}:${entry.id}`), ["step:write", "ask:fresh#1", "step:write#2"]);
  assert.equal(record.pending.askId, "fresh#2");

  const done = await cont(server, second, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.match(done.stdout, /^#proj:#7: claimed$/m);
  assert.equal(server.writes.length, 3);

  const replay = await cont(server, second, "c");
  assert.equal(replay.exitCode, 0, replay.stderr);
  assert.equal(replay.stdout, done.stdout, "the kept outcome, rendered the same way");
  assert.equal(server.writes.length, 3, "no write on a replay");
});

test("as is, then an ordinary failure (someone claimed it meanwhile): today's claim failure, not a hold", async () => {
  const server = fakeServer(1);
  const id = continuationIdOf(await runRaft(CLAIM, server));
  server.then = ok({ results: [{ taskNumber: 7, success: false, reason: "Task already claimed", conflict: {
    kind: "claim_conflict", conflictScope: "implementation_execution",
    blockedActions: ["claim"], unblockedActionExamples: ["comment in thread"],
    currentAssignee: { type: "agent", name: "rook" },
    taskStatus: "in_progress", claimedAt: null, observedAt: "2026-10-26T13:02:00.000Z",
  } }] });
  const run = await cont(server, id, "c");
  assert.equal(run.exitCode, 1);
  assert.match(run.stderr, /CLAIM_CONFLICT/);
  assert.match(run.stderr, /Claim refused — #7 held by @rook/);
  assert.doesNotMatch(run.stdout + run.stderr, /TASK_WRITE_HELD|Held —|New messages arrived/);

  // A refusal outside the 200 body (the task is gone): today's error too.
  const gone = fakeServer(1);
  const goneId = continuationIdOf(await runRaft(["task", "update", `${BOARD}:#7`, "--status", "done"], gone));
  gone.then = { ok: false, status: 404, error: "Task #7 not found", errorCode: "task_not_found", data: null };
  const failed = await cont(gone, goneId, "c");
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stderr, /UPDATE_FAILED/);
  assert.match(failed.stderr, /Task #7 not found/);
});

test("a multi-title create: one question, one journaled step, and every attempt sends the same key", async () => {
  const server = fakeServer(1);
  const run = await runRaft(["task", "create", "--target", BOARD, "--message-id", SOURCE, "--title", "One", "--title", "Two"], server);
  const id = continuationIdOf(run);
  assert.equal((run.stdout.match(/Answer with one of these/g) ?? []).length, 1);
  const record = await journalOf(id);
  assert.deepEqual(record.journal.map((entry) => `${entry.kind}:${entry.id}`), ["step:write"]);

  const done = await cont(server, id, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.match(done.stdout, /#proj:#7/);
  assert.match(done.stdout, /#proj:#8/);
  const keys = server.writes.map((write) => write.body.idempotencyKey);
  assert.equal(keys.length, 2);
  assert.match(String(keys[0]), /^[0-9a-f-]{36}$/);
  assert.equal(keys[1], keys[0], "the create's own key on every attempt");
  assert.equal(server.created.size, 1);
});

test("reviewer isolation keeps today's hold in the pilot: the hold shows no messages, so asking would hold again", async () => {
  const server = fakeServer(1);
  server.withheld = true;
  const run = await runRaft([...CLAIM, "--reviewer-isolation"], server);
  assert.equal(run.exitCode, 1);
  assert.match(run.stderr, /TASK_WRITE_HELD/);
  assert.equal(spansNamed("cli.continuation.created").length, 0);
});

function guidanceEnv(): NodeJS.ProcessEnv {
  const transportDir = path.join(root, "cli-transport", agentId, "launch-1");
  fs.mkdirSync(transportDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(transportDir, "context-generation"), JSON.stringify({ contextId: "ctx-1", reason: "spawn", compactionReported: true, runtime: "claude", writtenAt: "t", passiveAx: true }), { mode: 0o600 });
  return { SLOCK_AGENT_ID: agentId, SLOCK_CLI_TRANSPORT_DIR: transportDir };
}

test("pilot off: first-use guidance is today's hold (GUIDANCE_DELIVERED, run it again), before any request", async () => {
  const env = guidanceEnv();
  const server = fakeServer(1, "off");
  const guided = await runRaft(CLAIM, server, { env });
  assert.equal(guided.exitCode, 1);
  assert.match(guided.stderr, /GUIDANCE_DELIVERED/);
  assert.ok(guided.stdout.startsWith("Not executed: guidance for this command is new to this context. Read it, then run this raft command again unchanged. (GUIDANCE_DELIVERED)\n\nServers with task conversations:"), guided.stdout);
  assert.equal(server.writes.length, 0, "nothing was sent");
  assert.equal(spansNamed("cli.continuation.created").length, 0);
});

test("on: first-use guidance asks whether to run it (exit 10, nothing sent); c sends, and a hold then asks fresh#1 in the same chain", async () => {
  const env = guidanceEnv();
  const server = fakeServer(1);
  const guided = await runRaft(CLAIM, server, { env });
  const id = continuationIdOf(guided);
  assert.equal(guided.stderr, "");
  assert.equal(guided.stdout, [
    "Servers with task conversations:",
    "  --message-id does not claim there: the whole call does nothing and fails with code task_v2_use_create,",
    "  printing what to run instead — for a message that has tasks, one claim per task:",
    "    raft task claim --target \"#channel\" --number <N>",
    "  for a message without a task, create one from it and take it:",
    "    raft task create --target \"#channel\" --message-id <id> --title \"…\" --assignee @you",
    "",
    "Equivalent: raft task claim --help",
    "",
    "Not run yet: the guidance above is new to this context. Read it first.",
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    "  a) Don't run it",
    `     cont ${id} a`,
    "  c) Run it as is",
    `     cont ${id} c`,
    "",
  ].join("\n"));
  assert.equal(server.writes.length, 0, "nothing was sent before the question");
  assert.equal(spansNamed("cli.continuation.created").at(-1)?.attrs.cause, "guidance");

  // Run it: the claim is sent now and held, so the chain asks its second question.
  const held = await cont(server, id, "c");
  const again = continuationIdOf(held);
  assert.ok(held.stdout.startsWith("Not claimed yet: new messages arrived in #proj:#7 since you last read it.\n"), held.stdout);
  assert.ok(held.stdout.includes("  c) Claim it as given\n"), held.stdout);
  assert.equal(server.writes.length, 1);
  const record = await journalOf(again);
  assert.deepEqual(record.journal.map((entry) => entry.id), ["guidance", "write"], "one chain: the guidance answer, then the write");
  assert.equal(record.rootId, (await journalOf(id)).rootId, "the second question is in the guidance question's chain");
  assert.equal(JSON.stringify(record.pending).includes("fresh#1"), true, "paused at fresh#1");

  const done = await cont(server, again, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.match(done.stdout, /^#proj:#7: claimed$/m);
  assert.equal(server.writes.length, 2);
  assert.deepEqual(server.writes[1], server.writes[0], "the identical request");

  // The guidance was delivered when the question was printed: the next claim in this context runs at once.
  const next = await runRaft(CLAIM, fakeServer(0), { env });
  assert.equal(next.exitCode, 0, next.stderr);
  assert.match(next.stdout, /^#proj:#7: claimed$/m);
});

test("on: first-use guidance answered a sends nothing; task create asks the same", async () => {
  const env = guidanceEnv();
  const server = fakeServer(0);
  const id = continuationIdOf(await runRaft(CLAIM, server, { env }));
  const none = await cont(server, id, "a");
  assert.equal(none.exitCode, 0, none.stderr);
  assert.equal(none.stdout, "Not run: nothing was sent.\n");
  assert.equal(server.writes.length, 0);

  const create = WRITES[0];
  const created = await runRaft([...create.argv], server, { env });
  const createId = continuationIdOf(created);
  assert.ok(created.stdout.startsWith("Assignment and status (each applies to every --title):\n"), created.stdout);
  assert.ok(created.stdout.includes("\nEquivalent: raft task create --help\n\nNot run yet: the guidance above is new to this context. Read it first.\n"), created.stdout);
  const done = await cont(server, createId, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.match(done.stdout, create.applied);
  assert.equal(server.writes.length, 1, "not held: one request");
});

test("past its deadline: nothing was applied, so EXPIRED gives the command to run again", async () => {
  for (const [argv, rerun] of [
    [CLAIM, "raft task claim --target '#proj' --number 7"],
    [["task", "create", "--target", BOARD, "--message-id", SOURCE, "--title", "One", "--title", "Two thing"], "raft task create --target '#proj' --message-id aaaaaaaa --title One --title 'Two thing'"],
    [["task", "assign", `${BOARD}:#7`, "@akko", "--reason", "Your call"], "raft task assign --target '#proj' --number 7 --assignee @akko --reason 'Your call'"],
    [["task", "unclaim", `${BOARD}:#7`], "raft task unclaim --target '#proj' --number 7"],
    [["task", "update", `${BOARD}:#7`, "--status", "backlog", "--reason", "after launch"], "raft task update --target '#proj' --number 7 --status backlog --reason 'after launch'"],
    [["task", "amend", `${BOARD}:#7`, "--clear-description"], "raft task amend --target '#proj' --number 7 --clear-description"],
  ] as const) {
    now = T0;
    const server = fakeServer(1);
    const id = continuationIdOf(await runRaft([...argv], server));
    now = T0 + 11 * 60_000;
    const late = await cont(server, id, "c");
    assert.equal(late.exitCode, 1);
    assert.ok(late.stderr.includes(`nothing after its question ran. To start over, run the original command again:\n  ${rerun}\n`), late.stderr);
    assert.equal(server.writes.length, 1, "nothing written");
  }
});
