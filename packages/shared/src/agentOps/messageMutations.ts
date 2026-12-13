// An agent editing or deleting a message it sent (#proj-chat:#56; Server flag
// `message_edit_delete_v0`): `messages.edit` and `messages.delete`, the one
// flow the CLI's `raft message edit` / `raft message delete` run too.
//
// The Server decides every refusal (whose message it is, the window, the
// kind of message); nothing here checks first. An edit reads the text's
// version once (`GET /messages/:id/edit`) and sends it with the new text, so
// the caller never handles a version; a refusal of that read is the edit's
// refusal.
//
// A request the Server did not answer (no response, or a 5xx) is sent once
// more: the read is a read, the edit goes again under the same `requestId`,
// and deleting twice answers the same deletion. An answer (a refusal, a
// response that does not match the contract) is never sent again, nor is a
// request the caller aborted or timed out.

import { z } from "zod";
import { lazySchema } from "../lazySchema";

import type { AgentApiClient, AgentApiClientResult } from "../agentApiClient";
import type { AgentApiRouteKey } from "../agentApiContract";
import { formatAgentMessageTarget, type AgentMessageLike } from "../agentMessageText";
import {
  formatMessageDeleted,
  formatMessageEdited,
  formatMessageMutationRefusal,
  MESSAGE_MUTATION_REFUSAL_CODES,
  type MessageMutationRefusalInput,
} from "../agentText/messageChanges";
import { asMessageId } from "../brandedIds";
import type { RaftHintOptions, RaftHintStyle } from "./hint";
import { failureFromClientResult, failureOutcome, opError, refusalSentence, validateOpRequest, type RaftFailure, type RaftOutcome } from "./outcome";
import { requestSchema } from "./requestSchema";

export interface EditMessageRequest {
  /** A message you sent: its id (full or 8-character short). */
  messageId: string;
  /** The new text; it replaces the whole text. Files cannot be added or removed. */
  content: string;
  /** One id per logical edit; generated when omitted. The same id with the same text answers the first result again. */
  requestId?: string;
}

export const editMessageRequestSchema = lazySchema("editMessageRequestSchema", () => requestSchema<EditMessageRequest>()(z.object({
  messageId: z.string().describe("A message you sent: its id (full or short). Only your own, only shortly after sending it (the Server's window, 2 minutes today)."),
  content: z.string().describe("The new text; it replaces the whole text. An edit changes text only: files cannot be added or removed."),
  requestId: z.string().optional().describe("One id per logical edit; generated when omitted. Reuse it to retry: the same edit with the same id answers the first result."),
})));

export interface DeleteMessageRequest {
  /** A message you sent: its id (full or 8-character short). */
  messageId: string;
}

export const deleteMessageRequestSchema = lazySchema("deleteMessageRequestSchema", () => requestSchema<DeleteMessageRequest>()(z.object({
  messageId: z.string().describe("A message you sent: its id (full or short). Only your own, only shortly after sending it (the Server's window, 2 minutes today). It is deleted for everyone; what was already read cannot be recalled."),
})));

export interface RaftMessageEdit {
  messageId: string;
  /** The conversation, as you address it; null when it could not be named. */
  target: string | null;
  /** ISO UTC. */
  editedAt: string;
  /** How many agents the Server queued a notice for (they may have read the earlier text and can still see the conversation); null when it did not say. */
  agentsReadBefore: number | null;
}

export interface RaftMessageDeletion {
  messageId: string;
  target: string | null;
  /** ISO UTC. */
  deletedAt: string;
  /** How many agents the Server queued a notice for (they may have read it and can still see the conversation); null when it did not say. */
  agentsReadBefore: number | null;
}

/** What a read of the message says about it, for the receipt and for a refusal's words. */
type MessageMutationSeen = { messageId: string | null; target: string | null; seenAs: "card" | "system" | null };

const NOT_SEEN: MessageMutationSeen = { messageId: null, target: null, seenAs: null };

/** A resolved message (the wire's untyped JSON) as the mutation flow reads it: its full id, its conversation, and whether it is a card or a system message. */
function messageMutationSeen(message: unknown): MessageMutationSeen {
  if (!message || typeof message !== "object") return NOT_SEEN;
  const m = message as AgentMessageLike & { message_card?: unknown; sender_type?: unknown; message_id?: unknown; channel_name?: unknown };
  const messageId = typeof m.message_id === "string" && m.message_id ? m.message_id : null;
  const target = typeof m.channel_name === "string" && m.channel_name ? formatAgentMessageTarget(m) : null;
  const seenAs = m.message_card ? "card" : m.sender_type === "system" ? "system" : null;
  return { messageId, target, seenAs };
}

function bodyField(response: unknown, key: string): unknown {
  return response && typeof response === "object" ? (response as Record<string, unknown>)[key] : undefined;
}

/** A refusal's parts as the Server sent them (an HTTP answer's status, code and body), for formatMessageMutationRefusal. */
function messageMutationRefusalInput(
  action: "edit" | "delete",
  messageId: string,
  seen: MessageMutationSeen,
  answer: { status: number; code?: string | null; body?: unknown; serverNext?: string | null },
): MessageMutationRefusalInput {
  const windowMs = bodyField(answer.body, "mutationWindowMs");
  const reason = bodyField(answer.body, "reason");
  const wait = bodyField(answer.body, "retryAfterSeconds") ?? bodyField(answer.body, "retry_after");
  return {
    action,
    messageId,
    status: answer.status,
    code: answer.code ?? null,
    sentence: refusalSentence(answer.body),
    serverNext: answer.serverNext ?? null,
    target: seen.target,
    reason: typeof reason === "string" ? reason : null,
    windowMs: typeof windowMs === "number" ? windowMs : null,
    retryAfterSeconds: typeof wait === "number" ? wait : null,
    seenAs: seen.seenAs,
  };
}

/**
 * A failed edit or deletion. `refusalNext` is there when the Server refused
 * (a 4xx): the refusal's own next step, null when it has none.
 * `error.nextAction` is never empty, so for such a refusal it holds the
 * Server's step or the code's default instead; a caller that prints only the
 * refusal's own step (the CLI) reads `refusalNext`.
 */
export interface MessageMutationFailure extends RaftFailure {
  refusalNext?: string | null;
}

type MessageMutationOutcome<TData, TState extends string> = Extract<RaftOutcome<TData, TState>, { ok: true }> | MessageMutationFailure;

/** The Server's answer to a refused mutation as an outcome: its code and status kept, the sentence and next step in the shared words. */
function mutationFailure<K extends AgentApiRouteKey>(
  action: "edit" | "delete",
  messageId: string,
  seen: MessageMutationSeen,
  result: Extract<AgentApiClientResult<K>, { ok: false }>,
  style: RaftHintStyle,
): MessageMutationFailure {
  const failure = failureFromClientResult(result);
  const { error } = result;
  // refusal-ok: a refusal is a 4xx; anything else (transport, 5xx, a contract mismatch) keeps the standard mapping.
  if (error.kind !== "http" || error.status < 400 || error.status >= 500) return failure;
  const text = formatMessageMutationRefusal(
    messageMutationRefusalInput(action, messageId, seen, { status: error.status, code: error.errorCode, body: error.response, serverNext: error.suggestedNextAction }),
    style,
  );
  return {
    ...failureOutcome({ ...failure.error, message: text.message, nextAction: text.next ?? failure.error.nextAction, retryable: text.retryable, nextHint: undefined }),
    refusalNext: text.next,
  };
}

/** The message's conversation and kind, from a read the agent already has; a read that fails says nothing and refuses nothing. */
async function seeMessage(client: Pick<AgentApiClient, "messages">, messageId: string): Promise<MessageMutationSeen> {
  const resolved = await client.messages.resolve({ msgId: asMessageId(messageId) });
  return resolved.ok ? messageMutationSeen((resolved.data as { message?: unknown } | undefined)?.message) : NOT_SEEN;
}

/** Whether a request with no response was given up on by the caller: its own abort, or its timeout (the names `fetch` and `AbortSignal.timeout` reject with). */
function givenUp(cause: unknown): boolean {
  const name = cause && typeof cause === "object" ? (cause as { name?: unknown }).name : undefined;
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * The request again, once, when the Server did not answer the first: no
 * response (it may not have arrived) or a 5xx. Not when the caller gave up
 * on it (an abort, a timeout): that is the caller's decision, not a lost request.
 */
async function sentOnceMore<K extends AgentApiRouteKey>(send: () => Promise<AgentApiClientResult<K>>): Promise<AgentApiClientResult<K>> {
  const first = await send();
  if (first.ok) return first;
  const { error } = first;
  const unanswered = error.kind === "transport" ? !givenUp(error.cause) : error.kind === "http" && error.status >= 500;
  return unanswered ? send() : first;
}

/**
 * Replace the text of a message this agent sent. Agents that read the
 * earlier text get a notice; people see the message marked as edited.
 */
export async function editMessage(
  client: Pick<AgentApiClient, "messages">,
  request: EditMessageRequest,
  options: RaftHintOptions = {},
): Promise<MessageMutationOutcome<RaftMessageEdit, "edited">> {
  const style = options.hints ?? "cli";
  const invalid = validateOpRequest(editMessageRequestSchema, request); if (invalid) return invalid;
  const given = request.messageId.trim();
  if (!given) return failureOutcome(opError("INVALID_REQUEST", { message: "A message id is required to edit a message." }));
  if (!request.content.trim()) return failureOutcome(opError("INVALID_REQUEST", { message: "The new text is empty; nothing was sent.", nextAction: "Give the message's new text, or delete the message instead." }));
  const seen = await seeMessage(client, given);
  const messageId = seen.messageId ?? given;
  const params = { messageId: asMessageId(messageId) };
  const read = await sentOnceMore(() => client.messages.readForEdit(params));
  if (!read.ok) return mutationFailure("edit", given, seen, read, style);
  // One id for this edit, so the second sending of it cannot edit twice.
  const body = { content: request.content, expectedRevision: read.data.bodyRevision, requestId: request.requestId?.trim() || globalThis.crypto.randomUUID() };
  const result = await sentOnceMore(() => client.messages.edit(params, body));
  if (!result.ok) return mutationFailure("edit", given, seen, result, style);
  const agentsReadBefore = result.data.readBefore?.agents ?? null;
  return {
    ok: true,
    state: "edited",
    data: { messageId: result.data.messageId, target: seen.target, editedAt: result.data.editedAt, agentsReadBefore },
    next: null,
    text: formatMessageEdited({ messageId: result.data.messageId, target: seen.target, agentsReadBefore }),
  };
}

/**
 * Delete, for everyone, a message this agent sent. What was already read
 * cannot be recalled: the outcome text says so and names where to say more.
 */
export async function deleteMessage(
  client: Pick<AgentApiClient, "messages">,
  request: DeleteMessageRequest,
  options: RaftHintOptions = {},
): Promise<MessageMutationOutcome<RaftMessageDeletion, "deleted">> {
  const style = options.hints ?? "cli";
  const invalid = validateOpRequest(deleteMessageRequestSchema, request); if (invalid) return invalid;
  const given = request.messageId.trim();
  if (!given) return failureOutcome(opError("INVALID_REQUEST", { message: "A message id is required to delete a message." }));
  const seen = await seeMessage(client, given);
  const params = { messageId: asMessageId(seen.messageId ?? given) };
  const result = await sentOnceMore(() => client.messages.delete(params));
  if (!result.ok) return mutationFailure("delete", given, seen, result, style);
  const agentsReadBefore = result.data.readBefore?.agents ?? null;
  return {
    ok: true,
    state: "deleted",
    data: { messageId: result.data.messageId, target: seen.target, deletedAt: result.data.deletedAt, agentsReadBefore },
    next: null,
    text: formatMessageDeleted({ messageId: result.data.messageId, target: seen.target, agentsReadBefore }, style),
  };
}

export { MESSAGE_MUTATION_REFUSAL_CODES };
