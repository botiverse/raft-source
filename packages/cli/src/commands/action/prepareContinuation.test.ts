// The continuation pilot for `raft action prepare` of a question card that
// would be answered in a form behind an Answer button for a reason the agent
// can avoid (the Server's continuations_pilot_v0 flag and a Claude runtime,
// the same gate as `raft message send`), through the real `raft` program
// against a fake Server. Off, the card is posted and the receipt says why it
// went to the form (today's text); on, the command asks before anything is
// sent: don't post it (a) or post it as it is (c: posted once, journaled).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import type { AgentContext } from "../../auth/env";
import { CliExit } from "../../core/errors";
import { buildRaftProgram } from "../../program";

const T0 = Date.UTC(2026, 10, 27, 10, 0);
const PROGRAM = { name: "raft", version: "1.0.0" };
const CARD_ID = "1a2b3c4d-1111-4222-8333-444455556666";

let root = "";
let agents = 0;
let agentId = "";
const savedEnv = { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "raft-cli-prepare-continuation-"));
  process.env.SLOCK_CLI_STATE_DIR = path.join(root, "state");
  process.env.RAFT_HOME = path.join(root, "home");
  agentId = `agent-prepare-continuation-${++agents}`;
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
type Prepare = { target?: string; action?: Record<string, unknown>; idempotencyKey?: string };

/** The Server posts every card it is sent (one per idempotency key), or refuses them all with `refusal`. */
function fakeServer(pilot: PilotFlag = "on", refusal?: { error: string; suggestedNextAction: string }) {
  const server = {
    prepares: [] as Prepare[],
    request: async (_method: string, pathname: string, body?: unknown) => {
      if (pathname === "/internal/agent-api/context") {
        return {
          ok: true, status: 200, error: null, errorCode: null,
          data: {
            agent: { id: agentId, name: "pilot", displayName: "Pilot", description: null, runtime: "claude", external: false },
            server: { id: "server-pilot", slug: "pilot", name: "Pilot" },
            credential: { capabilities: ["read", "send"] },
            prompt: null,
            ...(pilot === "older-server" ? {} : { features: { reminderApp: false, vaultApp: false, enabledApps: [], ...(pilot === "on" ? { continuationsPilot: true } : {}) } }),
          },
        };
      }
      assert.match(pathname, /prepare-action$/);
      const prepare = body as Prepare;
      server.prepares.push(prepare);
      if (refusal) return { ok: false, status: 400, error: refusal.error, errorCode: "INVALID_ACTION", suggestedNextAction: refusal.suggestedNextAction, data: null };
      return {
        ok: true, status: 200, error: null,
        data: {
          messageId: CARD_ID,
          metadata: { kind: "action-card", state: "prepared", action: { ...prepare.action, addressee: { kind: "user", userId: "00000000-0000-4000-8000-000000000001", handle: "tenny" }, expiresAt: "2026-10-31T16:00:00.000Z" } },
        },
      };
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

async function runRaft(argv: string[], server: Server, options: { runtime?: string; stdin?: string } = {}): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = buildRaftProgram({
    io: {
      stdin: Readable.from(options.stdin === undefined ? [] : [options.stdin]),
      stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; } },
    },
    env: {
      SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR,
      RAFT_HOME: process.env.RAFT_HOME,
      RAFT_CURRENT_RUNTIME: options.runtime ?? "claude",
    },
    now: () => T0,
    loadAgentContext: agentContext,
    createApiClient: () => ({ request: server.request }) as never,
    continuations: { program: PROGRAM, now: () => T0, stdinWindowMs: 50 },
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

const prepare = (server: Server, card: unknown, options: { runtime?: string } = {}) =>
  runRaft(["action", "prepare", "--target", "#ops"], server, { ...options, stdin: JSON.stringify(card) });
const cont = (server: Server, id: string, choice: string) => runRaft(["__continue", id, choice], server);

function continuationIdOf(run: Run): string {
  assert.equal(run.exitCode, 10, run.stderr || run.stdout);
  const id = /\(continuation ([0-9a-z]{10}), expires at/.exec(run.stdout)?.[1];
  assert.ok(id, run.stdout);
  return id;
}

const choice = (id: string, label = "Tue 10:00") => ({ id, kind: "single", text: `Which ${id}?`, options: [{ value: "a", label }, { value: "b", label: "Wed 15:00" }] });
const card = (questions: unknown[], more: Record<string, unknown> = {}) => ({ type: "question:ask", to: "@tenny", questions, ...more });

const WIDE = "x".repeat(33);
const FOUR = card([choice("q1"), choice("q2"), choice("q3"), choice("q4")]);
const WIDE_LABEL = card([choice("q1", WIDE)]);
const FOUR_REASONS = "it has 4 questions (at most 3)";
const WIDE_REASONS = `option "${WIDE}" is 33 characters wide (at most 32; a Chinese, Japanese or Korean character or an emoji counts two)`;

const RECEIPT_HEAD = `Question card posted to #ops as message ${CARD_ID} (short 1a2b3c4d), asking @tenny.\nWhen they answer, the answers arrive as a reply in the card's thread that @mentions you; you do not need to poll. It expires 2026-10-31 16:00 UTC; if nobody answers by then, a reply tells you, and an answer after that still reaches you.\nIf you no longer need the answers, withdraw it with: raft action withdraw --message 1a2b3c4d\n`;
const formLine = (reasons: string, tail: string) => `They answer it in a form behind its Answer button, not with one tap on the card, because ${reasons}. ${tail}\n`;
const ADVICE = "The card is fine as posted; next time, keep within those limits so they can answer with one tap.";

const question = (id: string, reasons: string) => [
  `Not posted yet: this card would be answered in a form behind an Answer button, not with one tap, because ${reasons}.`,
  `Answer with one of these (continuation ${id}, expires at 10:10 UTC):`,
  "  a) Don't post it (shorten it, or ask where the person is already working on this)",
  `     cont ${id} a`,
  "  c) Post it as it is",
  `     cont ${id} c`,
  "",
].join("\n");

test("on: a card with 4 questions, or with a label too wide, is asked about before anything is sent", async () => {
  for (const [asked, reasons] of [[FOUR, FOUR_REASONS], [WIDE_LABEL, WIDE_REASONS]] as const) {
    const server = fakeServer();
    const run = await prepare(server, asked);
    const id = continuationIdOf(run);
    assert.equal(run.stderr, "");
    assert.equal(run.stdout, question(id, reasons));
    assert.deepEqual(server.prepares, [], "nothing sent before the question");
  }
});

test("on: the question names every reason, the ones the agent chose too, when one of them can be avoided", async () => {
  const server = fakeServer();
  const run = await prepare(server, card([choice("q1", WIDE), { id: "why", kind: "text", text: "Why?" }]));
  assert.equal(run.stdout, question(continuationIdOf(run), `question "why" is a text question; ${WIDE_REASONS}`));
  assert.deepEqual(server.prepares, []);
});

test("on: a posts nothing", async () => {
  const server = fakeServer();
  const id = continuationIdOf(await prepare(server, FOUR));
  const none = await cont(server, id, "a");
  assert.equal(none.exitCode, 0, none.stderr);
  assert.equal(none.stdout, "Not posted: nothing was sent.\n");
  assert.deepEqual(server.prepares, []);
  assert.deepEqual(await cont(server, id, "a"), none, "the same answer again: the same output");
  assert.deepEqual(server.prepares, []);
});

test("on: c posts the card once, as given; the receipt keeps the reasons and drops the advice; the same answer again posts nothing", async () => {
  const server = fakeServer();
  const id = continuationIdOf(await prepare(server, FOUR));
  const done = await cont(server, id, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.equal(done.stdout, RECEIPT_HEAD + formLine(FOUR_REASONS, "The card is fine as posted."));
  assert.equal(server.prepares.length, 1);
  assert.equal(server.prepares[0]?.target, "#ops");
  // The card as the command sends it outside the pilot: the same request body.
  const plain = fakeServer("off");
  await prepare(plain, FOUR);
  assert.deepEqual(server.prepares[0]?.action, plain.prepares[0]?.action);
  assert.deepEqual((server.prepares[0]?.action as { questions: Array<{ id: string }> }).questions.map((q) => q.id), ["q1", "q2", "q3", "q4"]);
  assert.ok(server.prepares[0]?.idempotencyKey, "sent under the step's idempotency key");

  const again = await cont(server, id, "c");
  assert.deepEqual(again, done);
  assert.equal(server.prepares.length, 1, "posted once");
});

test("on: c, and the Server refuses the card: its refusal as the command prints it, the same again", async () => {
  const server = fakeServer("on", { error: "The card was refused: @tenny is not in #ops.", suggestedNextAction: "Ask someone who is in the channel." });
  const id = continuationIdOf(await prepare(server, FOUR));
  const refused = await cont(server, id, "c");
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.stderr, "Error: The card was refused: @tenny is not in #ops.\nCode: PREPARE_FAILED\nRetryable: no\nNext action: Ask someone who is in the channel.\n");
  assert.deepEqual(await cont(server, id, "c"), refused);
  assert.equal(server.prepares.length, 1);
});

test("on: no question for a card answered on the card, for one that goes to the form by the agent's own choice (pages, a text question), or for another card type", async () => {
  const text = card([choice("q1"), { id: "why", kind: "text", text: "Why?" }]);
  const pages = card([choice("q1"), choice("q2")], { pages: [["q1", "q2"]] });
  for (const [label, sent, line] of [
    ["inline", card([choice("q1"), choice("q2"), choice("q3")]), ""],
    ["text", text, formLine("question \"why\" is a text question", "The card is fine as posted.")],
    ["pages", pages, formLine("it sets \"pages\"", "The card is fine as posted.")],
  ] as const) {
    const server = fakeServer();
    const run = await prepare(server, sent);
    assert.equal(run.exitCode, 0, `${label}: ${run.stderr}`);
    assert.equal(run.stdout, RECEIPT_HEAD + line, label);
    assert.equal(server.prepares.length, 1, label);
  }
  const server = fakeServer();
  const other = await prepare(server, { type: "channel:create", name: "demo", visibility: "public" });
  assert.equal(other.exitCode, 0, other.stderr);
  assert.match(other.stdout, /^Action card posted to #ops /);
});

test("on: a question card that can't be read here is sent as before, for the Server to refuse", async () => {
  const server = fakeServer("on", { error: "The card was refused: a question id must start with a lowercase letter.", suggestedNextAction: "Fix the id and prepare it again." });
  const run = await prepare(server, card([choice("Q-1"), choice("q2"), choice("q3"), choice("q4")]));
  assert.equal(run.exitCode, 1);
  assert.match(run.stderr, /^Error: The card was refused: a question id must start with a lowercase letter\./);
  assert.equal(server.prepares.length, 1, "it reached the Server");
});

test("pilot off, an older Server, another runtime: posted as today, and the receipt says why it went to the form and what to do next time", async () => {
  for (const [label, server, runtime] of [["off", fakeServer("off"), "claude"], ["older-server", fakeServer("older-server"), "claude"], ["codex", fakeServer("on"), "codex"]] as const) {
    const run = await prepare(server, FOUR, { runtime });
    assert.equal(run.exitCode, 0, `${label}: ${run.stderr}`);
    assert.equal(run.stdout, RECEIPT_HEAD + formLine(FOUR_REASONS, ADVICE), label);
    assert.equal(server.prepares.length, 1, label);
  }
});
