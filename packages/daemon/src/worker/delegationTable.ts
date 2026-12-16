// Worker v1, phase 1b: which conversations of a parent agent are with which of
// its Workers. A Worker is recorded on its own (`WorkerRecord`), and holds
// conversations (`Holding`): a full holding binds one object (a thread, or a
// task's own conversation, with the task's source thread beside it) to the
// Worker, and while it lasts the object's deliveries go to the Worker and never
// to the parent (core.ts `agent:deliver`); a post holding (`--also`) lets the
// Worker post in a conversation that stays the parent's. A start makes one full
// holding and one post holding per `--also` (#22 hands more over later). A task's source thread stays the parent's (#16778),
// so two tasks from one message can both be with Workers, sharing that thread;
// a thread Worker's object is never also another Worker's source thread.
//
// Targets are compared in the form the daemon gives a delivered message
// (`formatAgentMessageVisibleTarget`): `#ch:abcd1234`, `dm:@peer:abcd1234`
// for a thread (the short id of the thread's root message, lower case, as the
// Server names thread channels `thread-<root id first 8>`), and `#ch:#7`,
// `dm:@peer:#7` for a task's own conversation (`task_conversation_number`).
//
// A task's source thread arrives as a plain thread: nothing in a delivery
// says it belongs to a task. The task's source message id (always the thread's
// root: the Server stores a reply given as the source as its thread's root,
// `sourceThreadReplyId`) comes with the delegation, from the task's record
// (`sourceMessageId`), and names the source thread.

import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { AGENT_INBOX_OBJECT_REF_MAX_CHARS, AGENT_INBOX_OBJECT_REF_PATTERN, formatRaftChannelTaskRef, formatRaftDmTaskRef, formatRaftLoungeTaskRef, isWorkerLaunchId, parseRaftRefTarget, WORKER_DELIVERED_LISTED_MAX, WORKER_FOLLOW_MAX_ITEMS, workerLabelOrNull, type AgentMessage, type WorkerFollowedItem, type WorkerFollowedItemLast, type WorkerLastStep, type WorkerWorkState } from "@botiverse/raft-shared";
import { WORK_STATE_GIT_DIRS_MAX } from "./workerWorkState";
import { AGENT_STATE_DIR_NAME, agentStateFile, readPlainSmallFile, writeAgentStateText } from "../agentStateFiles";
import { parseWorkerName, type WorkerName } from "./workerIdentity";
import { formatAgentMessageVisibleTarget } from "../agentVisibleDeliveryLedger";

/** A thread target as a delivery's: `#ch:abcd1234`, `dm:@peer:abcd1234`, `lounge:@agent:abcd1234`. */
export type ThreadTarget = string & { readonly __brand: "DelegationThreadTarget" };
/** A task's own conversation as a delivery's: `#ch:#7`, `dm:@peer:#7`, `lounge:@agent:#7`. */
export type TaskTarget = string & { readonly __brand: "DelegationTaskTarget" };

/**
 * `target` is the key (canonicalTarget: no case), what every lookup compares.
 * `name`: the conversation as the parent named it, case kept (`#Eng-Ops:#7`),
 * when that differs from the key; what a Worker and its parent are shown
 * (objectName). Absent: the key is the name (a lower-case name, or a record
 * written before names were kept).
 */
export type DelegationObject =
  | { kind: "thread"; target: ThreadTarget; name?: string }
  /**
   * `sourceThread`: the thread of the message the task was created from (its key); null when the task has no recorded source.
   * `sourceThreadName`: that thread as spelled (`#Eng-Ops:aaaa1111`) when that differs from its key; shown by sourceThreadName().
   */
  | { kind: "task"; target: TaskTarget; sourceThread: ThreadTarget | null; sourceThreadName?: string; name?: string };

/** The conversation as it is shown (`#Eng-Ops:#7`): its name as given, else its key. */
export function objectName(object: { target: string; name?: string }): string {
  return object.name ?? object.target;
}

/** A task's source thread as it is shown (`#Eng-Ops:aaaa1111`): its name as given, else its key; null without one. */
export function sourceThreadName(object: DelegationObject): string | null {
  if (object.kind !== "task" || !object.sourceThread) return null;
  return object.sourceThreadName ?? object.sourceThread;
}

/** `name` beside a key when it says more than the key does (its case). */
function nameField(name: string, key: string): { name?: string } {
  return name !== key && canonicalTarget(name) === key ? { name } : {};
}

export interface DelegationRequest {
  /** `#ch:abcd1234`, `dm:@peer:abcd1234`, `lounge:@agent:abcd1234`, or a task ref `#ch:#7` / `dm:@peer:#7` / `lounge:@agent:#7`. */
  target: string;
  /**
   * A task only: the task's `sourceMessageId` (null: the task has none).
   * Required for a task: its source thread is part of the delegation, and no
   * delivery says which thread that is.
   */
  taskSourceMessageId?: string | null;
}

export type DelegationParseRefusal =
  /** A channel or a DM itself (its top level), never delegable. */
  | "top_level"
  /** Not a thread or task ref (a user, an app, a message, the legacy `task #7`). */
  | "not_a_conversation"
  /** A task ref without its source message id (`taskSourceMessageId` absent). */
  | "task_source_unknown";

/**
 * A DM peer as a delivery names it: the CLI's `dm:@peer~agent` / `~human`
 * (a human and an agent sharing a name) is the peer `peer` in a delivery
 * (`parent_channel_name`), which carries no kind.
 */
function dmPeer(peerName: string): string {
  return peerName.replace(/~(?:agent|human)$/iu, "");
}

/**
 * One spelling per conversation: channel and peer names and short ids
 * compare without case (the Server's names are case-insensitive; a thread's
 * short id is lower-case hex), a delivered target and a delegated one alike.
 */
export function canonicalTarget(target: string): string {
  return target.toLowerCase();
}

/**
 * A target as a request names it (`--target`, a history `channel`, a task
 * ref), keyed like a delegation's: no `~agent`/`~human` kind, no case.
 * Anything that is not a thread or task ref is only lower-cased.
 */
export function requestTargetKey(raw: string): string {
  const ref = parseRaftRefTarget(raw.trim());
  switch (ref?.kind) {
    case "dm":
      return canonicalTarget(`dm:@${dmPeer(ref.peerName)}`);
    case "dm-thread":
      return canonicalTarget(`dm:@${dmPeer(ref.peerName)}:${ref.threadShortId}`);
    case "task":
      if (ref.peerName !== undefined) return canonicalTarget(formatRaftDmTaskRef(dmPeer(ref.peerName), ref.taskNumber));
      return canonicalTarget(raw.trim());
    default:
      return canonicalTarget(raw.trim());
  }
}

export function parseDelegationObject(request: DelegationRequest): { ok: true; object: DelegationObject } | { ok: false; reason: DelegationParseRefusal } {
  const ref = parseRaftRefTarget(request.target);
  switch (ref?.kind) {
    case "channel":
    case "dm":
    case "lounge":
      return { ok: false, reason: "top_level" };
    case "lounge-thread":
      return { ok: true, object: threadObject(`lounge:@${ref.agentName}`, ref.threadShortId) };
    case "channel-thread":
      return { ok: true, object: threadObject(`#${ref.channelName}`, ref.threadShortId) };
    case "dm-thread":
      return { ok: true, object: threadObject(`dm:@${dmPeer(ref.peerName)}`, ref.threadShortId) };
    case "task": {
      const peer = ref.peerName !== undefined ? dmPeer(ref.peerName) : undefined;
      const lounge = ref.loungeAgentName;
      const conversation = lounge !== undefined ? `lounge:@${lounge}` : ref.channelName !== undefined ? `#${ref.channelName}` : peer !== undefined ? `dm:@${peer}` : null;
      if (conversation === null) return { ok: false, reason: "not_a_conversation" };
      // The delivered message's key (formatAgentMessageTaskRef), from the same formatter.
      const name = lounge !== undefined
        ? formatRaftLoungeTaskRef(lounge, ref.taskNumber)
        : ref.channelName !== undefined ? formatRaftChannelTaskRef(ref.channelName, ref.taskNumber) : formatRaftDmTaskRef(peer!, ref.taskNumber);
      const target = canonicalTarget(name);
      if (request.taskSourceMessageId === undefined) return { ok: false, reason: "task_source_unknown" };
      const source = request.taskSourceMessageId?.trim();
      // Its source thread keeps the conversation's spelling too, the short id lower-case (as threadObject).
      const sourceName = source ? `${conversation}:${source.slice(0, 8).toLowerCase()}` : null;
      const sourceThread = sourceName ? canonicalTarget(sourceName) as ThreadTarget : null;
      const sourceThreadName = sourceName && sourceThread ? nameField(sourceName, sourceThread).name : undefined;
      return {
        ok: true,
        object: {
          kind: "task",
          target: target as TaskTarget,
          sourceThread,
          ...(sourceThreadName ? { sourceThreadName } : {}),
          ...nameField(name, target),
        },
      };
    }
    default:
      return { ok: false, reason: "not_a_conversation" };
  }
}

/** This object's spelling of a key in its scope: the object itself, or its task's source thread; null if neither. */
function shownKey(key: string, object: DelegationObject): string | null {
  if (key === object.target) return objectName(object);
  return object.kind === "task" && key === object.sourceThread ? sourceThreadName(object) : null;
}

/**
 * A thread as the request names it: keyed without case; its name keeps the
 * conversation's spelling (`#Eng-Ops`), the short id lower-case as the Server's.
 */
function threadObject(conversation: string, shortId: string): DelegationObject {
  const name = `${conversation}:${shortId.toLowerCase()}`;
  const target = canonicalTarget(name);
  return { kind: "thread", target: target as ThreadTarget, ...nameField(name, target) };
}

export interface Delegation {
  worker: WorkerName;
  object: DelegationObject;
  /** When the Worker took it (ISO). */
  since?: string;
  /** `raft worker start --also`: conversations the Worker may post in too, as the parent gave them (not delegated: they stay the parent's). */
  also?: string[];
  /** What it posted under `also`, oldest first: listed in its end item. */
  alsoPosts?: Array<{ target: string; messageId: string }>;
  /** Posts under `also` dropped from `alsoPosts` past its cap (the oldest): counted in its end item. */
  alsoPostsDropped?: number;
  /** #31: the first lines of what it delivered (`raft worker report --kind delivered`), the first WORKER_DELIVERED_LISTED_MAX, as its end item lists them. */
  deliveredLines?: string[];
  /** #31: how many it delivered in all (its end item counts the ones not listed). */
  deliveredCount?: number;
  /** Its Worker's launch id (`worker-<name>-<uuid>`): what its end item and its timeline are keyed by. */
  launchId?: string;
  /**
   * Deliveries the Worker took and acked and has not finished, oldest first,
   * the newest MAX_UNFINISHED_ON_DISK: what a daemon start hands back to the
   * parent when the Worker did not live to.
   */
  unfinished?: AgentMessage[];
  /** What the cap left out of `unfinished` (the oldest): how many, and the first of them (where reading them starts). */
  olderDropped?: { count: number; first: AgentMessage };
  /**
   * App items the Worker follows (`raft worker follow`), at most
   * WORKER_FOLLOW_MAX_ITEMS, in the order it followed them: their notices
   * (`third_party_event.inbox_item_target`) come to it, not to the parent.
   * They end with the delegation.
   */
  appItems?: AppItemTarget[];
  /**
   * The last notice of each followed app item that came to it (its title, the
   * item's name, whether it closed it, when): its end item says them, so the
   * parent sees what its PRs' checks last said (a daemon start's item too).
   */
  appItemLast?: Partial<Record<AppItemTarget, WorkerFollowedItemLast>>;
  /** Where it ran git (workerWorkState.ts `gitDirs`), so a daemon start after a crash can read its repos. */
  gitDirs?: string[];
  /** Kept by the daemon's shutdown (its Worker ended then): what its end read, for the item the next start writes. */
  endReport?: { workState: WorkerWorkState | null; lastStep: WorkerLastStep | null };
  /** `raft worker start --no-output-after` (0: off); absent: the default (workerNoOutput.ts). */
  noOutputAfterMs?: number;
  /** #40 `--name`: its parent's name for it, so an end item written after a crash still names it. */
  label?: string;
  /**
   * #22: every full holding of the view's Worker, in the order it took them
   * (`object` first), when it has more than one: what a daemon start hands
   * back with each message. Never written (the rows are `rowsOf`'s).
   */
  held?: DelegationObject[];
}

/** An app's item as the Server names it (`app:stamp/github/botiverse/slock#16909`), case kept. */
export type AppItemTarget = string & { readonly __brand: "DelegationAppItemTarget" };

/** An app key as an item target carries it (`stamp`). */
const APP_KEY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/u;

/**
 * One item of an app (`app:<app>/<ref>`, the ref as the Server takes
 * `object.ref`), trimmed; null for anything else, an app's catch-all item
 * `app:<app>` included (it holds every notice of the app without a ref).
 */
export function parseAppItemTarget(raw: string): AppItemTarget | null {
  const value = raw.trim();
  if (!value.startsWith("app:")) return null;
  const rest = value.slice("app:".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const key = rest.slice(0, slash);
  const ref = rest.slice(slash + 1);
  if (!APP_KEY_PATTERN.test(key) || key.length > 64) return null;
  if (ref.length < 1 || ref.length > AGENT_INBOX_OBJECT_REF_MAX_CHARS || !AGENT_INBOX_OBJECT_REF_PATTERN.test(ref)) return null;
  return value as AppItemTarget;
}

/** What `claimAppItem` did. */
export type AppItemClaim =
  | { ok: true; already: boolean }
  | { ok: false; reason: "held"; holder: WorkerName; heldObject: string }
  | { ok: false; reason: "cap" }
  | { ok: false; reason: "no_delegation" };

/** The newest MAX_UNFINISHED_ON_DISK of `unfinished`, and what that leaves out. */
function capped(unfinished: readonly AgentMessage[]): Pick<Delegation, "unfinished" | "olderDropped"> {
  const dropped = unfinished.length - MAX_UNFINISHED_ON_DISK;
  return dropped > 0
    ? { unfinished: unfinished.slice(dropped), olderDropped: { count: dropped, first: unfinished[0]! } }
    : { unfinished: [...unfinished] };
}

/** Posts under `--also` kept per delegation (the newest; the rest are counted). */
export const MAX_ALSO_POSTS = 100;

/** Unfinished deliveries kept on disk per delegation (the newest). */
export const MAX_UNFINISHED_ON_DISK = 200;

/** Why a delegation is refused: which Worker has the object, and how. */
export interface DelegationConflict {
  holder: WorkerName;
  /** The holder's object (`#ch:#7`, `#ch:abcd1234`). */
  heldObject: string;
  /** The requested scope's target that collides (the object, or a thread one side holds and is the other task's source thread). */
  collides: string;
  /** When the holder took it (ISO), when known. */
  since?: string;
}

/** "#ch:abcd1234 is with w1", "#ch:abcd1234 is part of #ch:#7, which is with w2". */
export function describeDelegationConflict(conflict: DelegationConflict): string {
  return conflict.collides === conflict.heldObject
    ? `${conflict.collides} is with ${conflict.holder}`
    : `${conflict.collides} is part of ${conflict.heldObject}, which is with ${conflict.holder}`;
}

/** Every target a delegation's deliveries come from (canonical keys). */
export function scopeOf(object: DelegationObject): string[] {
  return object.kind === "task" && object.sourceThread ? [object.target, object.sourceThread] : [object.target];
}

/**
 * A Worker as the table keeps it, apart from what it holds: what lives as
 * long as the Worker (its launch, the app items it follows, where it ran
 * git, its end report) and, for its `--post-only` holdings, what it posted
 * under them (one log per Worker: its end item lists the posts in the order
 * they were made, with one cap).
 */
export interface WorkerRecord {
  worker: WorkerName;
  /** When the Worker started (ISO). */
  since?: string;
  /** Its launch id (`worker-<name>-<uuid>`): what its end item and its timeline are keyed by. */
  launchId?: string;
  /** What it posted under its post holdings, oldest first: listed in its end item. */
  alsoPosts?: Array<{ target: string; messageId: string }>;
  /** Posts dropped from `alsoPosts` past its cap (the oldest): counted in its end item. */
  alsoPostsDropped?: number;
  /** #31: the first lines of what it delivered (`raft worker report --kind delivered`), the first WORKER_DELIVERED_LISTED_MAX, as its end item lists them. */
  deliveredLines?: string[];
  /** #31: how many it delivered in all (its end item counts the ones not listed). */
  deliveredCount?: number;
  appItems?: AppItemTarget[];
  appItemLast?: Partial<Record<AppItemTarget, WorkerFollowedItemLast>>;
  gitDirs?: string[];
  endReport?: { workState: WorkerWorkState | null; lastStep: WorkerLastStep | null };
  /** `--no-output-after` (0: off), when given: kept with the Worker so it lasts as long as the Worker's record does. */
  noOutputAfterMs?: number;
  /** #40 `--name`: display only (the id is what names it). */
  label?: string;
}

/** A leftover Worker that held no full conversation (`leftovers`): its record, and the targets of its post holdings. */
export type HoldinglessWorker = WorkerRecord & { also?: string[] };

/** A conversation a Worker may only post in (`--also`, `--post-only`): it stays the parent's; as the parent gave it. */
export interface PostObject {
  kind: "post";
  target: string;
}

/**
 * One conversation a Worker holds. `full`: delegated, its deliveries go to the
 * Worker (one Worker per conversation); `post`: the Worker may post there,
 * nothing else, and it stays the parent's (several Workers may).
 */
export type Holding =
  | { worker: WorkerName; mode: "full"; object: DelegationObject; since?: string; unfinished?: AgentMessage[]; olderDropped?: { count: number; first: AgentMessage } }
  | { worker: WorkerName; mode: "post"; object: PostObject; since?: string };

export type FullHolding = Extract<Holding, { mode: "full" }>;

/** A Worker and what it holds, in the order it took them. */
interface WorkerEntry {
  record: WorkerRecord;
  holdings: Holding[];
}

const isFull = (holding: Holding): holding is FullHolding => holding.mode === "full";

/** A holding's conversation as shown ("" for none). */
const shownObject = (holding: Holding | undefined): string => (holding ? (isFull(holding) ? objectName(holding.object) : holding.object.target) : "");

/**
 * The one-holding view of a Worker (its first full holding, its post holdings
 * as `also`): what the host reads while a start makes exactly one full
 * holding. None for a Worker without a full holding.
 */
function viewOf(entry: WorkerEntry): Delegation | null {
  const fulls = entry.holdings.filter(isFull);
  const full = fulls[0];
  if (!full) return null;
  const also = entry.holdings.flatMap((holding) => (holding.mode === "post" ? [holding.object.target] : []));
  const { record } = entry;
  const unfinished = fulls.some((each) => each.unfinished !== undefined) ? mergedBySeq(fulls.map((each) => each.unfinished ?? [])) : undefined;
  return {
    worker: record.worker,
    object: full.object,
    ...(full.since ? { since: full.since } : {}),
    ...(also.length > 0 ? { also } : {}),
    ...(record.alsoPosts ? { alsoPosts: record.alsoPosts } : {}),
    ...(record.alsoPostsDropped ? { alsoPostsDropped: record.alsoPostsDropped } : {}),
    ...(record.deliveredLines ? { deliveredLines: record.deliveredLines } : {}),
    ...(record.deliveredCount ? { deliveredCount: record.deliveredCount } : {}),
    ...(record.launchId ? { launchId: record.launchId } : {}),
    ...(unfinished ? { unfinished } : {}),
    ...(full.olderDropped ? { olderDropped: full.olderDropped } : {}),
    ...(record.appItems ? { appItems: record.appItems } : {}),
    ...(record.appItemLast ? { appItemLast: record.appItemLast } : {}),
    ...(record.gitDirs ? { gitDirs: record.gitDirs } : {}),
    ...(record.endReport ? { endReport: record.endReport } : {}),
    ...(record.noOutputAfterMs !== undefined ? { noOutputAfterMs: record.noOutputAfterMs } : {}),
    ...(record.label ? { label: record.label } : {}),
    ...(fulls.length > 1 ? { held: fulls.map((each) => each.object) } : {}),
  };
}

/**
 * Several holdings' unfinished messages as one list, oldest first: merged by
 * `seq`, each holding's own order kept (a message without a seq stays where
 * its holding has it; on a tie the earlier holding's goes first). One list
 * comes back as it is.
 */
function mergedBySeq(lists: ReadonlyArray<readonly AgentMessage[]>): AgentMessage[] {
  if (lists.length === 1) return [...lists[0]!];
  const seqOf = (message: AgentMessage) => (typeof message.seq === "number" && Number.isFinite(message.seq) ? message.seq : Number.POSITIVE_INFINITY);
  const at = lists.map(() => 0);
  const merged: AgentMessage[] = [];
  for (;;) {
    let pick = -1;
    for (let index = 0; index < lists.length; index += 1) {
      const head = lists[index]![at[index]!];
      if (head && (pick < 0 || seqOf(head) < seqOf(lists[pick]![at[pick]!]!))) pick = index;
    }
    if (pick < 0) return merged;
    merged.push(lists[pick]![at[pick]!]!);
    at[pick]! += 1;
  }
}

/**
 * Unfinished deliveries split by the full holding whose scope they came from
 * (the first one for a target none of them has), each capped on its own.
 */
function splitUnfinished(fulls: readonly FullHolding[], unfinished: readonly AgentMessage[]): Map<FullHolding, AgentMessage[]> {
  const by = new Map<FullHolding, AgentMessage[]>(fulls.map((holding) => [holding, []]));
  for (const message of unfinished) {
    const key = requestTargetKey(formatAgentMessageVisibleTarget(message));
    const holding = fulls.find((each) => scopeOf(each.object).includes(key)) ?? fulls[0];
    if (holding) by.get(holding)!.push(message);
  }
  return by;
}

const TABLE_FILE = "delegations.json";
const TABLE_MAX_BYTES = 256 * 1024;

/**
 * The parents' Workers and the conversations each holds, in memory and on
 * disk beside each parent's other daemon records
 * (`.agent-state/<parent>/delegations.json`). The file is kept only so a later
 * phase can hand a Worker's messages back after a restart: at a daemon start
 * every Worker is ended (`leftovers`, then `removeLeftover` once handed back),
 * none restored.
 *
 * On disk it stays in the shape a daemon before holdings reads (`v: 1` rows):
 * one row per full holding, the Worker's own fields (and its post holdings,
 * as `also`, `alsoPosts`) on its first row only, each row's `unfinished` its
 * own. An older daemon then hands each row back. A Worker with no full
 * holding is one row without an object: an older daemon skips it, and such a
 * Worker holds no messages. The file says `v: 2`; both read.
 */
export class DelegationTable {
  private readonly byParent = new Map<string, WorkerEntry[]>();
  /** Ended by the daemon's shutdown: off the routing, kept on disk for the next start to hand back. */
  private readonly retiredByParent = new Map<string, WorkerEntry[]>();

  constructor(private readonly agentsDir: string) {}

  private entryOf(parentAgentId: string, worker: WorkerName): WorkerEntry | undefined {
    return this.byParent.get(parentAgentId)?.find((entry) => entry.record.worker === worker);
  }

  private fullHoldings(parentAgentId: string): FullHolding[] {
    return (this.byParent.get(parentAgentId) ?? []).flatMap((entry) => entry.holdings.filter(isFull));
  }

  /**
   * The Worker that has the conversation of this delivered target, if any:
   * its full holdings only. A task's source thread is where the task was
   * asked, so its messages stay the parent's (the Worker may still read and
   * post there). Keyed as `heldObjectOf` keys a delivery (requestTargetKey).
   */
  holderOf(parentAgentId: string, target: string): WorkerName | null {
    const key = requestTargetKey(target);
    return this.fullHoldings(parentAgentId).find((holding) => holding.object.target === key)?.worker ?? null;
  }

  /** The Worker that follows this app item (`third_party_event.inbox_item_target`), if any. */
  holderOfAppItem(parentAgentId: string, item: string | null | undefined): WorkerName | null {
    if (typeof item !== "string" || !item) return null;
    return this.byParent.get(parentAgentId)?.find((entry) => entry.record.appItems?.includes(item as AppItemTarget))?.record.worker ?? null;
  }

  /** The app items this Worker follows, in the order it followed them. */
  appItemsOf(parentAgentId: string, worker: WorkerName): AppItemTarget[] {
    return [...(this.entryOf(parentAgentId, worker)?.record.appItems ?? [])];
  }

  /** The app items this Worker follows (a record of it, or its one-holding view), each with the last notice it got about it (its end item's lines). */
  static followedItemsOf(delegation: Pick<Delegation, "appItems" | "appItemLast">): WorkerFollowedItem[] {
    return (delegation.appItems ?? []).map((target) => {
      const last = delegation.appItemLast?.[target];
      return last ? { target, last } : { target };
    });
  }

  /** The app items this Worker follows, with their last notices. */
  followedItemsOf(parentAgentId: string, worker: WorkerName): WorkerFollowedItem[] {
    const entry = this.entryOf(parentAgentId, worker);
    return entry ? DelegationTable.followedItemsOf(entry.record) : [];
  }

  /**
   * A notice of an app item this Worker follows came to it: the newest is
   * kept (an older one, sent before it, is not). One saying the same as the
   * last keeps when that first came (`since`: `checks running since 10:31Z`).
   * False: it does not follow the item.
   */
  setAppItemLast(parentAgentId: string, worker: WorkerName, item: string, last: WorkerFollowedItemLast): boolean {
    const record = this.entryOf(parentAgentId, worker)?.record;
    if (!record?.appItems?.includes(item as AppItemTarget)) return false;
    const was = record.appItemLast?.[item as AppItemTarget];
    if (was && (Date.parse(was.at) || 0) > (Date.parse(last.at) || 0)) return false;
    const { since: _given, ...given } = last;
    const since = was && was.title === last.title ? was.since ?? was.at : null;
    const kept: WorkerFollowedItemLast = since && since !== last.at ? { ...given, since } : given;
    record.appItemLast = { ...record.appItemLast, [item]: kept };
    this.write(parentAgentId);
    return true;
  }

  /**
   * `raft worker follow`: the Worker follows the item, unless another Worker
   * of the same parent does (refused) or it follows WORKER_FOLLOW_MAX_ITEMS
   * already. Following one it follows changes nothing.
   */
  claimAppItem(parentAgentId: string, worker: WorkerName, item: AppItemTarget): AppItemClaim {
    const all = this.byParent.get(parentAgentId) ?? [];
    const own = all.find((entry) => entry.record.worker === worker);
    if (!own) return { ok: false, reason: "no_delegation" };
    const other = all.find((entry) => entry !== own && entry.record.appItems?.includes(item));
    if (other) return { ok: false, reason: "held", holder: other.record.worker, heldObject: shownObject(other.holdings.find(isFull) ?? other.holdings[0]) };
    const items = own.record.appItems ?? [];
    if (items.includes(item)) return { ok: true, already: true };
    if (items.length >= WORKER_FOLLOW_MAX_ITEMS) return { ok: false, reason: "cap" };
    own.record.appItems = [...items, item];
    this.write(parentAgentId);
    return { ok: true, already: false };
  }

  /** The live task holding whose source thread this target is, if any (its messages reach the parent, with a line saying so). */
  sourceOf(parentAgentId: string, target: string): { worker: WorkerName; task: string; since?: string } | null {
    const key = canonicalTarget(target);
    const holding = this.fullHoldings(parentAgentId).find((each) => each.object.kind === "task" && each.object.sourceThread === key);
    return holding ? { worker: holding.worker, task: objectName(holding.object), ...(holding.since ? { since: holding.since } : {}) } : null;
  }

  /**
   * A Worker that has this object, or a part of it: one side's object is in
   * the other's scope (full holdings). Two tasks' source threads never
   * collide with each other (the thread stays the parent's, and both Workers
   * may post there).
   */
  conflictWith(parentAgentId: string, object: DelegationObject, except?: WorkerName): DelegationConflict | null {
    return conflictAmong(this.fullHoldings(parentAgentId).filter((holding) => holding.worker !== except), object);
  }

  /** A full holding of this target (as a request names it), the Worker's own or another's. */
  fullHoldingOf(parentAgentId: string, target: string): FullHolding | null {
    const key = requestTargetKey(target);
    const found = this.fullHoldings(parentAgentId).find((holding) => holding.object.target === key);
    return found ? { ...found } : null;
  }

  /** Every live task holding of the parent's Workers whose source thread is this one (a thread's tasks the parent is told about). */
  tasksFromThread(parentAgentId: string, thread: string): Array<{ worker: WorkerName; object: string }> {
    const key = requestTargetKey(thread);
    return this.fullHoldings(parentAgentId)
      .filter((holding) => holding.object.kind === "task" && holding.object.sourceThread === key)
      .map((holding) => ({ worker: holding.worker, object: objectName(holding.object) }));
  }

  /** Another Worker's post holding of this target (as a request names it), if any. */
  posterOf(parentAgentId: string, target: string, except?: WorkerName): WorkerName | null {
    const key = requestTargetKey(target);
    return (this.byParent.get(parentAgentId) ?? []).find((entry) => entry.record.worker !== except && entry.holdings.some((held) => held.mode === "post" && requestTargetKey(held.object.target) === key))?.record.worker ?? null;
  }

  /**
   * For each of this Worker's task holdings (or only `object`), the other
   * Workers' live task holdings from the same source thread, oldest first
   * (none for a thread, or a task without a source).
   */
  sharingSourceWith(parentAgentId: string, worker: WorkerName, object?: DelegationObject): Array<{ worker: WorkerName; object: string }> {
    const own = object ? [object] : (this.entryOf(parentAgentId, worker)?.holdings ?? []).filter(isFull).map((holding) => holding.object);
    const sources = new Set(own.flatMap((each) => (each.kind === "task" && each.sourceThread ? [each.sourceThread] : [])));
    if (sources.size === 0) return [];
    return this.fullHoldings(parentAgentId)
      .filter((holding) => holding.worker !== worker && holding.object.kind === "task" && holding.object.sourceThread !== null && sources.has(holding.object.sourceThread))
      .map((holding) => ({ worker: holding.worker, object: objectName(holding.object) }));
  }

  /** Every target this Worker's deliveries come from: the union of its full holdings' scopes (canonical keys, in the order it took them). */
  scopeOfWorker(parentAgentId: string, worker: WorkerName): string[] {
    const targets = (this.entryOf(parentAgentId, worker)?.holdings ?? []).filter(isFull).flatMap((holding) => scopeOf(holding.object));
    return [...new Set(targets)];
  }

  /**
   * A Worker starts: its record and what the start hands it, in one step.
   * Every holding is checked first (`refusalOf`, against the table and the
   * holdings before it), then the table changes and its file is written
   * once: a refused holding throws with nothing recorded. The caller
   * checked `conflictWith` in the same synchronous step.
   */
  addWorker(parentAgentId: string, record: WorkerRecord, holdings: readonly Holding[] = []): void {
    if (this.entryOf(parentAgentId, record.worker)) throw new Error(`worker already recorded: ${record.worker}`);
    const all = this.byParent.get(parentAgentId) ?? [];
    const entry: WorkerEntry = { record: { ...record }, holdings: [] };
    const accepted: Holding[] = [];
    for (const holding of holdings) {
      const refusal = refusalOf([...all, { ...entry, holdings: accepted }], entry.record.worker, holding);
      if (refusal) throw new Error(refusal);
      accepted.push({ ...holding });
    }
    entry.holdings = accepted;
    this.byParent.set(parentAgentId, [...all, entry]);
    this.write(parentAgentId);
  }

  /**
   * A running Worker takes one more conversation (`delegate`), checked
   * before anything changes (`refusalOf`): a conflict throws. A full
   * holding collides with another Worker's full holding (`conflictWith`)
   * or post holding; a post holding with another Worker's full holding.
   */
  addHolding(parentAgentId: string, worker: WorkerName, holding: Holding): void {
    const entry = this.entryOf(parentAgentId, worker);
    if (!entry) throw new Error(`no worker recorded: ${worker}`);
    const refusal = refusalOf(this.byParent.get(parentAgentId) ?? [], worker, holding);
    if (refusal) throw new Error(refusal);
    entry.holdings.push({ ...holding });
    this.write(parentAgentId);
  }

  /**
   * Records a Worker and what a start hands it (its object, and its `also`
   * as post holdings) in one step: `addWorker` with those holdings.
   */
  add(parentAgentId: string, delegation: Delegation): void {
    const { worker, object, since, also, unfinished, olderDropped, ...rest } = delegation;
    const at = since ? { since } : {};
    this.addWorker(parentAgentId, { worker, ...at, ...rest }, [
      { worker, mode: "full", object, ...at, ...(unfinished ? { unfinished: [...unfinished] } : {}), ...(olderDropped ? { olderDropped } : {}) },
      ...(also ?? []).map((target): Holding => ({ worker, mode: "post", object: { kind: "post", target }, ...at })),
    ]);
  }

  /** What the Worker holds unfinished now, kept on disk with the full holding each came from. */
  setUnfinished(parentAgentId: string, worker: WorkerName, unfinished: readonly AgentMessage[]): void {
    const fulls = (this.entryOf(parentAgentId, worker)?.holdings ?? []).filter(isFull);
    if (fulls.length === 0) return;
    for (const [holding, messages] of splitUnfinished(fulls, unfinished)) {
      const { unfinished: kept, olderDropped } = capped(messages);
      holding.unfinished = kept;
      if (olderDropped) holding.olderDropped = olderDropped;
      else delete holding.olderDropped;
    }
    this.write(parentAgentId);
  }

  /** The Worker posted under a post holding (listed in its end item, a daemon restart's too). */
  addAlsoPost(parentAgentId: string, worker: WorkerName, post: { target: string; messageId: string }): void {
    const record = this.entryOf(parentAgentId, worker)?.record;
    if (!record) return;
    const posts = [...(record.alsoPosts ?? []), post];
    const dropped = Math.max(0, posts.length - MAX_ALSO_POSTS);
    record.alsoPosts = posts.slice(dropped);
    if (dropped > 0) record.alsoPostsDropped = (record.alsoPostsDropped ?? 0) + dropped;
    this.write(parentAgentId);
  }

  /** The Worker delivered something (#31): its first line kept for its end item (a daemon restart's too), the first few only, all counted. */
  addDelivered(parentAgentId: string, worker: WorkerName, line: string): void {
    const record = this.entryOf(parentAgentId, worker)?.record;
    if (!record) return;
    const lines = record.deliveredLines ?? [];
    if (lines.length < WORKER_DELIVERED_LISTED_MAX) record.deliveredLines = [...lines, line];
    record.deliveredCount = (record.deliveredCount ?? 0) + 1;
    this.write(parentAgentId);
  }

  /** The live Worker's one-holding view (its first full holding, its post holdings as `also`). */
  of(parentAgentId: string, worker: WorkerName): Delegation | null {
    const entry = this.entryOf(parentAgentId, worker);
    return entry ? viewOf(entry) : null;
  }

  /** The live Worker's record (what is not about one conversation). */
  workerOf(parentAgentId: string, worker: WorkerName): WorkerRecord | null {
    const record = this.entryOf(parentAgentId, worker)?.record;
    return record ? { ...record } : null;
  }

  /** What the live Worker holds, in the order it took them. */
  holdingsOf(parentAgentId: string, worker: WorkerName): Holding[] {
    return (this.entryOf(parentAgentId, worker)?.holdings ?? []).map((holding) => ({ ...holding }));
  }

  /** Where the Worker ran git so far, kept on disk (a daemon start after a crash reads them). */
  /** #40 `--name`: kept on its record (an end item written after a crash names it too). */
  setLabel(parentAgentId: string, worker: WorkerName, label: string): void {
    const record = this.entryOf(parentAgentId, worker)?.record;
    if (!record) return;
    record.label = label;
    this.write(parentAgentId);
  }

  setGitDirs(parentAgentId: string, worker: WorkerName, gitDirs: readonly string[]): void {
    const record = this.entryOf(parentAgentId, worker)?.record;
    if (!record) return;
    record.gitDirs = [...gitDirs];
    this.write(parentAgentId);
  }

  /** The daemon's shutdown ended this Worker: what its end read goes with its kept record, for the next start's item. */
  setRetiredReport(parentAgentId: string, worker: WorkerName, report: NonNullable<Delegation["endReport"]>): void {
    const entry = this.retiredByParent.get(parentAgentId)?.find((each) => each.record.worker === worker);
    if (!entry) return;
    entry.record.endReport = report;
    this.write(parentAgentId);
  }

  /**
   * One conversation comes back (full: matched by its object; post: by the
   * target as a request names it). The Worker keeps the rest. Returns what
   * it held, or null.
   */
  removeHolding(parentAgentId: string, worker: WorkerName, target: string): Holding | null {
    const entry = this.entryOf(parentAgentId, worker);
    if (!entry) return null;
    const key = requestTargetKey(target);
    const index = entry.holdings.findIndex((holding) => (isFull(holding) ? holding.object.target === canonicalTarget(target) : requestTargetKey(holding.object.target) === key));
    if (index < 0) return null;
    const [removed] = entry.holdings.splice(index, 1);
    this.write(parentAgentId);
    return removed!;
  }

  /**
   * The Worker ends: routing ends for everything it holds. `keepForRestart`:
   * the daemon is stopping, so its record (with these unfinished deliveries,
   * each with the holding it came from) stays on disk for the next start to
   * hand back.
   */
  removeWorker(parentAgentId: string, worker: WorkerName, options: { keepForRestart?: readonly AgentMessage[] } = {}): void {
    const all = this.byParent.get(parentAgentId) ?? [];
    const removed = all.find((entry) => entry.record.worker === worker);
    const rest = all.filter((entry) => entry.record.worker !== worker);
    if (rest.length > 0) this.byParent.set(parentAgentId, rest);
    else this.byParent.delete(parentAgentId);
    if (removed && options.keepForRestart) {
      const retired = this.retiredByParent.get(parentAgentId) ?? [];
      const fulls = removed.holdings.filter(isFull);
      const split = splitUnfinished(fulls, options.keepForRestart);
      const holdings = removed.holdings.map((holding): Holding => {
        if (!isFull(holding)) return holding;
        const { olderDropped: _was, ...kept } = holding;
        return { ...kept, ...capped(split.get(holding) ?? []) };
      });
      retired.push({ record: removed.record, holdings });
      this.retiredByParent.set(parentAgentId, retired);
    }
    this.write(parentAgentId);
  }

  /** `removeWorker`, by its earlier name. */
  remove(parentAgentId: string, worker: WorkerName, options: { keepForRestart?: readonly AgentMessage[] } = {}): void {
    this.removeWorker(parentAgentId, worker, options);
  }

  /** The live Workers' one-holding views (a Worker without a full holding has none). */
  list(parentAgentId: string): Delegation[] {
    return (this.byParent.get(parentAgentId) ?? []).flatMap((entry) => viewOf(entry) ?? []);
  }

  /**
   * At a daemon start: every Worker a previous run left on disk (its
   * one-holding view), for the hand-back. Read only: each file stays until
   * `removeLeftover`, after its hand-back is written, so a crash in between
   * loses none of it. A Worker without a full holding held no messages: its
   * record comes in `holdingless` (its git dirs, its shutdown's end report),
   * with its post holdings' targets (`also`, for its end item). The agents
   * dir is shared by every server's runner: the caller takes only its own
   * server's (#200, WorkerHost). `parentAgentId`: that parent's only.
   */
  leftovers(parentAgentId?: string): Array<{ parentAgentId: string; delegations: Delegation[]; holdingless: HoldinglessWorker[] }> {
    const stateRoot = path.join(this.agentsDir, AGENT_STATE_DIR_NAME);
    if (!existsSync(stateRoot)) return [];
    const found: Array<{ parentAgentId: string; delegations: Delegation[]; holdingless: HoldinglessWorker[] }> = [];
    const parents = parentAgentId !== undefined
      ? [parentAgentId]
      : readdirSync(stateRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => decodeURIComponent(entry.name));
    for (const parent of parents) {
      const file = agentStateFile(this.agentsDir, parent, TABLE_FILE);
      if (!existsSync(file)) continue;
      const workers = readTable(file);
      found.push({
        parentAgentId: parent,
        delegations: workers.flatMap((worker) => viewOf(worker) ?? []),
        holdingless: workers.filter((worker) => !worker.holdings.some(isFull)).map((worker) => {
          const also = worker.holdings.flatMap((holding) => (holding.mode === "post" ? [holding.object.target] : []));
          return { ...worker.record, ...(also.length > 0 ? { also } : {}) };
        }),
      });
    }
    return found;
  }

  /** A parent's leftovers were handed back: their record goes (nothing of this run is in it yet). */
  removeLeftover(parentAgentId: string): void {
    rmSync(agentStateFile(this.agentsDir, parentAgentId, TABLE_FILE), { force: true });
  }

  private write(parentAgentId: string): void {
    const entries = [...(this.byParent.get(parentAgentId) ?? []), ...(this.retiredByParent.get(parentAgentId) ?? [])];
    writeAgentStateText(agentStateFile(this.agentsDir, parentAgentId, TABLE_FILE), `${JSON.stringify({ v: 2, delegations: entries.flatMap(rowsOf) })}\n`);
  }
}

/**
 * The full holding (of these objects) a delivered message is of, by its
 * conversation's name, keyed as every per-holding lookup is (requestTargetKey:
 * a DM peer's `~agent`/`~human` kind dropped); null for none (an app item's
 * notice, a related one).
 */
export function heldObjectOf(objects: readonly DelegationObject[], message: AgentMessage): DelegationObject | null {
  const key = requestTargetKey(formatAgentMessageVisibleTarget(message));
  return objects.find((object) => object.target === key) ?? null;
}

/** A Worker that has this object, or a part of it, among these full holdings (`conflictWith`). */
function conflictAmong(fulls: readonly FullHolding[], object: DelegationObject): DelegationConflict | null {
  const wanted = scopeOf(object);
  for (const holding of fulls) {
    const held = scopeOf(holding.object);
    const key = held.includes(object.target) ? object.target : wanted.includes(holding.object.target) ? holding.object.target : null;
    // Shown as named: the holder's own spelling of its object (or of its task's source thread), else the request's.
    const collides = key === null ? null : shownKey(key, holding.object) ?? shownKey(key, object) ?? key;
    if (collides) return { holder: holding.worker, heldObject: objectName(holding.object), collides, ...(holding.since ? { since: holding.since } : {}) };
  }
  return null;
}

/**
 * Why `worker` may not take this holding, given the Workers in `entries`
 * (its own entry among them), or null. A full holding collides with
 * another Worker's full holding (`conflictWith`) or post holding, and with
 * the same conversation the Worker holds already; one that overlaps only
 * its own scope (a task whose source thread it holds, a thread one of its
 * tasks was asked in) is allowed (design Q10, Archer). A post holding
 * collides with another Worker's full holding.
 */
function refusalOf(entries: readonly WorkerEntry[], worker: WorkerName, holding: Holding): string | null {
  if (holding.worker !== worker) return `no worker recorded: ${worker}`;
  const others = entries.filter((each) => each.record.worker !== worker);
  const own = entries.find((each) => each.record.worker === worker);
  const key = requestTargetKey(holding.object.target);
  if (holding.mode === "full") {
    if (own?.holdings.some((held) => isFull(held) && held.object.target === holding.object.target)) return `delegation conflict: ${worker} holds ${shownObject(holding)} already`;
    const conflict = conflictAmong(others.flatMap((each) => each.holdings.filter(isFull)), holding.object);
    if (conflict) return `delegation conflict: ${describeDelegationConflict(conflict)}`;
    const poster = others.find((each) => each.holdings.some((held) => held.mode === "post" && requestTargetKey(held.object.target) === key));
    if (poster) return `delegation conflict: ${shownObject(holding)} is a post holding of ${poster.record.worker}`;
    return null;
  }
  const holder = others.find((each) => each.holdings.some((held) => isFull(held) && scopeOf(held.object).includes(key)));
  return holder ? `delegation conflict: ${shownObject(holding)} is with ${holder.record.worker}` : null;
}

/**
 * A Worker as rows a daemon before holdings reads (`v: 1`): one per full
 * holding, its own fields and its post holdings (`also`) on the first row
 * only; a Worker without a full holding, one row without an object.
 */
function rowsOf(entry: WorkerEntry): Array<Record<string, unknown>> {
  const { worker, since: workerSince, ...own } = entry.record;
  const also = entry.holdings.flatMap((holding) => (holding.mode === "post" ? [holding.object.target] : []));
  const fulls = entry.holdings.filter(isFull);
  // Every unfinished message of the Worker on its FIRST row (#22 part 6, Tenny's rollback test): an older
  // daemon hands back a Worker's first row and then skips its other rows (their Worker's end item is
  // written: `leftoverEnded`), so a message on a later row would be lost. This daemon's start gives each
  // message its own conversation by its target (WorkerHost's leftovers, `held`), whatever row it is on.
  const unfinished = fulls.some((each) => each.unfinished !== undefined) ? mergedBySeq(fulls.map((each) => each.unfinished ?? [])) : undefined;
  const dropped = fulls.flatMap((each) => (each.olderDropped ? [each.olderDropped] : []));
  const olderDropped = dropped.length === 0 ? undefined : {
    count: dropped.reduce((count, each) => count + each.count, 0),
    first: mergedBySeq(dropped.map((each) => [each.first]))[0]!,
  };
  const first = { ...(also.length > 0 ? { also } : {}), ...own };
  if (fulls.length === 0) return [{ worker, ...(workerSince ? { since: workerSince } : {}), ...first }];
  return fulls.map(({ object, since }, index) => ({
    worker,
    object,
    ...(since ? { since } : {}),
    ...(index === 0 ? first : {}),
    ...(index === 0 && unfinished ? { unfinished } : {}),
    ...(index === 0 && olderDropped ? { olderDropped } : {}),
  }));
}

type TableRow = { worker?: unknown; object?: { kind?: unknown; target?: unknown; sourceThread?: unknown; sourceThreadName?: unknown; name?: unknown }; unfinished?: unknown; olderDropped?: { count?: unknown; first?: unknown }; appItems?: unknown; gitDirs?: unknown; endReport?: unknown };

/**
 * What a previous run left, `v: 1` (one row per Worker) or `v: 2` (one row per
 * full holding, the Worker's own fields on its first): rows of one Worker
 * are grouped. An unreadable or malformed record reads as none (nothing is
 * restored from it); a row whose object does not read keeps its Worker.
 */
function readTable(file: string): WorkerEntry[] {
  const text = readPlainSmallFile(file, TABLE_MAX_BYTES);
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = parsed && typeof parsed === "object" && "delegations" in parsed && Array.isArray(parsed.delegations) ? parsed.delegations : [];
  const entries: WorkerEntry[] = [];
  for (const row of rows as TableRow[]) {
    const worker = typeof row?.worker === "string" ? parseWorkerName(row.worker) : null;
    if (!worker) continue;
    let entry = entries.find((each) => each.record.worker === worker);
    if (!entry) {
      entry = { record: recordOf(worker, row), holdings: [] };
      entries.push(entry);
      for (const target of alsoOf(row as Record<string, unknown>).also ?? []) entry.holdings.push({ worker, mode: "post", object: { kind: "post", target } });
    }
    const object = row.object;
    if (!object || typeof object.target !== "string") continue;
    // Only what reads as a delivered message comes back: an id, a conversation, a body.
    const unfinished = (Array.isArray(row.unfinished) ? row.unfinished : []).filter((message): message is AgentMessage =>
      Boolean(message) && typeof message === "object"
      && typeof (message as AgentMessage).message_id === "string"
      && typeof (message as AgentMessage).channel_type === "string"
      && typeof (message as AgentMessage).content === "string");
    const dropped = row.olderDropped;
    const olderDropped = dropped && typeof dropped.count === "number" && dropped.count > 0 && dropped.first && typeof dropped.first === "object"
      && typeof (dropped.first as AgentMessage).message_id === "string"
      ? { olderDropped: { count: dropped.count, first: dropped.first as AgentMessage } }
      : {};
    // Full holdings before post ones, in the order they were written.
    const at = entry.holdings.filter(isFull).length;
    // Its name only as one of its key's spellings; a record without one (written before names were kept) shows its key.
    const name = typeof object.name === "string" ? nameField(object.name, object.target) : {};
    if (object.kind === "thread") entry.holdings.splice(at, 0, { worker, mode: "full", object: { kind: "thread", target: object.target as ThreadTarget, ...name }, unfinished, ...olderDropped });
    else if (object.kind === "task") {
      const sourceThread = typeof object.sourceThread === "string" ? object.sourceThread as ThreadTarget : null;
      // Its source thread's spelling likewise only as one of that key's (a record written before has none: its key shows).
      const sourceName = sourceThread && typeof object.sourceThreadName === "string" ? nameField(object.sourceThreadName, sourceThread).name : undefined;
      entry.holdings.splice(at, 0, { worker, mode: "full", object: { kind: "task", target: object.target as TaskTarget, sourceThread, ...(sourceName ? { sourceThreadName: sourceName } : {}), ...name }, unfinished, ...olderDropped });
    }
  }
  return entries;
}

/** A Worker's own fields, from its first row, as far as they read as written. */
function recordOf(worker: WorkerName, row: TableRow): WorkerRecord {
  const { alsoPosts, alsoPostsDropped } = alsoOf(row as Record<string, unknown>);
  const { deliveredLines, deliveredCount } = deliveredOf(row as Record<string, unknown>);
  const items = (Array.isArray(row.appItems) ? row.appItems : [])
    .map((item) => (typeof item === "string" ? parseAppItemTarget(item) : null))
    .filter((item): item is AppItemTarget => item !== null)
    .slice(0, WORKER_FOLLOW_MAX_ITEMS);
  const last = appItemLastOf((row as { appItemLast?: unknown }).appItemLast, items);
  const gitDirs = Array.isArray(row.gitDirs) ? { gitDirs: row.gitDirs.filter((dir): dir is string => typeof dir === "string" && path.isAbsolute(dir)).slice(-WORK_STATE_GIT_DIRS_MAX) } : {};
  const endReport = endReportOf(row.endReport);
  const launchId = typeof (row as { launchId?: unknown }).launchId === "string" && isWorkerLaunchId((row as { launchId: string }).launchId) ? { launchId: (row as { launchId: string }).launchId } : {};
  const noOutputAfter = (row as { noOutputAfterMs?: unknown }).noOutputAfterMs;
  const label = workerLabelOrNull((row as { label?: unknown }).label);
  return {
    worker,
    ...(alsoPosts ? { alsoPosts } : {}),
    ...(alsoPostsDropped ? { alsoPostsDropped } : {}),
    ...(deliveredLines ? { deliveredLines } : {}),
    ...(deliveredCount ? { deliveredCount } : {}),
    ...(items.length > 0 ? { appItems: items } : {}),
    ...(last ? { appItemLast: last } : {}),
    ...gitDirs,
    ...launchId,
    ...(endReport ? { endReport } : {}),
    ...(typeof noOutputAfter === "number" && Number.isInteger(noOutputAfter) && noOutputAfter >= 0 ? { noOutputAfterMs: noOutputAfter } : {}),
    ...(label ? { label } : {}),
  };
}

/** A record's `deliveredLines` and `deliveredCount` (#31), as far as they read as written (the count never below the lines). */
function deliveredOf(row: Record<string, unknown>): Pick<WorkerRecord, "deliveredLines" | "deliveredCount"> {
  const lines = (Array.isArray(row.deliveredLines) ? row.deliveredLines : []).filter((line): line is string => typeof line === "string").slice(0, WORKER_DELIVERED_LISTED_MAX);
  const count = typeof row.deliveredCount === "number" && Number.isInteger(row.deliveredCount) && row.deliveredCount > 0 ? row.deliveredCount : 0;
  const total = Math.max(count, lines.length);
  return { ...(lines.length > 0 ? { deliveredLines: lines } : {}), ...(total > 0 ? { deliveredCount: total } : {}) };
}

/** A record's `also`, `alsoPosts` and `alsoPostsDropped`, as far as they read as written. */
function alsoOf(row: Record<string, unknown>): Pick<Delegation, "also" | "alsoPosts" | "alsoPostsDropped"> {
  const also = Array.isArray(row.also) ? row.also.filter((each): each is string => typeof each === "string") : [];
  const posts = (Array.isArray(row.alsoPosts) ? row.alsoPosts : []).filter((post): post is { target: string; messageId: string } =>
    Boolean(post) && typeof post === "object" && typeof (post as Record<string, unknown>).target === "string" && typeof (post as Record<string, unknown>).messageId === "string");
  const dropped = typeof row.alsoPostsDropped === "number" && Number.isInteger(row.alsoPostsDropped) && row.alsoPostsDropped > 0 ? row.alsoPostsDropped : 0;
  return { ...(also.length > 0 ? { also } : {}), ...(posts.length > 0 ? { alsoPosts: posts } : {}), ...(dropped > 0 ? { alsoPostsDropped: dropped } : {}) };
}

/** A record's last notices, of the items it follows only, as far as they read as written; null for none. */
function appItemLastOf(value: unknown, items: readonly AppItemTarget[]): Delegation["appItemLast"] | null {
  if (!value || typeof value !== "object") return null;
  const kept: Partial<Record<AppItemTarget, WorkerFollowedItemLast>> = {};
  for (const item of items) {
    const last = (value as Record<string, unknown>)[item];
    if (!last || typeof last !== "object") continue;
    const { title, objectTitle, closed, at, since, event } = last as Record<string, unknown>;
    if (typeof title !== "string" || !title || typeof at !== "string") continue;
    kept[item] = { title, at, ...(typeof objectTitle === "string" && objectTitle ? { objectTitle } : {}), ...(closed === true ? { closed: true as const } : {}), ...(typeof since === "string" && since ? { since } : {}), ...(typeof event === "string" && /^[0-9a-f]{8}$/u.test(event) ? { event } : {}) };
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

/** A kept end report as the shutdown wrote it; anything that does not read as one is none (the item then says only why). */
function endReportOf(value: unknown): Delegation["endReport"] | null {
  if (!value || typeof value !== "object") return null;
  const { workState, lastStep } = value as { workState?: unknown; lastStep?: unknown };
  const state = workState && typeof workState === "object" && Array.isArray((workState as WorkerWorkState).repos)
    && (workState as WorkerWorkState).repos.every((repo) => repo && typeof repo.path === "string" && typeof repo.changed === "number" && typeof repo.untracked === "number")
    ? workState as WorkerWorkState
    : null;
  const step = lastStep && typeof lastStep === "object" ? lastStep as WorkerLastStep : null;
  const progress = step?.progress && typeof step.progress.text === "string" && typeof step.progress.at === "string" ? step.progress : null;
  const doing = typeof step?.doing === "string" ? step.doing : null;
  return { workState: state, lastStep: step ? { progress, doing } : null };
}
