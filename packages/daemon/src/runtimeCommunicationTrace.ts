import type { ActiveSpan, AgentMessage } from "@botiverse/raft-shared";
import { formatAgentMessageThreadTarget } from "./agentVisibleDeliveryLedger";
import type { ParsedEvent } from "./drivers/index";
import { createTurnTokenAccumulator, turnTokenTraceAttrs, type TurnTokenAccumulator } from "./runtimeTurnTokens";

export interface RuntimeTraceCounters {
  events: number;
  toolCalls: number;
  toolOutputs: number;
  raftMessageSendAttempts: number;
  /** Sends the daemon's Raft proxy saw the Server accept or hold. Unlike the
   * attempt count, this does not depend on recognizing the runtime's tool names. */
  raftMessagesSent: number;
  /** Of `raftMessagesSent`, those into a conversation the turn was delivered for (`deliveredConversations`). */
  raftMessagesSentToDelivered: number;
  /**
   * The conversations the turn was delivered for (the messages that started
   * it). Null when the turn did not start from delivered messages (a wake
   * hint, an app item, a reminder, a restart): the span then leaves
   * `runtime_raft_messages_sent_to_delivered_count` off rather than say 0.
   */
  deliveredConversations: DeliveredConversations | null;
  /** What the turn handled: the messages delivered into it, as conversation and task ids (`turnInputTraceAttrs`). */
  turnInputs: TurnInputs;
  raftMessageSendsHeld: number;
  tokens: TurnTokenAccumulator;
  compactionStarts: number;
  compactionFinishes: number;
  textEvents: number;
  thinkingEvents: number;
  /** `internal_progress` events in the turn. Only the first one goes on the
   * span as events (#proj-runtime:#68: one pair per signal overflowed the
   * span budget and cut off the turn's end); the rest are counted here. */
  internalProgress: number;
  /** What the turn span carries: estimated bytes of the events kept, and the events left off it. */
  spanEventBytes: number;
  spanEventsDropped: number;
  spanEventBytesDropped: number;
  /** Set once an event did not fit: the span then takes no more, so what it keeps is the turn's first part. */
  spanEventBudgetSpent: boolean;
}

export function createRuntimeTraceCounters(): RuntimeTraceCounters {
  return {
    events: 0,
    toolCalls: 0,
    toolOutputs: 0,
    raftMessageSendAttempts: 0,
    raftMessagesSent: 0,
    raftMessagesSentToDelivered: 0,
    deliveredConversations: null,
    turnInputs: createTurnInputs(),
    raftMessageSendsHeld: 0,
    tokens: createTurnTokenAccumulator(),
    compactionStarts: 0,
    compactionFinishes: 0,
    textEvents: 0,
    thinkingEvents: 0,
    internalProgress: 0,
    spanEventBytes: 0,
    spanEventsDropped: 0,
    spanEventBytesDropped: 0,
    spanEventBudgetSpent: false,
  };
}

/**
 * The most event bytes one `daemon.runtime.turn` span carries. TeleScope drops
 * a whole trace row over 8 MiB (`delivery.max_bytes`, the most it allows), and
 * a long turn used to carry ~12 MB of events (#botiverse-raft-deployment:#208).
 * Half the cap leaves room for the span's own attributes and the row mapping.
 */
export const TURN_SPAN_EVENT_BYTES_BUDGET = 4 * 1024 * 1024;
/** One event bigger than this is left off the span on its own. */
export const TURN_SPAN_EVENT_MAX_BYTES = 256 * 1024;

/** The turn span's event cap: the budget for all its events, and the most one event may take. */
export interface TurnSpanEventLimits {
  budgetBytes: number;
  maxEventBytes: number;
}

export const TURN_SPAN_EVENT_LIMITS: TurnSpanEventLimits = {
  budgetBytes: TURN_SPAN_EVENT_BYTES_BUDGET,
  maxEventBytes: TURN_SPAN_EVENT_MAX_BYTES,
};

function estimatedEventBytes(name: string, attrs: Record<string, unknown> | undefined): number {
  let json: string;
  try {
    json = JSON.stringify(attrs ?? {}) ?? "";
  } catch {
    json = "";
  }
  return Buffer.byteLength(name) + Buffer.byteLength(json);
}

/**
 * Whether an event still fits on the open turn span. Once the budget is spent
 * every later event, and any one oversized event, is counted as dropped instead, and
 * the span's end says how many and how big (`runtime_span_events_dropped_*`).
 * The turn's counts and outcome stay on the span either way.
 */
export function admitTurnSpanEvent(
  counters: RuntimeTraceCounters,
  name: string,
  attrs: Record<string, unknown> | undefined,
  limits: TurnSpanEventLimits = TURN_SPAN_EVENT_LIMITS,
): boolean {
  const bytes = estimatedEventBytes(name, attrs);
  if (!counters.spanEventBudgetSpent && bytes <= limits.maxEventBytes && counters.spanEventBytes + bytes > limits.budgetBytes) {
    counters.spanEventBudgetSpent = true;
  }
  if (counters.spanEventBudgetSpent || bytes > limits.maxEventBytes) {
    counters.spanEventsDropped++;
    counters.spanEventBytesDropped += bytes;
    return false;
  }
  counters.spanEventBytes += bytes;
  return true;
}

/**
 * Adds an event to an open `daemon.runtime.turn` span when it fits the span's
 * cap (`admitTurnSpanEvent`). Both hosts add turn span events only through
 * here, so a turn span carries the same bounded events whichever host ran it.
 */
export function addTurnSpanEvent(
  span: Pick<ActiveSpan, "addEvent">,
  counters: RuntimeTraceCounters,
  name: string,
  attrs: Record<string, unknown>,
  limits?: TurnSpanEventLimits,
): void {
  if (admitTurnSpanEvent(counters, name, attrs, limits)) span.addEvent(name, attrs);
}

export function runtimeTraceCounterAttrs(
  holder: { runtimeTraceCounters: RuntimeTraceCounters },
): Record<string, unknown> {
  const counters = holder.runtimeTraceCounters;
  return {
    runtime_events_count: counters.events,
    runtime_tool_calls_count: counters.toolCalls,
    runtime_tool_outputs_count: counters.toolOutputs,
    runtime_raft_message_send_attempts_count: counters.raftMessageSendAttempts,
    runtime_raft_messages_sent_count: counters.raftMessagesSent,
    ...(counters.deliveredConversations ? { runtime_raft_messages_sent_to_delivered_count: counters.raftMessagesSentToDelivered } : {}),
    runtime_raft_message_sends_held_count: counters.raftMessageSendsHeld,
    runtime_compaction_starts_count: counters.compactionStarts,
    runtime_compaction_finishes_count: counters.compactionFinishes,
    runtime_text_events_count: counters.textEvents,
    runtime_thinking_events_count: counters.thinkingEvents,
    runtime_internal_progress_count: counters.internalProgress,
    ...turnInputTraceAttrs(counters.turnInputs),
    runtime_span_events_dropped_count: counters.spanEventsDropped,
    ...(counters.spanEventsDropped > 0 ? { runtime_span_event_bytes_dropped: counters.spanEventBytesDropped } : {}),
    ...turnTokenTraceAttrs(counters.tokens),
  };
}

/**
 * Counts one runtime event on the open turn. Reads only its kind, named as a
 * `ParsedEvent` kind (`tool_call`, `text`, ...): the OAR host, which never
 * sees a `ParsedEvent`, passes the kinds its events stand for
 * (`oarTurnTrace.ts`), and an event with no counterpart under its own kind,
 * so it counts toward `events` only.
 */
export function noteRuntimeTraceCounter(counters: RuntimeTraceCounters, event: { readonly kind: ParsedEvent["kind"] | (string & {}) }): void {
  counters.events++;
  switch (event.kind) {
    case "tool_call":
      counters.toolCalls++;
      break;
    case "tool_output":
      counters.toolOutputs++;
      break;
    case "compaction_started":
      counters.compactionStarts++;
      break;
    case "compaction_finished":
      counters.compactionFinishes++;
      break;
    case "text":
      counters.textEvents++;
      break;
    case "thinking":
      counters.thinkingEvents++;
      break;
  }
}

/**
 * The conversations a turn was delivered for, as a send is matched against
 * them. A thread counts as its parent conversation: a send into any thread of
 * a delivered conversation, or into the conversation a delivered thread is
 * under, is a send to it. Never put on a span: only the count is.
 */
export interface DeliveredConversations {
  /** Each delivered message's conversation id and, for a thread or task, its parent's. */
  readonly conversationIds: ReadonlySet<string>;
  /** Each delivered message's root target as the agent types it (`#general`, `dm:@peer`, `lounge:@agent`), lowercased. */
  readonly rootTargets: ReadonlySet<string>;
}

/**
 * The root of a target the agent typed or was shown: a thread
 * (`#general:abcd1234`, `dm:@peer:abcd1234`, `lounge:@agent:abcd1234`) or a
 * task (`#general:#7`) names its parent conversation. Lowercased.
 */
export function rootConversationTarget(target: string): string {
  const trimmed = target.trim().toLowerCase();
  const separator = trimmed.startsWith("#")
    ? trimmed.indexOf(":")
    : trimmed.startsWith("dm:@")
      ? trimmed.indexOf(":", "dm:@".length)
      : trimmed.startsWith("lounge:@")
        ? trimmed.indexOf(":", "lounge:@".length)
        : -1;
  return separator > 0 ? trimmed.slice(0, separator) : trimmed;
}

/**
 * The conversations `messages` were delivered in. Null when none of them
 * names one (no messages, or only third-party events): the turn's delivered
 * set is then unknown, and its span says nothing about it.
 */
export function deliveredConversationsOf(messages: readonly AgentMessage[] | undefined): DeliveredConversations | null {
  const conversationIds = new Set<string>();
  const rootTargets = new Set<string>();
  for (const message of messages ?? []) {
    if (message.third_party_event) continue;
    if (typeof message.channel_id === "string" && message.channel_id) conversationIds.add(message.channel_id);
    if (typeof message.parent_channel_id === "string" && message.parent_channel_id) conversationIds.add(message.parent_channel_id);
    if (message.channel_type && message.channel_name) rootTargets.add(rootConversationTarget(formatAgentMessageThreadTarget(message)));
  }
  return conversationIds.size > 0 || rootTargets.size > 0 ? { conversationIds, rootTargets } : null;
}

/** Adds more delivered messages to the turn's set (a retry into a turn still open names its messages again). */
export function noteDeliveredConversations(counters: RuntimeTraceCounters, messages: readonly AgentMessage[] | undefined): void {
  noteTurnInputs(counters.turnInputs, messages);
  const more = deliveredConversationsOf(messages);
  if (!more) return;
  const current = counters.deliveredConversations;
  counters.deliveredConversations = current
    ? {
      conversationIds: new Set([...current.conversationIds, ...more.conversationIds]),
      rootTargets: new Set([...current.rootTargets, ...more.rootTargets]),
    }
    : more;
}

/** What the daemon's proxy heard of one message send: the Server's answer, and where the send went when known. */
export type RaftMessageSendOutcome =
  | {
    state: "sent";
    messageId?: string;
    /** The conversation the Server wrote it in (`conversationId` of the answer; a thread's own id for a thread). */
    conversationId?: string;
    /** The target the agent sent to, as typed. */
    target?: string;
  }
  | { state: "held" };

function sentToDelivered(delivered: DeliveredConversations, outcome: Extract<RaftMessageSendOutcome, { state: "sent" }>): boolean {
  if (outcome.conversationId && delivered.conversationIds.has(outcome.conversationId)) return true;
  return Boolean(outcome.target && delivered.rootTargets.has(rootConversationTarget(outcome.target)));
}

export function noteRaftMessageSendOutcome(counters: RuntimeTraceCounters, outcome: RaftMessageSendOutcome): void {
  if (outcome.state !== "sent") {
    counters.raftMessageSendsHeld++;
    return;
  }
  counters.raftMessagesSent++;
  if (counters.deliveredConversations && sentToDelivered(counters.deliveredConversations, outcome)) counters.raftMessagesSentToDelivered++;
}

export function noteRaftMessageSendAttempt(counters: RuntimeTraceCounters, toolName: string): void {
  if (toolName === "send_message") counters.raftMessageSendAttempts++;
}

export function runtimeToolingObservationAttrs(
  event: Extract<ParsedEvent, { kind: "runtime_tooling" }>,
): Record<string, unknown> {
  return {
    source: event.source,
    session_request_method: event.sessionRequestMethod,
    native_tool_inventory_observation: event.nativeToolInventoryObservation,
    cli_transport_configured: event.cliTransportConfigured,
    managed_mcp_configured: event.managedMcpConfigured,
    managed_mcp_status: event.managedMcpStatus,
  };
}

export function codexCommunicationGapAttrs(
  driverId: string,
  counters: Pick<RuntimeTraceCounters, "textEvents" | "toolCalls" | "raftMessageSendAttempts" | "thinkingEvents">,
): Record<string, unknown> | null {
  if (
    driverId !== "codex"
    || counters.textEvents === 0
    || counters.toolCalls !== 0
    || counters.raftMessageSendAttempts !== 0
  ) {
    return null;
  }
  return {
    classification: "final_without_tool_or_raft_send",
    severity: "warning",
    final_text_observed: true,
    zero_tool_zero_send: true,
    runtime_tool_calls_count: counters.toolCalls,
    runtime_raft_message_send_attempts_count: counters.raftMessageSendAttempts,
    runtime_text_events_count: counters.textEvents,
    runtime_thinking_events_count: counters.thinkingEvents,
  };
}

/** How many distinct conversations / task refs `daemon.runtime.turn` lists; past it, `turn_targets_capped`. */
export const TURN_TARGETS_MAX = 20;
/** Message ids a turn remembers to count each delivered message once; past it every message counts. */
const TURN_INPUT_IDS_MAX = 1000;

/**
 * What a turn handled, for joining turns to conversations and tasks
 * (#wg-worker-agent:#3): the messages delivered into it, at its start and
 * while it ran (a steer, a busy inbox update). Ids only, never a name or
 * content: a DM is its conversation id, never the peer.
 */
export interface TurnInputs {
  /** Distinct delivered messages (by message id; one without an id counts each time), made-up inputs (an app item, a Worker item, a notice) included. */
  count: number;
  readonly messageIds: Set<string>;
  /** Each conversation once, in delivery order: `channel:<id>`, `dm:<id>`, `thread:<id>`, `task:<channel id>#<n>`. */
  readonly targets: Set<string>;
  /** Each task once: `<channel id>#<n>` (a task conversation, or a message that is a task). */
  readonly taskRefs: Set<string>;
}

export function createTurnInputs(): TurnInputs {
  return { count: 0, messageIds: new Set(), targets: new Set(), taskRefs: new Set() };
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A Server conversation id (a UUID). The inputs the daemon or Server make up
 * carry a fixed label instead (`system`, `app-inbox`, `worker-item`,
 * `first-input`, `action-cards`, ...): no conversation, so no target.
 */
function conversationId(value: unknown): string | null {
  const id = nonEmpty(value);
  return id && CONVERSATION_ID_RE.test(id) ? id.toLowerCase() : null;
}

/** The conversation one delivered message is in, and the tasks it names, as ids (none for a made-up input). */
export function turnInputRefsOf(message: AgentMessage): { target: string | null; taskRefs: string[] } {
  if (message.third_party_event) return { target: null, taskRefs: [] };
  const channelId = conversationId(message.channel_id);
  const parentId = conversationId(message.parent_channel_id);
  const taskRefs: string[] = [];
  let target: string | null = null;
  const taskConversation = positiveInt(message.task_conversation_number);
  if (message.channel_type === "thread") {
    if (taskConversation !== null && parentId) {
      taskRefs.push(`${parentId}#${taskConversation}`);
      target = `task:${parentId}#${taskConversation}`;
    } else if (channelId) {
      target = `thread:${channelId}`;
    }
  } else if (channelId) {
    target = `${message.channel_type === "dm" ? "dm" : "channel"}:${channelId}`;
    // A message that is a task (its host message, an assignment) names it in its channel.
    const own = positiveInt(message.task_number);
    if (own !== null) taskRefs.push(`${channelId}#${own}`);
    for (const task of message.source_tasks ?? []) {
      const number = positiveInt(task?.number);
      if (number !== null) taskRefs.push(`${channelId}#${number}`);
    }
  }
  return { target, taskRefs };
}

/** Adds messages delivered into the turn; a message already counted (a retry names it again) is not counted twice. */
export function noteTurnInputs(inputs: TurnInputs, messages: readonly AgentMessage[] | undefined): void {
  for (const message of messages ?? []) {
    const id = nonEmpty(message.message_id);
    if (id && inputs.messageIds.has(id)) continue;
    if (id && inputs.messageIds.size < TURN_INPUT_IDS_MAX) inputs.messageIds.add(id);
    inputs.count++;
    const { target, taskRefs } = turnInputRefsOf(message);
    if (target) inputs.targets.add(target);
    for (const ref of taskRefs) inputs.taskRefs.add(ref);
  }
}

/**
 * `daemon.runtime.turn` attributes of what the turn handled: nothing for a
 * turn no message was delivered into. Lists are comma-joined strings (the
 * daemon trace sink keeps only a count of an array), first `TURN_TARGETS_MAX`
 * in delivery order.
 */
export function turnInputTraceAttrs(inputs: TurnInputs): Record<string, unknown> {
  if (inputs.count === 0) return {};
  const targets = [...inputs.targets];
  const taskRefs = [...inputs.taskRefs];
  return {
    turn_input_count: inputs.count,
    turn_targets: targets.slice(0, TURN_TARGETS_MAX).join(","),
    turn_targets_count: targets.length,
    turn_task_refs: taskRefs.slice(0, TURN_TARGETS_MAX).join(","),
    turn_task_refs_count: taskRefs.length,
    turn_targets_capped: targets.length > TURN_TARGETS_MAX || taskRefs.length > TURN_TARGETS_MAX,
  };
}
