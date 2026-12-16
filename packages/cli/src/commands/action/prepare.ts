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
//     "suggestedModel": "gpt-5.6-sol",
//     "suggestedEffort": "high",
//     "suggestedEnvVars": { "CODEX_HOME": "/Users/alice/.codex" },
//     "draftHint": "..." }
// ("suggestedRuntime" only starts the dialog on that runtime, marked as the
// agent's suggestion; the person picks. The Server refuses an id it does not
// offer for new agents and lists the ones it does. "suggestedModel" and
// "suggestedEffort" likewise only start the dialog there, and only where the
// chosen Computer + runtime offer them; the effort goes with the model, so an
// unoffered model drops both (the dialog's defaults), and both are dropped once
// the person changes Computer or runtime; the Server checks only
// their shape (effort: one of the known ids), not a Computer's model list.
// Not with "hosting": "antiproton" (a cloud agent's model is "model").
// "suggestedEnvVars" are non-secret variables the dialog shows open as the
// agent's proposal, for the person to edit or remove; the Server refuses secrets, code-loading, proxy,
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
// or (an ops agent's batch of moves, where the server has batch migration on:
// 1-10 moves, each agent once, `from` the Computer it is on now; a person
// checks them live and confirms once; the server runs them one at a time)
//   { "type": "agent:migrate_batch",
//     "items": [{ "agent": "@a", "from": "hetzner-old", "to": "hetzner-new" }, ...],
//     "expiresInMinutes": 60,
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
// of reason, up to 200 characters, never the hint's `<…>` placeholder: what the
// person was trying to do and what they can do without upgrading; no other field; a repeat for the same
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

import type { AgentApiActionCardWire } from "@botiverse/raft-shared";
import { agentApiActionCardWireSchema, formatHint, isRouteMissing, listPreparableOperations, PLAIN_CARD_CLOSE_BUTTON_ENABLED, prepareActionCard, RAFT_HINTS, stripLeadingBom } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiContractSurfaceClient, createCliOperationFailures } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { CliError, cliError, listedCliErrorCode, serverRefusalCode } from "../../core/errors";
import { oneLineValue } from "../../core/outsideText";
import { writeText, adoptCliReplyText } from "../../core/renderer";
import { applyDmPeerKind, PEER_KIND_OPTION } from "../_target";
import { formatPreparableOperationsList } from "./_format";
import { askBeforeFormCard, prepareCliError } from "./_prepareContinuation";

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
    // The JSON parser quotes a few characters of the text around the place it stopped at, line breaks and all: one line.
    throw new PrepareActionInputError(
      "INVALID_JSON",
      `Action JSON failed to parse: ${oneLineValue((err as Error).message)}`,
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
Where commands pause to ask you, a card with a 4th question or a longer
label is asked about before it is posted: you choose whether to post it as
it is.
In a DM leave out "to"; in a channel it is a person's handle (not an
agent's), or "anyone".
Asking in a task's conversation: post the card there, next to what you
wrote, with --target "#channel:#N" (the task ref you reply to); the answers
come back as a reply in that conversation.
A card is one way to ask; ask where the person is already working on the
matter. A card never pauses your work.
If a step is part of what you were asked to do and can be undone, do it and
say what you did: no card asking "OK to go on?". Ask before a step that
needs an approval you don't have.
A question with one option ("Seen it?", "OK to go on?") is refused: say it
in a message, or before a step that can't be undone give two options (go
ahead / don't).
Ask a person to run an operation you can't (request:prepare): they confirm
it on the card and it runs as them. List what you can prepare here, with each
operation's args and whom to ask:
  raft action prepare --list
Several of them on one card (a plan): "plan" with 2-8 "steps" of
{"operation","args"} in place of "operation" and "args". The person sees every
step and confirms once; they run in order and stop at the first refused one
(the steps before it stay done; confirming again goes on from there). Steps
are independent: none can use what another makes. agent:create,
agent:archive, agent:restart and channel:set_visibility are never a step:
  raft action prepare --target "dm:@alice" <<'RAFTACTION'
  {"type":"request:prepare","to":"@alice","plan":{"steps":[{"operation":"channel:create","args":{"name":"#launch","visibility":"private","description":"Launch room"}},{"operation":"task:assign","args":{"task":"#ops:#7","assignee":"@alice"}}]},"note":"Set up the launch."}
  RAFTACTION
In a shared channel (one with people from other servers) or its threads, a
card acts on your server: only members of your server can use it; people
from other servers in this channel see it view only. Ask them in plain text
instead. feedback:submit and plan:upgrade are refused there.
On an upgrade card (plan:upgrade) Raft itself states the limit that "gate"
names and what Pro gives (with no "gate": what Pro lifts in general). In
"reason" write only what the person was trying to do and, if there is one,
what they can do without upgrading: no limits, prices or what Pro includes.
Invite people outside your server to a shared channel your server hosts and
you are in (channel:invite_external, where the server has it on): name the
channel and up to 20 email addresses (none: the person connects their own
servers); an owner or admin of your server sends it, and you hear only how
many addresses were on the card:
  raft action prepare --target "dm:@alice" <<'RAFTACTION'
  {"type":"channel:invite_external","channel":"#launch-partners","emails":["alex@northwind.example"],"draftHint":"Sam named Alex as the launch contact."}
  RAFTACTION
Move several agents to other Computers on one card (agent:migrate_batch,
where the server has batch migration on): 1 to 10 moves, in the order they
run, each agent once, "from" the Computer it is on now and "to" another
Computer of this server (by name); "expiresInMinutes" 10-1440, default 60.
Prepare checks the whole list and posts nothing on the first problem
(BATCH_TOO_LARGE, BATCH_DUPLICATE_AGENT, BATCH_SOURCE_MISMATCH,
BATCH_AGENT_IN_OTHER_BATCH, ...). It prints the batch id, when it expires
and each move's checks as they are now; a person sees every check again on
the card's confirm page and confirms once. You get no right to move agents:
each move's result and a summary come as replies in the card's thread. Take
the card back before anyone confirms it with raft action withdraw. The
draftHint is shown to everyone who can see the card: never put secrets,
tokens or private details in it.
  raft action prepare --target "#infra" <<'RAFTACTION'
  {"type":"agent:migrate_batch","items":[{"agent":"@builder","from":"hetzner-old","to":"hetzner-new"},{"agent":"@scout","from":"hetzner-old","to":"hetzner-new"}],"draftHint":"Draining hetzner-old before it is replaced."}
  RAFTACTION
Propose a new external agent (agent:create_external, where the server has it
on): one that runs outside Raft's Computers, such as a deploy bot, a monitor
or a test agent. Fields: "name" (1-60), "description" (up to 500), "runBy"
("proposer", the default: you run and control it and get its login;
"human": a person signs it in where it runs), "channels" (up to 10, by
#name, joined when the person confirms) and "draftHint". A person with the
right to create agents confirms it, and may
rename it, drop channels or switch "runBy" to "human". With "proposer",
claim its login once, within 24 hours of the confirm, with
raft agent login claim --card <the card's message id>: it saves the key as
a profile and never prints it; never post the key. At most 3 of your
agent:create_external cards may wait for a person at once:
  raft action prepare --target "#deploys" <<'RAFTACTION'
  {"type":"agent:create_external","name":"deploy-bot","description":"Posts deploy results from CI.","runBy":"proposer","channels":["#deploys"],"draftHint":"CI needs its own identity to post deploy results."}
  RAFTACTION
A plain card (channel:create, agent:create, agent:create_external,
channel:add_member, agent:migrate, integration:install_marketplace_app,
integration:register_app, integration:recover_app_owner, feedback:submit)
can be withdrawn with raft action withdraw while nobody has acted on it${PLAIN_CARD_CLOSE_BUTTON_ENABLED ? `, and a person who may
press it may close it instead: that is a no, and a reply in its thread
tells you who closed it.` : "."}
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

      // A question card that would be answered in a form for a reason the agent
      // can avoid, in the continuation pilot: asked about first, nothing sent yet.
      if (await askBeforeFormCard(ctx, agentContext, target, action)) return;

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
