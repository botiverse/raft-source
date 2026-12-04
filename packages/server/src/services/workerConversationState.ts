/**
 * Worker v1 observability, step 3b (design §6, docs/contracts/worker-events.md):
 * who handles a conversation now, as the line under it says. Derived from
 * each Workers snapshot of a Computer (its rows and its `waiting` list):
 *
 * - `handling`: a Worker holds it; `stalled`: its turn is in the model and the
 *   runtime has been silent 10 minutes (server clock); `waiting`: a person's
 *   message it holds has not been answered; `handed_back`: the Worker is gone
 *   (or never had it) and a message it handed back still waits on the parent;
 *   `none`: nothing of the above any more.
 * - A conversation counts only where it resolves, for the agent, as the
 *   typing line resolves a target (the same channel room and ids): a
 *   conversation the agent cannot post to now is left out.
 * - Pushed (`conversation:worker:state`, to `channel:<id>`) only when its
 *   state, Worker, `doing`, tool, launch or oldest waiting message changed;
 *   times move nothing (the page counts from `sinceAt` itself).
 * - A joint channel's version, for everyone in it, has no `worker`, `doing` or
 *   `tool`; privacy mode has no `doing` or `tool`.
 * - A waiting message older than 24 hours (server clock) is left out.
 * - #22: a Worker holding several conversations has a state in each full one
 *   (docs/contracts/worker-holdings.md); `doing` / `tool` are the Worker's, so
 *   the same in each. A post-only holding stays the parent's: no state.
 * - Per conversation AND agent: two agents' Workers in one conversation each
 *   have their own state (the web keys the line per agent).
 * - Kept per conversation and agent in the Workers cache for 45 s (three
 *   heartbeats), for `GET /api/conversations/worker-state`; a Computer that
 *   stops reporting leaves `none`.
 */
import {
  WORKER_QUIET_AFTER_MS,
  WORKER_WAITING_EXPIRES_MS,
  type ConversationWorkerState,
  type WorkersSnapshotWire,
} from "@botiverse/raft-shared";

export const CONVERSATION_WORKER_STATE_TTL_SECONDS = 45;
/** A silence this long is a quiet stretch worth a push (its start); shorter ones move nothing. */
export const QUIET_SIGNAL_AFTER_MS = 60_000;

/** A conversation as the typing line names it (the room's channel, and the thread's root or the task). */
export interface WorkerConversationTarget {
  channelId: string;
  parentMessageId: string | null;
  taskId?: string;
  /** In a joint channel: everyone gets the reduced version. */
  joint: boolean;
}

/** A conversation (its room's channel and its thread root or task), whichever agent handles it. */
export function conversationStateKey(target: { channelId: string; parentMessageId?: string | null; taskId?: string | null }): string {
  return `${target.channelId}:${target.parentMessageId ?? ""}:${target.taskId ?? ""}`;
}

/** One agent's state of a conversation: what a push replaces, and what is kept for the read. */
export function agentConversationStateKey(target: { channelId: string; parentMessageId?: string | null; taskId?: string | null }, agentId: string): string {
  return `${conversationStateKey(target)}:${agentId}`;
}

/** One conversation's derived state for one agent, with what decides whether it changed. */
export interface DerivedConversationState {
  /** `agentConversationStateKey`: never shared by two agents. */
  key: string;
  payload: ConversationWorkerState;
  /** Everything a push depends on but the times. */
  signature: string;
}

/**
 * The states a snapshot gives, per conversation (and agent). `resolve`: the
 * conversation of an agent's object, or null (not resolvable, or not the
 * agent's to post in now).
 */
export async function deriveConversationStates(input: {
  snapshot: WorkersSnapshotWire;
  receivedAt: string;
  nowMs: number;
  privacy: boolean;
  agents: ReadonlyMap<string, { serverId: string }>;
  resolve(agent: { id: string; serverId: string }, object: string, launchId: string | null): Promise<WorkerConversationTarget | null>;
}): Promise<DerivedConversationState[]> {
  const offsetMs = Date.parse(input.receivedAt) - Date.parse(input.snapshot.reportedAt);
  const serverTime = (daemonIso: string) => Date.parse(daemonIso) + (Number.isFinite(offsetMs) ? offsetMs : 0);
  const iso = (ms: number) => new Date(ms).toISOString();
  const waiting = (input.snapshot.waiting ?? []).filter((entry) => input.nowMs - serverTime(entry.sinceAt) < WORKER_WAITING_EXPIRES_MS);
  const byConversation = new Map<string, { agentId: string; object: string; launchId: string | null; row?: WorkersSnapshotWire["workers"][number] }>();
  for (const row of input.snapshot.workers) {
    if (!input.agents.has(row.agentId)) continue;
    // #22: each full holding (a row of today's daemons: its one conversation). A post-only one stays the
    // parent's: no Worker handles it, so it gets no state.
    for (const object of workerRowFullObjects(row)) {
      byConversation.set(`${row.agentId}\u0000${object}`, { agentId: row.agentId, object, launchId: row.launchId ?? null, row });
    }
  }
  for (const entry of waiting) {
    if (!input.agents.has(entry.agentId)) continue;
    const key = `${entry.agentId}\u0000${entry.object}`;
    if (!byConversation.has(key)) byConversation.set(key, { agentId: entry.agentId, object: entry.object, launchId: entry.launchId });
  }
  const out: DerivedConversationState[] = [];
  for (const { agentId, object, launchId, row } of byConversation.values()) {
    const target = await input.resolve({ id: agentId, serverId: input.agents.get(agentId)!.serverId }, object, launchId);
    if (!target) continue;
    const mine = waiting.filter((entry) => entry.agentId === agentId && entry.object === object).sort((a, b) => serverTime(a.sinceAt) - serverTime(b.sinceAt));
    const heldByWorker = row ? mine.filter((entry) => entry.holder === row.worker) : [];
    const handedBack = mine.filter((entry) => entry.holder === "parent");
    let state: ConversationWorkerState["state"];
    let oldest: (typeof mine)[number] | undefined;
    if (row) {
      const silentMs = row.lastEventAt ? input.nowMs - serverTime(row.lastEventAt) : 0;
      oldest = heldByWorker[0] ?? handedBack[0];
      state = row.doing === "model" && silentMs >= WORKER_QUIET_AFTER_MS ? "stalled" : heldByWorker.length > 0 ? "waiting" : "handling";
    } else {
      oldest = handedBack[0];
      if (!oldest) continue;
      state = "handed_back";
    }
    const reduced = target.joint;
    // In a running turn (in the model or a tool): since when its runtime has been silent.
    const quietSinceMs = row && (row.doing === "model" || row.doing === "tool") && row.lastEventAt ? serverTime(row.lastEventAt) : null;
    const showDoing = !reduced && !input.privacy && row?.doing !== undefined;
    const payload: ConversationWorkerState = {
      channelId: target.channelId,
      ...(target.parentMessageId ? { parentMessageId: target.parentMessageId } : {}),
      ...(target.taskId ? { taskId: target.taskId } : {}),
      agentId,
      ...(row && !reduced ? { worker: row.worker } : {}),
      state,
      sinceAt: row ? iso(serverTime(row.since)) : iso(serverTime(oldest!.sinceAt)),
      ...(oldest ? { waitingSinceAt: iso(serverTime(oldest.sinceAt)) } : {}),
      // Who wrote it: anyone reading the conversation sees that, so the privacy version keeps it. Not in a
      // joint channel: there a sender of another server is named as message rows name it (a bare handle with
      // its origin, sender_origin), and the snapshot's bare handle carries no origin to map, so the web words
      // the line without a name (Tenny).
      ...(oldest?.from && !reduced ? { waitingFrom: oldest.from } : {}),
      ...(showDoing ? { doing: row!.doing } : {}),
      ...(showDoing && row!.doing === "tool" && row!.tool ? { tool: row!.tool } : {}),
      // Its running turn's last runtime event (server clock): the page counts the silence from it. In the
      // reduced version too (joint, privacy): the stalled warning has to work there; only the tool is left out.
      ...(quietSinceMs !== null ? { quietSinceAt: iso(quietSinceMs) } : {}),
    };
    out.push({
      key: agentConversationStateKey(target, agentId),
      payload,
      // The quiet stretch moves the signature only when it starts (a minute without an event) or ends: an
      // active Worker's every event is no push; one silent a minute or more is pushed once, with its start.
      signature: JSON.stringify([state, payload.worker ?? null, payload.doing ?? null, payload.tool ?? null, launchId, oldest?.messageId ?? null, agentId,
        quietSinceMs !== null && input.nowMs - quietSinceMs >= QUIET_SIGNAL_AFTER_MS ? payload.quietSinceAt : "active"]),
    });
  }
  return out;
}

/** #22: the conversations a row's Worker handles: its full holdings, in order (today's rows: their one `object`; one that holds nothing: none). */
export function workerRowFullObjects(row: WorkersSnapshotWire["workers"][number]): string[] {
  if (!row.conversations) return row.object !== undefined ? [row.object] : [];
  return row.conversations.flatMap((holding) => (holding.mode === "full" ? [holding.object] : []));
}

/** The state a conversation goes back to when nothing handles it any more. */
export function noneState(previous: ConversationWorkerState, nowMs: number): ConversationWorkerState {
  return {
    channelId: previous.channelId,
    ...(previous.parentMessageId ? { parentMessageId: previous.parentMessageId } : {}),
    ...(previous.taskId ? { taskId: previous.taskId } : {}),
    agentId: previous.agentId,
    state: "none",
    sinceAt: new Date(nowMs).toISOString(),
  };
}

/**
 * The pushes one snapshot causes for a Computer: every conversation whose
 * signature changed (or is new), and `none` for each one gone. Returns the
 * Computer's new map.
 */
export function diffConversationStates(
  previous: ReadonlyMap<string, DerivedConversationState> | undefined,
  next: readonly DerivedConversationState[],
  nowMs: number,
): { pushes: ConversationWorkerState[]; current: Map<string, DerivedConversationState> } {
  const current = new Map(next.map((each) => [each.key, each]));
  const pushes: ConversationWorkerState[] = [];
  for (const each of next) {
    if (previous?.get(each.key)?.signature !== each.signature) pushes.push(each.payload);
  }
  for (const [key, was] of previous ?? []) {
    if (!current.has(key)) pushes.push(noneState(was.payload, nowMs));
  }
  return { pushes, current };
}
