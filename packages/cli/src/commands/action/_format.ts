import type { AgentApiActionListResponse, AgentApiActionOperationsResponse, AgentApiActionViewResponse, RaftQuestionWithdrawal } from "@botiverse/raft-shared";
import { formatAgentActionCardList, formatAgentActionCardView, formatAgentQuestionAnsweredFirst, formatAgentQuestionWithdrawn, formatPreparableOperations } from "@botiverse/raft-shared/src/agentCliSurface";

import { axSurface } from "../../core/renderer";

// The text lives in `@botiverse/raft-shared` (`agentOps/actions.ts`) so the
// SDK's `actions.withdraw` returns the same bytes; this file keeps the
// axSurface registrations and their examples.

const CARD = "1a2b3c4d-1111-4222-8333-444455556666";
const ACTION = {
  type: "question:ask",
  ref: "deploy-1",
  addressee: { kind: "user", userId: "00000000-0000-4000-8000-000000000001", handle: "tenny" },
  expiresAt: "2026-10-31T16:00:00.000Z",
  questions: [
    { id: "window", kind: "single", text: "Which window do we deploy in?", options: [{ value: "tue_am", label: "Tue 10:00" }, { value: "wed_pm", label: "Wed 15:00" }] },
    { id: "notes", kind: "text", text: "Anything I should watch for?", required: false },
  ],
};

export const formatQuestionCardWithdrawn = axSurface(
  "Receipt of `raft action withdraw`: the question, request or batch migration card was withdrawn (or already was), and who can no longer answer or confirm it.",
  (withdrawal: Pick<RaftQuestionWithdrawal, "messageId" | "alreadyWithdrawn" | "metadata">): string => formatAgentQuestionWithdrawn(withdrawal),
  {
    examples: [
      { title: "withdrawn", args: [{ messageId: CARD, alreadyWithdrawn: false, metadata: { kind: "action-card", state: "withdrawn", action: ACTION } }] },
      { title: "already withdrawn, asked anyone", args: [{ messageId: CARD, alreadyWithdrawn: true, metadata: { kind: "action-card", state: "withdrawn", action: { ...ACTION, addressee: { kind: "anyone" } } } }] },
      { title: "batch migration card withdrawn", args: [{ messageId: CARD, alreadyWithdrawn: false, metadata: { kind: "action-card", state: "withdrawn", action: { type: "agent:migrate_batch" } } }] },
    ],
  },
);

export const formatQuestionCardAnsweredFirst = axSurface(
  "`raft action withdraw` on a question card answered first (ALREADY_ANSWERED): nothing was withdrawn; the answers, as the card's result reply lists them.",
  (messageId: string, metadata: unknown): string => formatAgentQuestionAnsweredFirst(messageId, metadata),
  {
    examples: [{
      args: ["1a2b3c4d", {
        kind: "action-card",
        state: "executed",
        action: ACTION,
        result: {
          kind: "question-answers",
          ref: "deploy-1",
          answeredBy: { userId: "00000000-0000-4000-8000-000000000001", handle: "tenny" },
          answeredAt: "2026-10-30T09:12:00.000Z",
          answers: { window: { kind: "choice", selected: ["tue_am"], other: "or Thu early" }, notes: { kind: "skipped" } },
        },
      }],
    }],
  },
);

const OPERATIONS: AgentApiActionOperationsResponse = {
  enabled: true,
  operations: [
    {
      operation: "agent:start",
      summary: "Start a stopped agent on the Computer it is assigned to.",
      args: [{ name: "agent", description: "the agent's handle, as `raft server info --agents` lists it", required: true }],
      confirmer: "any server member except a guest",
      personSees: { title: "Start <agent>", button: "Start agent" },
      example: { agent: "@builder" },
    },
    {
      operation: "channel:remove_admin",
      summary: "Make a channel admin an ordinary member of the channel (never the other way).",
      args: [
        { name: "channel", description: "the channel, as #name", required: true },
        { name: "member", description: "the channel admin's handle (@name; @name~human or @name~agent when a person and an agent share it)", required: true },
      ],
      confirmer: "a server owner or admin, or a channel admin of that channel (on a joint channel, an owner or admin of its host server)",
      personSees: { title: "Remove channel admin from <member> in <channel>", button: "Remove channel admin" },
      example: { channel: "#ops", member: "@alice" },
    },
  ],
};

export const formatPreparableOperationsList = axSurface(
  "Output of `raft action prepare --list`: the operations this agent may prepare as a request card (request:prepare) on its server, their args, whom to ask and what the person sees, ending with the command that prepares one; or, with none, what to do instead.",
  (data: AgentApiActionOperationsResponse): string => formatPreparableOperations(data),
  {
    examples: [
      { title: "listed", args: [OPERATIONS] },
      { title: "request cards off", args: [{ enabled: false, operations: [] }] },
    ],
  },
);

const NOW = Date.parse("2026-10-30T12:00:00.000Z");
const LISTED: AgentApiActionListResponse = {
  cards: [
    { messageId: CARD, shortId: "1a2b3c4d", type: "question:ask", conversation: "#general", state: "open", waitsOn: "@tenny", createdAt: "2026-10-30T09:00:00.000Z", withdrawable: true },
    { messageId: "99990000-1111-4222-8333-444455556666", shortId: "99990000", type: "channel:create", conversation: "#ops:5e6f7a8b", state: "on hold", waitsOn: "the move of its conversation", createdAt: "2026-10-28T09:00:00.000Z", withdrawable: false },
    { messageId: "abcd0000-1111-4222-8333-444455556666", shortId: "abcd0000", type: "request:prepare", conversation: null, state: "open", createdAt: "2026-10-20T09:00:00.000Z", withdrawable: true },
  ],
};

export const formatActionCardList = axSurface(
  "Output of `raft action list`: one line per open action card of this agent's (short id, type, where, state, whom it waits on, age, and its withdraw command when it has one), then the next page's command or the one that shows a card; or a sentence saying there are none.",
  (data: AgentApiActionListResponse, request: { target?: string; before?: string }, now: number): string => formatAgentActionCardList(data, request, { now }),
  {
    examples: [
      { title: "listed, last page", args: [LISTED, {}, NOW] },
      { title: "one conversation's, more on the next page", args: [{ cards: LISTED.cards.slice(0, 1), nextBefore: CARD }, { target: "#general" }, NOW] },
      { title: "none", args: [{ cards: [] }, {}, NOW] },
      { title: "an empty page with more after it", args: [{ cards: [], nextBefore: CARD }, {}, NOW] },
      { title: "none in one conversation", args: [{ cards: [] }, { target: "#general" }, NOW] },
    ],
  },
);

const ANSWERED_VIEW: AgentApiActionViewResponse = {
  messageId: CARD,
  shortId: "1a2b3c4d",
  readable: true,
  open: false,
  withdrawable: true,
  type: "question:ask",
  conversation: "#general",
  state: "answered",
  sentence: "@tenny answered it.",
  waitsOn: null,
  createdAt: "2026-10-30T09:00:00.000Z",
  endedAt: "2026-10-30T09:12:00.000Z",
  endedBy: "@tenny",
  result: null,
  metadata: {
    kind: "action-card",
    state: "executed",
    action: ACTION,
    result: {
      kind: "question-answers",
      ref: "deploy-1",
      answeredBy: { userId: "00000000-0000-4000-8000-000000000001", handle: "tenny" },
      answeredAt: "2026-10-30T09:12:00.000Z",
      answers: { window: { kind: "choice", selected: ["tue_am"] }, notes: { kind: "text", text: "Watch the queue depth." } },
    },
  },
};

export const formatActionCardView = axSurface(
  "Output of `raft action view <id>`: one of this agent's action cards (type, where, state and one sentence, whom it waits on, when it was made and ended and by whom, its answers or result), ending with its withdraw command while open, else the read of its thread; where the agent can no longer read the card's conversation, its state word only.",
  (data: AgentApiActionViewResponse): string => formatAgentActionCardView(data),
  {
    examples: [
      { title: "answered question card", args: [ANSWERED_VIEW] },
      {
        title: "open question card",
        args: [{ ...ANSWERED_VIEW, open: true, state: "open", sentence: "It waits for @tenny to answer it.", waitsOn: "@tenny", endedAt: null, endedBy: null, metadata: { kind: "action-card", state: "prepared", action: ACTION } }],
      },
      {
        title: "a card that ran, in a thread",
        args: [{ messageId: "99990000-1111-4222-8333-444455556666", shortId: "99990000", readable: true, open: false, withdrawable: false, type: "channel:create", conversation: "#ops:5e6f7a8b", state: "done", sentence: "@tenny pressed it, and it ran with their permissions.", waitsOn: null, createdAt: "2026-10-28T09:00:00.000Z", endedAt: "2026-10-28T10:00:00.000Z", endedBy: "@tenny", result: "created channel #launch (id 5f6a7b8c)" }],
      },
      { title: "conversation no longer readable, still open", args: [{ messageId: CARD, shortId: "1a2b3c4d", readable: false, open: true, withdrawable: true, state: "open" }] },
    ],
  },
);
