// Worker v1, phase 1b: which conversation of a parent agent is with which of
// its Workers. A delegation binds one object (a thread, or a task's own
// conversation, with the task's source thread beside it) to one Worker. While
// it lasts, the object's deliveries go to the Worker and never to the parent
// (core.ts `agent:deliver`). A task's source thread stays the parent's (#16778),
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
import { AGENT_INBOX_OBJECT_REF_MAX_CHARS, AGENT_INBOX_OBJECT_REF_PATTERN, formatRaftChannelTaskRef, formatRaftDmTaskRef, formatRaftLoungeTaskRef, isWorkerLaunchId, parseRaftRefTarget, WORKER_FOLLOW_MAX_ITEMS, type AgentMessage, type WorkerFollowedItem, type WorkerFollowedItemLast, type WorkerLastStep, type WorkerWorkState } from "@botiverse/raft-shared";
import { WORK_STATE_GIT_DIRS_MAX } from "./workerWorkState";
import { AGENT_STATE_DIR_NAME, agentStateFile, readPlainSmallFile, writeAgentStateText } from "../agentStateFiles";
import { parseWorkerName, type WorkerName } from "./workerIdentity";

/** A thread target as a delivery's: `#ch:abcd1234`, `dm:@peer:abcd1234`, `lounge:@agent:abcd1234`. */
export type ThreadTarget = string & { readonly __brand: "DelegationThreadTarget" };
/** A task's own conversation as a delivery's: `#ch:#7`, `dm:@peer:#7`, `lounge:@agent:#7`. */
export type TaskTarget = string & { readonly __brand: "DelegationTaskTarget" };

export type DelegationObject =
  | { kind: "thread"; target: ThreadTarget }
  /** `sourceThread`: the thread of the message the task was created from; null when the task has no recorded source. */
  | { kind: "task"; target: TaskTarget; sourceThread: ThreadTarget | null };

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
      return { ok: true, object: { kind: "thread", target: canonicalTarget(`lounge:@${ref.agentName}:${ref.threadShortId}`) as ThreadTarget } };
    case "channel-thread":
      return { ok: true, object: { kind: "thread", target: canonicalTarget(`#${ref.channelName}:${ref.threadShortId}`) as ThreadTarget } };
    case "dm-thread":
      return { ok: true, object: { kind: "thread", target: canonicalTarget(`dm:@${dmPeer(ref.peerName)}:${ref.threadShortId}`) as ThreadTarget } };
    case "task": {
      const peer = ref.peerName !== undefined ? dmPeer(ref.peerName) : undefined;
      const lounge = ref.loungeAgentName;
      const conversation = lounge !== undefined ? `lounge:@${lounge}` : ref.channelName !== undefined ? `#${ref.channelName}` : peer !== undefined ? `dm:@${peer}` : null;
      if (conversation === null) return { ok: false, reason: "not_a_conversation" };
      // The delivered message's key (formatAgentMessageTaskRef), from the same formatter.
      const target = canonicalTarget(lounge !== undefined
        ? formatRaftLoungeTaskRef(lounge, ref.taskNumber)
        : ref.channelName !== undefined ? formatRaftChannelTaskRef(ref.channelName, ref.taskNumber) : formatRaftDmTaskRef(peer!, ref.taskNumber));
      if (request.taskSourceMessageId === undefined) return { ok: false, reason: "task_source_unknown" };
      const source = request.taskSourceMessageId?.trim();
      return {
        ok: true,
        object: {
          kind: "task",
          target: target as TaskTarget,
          sourceThread: source ? canonicalTarget(`${conversation}:${source.slice(0, 8)}`) as ThreadTarget : null,
        },
      };
    }
    default:
      return { ok: false, reason: "not_a_conversation" };
  }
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

const TABLE_FILE = "delegations.json";
const TABLE_MAX_BYTES = 256 * 1024;

/**
 * The parents' delegations, in memory and on disk beside each parent's other
 * daemon records (`.agent-state/<parent>/delegations.json`). The file is kept
 * only so a later phase can hand a Worker's messages back after a restart: at
 * a daemon start every delegation is ended (`leftovers`, then `removeLeftover`
 * once handed back), none restored.
 */
export class DelegationTable {
  private readonly byParent = new Map<string, Delegation[]>();
  /** Ended by the daemon's shutdown: off the routing, kept on disk for the next start to hand back. */
  private readonly retiredByParent = new Map<string, Delegation[]>();

  constructor(private readonly agentsDir: string) {}

  /**
   * The Worker that has the conversation of this delivered target, if any:
   * its object only. A task's source thread is where the task was asked, so
   * its messages stay the parent's (the Worker may still read and post there).
   */
  holderOf(parentAgentId: string, target: string): WorkerName | null {
    const key = canonicalTarget(target);
    return this.byParent.get(parentAgentId)?.find((delegation) => delegation.object.target === key)?.worker ?? null;
  }

  /** The Worker that follows this app item (`third_party_event.inbox_item_target`), if any. */
  holderOfAppItem(parentAgentId: string, item: string | null | undefined): WorkerName | null {
    if (typeof item !== "string" || !item) return null;
    return this.byParent.get(parentAgentId)?.find((delegation) => delegation.appItems?.includes(item as AppItemTarget))?.worker ?? null;
  }

  /** The app items this Worker follows, in the order it followed them. */
  appItemsOf(parentAgentId: string, worker: WorkerName): AppItemTarget[] {
    return [...(this.byParent.get(parentAgentId)?.find((delegation) => delegation.worker === worker)?.appItems ?? [])];
  }

  /** The app items this delegation's Worker follows, each with the last notice it got about it (its end item's lines). */
  static followedItemsOf(delegation: Pick<Delegation, "appItems" | "appItemLast">): WorkerFollowedItem[] {
    return (delegation.appItems ?? []).map((target) => {
      const last = delegation.appItemLast?.[target];
      return last ? { target, last } : { target };
    });
  }

  /** The app items this Worker follows, with their last notices. */
  followedItemsOf(parentAgentId: string, worker: WorkerName): WorkerFollowedItem[] {
    const delegation = this.byParent.get(parentAgentId)?.find((each) => each.worker === worker);
    return delegation ? DelegationTable.followedItemsOf(delegation) : [];
  }

  /**
   * A notice of an app item this Worker follows came to it: the newest is
   * kept (an older one, sent before it, is not). One saying the same as the
   * last keeps when that first came (`since`: `checks running since 10:31Z`).
   * False: it does not follow the item.
   */
  setAppItemLast(parentAgentId: string, worker: WorkerName, item: string, last: WorkerFollowedItemLast): boolean {
    const delegation = this.byParent.get(parentAgentId)?.find((each) => each.worker === worker);
    if (!delegation?.appItems?.includes(item as AppItemTarget)) return false;
    const was = delegation.appItemLast?.[item as AppItemTarget];
    if (was && (Date.parse(was.at) || 0) > (Date.parse(last.at) || 0)) return false;
    const { since: _given, ...given } = last;
    const since = was && was.title === last.title ? was.since ?? was.at : null;
    const kept: WorkerFollowedItemLast = since && since !== last.at ? { ...given, since } : given;
    delegation.appItemLast = { ...delegation.appItemLast, [item]: kept };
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
    const own = all.find((delegation) => delegation.worker === worker);
    if (!own) return { ok: false, reason: "no_delegation" };
    const other = all.find((delegation) => delegation !== own && delegation.appItems?.includes(item));
    if (other) return { ok: false, reason: "held", holder: other.worker, heldObject: other.object.target };
    const items = own.appItems ?? [];
    if (items.includes(item)) return { ok: true, already: true };
    if (items.length >= WORKER_FOLLOW_MAX_ITEMS) return { ok: false, reason: "cap" };
    own.appItems = [...items, item];
    this.write(parentAgentId);
    return { ok: true, already: false };
  }

  /** The live task delegation whose source thread this target is, if any (its messages reach the parent, with a line saying so). */
  sourceOf(parentAgentId: string, target: string): { worker: WorkerName; task: string; since?: string } | null {
    const key = canonicalTarget(target);
    const delegation = this.byParent.get(parentAgentId)?.find((each) => each.object.kind === "task" && each.object.sourceThread === key);
    return delegation ? { worker: delegation.worker, task: delegation.object.target, ...(delegation.since ? { since: delegation.since } : {}) } : null;
  }

  /**
   * A Worker that has this object, or a part of it: one side's object is in
   * the other's scope. Two tasks' source threads never collide with each
   * other (the thread stays the parent's, and both Workers may post there).
   */
  conflictWith(parentAgentId: string, object: DelegationObject): DelegationConflict | null {
    const wanted = scopeOf(object);
    for (const delegation of this.byParent.get(parentAgentId) ?? []) {
      const held = scopeOf(delegation.object);
      const collides = held.includes(object.target) ? object.target : wanted.includes(delegation.object.target) ? delegation.object.target : null;
      if (collides) return { holder: delegation.worker, heldObject: delegation.object.target, collides, ...(delegation.since ? { since: delegation.since } : {}) };
    }
    return null;
  }

  /** The other live task delegations from the same source thread as this Worker's task, oldest first (none for a thread, or a task without a source). */
  sharingSourceWith(parentAgentId: string, worker: WorkerName): Array<{ worker: WorkerName; object: string }> {
    const all = this.byParent.get(parentAgentId) ?? [];
    const own = all.find((delegation) => delegation.worker === worker)?.object;
    if (own?.kind !== "task" || !own.sourceThread) return [];
    return all
      .filter((delegation) => delegation.worker !== worker && delegation.object.kind === "task" && delegation.object.sourceThread === own.sourceThread)
      .map((delegation) => ({ worker: delegation.worker, object: delegation.object.target }));
  }

  /** Records a delegation the caller checked with `conflictWith` in the same synchronous step. */
  add(parentAgentId: string, delegation: Delegation): void {
    const conflict = this.conflictWith(parentAgentId, delegation.object);
    if (conflict) throw new Error(`delegation conflict: ${describeDelegationConflict(conflict)}`);
    this.byParent.set(parentAgentId, [...(this.byParent.get(parentAgentId) ?? []), delegation]);
    this.write(parentAgentId);
  }

  /** What the Worker holds unfinished now, kept with its delegation on disk. */
  setUnfinished(parentAgentId: string, worker: WorkerName, unfinished: readonly AgentMessage[]): void {
    const delegation = this.byParent.get(parentAgentId)?.find((each) => each.worker === worker);
    if (!delegation) return;
    const { unfinished: kept, olderDropped } = capped(unfinished);
    delegation.unfinished = kept;
    if (olderDropped) delegation.olderDropped = olderDropped;
    else delete delegation.olderDropped;
    this.write(parentAgentId);
  }

  /** The Worker posted under its `--also` grant (listed in its end item, a daemon restart's too). */
  addAlsoPost(parentAgentId: string, worker: WorkerName, post: { target: string; messageId: string }): void {
    const delegation = this.byParent.get(parentAgentId)?.find((each) => each.worker === worker);
    if (!delegation) return;
    const posts = [...(delegation.alsoPosts ?? []), post];
    const dropped = Math.max(0, posts.length - MAX_ALSO_POSTS);
    delegation.alsoPosts = posts.slice(dropped);
    if (dropped > 0) delegation.alsoPostsDropped = (delegation.alsoPostsDropped ?? 0) + dropped;
    this.write(parentAgentId);
  }

  /** The live delegation of this Worker. */
  of(parentAgentId: string, worker: WorkerName): Delegation | null {
    return this.byParent.get(parentAgentId)?.find((each) => each.worker === worker) ?? null;
  }

  /** Where the Worker ran git so far, kept with its delegation on disk (a daemon start after a crash reads them). */
  setGitDirs(parentAgentId: string, worker: WorkerName, gitDirs: readonly string[]): void {
    const delegation = this.byParent.get(parentAgentId)?.find((each) => each.worker === worker);
    if (!delegation) return;
    delegation.gitDirs = [...gitDirs];
    this.write(parentAgentId);
  }

  /** The daemon's shutdown ended this Worker: what its end read goes with its kept record, for the next start's item. */
  setRetiredReport(parentAgentId: string, worker: WorkerName, report: NonNullable<Delegation["endReport"]>): void {
    const delegation = this.retiredByParent.get(parentAgentId)?.find((each) => each.worker === worker);
    if (!delegation) return;
    delegation.endReport = report;
    this.write(parentAgentId);
  }

  /**
   * Routing ends. `keepForRestart`: the daemon is stopping, so the record (with
   * these unfinished deliveries) stays on disk for the next start to hand back.
   */
  remove(parentAgentId: string, worker: WorkerName, options: { keepForRestart?: readonly AgentMessage[] } = {}): void {
    const all = this.byParent.get(parentAgentId) ?? [];
    const removed = all.find((delegation) => delegation.worker === worker);
    const rest = all.filter((delegation) => delegation.worker !== worker);
    if (rest.length > 0) this.byParent.set(parentAgentId, rest);
    else this.byParent.delete(parentAgentId);
    if (removed && options.keepForRestart) {
      const retired = this.retiredByParent.get(parentAgentId) ?? [];
      const { olderDropped: _was, ...rest } = removed;
      retired.push({ ...rest, ...capped(options.keepForRestart) });
      this.retiredByParent.set(parentAgentId, retired);
    }
    this.write(parentAgentId);
  }

  list(parentAgentId: string): Delegation[] {
    return [...(this.byParent.get(parentAgentId) ?? [])];
  }

  /**
   * At a daemon start: every delegation a previous run left on disk, for the
   * hand-back. Read only: each file stays until `removeLeftover`, after its
   * hand-back is written, so a crash in between loses none of it.
   */
  leftovers(): Array<{ parentAgentId: string; delegations: Delegation[] }> {
    const stateRoot = path.join(this.agentsDir, AGENT_STATE_DIR_NAME);
    if (!existsSync(stateRoot)) return [];
    const found: Array<{ parentAgentId: string; delegations: Delegation[] }> = [];
    for (const entry of readdirSync(stateRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(stateRoot, entry.name, TABLE_FILE);
      if (!existsSync(file)) continue;
      found.push({ parentAgentId: decodeURIComponent(entry.name), delegations: readTable(file) });
    }
    return found;
  }

  /** A parent's leftovers were handed back: their record goes (nothing of this run is in it yet). */
  removeLeftover(parentAgentId: string): void {
    rmSync(agentStateFile(this.agentsDir, parentAgentId, TABLE_FILE), { force: true });
  }

  private write(parentAgentId: string): void {
    const delegations = [...(this.byParent.get(parentAgentId) ?? []), ...(this.retiredByParent.get(parentAgentId) ?? [])];
    writeAgentStateText(agentStateFile(this.agentsDir, parentAgentId, TABLE_FILE), `${JSON.stringify({ v: 1, delegations })}\n`);
  }
}

/** What a previous run left; an unreadable or malformed record reads as none (nothing is restored from it). */
function readTable(file: string): Delegation[] {
  const text = readPlainSmallFile(file, TABLE_MAX_BYTES);
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = parsed && typeof parsed === "object" && "delegations" in parsed && Array.isArray(parsed.delegations) ? parsed.delegations : [];
  const delegations: Delegation[] = [];
  for (const row of rows as Array<{ worker?: unknown; object?: { kind?: unknown; target?: unknown; sourceThread?: unknown }; unfinished?: unknown; olderDropped?: { count?: unknown; first?: unknown }; appItems?: unknown; gitDirs?: unknown; endReport?: unknown }>) {
    const worker = typeof row?.worker === "string" ? parseWorkerName(row.worker) : null;
    const object = row?.object;
    if (!worker || !object || typeof object.target !== "string") continue;
    // Only what reads as a delivered message comes back: an id, a conversation, a body.
    const unfinished = (Array.isArray(row.unfinished) ? row.unfinished : []).filter((message): message is AgentMessage =>
      Boolean(message) && typeof message === "object"
      && typeof (message as AgentMessage).message_id === "string"
      && typeof (message as AgentMessage).channel_type === "string"
      && typeof (message as AgentMessage).content === "string");
    const grant = alsoOf(row as Record<string, unknown>);
    const dropped = row.olderDropped;
    const olderDropped = dropped && typeof dropped.count === "number" && dropped.count > 0 && dropped.first && typeof dropped.first === "object"
      && typeof (dropped.first as AgentMessage).message_id === "string"
      ? { olderDropped: { count: dropped.count, first: dropped.first as AgentMessage } }
      : {};
    const items = (Array.isArray(row.appItems) ? row.appItems : [])
      .map((item) => (typeof item === "string" ? parseAppItemTarget(item) : null))
      .filter((item): item is AppItemTarget => item !== null)
      .slice(0, WORKER_FOLLOW_MAX_ITEMS);
    const appItems = items.length > 0 ? { appItems: items } : {};
    const last = appItemLastOf((row as { appItemLast?: unknown }).appItemLast, items);
    const gitDirs = Array.isArray(row.gitDirs) ? { gitDirs: row.gitDirs.filter((dir): dir is string => typeof dir === "string" && path.isAbsolute(dir)).slice(-WORK_STATE_GIT_DIRS_MAX) } : {};
    const endReport = endReportOf(row.endReport);
    const launchId = typeof (row as { launchId?: unknown }).launchId === "string" && isWorkerLaunchId((row as { launchId: string }).launchId) ? { launchId: (row as { launchId: string }).launchId } : {};
    const extra = { ...olderDropped, ...grant, ...appItems, ...(last ? { appItemLast: last } : {}), ...gitDirs, ...launchId, ...(endReport ? { endReport } : {}) };
    if (object.kind === "thread") delegations.push({ worker, object: { kind: "thread", target: object.target as ThreadTarget }, unfinished, ...extra });
    else if (object.kind === "task") {
      const sourceThread = typeof object.sourceThread === "string" ? object.sourceThread as ThreadTarget : null;
      delegations.push({ worker, object: { kind: "task", target: object.target as TaskTarget, sourceThread }, unfinished, ...extra });
    }
  }
  return delegations;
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
