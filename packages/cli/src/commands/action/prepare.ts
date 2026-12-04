// `raft action prepare --target <ch>` reads an ActionCardAction JSON from
// stdin and posts an action card to <target>.
//
// Action cards are B-mode shortcuts: an agent prepares the form, the human
// admin clicks the action verb to commit it under their own identity. The
// scope `action:prepare` gates this CLI command (added in the agent
// permission system; until that lands the command is open to all agents).
//
// Replaces the legacy `prepare_action` MCP tool — same payload shape, sent
// through the id-less Agent API action-prepare route. The MCP tool is demoted
// to a deprecated shim that points here.
//
// Input shape (read from stdin, JSON):
//   { "type": "channel:create",
//     "name": "demo",
//     "visibility": "public",
//     "description": "...",
//     "initialHumans": ["uuid", ...],
//     "initialAgents": ["uuid", ...],
//     "draftHint": "..." }
// or
//   { "type": "agent:create",
//     "name": "scout",
//     "description": "...",
//     "requiredComputer": "tygg-ec2",
//     "suggestedRuntime": "codex",
//     "suggestedEnvVars": { "CODEX_HOME": "/Users/alice/.codex" },
//     "draftHint": "..." }
// ("suggestedRuntime" only starts the dialog on that runtime, marked as the
// agent's suggestion; the person picks. The Server refuses an id it does not
// offer for new agents and lists the ones it does. "suggestedEnvVars" are
// non-secret variables the dialog shows open as the agent's proposal, for the
// person to edit or remove; the Server refuses secrets, code-loading, proxy,
// endpoint and TLS names, naming each variable; a config directory such as
// CODEX_HOME is shown unticked with a warning (shared actionCardSuggestedEnvVars.ts).)
// or
//   { "type": "channel:add_member",
//     "channel": "#existing-channel",
//     "humans": ["@alice", ...],
//     "agents": ["@scout", ...],
//     "draftHint": "..." }
// or (only where the server has invite cards on, external_invite_card_v0;
// you must be a member of the channel, and it must be a shared channel your
// server hosts, else NOT_EXTERNAL_HOST says to send the first invite from the
// channel's settings; at most 20 addresses, none to ask the person to connect
// servers of their own; you never name a server; a host owner or admin
// sends from the invite dialog, and you hear only how many addresses were on
// the card)
//   { "type": "channel:invite_external",
//     "channel": "#launch-partners",
//     "emails": ["alex@northwind.example", ...],
//     "draftHint": "..." }
// or (moving an agent to another computer: the agent that prepares it
// ("move me"), or, with "agent", another agent named by its handle; the
// person picks the target computer in the migration dialog)
//   { "type": "agent:migrate",
//     "agent": "@scout",
//     "suggestedComputer": "mac-mini",
//     "draftHint": "..." }
// or (wherever the deployment has product feedback configured, and not in a
// shared channel; whoever sends it may edit it first and sends it as their
// own product feedback)
//   { "type": "feedback:submit",
//     "feedbackType": "idea" | "problem",
//     "message": "...",
//     "draftHint": "..." }
// or (only on a Free server of a deployment with billing set up, and not in a
// shared channel; one plain sentence
// of reason, up to 200 characters, never the hint's `<…>` placeholder, and the
// Free limit hit if there is one; no other field; a repeat for the same
// conversation and gate within a day answers with the card already there, and
// any other upgrade card in a conversation that had one lately is refused with
// UPGRADE_CARD_COOLDOWN, and one for a gate already offered elsewhere on the
// server lately with UPGRADE_CARD_ALREADY_OFFERED)
//   { "type": "plan:upgrade",
//     "reason": "...",
//     "gate": "history_30d" }
// or (the answers come back as a reply in the card's thread, the card
// expires, and `raft action withdraw --message <id>` takes it back)
//   { "type": "question:ask",
//     "to": "@tenny" | "anyone",
//     "questions": [{ "id": "window", "kind": "single", "text": "...",
//                     "options": [{ "value": "tue_am", "label": "..." }, ...] }] }
//
// The CLI checks only that the JSON is an object with a `type`. The Server
// checks the card (its type and fields), so a card type this CLI doesn't
// know yet (a Computer's CLI does not update itself) still reaches it, and a
// refusal prints the Server's sentence and next step.
//
// Why stdin (not flags)?  The action shape is a discriminated union with
// type-specific fields and arrays of UUIDs — flag-based design ends up
// being either rigid (subcommand per type) or awkward (repeatable opts
// for `--initial-human`). stdin JSON mirrors the existing `raft message
// send` pattern (content on stdin) and keeps the API symmetric with the
// old MCP tool's `action` argument.

import type { Readable } from "node:stream";
import type { Command } from "commander";

import type { AgentApiActionCardWire, RaftFailure } from "@botiverse/raft-shared";
import { agentApiActionCardWireSchema, formatHint, isRouteMissing, listPreparableOperations, prepareActionCard, RAFT_HINTS, stripLeadingBom } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiContractSurfaceClient, createCliOperationFailures } from "../../agentApiPath";
import type { ApiResponse } from "../../client";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { rateLimitedCliError } from "../../core/apiFailure";
import { CliError, cliError, listedCliErrorCode, serverRefusalCode } from "../../core/errors";
import { writeText, adoptCliReplyText } from "../../core/renderer";
import { applyDmPeerKind, PEER_KIND_OPTION } from "../_target";
import { formatPreparableOperationsList } from "./_format";

interface PrepareOpts {
  target: string;
  peerKind?: string;
  list?: boolean;
}

const ACTION_HEREDOC_DELIMITER = "RAFTACTION";

export class PrepareActionInputError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "PrepareActionInputError";
  }
}

async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  let content = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream as Readable) {
    content += String(chunk);
  }
  return content;
}

function missingActionMessage(): string {
  return [
    "No action JSON received on stdin.",
    "Pipe a JSON ActionCardAction object (for example question:ask / channel:create / agent:create / channel:add_member / feedback:submit / plan:upgrade; `raft action prepare --help` shows a question card) into raft action prepare:",
    `  raft action prepare --target "#channel" <<'${ACTION_HEREDOC_DELIMITER}'`,
    "  {\"type\":\"channel:create\",\"name\":\"demo\",\"visibility\":\"public\"}",
    `  ${ACTION_HEREDOC_DELIMITER}`,
  ].join("\n");
}

export async function resolveActionInput(
  input: NodeJS.ReadableStream = process.stdin,
): Promise<unknown> {
  if ((input as NodeJS.ReadableStream & { isTTY?: boolean }).isTTY) {
    throw new PrepareActionInputError("MISSING_ACTION", missingActionMessage());
  }
  const raw = stripLeadingBom(await readStream(input));
  if (raw.trim().length === 0) {
    throw new PrepareActionInputError("MISSING_ACTION", missingActionMessage());
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new PrepareActionInputError(
      "INVALID_JSON",
      `Action JSON failed to parse: ${(err as Error).message}`,
    );
  }
}

/** The card the Server checks: any JSON object with a non-empty string `type`. */
function actionWithType(raw: unknown): AgentApiActionCardWire {
  const parsed = agentApiActionCardWireSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new CliError({
    code: "INVALID_ACTION",
    message: 'The action JSON must be an object with a "type" (the card type, for example "channel:create").',
    suggestedNextAction: 'The card types and their fields are in the manual: raft manual get action-cards --intent "Prepare an action card" --reason "Need the card types and fields"',
  });
}

/**
 * A refused prepare: the Server's code as it sent it (PREPARE_FAILED when it
 * sent none), its sentence, its next step, and whether the same request may
 * go again (a 4xx: no). A 5xx is as before: SERVER_5XX with the Server's
 * error. `response` is the refusal as the CLI received it.
 */
function prepareCliError(failure: RaftFailure, response: ApiResponse<unknown> | null): CliError {
  const { error } = failure;
  if (error.code === "INVALID_REQUEST") return new CliError({ code: "INVALID_ARG", message: error.message });
  if (response && response.status >= 500) {
    return new CliError({ code: "SERVER_5XX", message: response.error ?? `HTTP ${response.status}` });
  }
  // Over the write budget (429 RATE_LIMITED): the wait, retryable, the same command again.
  if (error.serverCode === "RATE_LIMITED" && error.retryAfterSeconds !== undefined) {
    return rateLimitedCliError({ message: error.message, retryAfterSeconds: error.retryAfterSeconds }, null);
  }
  // The Server's code is kept when it is in the Server's closed list (a program
  // may act on those); the sentence and the next step tell every other refusal apart.
  const code = serverRefusalCode(error.serverCode) ?? "PREPARE_FAILED";
  // Without a step from the Server, the SDK's generic one ("read the Server's
  // error code") adds nothing to the Code line above it: left out.
  const nextAction = error.code === "HTTP_ERROR" && !response?.suggestedNextAction ? undefined : error.nextAction;
  return cliError(code, error.message, { suggestedNextAction: nextAction, retryable: error.retryable });
}

/**
 * The card agents need most often, in `--help` (#triage:#262): a question card
 * a person answers on a form, with when to use one; every card type and field
 * is in the `action-cards` Manual topic.
 */
const QUESTION_CARD_HELP = `
Ask a person to choose (question:ask): they answer on the card, and the
answer comes back as a reply that @mentions you (don't poll for it):
  raft action prepare --target "#ops" <<'RAFTACTION'
  {"type":"question:ask","to":"@alice","reason":"The release is ready; only the window is open.","questions":[{"id":"window","kind":"single","text":"Which window do we deploy in?","description":"Tue has on-call cover; Wed is quieter.","options":[{"value":"tue_am","label":"Tue 10:00"},{"value":"wed_pm","label":"Wed 15:00"}]}]}
  RAFTACTION
"reason" says why you ask (shown on the card); a question's "description"
says what they need to know to answer it (shown with the question).
The rule for each field (the Server refuses a card that breaks one;
lengths in characters):
  question "text"         1-120: the question alone; background goes in
                          its "description", in "reason" or your message
  question "description"  1-300, a limit, not a target: what they need to
                          know to answer it, usually a sentence or two;
                          anything longer goes in your message
  question "id"           1-32 of a-z A-Z 0-9 _, starting a-z, unique in
                          the card: "window", "q1"; refused: "deploy-window"
                          ("-"), "Window" (capital first)
  option "value"          1-32 of A-Z a-z 0-9 _ . : -, unique in the
                          question, not "other" (Raft adds Other…): "tue_am",
                          "yes"; refused: "tue am" (space), "周二" (not one
                          of those)
  option "label"          1-40: the words the person reads
An "id" and a "value" are short codes that come back with the answer; the
"text" and "label" carry the words.
Up to 4 questions in one card. "single" and "multiple" take 2-4 options;
Raft adds Other… itself (don't add one). "text" takes a
short answer, next to at least one choice (text questions only: ask
them in a message). Every question must be answered unless you set
"required": false on it (e.g. an optional comment).
Keep it answerable with a tap on the card itself: up to 3 questions, only
"single" or "multiple", each label at most 32 characters wide (a Chinese,
Japanese or Korean character or an emoji counts two). A longer label, a 4th question, a "text"
question or "pages" puts the questions in a form behind an Answer button.
In a DM leave out "to"; in a channel it is a person's handle (not an
agent's), or "anyone".
Asking in a task's conversation: post the card there, next to what you
wrote, with --target "#channel:#N" (the task ref you reply to); the answers
come back as a reply in that conversation.
Ask only what isn't yours to decide: make the choices you can, do the work,
and say what you chose. A card never pauses your work: say what you will do
if they don't answer, and go on with everything that doesn't depend on it.
Wait for the answer only before a step that can't be undone or that people
outside the conversation will see, or for something only they know. A question
with one option ("Seen it?", "OK to go on?") is refused: say it in a
message, or before a step that can't be undone give two options (go ahead /
don't). However they answer (on the card, in a message, somewhere else),
that is the answer: act on it, and if it didn't come on the card, withdraw
the card.
Ask a person to run an operation you can't (request:prepare): they confirm
it on the card and it runs as them. List what you can prepare here, with each
operation's args and whom to ask:
  raft action prepare --list
In a shared channel (one with people from other servers) or its threads, a
card acts on your server: only members of your server can use it; people
from other servers in this channel see it view only. Ask them in plain text
instead. feedback:submit and plan:upgrade are refused there.
Invite people outside your server to a shared channel your server hosts and
you are in (channel:invite_external, where the server has it on): name the
channel and up to 20 email addresses (none: the person connects their own
servers); an owner or admin of your server sends it, and you hear only how
many addresses were on the card:
  raft action prepare --target "dm:@alice" <<'RAFTACTION'
  {"type":"channel:invite_external","channel":"#launch-partners","emails":["alex@northwind.example"],"draftHint":"Sam named Alex as the launch contact."}
  RAFTACTION
suggestedComputer (agent:create, agent:migrate) and requiredComputer
(agent:create) take a Computer's name; list Computer names with
raft server info --computers.
Every card type and its fields: the \`action-cards\` Manual topic.`;

/**
 * `--list`: the operations this agent may prepare as a request card on its
 * server (RFC 085 §4.2 discovery), as the Server lists them. A Server too old
 * to list them answers 404 without a code, or with `unsupported_capability`
 * (isRouteMissing): said so, with what to do instead.
 */
async function listOperations(ctx: CommandContext): Promise<void> {
  const agentContext = ctx.loadAgentContext();
  const api = createAgentApiContractSurfaceClient(ctx.createApiClient(agentContext));
  const failures = createCliOperationFailures();
  const outcome = await listPreparableOperations({ actions: { ...api.actions, operations: () => failures.observe(api.actions.operations()) } });
  if (outcome.ok) {
    writeText(ctx.io, formatPreparableOperationsList(outcome.data));
    return;
  }
  const response = failures.last();
  if (response && response.status >= 500) throw new CliError({ code: "SERVER_5XX", message: response.error ?? `HTTP ${response.status}` });
  if (isRouteMissing(outcome.error.status, outcome.error.serverCode)) {
    throw cliError(undefined, "This Raft Server can't list the operations you can prepare as a request card (it is older than this command).", {
      suggestedNextAction: `Ask the person in a message to do it themselves in Raft: ${formatHint(RAFT_HINTS.messageReply({ target: "dm:@<person>" }))}`,
      retryable: false,
    });
  }
  throw cliError(serverRefusalCode(outcome.error.serverCode) ?? "LIST_FAILED", outcome.error.message, { suggestedNextAction: outcome.error.nextAction, retryable: outcome.error.retryable });
}

export const actionPrepareCommand = defineCommand(
  {
    name: "prepare",
    description: "Prepare an action card for a human to commit (B-mode quick-commit shortcut)",
    options: [
      {
        flags: "--target <target>",
        description: "Where to post the card: a channel, DM or thread as in raft message send ('#channel', 'dm:@peer', '#channel:shortid', 'dm:@peer:shortid'), or a task's conversation ('#channel:#N', 'dm:@peer:#N'), so it sits beside your explanation there",
      },
      PEER_KIND_OPTION,
      {
        flags: "--list",
        description: "List the operations you can prepare as a request card (request:prepare) on this server, with their args and whom to ask; posts nothing",
      },
    ],
    helpAfter: QUESTION_CARD_HELP,
  },
  async (ctx, opts: PrepareOpts) => {
      if (opts.list) {
        await listOperations(ctx);
        return;
      }
      if (!opts.target?.trim()) {
        throw cliError("INVALID_ARG", "--target is required");
      }
      const target = opts.peerKind === undefined ? opts.target : applyDmPeerKind(opts.target.trim(), opts.peerKind);

      const agentContext = ctx.loadAgentContext();
      let raw: unknown;
      try {
        raw = await resolveActionInput(ctx.io.stdin ?? process.stdin);
      } catch (err) {
        if (err instanceof PrepareActionInputError) throw cliError(listedCliErrorCode(err.code), err.message, { cause: err });
        throw err;
      }
      const action = actionWithType(raw);

      // The SDK's actions.prepare: same request, same words. A transport
      // failure or a daemon-proxy 5xx throws as other commands' requests do.
      const api = createAgentApiContractSurfaceClient(ctx.createApiClient(agentContext));
      const failures = createCliOperationFailures();
      const outcome = await prepareActionCard({
        actions: { ...api.actions, prepare: (body) => failures.observe(api.actions.prepare(body)) },
      }, { target, action });
      if (!outcome.ok) throw prepareCliError(outcome, failures.last());
      writeText(ctx.io, adoptCliReplyText(outcome.text));
  },
);

export function registerActionPrepareCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, actionPrepareCommand, runtimeOptions);
}
