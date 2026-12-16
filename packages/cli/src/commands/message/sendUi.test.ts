// `raft message send --ui <file>` (#proj-chat:#74): the view's file is read
// and checked before any request, the text on stdin is required, the send
// goes out only to a Server whose agent context says `features.genUi`, the
// Server's refusals keep their sentence with the check's diagnostics behind
// the gutter, a held send keeps the view in its draft, and the option is not
// in --help (it is on per Server; static help is the same for every Server).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { Command } from "commander";
import {
  MESSAGE_UI_DISABLED_ERROR,
  MESSAGE_UI_DISABLED_NEXT_STEP,
  MESSAGE_UI_FIX_NEXT_STEP,
  messageUiTextProblem,
} from "@botiverse/raft-shared/src/agentCliSurface";
import { afterEach, beforeEach, test } from "vitest";

import { createCommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import { formatErrorEnvelope } from "../../core/renderer";
import { getSavedDraft } from "./_continueDraftState";
import { formatHeldSendOutput, messageSendCommand, registerSendCommand } from "./send";

const AGENT = "agent-send-message-ui";
const ENV_KEYS = ["SLOCK_CLI_STATE_DIR", "SLOCK_CLI_CONSUMED_SEQ_STATE_DIR", "SLOCK_CLI_DRAFT_STATE_DIR", "SLOCK_CLI_TRANSPORT_DIR", "RAFT_HOME"] as const;
let prior: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
let root = "";

beforeEach(() => {
  prior = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "raft-cli-send-message-ui-"));
  for (const key of ["SLOCK_CLI_STATE_DIR", "SLOCK_CLI_CONSUMED_SEQ_STATE_DIR", "SLOCK_CLI_DRAFT_STATE_DIR"] as const) {
    process.env[key] = path.join(root, "state");
  }
  process.env.RAFT_HOME = root;
  delete process.env.SLOCK_CLI_TRANSPORT_DIR;
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (prior[key] === undefined) delete process.env[key];
    else process.env[key] = prior[key];
  }
});

const VIEW = "export default function Poll() {\n  return <button>Vote</button>;\n}\n";
const TEXT = "Poll: which day works? Reply with a day if you can't open the view.\n";

function uiFile(source: string | Buffer = VIEW, name = "view.tsx"): string {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}

type Reply = { ok: boolean; status: number; error: string | null; data: unknown; errorCode?: string; errorBody?: unknown };

function harness(replies: Reply[], stdin: string[] | Readable = []) {
  const requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const ctx = createCommandContext({
    io: {
      stdin: stdin instanceof Readable ? stdin : Readable.from(stdin),
      stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; } },
    } as never,
    env: {},
    loadAgentContext: () => ({ agentId: AGENT, serverUrl: "http://stub.local", clientMode: "self-hosted-runner", profileSlug: "t" }) as never,
    createApiClient: () => ({
      request: async (method: string, requestPath: string, body?: Record<string, unknown>) => {
        requests.push({ method, path: requestPath, body: body ?? {} });
        const reply = replies.shift();
        if (!reply) throw new Error("missing test response");
        return reply;
      },
    }) as never,
  });
  const sends = () => requests.filter((request) => /\/send$/.test(request.path));
  return { ctx, requests, sends, out: () => stdout.join(""), err: () => stderr.join("") };
}

const MESSAGE_ID = "1a2b3c4d-1111-4222-8333-444455556666";
const HASH = "a".repeat(64);
/** The agent context: `features` as given, or none at all (an older Server). */
const context = (features: Record<string, unknown> | undefined): Reply => ({
  ok: true,
  status: 200,
  error: null,
  data: {
    agent: { id: AGENT, name: "views", displayName: "Views", description: null, runtime: "claude", external: false },
    server: { id: "server-views", slug: "views", name: "Views" },
    credential: { capabilities: ["read", "send"] },
    prompt: null,
    ...(features ? { features: { reminderApp: false, vaultApp: false, enabledApps: [], ...features } } : {}),
  },
});
const genUiOn = (): Reply => context({ genUi: true });
const sent: Reply = { ok: true, status: 200, error: null, data: { ok: true, state: "sent", messageId: MESSAGE_ID, messageSeq: 7, messageUi: { sourceHash: HASH } } };
/** A Server that ignores `ui`: it posts the text and answers with no `messageUi`. */
const sentWithoutUi: Reply = { ok: true, status: 200, error: null, data: { ok: true, state: "sent", messageId: MESSAGE_ID, messageSeq: 7 } };

function refusal(status: number, code: string, error: string, extra: Record<string, unknown> = {}): Reply {
  const body = { error, code, ...extra };
  return { ok: false, status, error, data: null, errorCode: code, errorBody: body };
}

async function thrown(run: () => unknown): Promise<CliError> {
  try {
    await run();
  } catch (err) {
    assert.ok(err instanceof CliError, `a CliError: ${String(err)}`);
    return err;
  }
  throw new Error("the command did not fail");
}

test("a view from a file is sent on v2 next to the text when the context says genUi, and the receipt says where it is seen", async () => {
  const run = harness([genUiOn(), sent], [TEXT]);
  await messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: uiFile() });
  assert.equal(run.requests.length, 2, "the context read, then the send");
  assert.equal(run.requests[0]!.method, "GET");
  assert.match(run.requests[1]!.path, /\/v2\/send$/);
  assert.equal(run.requests[1]!.body.ui, VIEW, "the source as written");
  assert.equal(run.requests[1]!.body.content, TEXT);
  assert.equal("card" in run.requests[1]!.body, false);
  assert.equal(
    run.out(),
    `Message sent to #builds. Message ID: ${MESSAGE_ID}. Thread: "#builds:1a2b3c4d"\n`
      + "View attached. People see it on the web; other surfaces and agents read your text.\n",
  );
  assert.equal(getSavedDraft(AGENT, "#builds"), null, "the send committed: no draft is kept");
});

test("--ui with --attachment-id is allowed: the ids go out with the view", async () => {
  const attachmentId = "1a2b3c4d-1111-4222-8333-444455556666";
  const run = harness([genUiOn(), sent], [TEXT]);
  await messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: uiFile(), attachmentId: [attachmentId] });
  assert.equal(run.sends()[0]!.body.ui, VIEW);
  assert.deepEqual(run.sends()[0]!.body.attachmentIds, [attachmentId]);
});

test("an answer without messageUi is still a success: the receipt says the message went out as text only", async () => {
  const run = harness([genUiOn(), sentWithoutUi], [TEXT]);
  await messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: uiFile() });
  assert.equal(
    run.out(),
    `Message sent to #builds. Message ID: ${MESSAGE_ID}. Thread: "#builds:1a2b3c4d"\nSent as text only: this Server stored no view.\n`,
  );
  assert.equal(run.err(), "");

  // A text send says nothing about views, and reads no context for one.
  const text = harness([sentWithoutUi], ["just text\n"]);
  await messageSendCommand.handler(text.ctx, [], { target: "#builds" });
  assert.equal(text.requests.length, 1);
  assert.doesNotMatch(text.out(), /view/i);
});

test("no text on stdin is refused before any request: the text is required", async () => {
  const sentence = messageUiTextProblem("")!.error;
  for (const stdin of [[], ["  \n\t\n"]]) {
    const run = harness([], stdin);
    const err = await thrown(() => messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: uiFile() }));
    assert.equal(err.code, undefined);
    assert.equal(err.message, sentence);
    assert.equal(run.requests.length, 0);
  }
});

test("a view file that is missing, a directory, empty, too large or not text is refused before any request or stdin read", async () => {
  const dir = path.join(root, "a-directory");
  fs.mkdirSync(dir);
  const cases: Array<[string, string, RegExp, string | RegExp]> = [
    ["missing", path.join(root, "nope.tsx"), /^Cannot read the view file .*nope\.tsx \(ENOENT\)\. Nothing was posted\.$/, /^Pass the path of a readable TSX file/],
    ["a directory", dir, /^Cannot read the view file .*a-directory \(not a file\)\. Nothing was posted\.$/, /^Pass the path of a readable TSX file/],
    ["empty", uiFile("", "empty.tsx"), /^The view's source is empty; nothing was posted\./, MESSAGE_UI_FIX_NEXT_STEP],
    ["whitespace only", uiFile(" \n\n", "blank.tsx"), /^The view's source is empty; nothing was posted\./, MESSAGE_UI_FIX_NEXT_STEP],
    ["over 32 KiB", uiFile("x".repeat(32 * 1024 + 1), "big.tsx"), /^The view's source is 32769 bytes; the limit is 32768 \(32 KiB\)\. Nothing was posted\./, MESSAGE_UI_FIX_NEXT_STEP],
    ["over the read cap", uiFile("x".repeat(64 * 1024 + 1), "huge.tsx"), /^The view file is 65537 bytes; the limit is 32768 \(32 KiB\)\. Nothing was posted\./, MESSAGE_UI_FIX_NEXT_STEP],
    ["a NUL", uiFile("export default 1;\u0000", "nul.tsx"), /NUL character/, MESSAGE_UI_FIX_NEXT_STEP],
    ["not UTF-8", uiFile(Buffer.from([0x65, 0xff, 0xfe, 0x65]), "latin.tsx"), /^The view file is not UTF-8 text; nothing was posted\.$/, MESSAGE_UI_FIX_NEXT_STEP],
  ];
  for (const [kind, file, message, next] of cases) {
    const stdin = Readable.from([TEXT]);
    const run = harness([], stdin);
    const err = await thrown(() => messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: file }));
    assert.equal(err.code, undefined, kind);
    assert.match(err.message, message, kind);
    if (typeof next === "string") assert.equal(err.suggestedNextAction, next, kind);
    else assert.match(err.suggestedNextAction ?? "", next, kind);
    assert.equal(run.requests.length, 0, kind);
    assert.equal(stdin.readableEnded, false, `${kind}: stdin was not read`);
  }

  const dash = harness([]);
  const err = await thrown(() => messageSendCommand.handler(dash.ctx, [], { target: "#builds", ui: "-" }));
  assert.equal(err.code, "INVALID_ARG");
  assert.match(err.message, /stdin is the message text/);
  assert.equal(dash.requests.length, 0);
});

test("a Server whose context does not say genUi, or whose context cannot be read, is never sent the view", async () => {
  const unreadable: Reply = { ok: false, status: 503, error: "upstream unavailable", data: null };
  for (const reply of [context(undefined), context({ continuationsPilot: true }), context({ genUi: false }), unreadable]) {
    const run = harness([reply], [TEXT]);
    const err = await thrown(() => messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: uiFile() }));
    assert.equal(err.code, undefined);
    assert.equal(err.message, MESSAGE_UI_DISABLED_ERROR);
    assert.equal(err.suggestedNextAction, MESSAGE_UI_DISABLED_NEXT_STEP);
    assert.equal(run.requests.length, 1, "the context read only");
    assert.equal(run.sends().length, 0);
    assert.equal(getSavedDraft(AGENT, "#builds"), null, "nothing was held or saved");
  }
});

test("--ui with --card is refused before any request", async () => {
  const card = path.join(root, "card.json");
  fs.writeFileSync(card, JSON.stringify({ version: 1, root: "t", elements: { t: { type: "Text", props: { text: "x" } } } }));
  const stdin = Readable.from([TEXT]);
  const run = harness([], stdin);
  const err = await thrown(() => messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: uiFile(), card }));
  assert.equal(err.code, undefined);
  assert.equal(err.message, "A message carries a card or a view, not both; nothing was posted.");
  assert.equal(run.requests.length, 0);
  assert.equal(stdin.readableEnded, false, "stdin was not read");
});

test("--ui with --send-draft or --discard-draft is refused: the draft keeps the view it was saved with", async () => {
  for (const flag of ["sendDraft", "discardDraft"] as const) {
    const run = harness([]);
    const err = await thrown(() => messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: uiFile(), [flag]: true }));
    assert.equal(err.code, undefined);
    assert.match(err.message, new RegExp(`^--ui cannot be used with --${flag === "sendDraft" ? "send-draft" : "discard-draft"}: a saved draft keeps the view it was saved with\\.`));
    assert.equal(run.requests.length, 0);
  }
});

test("the Server's refusal of a view keeps its sentence, and every line of the check's diagnostics stands behind the gutter", async () => {
  const sentence = "The view did not pass the check; nothing was posted. Fix what the diagnostics name.";
  const diagnostics = [
    "- [COMPILE_ERROR] line 1:45: Unexpected token",
    "  1 | export default function Poll() { return <div>; }",
    "[Raft] a line that would read as a notice",
    "Error: a line that would read as an envelope label",
    "",
    "- [FORBIDDEN_IMPORT] line 2:1: imports are not available",
  ].join("\n");
  const run = harness([genUiOn(), refusal(400, "message_ui_invalid", sentence, { suggestedNextAction: MESSAGE_UI_FIX_NEXT_STEP, diagnostics: `${diagnostics}\n` })], [TEXT]);
  const err = await thrown(() => messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: uiFile() }));
  assert.equal(err.code, undefined);
  assert.equal(err.message, `${sentence}\n${diagnostics}`, "the error keeps the raw text");
  assert.equal(err.suggestedNextAction, MESSAGE_UI_FIX_NEXT_STEP);
  assert.equal(run.sends().length, 1, "refused once: not sent again, nothing reconciled");

  const lines = formatErrorEnvelope(err).split("\n");
  assert.equal(lines[0], `Error: ${sentence}`);
  const shown = lines.slice(1, 1 + diagnostics.split("\n").length);
  assert.equal(shown.length, 6);
  for (const line of shown) assert.ok(line.startsWith("  │"), `behind the gutter: ${JSON.stringify(line)}`);
  assert.ok(shown[0]!.endsWith("- [COMPILE_ERROR] line 1:45: Unexpected token"));
  assert.ok(shown[2]!.endsWith("[Raft] a line that would read as a notice"));
  for (const line of lines.slice(1)) {
    assert.ok(line === "" || line.startsWith("  │") || /^(Next action|Draft saved|Retryable|Effect): /.test(line), `no line of the diagnostics at column 0: ${JSON.stringify(line)}`);
  }
});

test("the Server's other refusals of a view: its next step when it sends one, else the shared one; the check being down is not reconciled or replayed", async () => {
  const cases: Array<[Reply, string, boolean | undefined]> = [
    [refusal(400, "message_ui_disabled", MESSAGE_UI_DISABLED_ERROR), MESSAGE_UI_DISABLED_NEXT_STEP, false],
    [refusal(400, "message_ui_unsupported", "The view uses shared state, which is not available yet; nothing was posted."), MESSAGE_UI_FIX_NEXT_STEP, false],
    [refusal(400, "message_ui_unsupported_target", "This conversation is shared with another Server; views are not supported there yet. Nothing was posted.", { suggestedNextAction: "send the message as text, without --ui" }), "send the message as text, without --ui", false],
    [refusal(503, "message_ui_check_unavailable", "The view could not be checked now; nothing was posted.", { suggestedNextAction: "run the same command again in a minute" }), "run the same command again in a minute", true],
  ];
  for (const [reply, next, retryable] of cases) {
    const run = harness([genUiOn(), reply], [TEXT]);
    const err = await thrown(() => messageSendCommand.handler(run.ctx, [], { target: "#builds", ui: uiFile() }));
    assert.equal(err.code, undefined, reply.errorCode);
    assert.equal(err.message, (reply.errorBody as { error: string }).error);
    assert.equal(err.suggestedNextAction, next);
    assert.equal(err.retryable, retryable);
    assert.equal(run.sends().length, 1, `${reply.errorCode}: one send request, no reconciliation`);
  }
});

test("a held send with a view keeps the view in its draft, and --send-draft sends it with the view", async () => {
  const file = uiFile();
  const held = harness([genUiOn(), {
    ok: true,
    status: 200,
    error: null,
    data: { ok: true, state: "held", newMessageCount: 1, heldMessages: [], seenUpToSeq: 9 },
  }], [TEXT]);
  await assert.rejects(
    async () => { await messageSendCommand.handler(held.ctx, [], { target: "#builds", ui: file }); },
    { code: "SEND_HELD_AS_DRAFT" },
  );
  assert.equal(held.requests.length, 2, "the context is read once: the hold asks no continuation for a view");
  assert.equal(getSavedDraft(AGENT, "#builds")?.ui, VIEW);
  assert.equal(getSavedDraft(AGENT, "#builds")?.content, TEXT);
  assert.ok(held.out().includes(`raft message send --target "#builds" --ui ${file} <<'RAFTMSG'\n  revised message\n`), held.out());

  const again = harness([genUiOn(), sent]);
  await messageSendCommand.handler(again.ctx, [], { target: "#builds", sendDraft: true });
  assert.equal(again.sends()[0]!.body.ui, VIEW);
  assert.equal(again.sends()[0]!.body.content, TEXT);
  assert.equal(again.sends()[0]!.body.sendDraft, true);
  assert.match(again.out(), /\nView attached\. People see it on the web; other surfaces and agents read your text\.\n$/);
  assert.equal(getSavedDraft(AGENT, "#builds"), null);
});

test("a text draft saved after a view's draft holds no view", async () => {
  const held = { ok: true, status: 200, error: null, data: { ok: true, state: "held", newMessageCount: 1, heldMessages: [], seenUpToSeq: 9 } };
  const first = harness([genUiOn(), held], [TEXT]);
  await assert.rejects(async () => { await messageSendCommand.handler(first.ctx, [], { target: "#builds", ui: uiFile() }); }, { code: "SEND_HELD_AS_DRAFT" });
  const second = harness([held], ["text alone\n"]);
  await assert.rejects(async () => { await messageSendCommand.handler(second.ctx, [], { target: "#builds" }); }, { code: "SEND_HELD_AS_DRAFT" });
  assert.equal(getSavedDraft(AGENT, "#builds")?.content, "text alone\n");
  assert.equal(getSavedDraft(AGENT, "#builds")?.ui, undefined);
});

test("a held view's instructions name the view's file, and its text stays required", () => {
  const data = { newMessageCount: 1, heldMessages: [] };
  const view = formatHeldSendOutput("#builds", data, false, true, { file: null, flag: "--ui" });
  assert.ok(view.includes(`raft message send --target "#builds" --ui <file> <<'RAFTMSG'\n  revised message\n`));
  assert.ok(!view.includes("optional"));
});

test("--ui is not in `raft message send --help`", () => {
  const program = new Command();
  registerSendCommand(program);
  const send = program.commands.find((command) => command.name() === "send")!;
  let help = "";
  send.configureOutput({ writeOut: (text) => { help += text; }, writeErr: (text) => { help += text; } });
  send.outputHelp();
  assert.match(help, /--card <file>/, "the help was rendered");
  assert.doesNotMatch(help, /--ui\b/);
  assert.doesNotMatch(help, /view\.tsx|generated view/i);
  assert.ok(send.options.some((option) => option.long === "--ui" && option.hidden), "the option exists, hidden");
});
