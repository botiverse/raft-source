// Worker v1: how a Worker ends (moved from workerHost.ts): `end` (one tagged
// `EndRequest`), the hand-back to its parent and its end items, what it left
// in git (read after its process is gone, before its directory is kept or
// removed), its session's dispose and its leaving the table, and `stop`, the
// one stop of the API, a person's Stop and the parent's release. The order
// is the end's contract: the hand-back is queued before routing ends (core.ts
// holds a newer message of the object behind it), and its process goes
// before its repos are read, before its items, before it is forgotten.

import { existsSync } from "node:fs";
import path from "node:path";
import type { FailedTurn } from "@botiverse/oar";
import {
  cutWhole,
  formatWorkerDeliveredEndLines,
  formatWorkerDuration,
  formatWorkerEndItem,
  formatWorkerEndItemWithoutConversation,
  formatWorkerEndObservedLine,
  formatWorkerEndReport,
  formatWorkerKeptLines,
  formatWorkerStoppedKeptItem,
  storableText,
  workerEndItemSummary,
  workerEndReportSchema,
  workerEventNote,
  workerRepoHoldsWork,
  workerEndOtherHeldLine,
  workerFollowedEndLine,
  WORKER_END_REPORT_TEXT_MAX_CHARS,
  WORKER_STOPPED_BY_PATTERN,
  type AgentMessage,
  type WorkerEndItemReason,
  type WorkerEndReport,
  type WorkerEventData,
  type WorkerEventKind,
  type WorkerFollowedItem,
  type WorkerHandBackRead,
  type WorkerInboxItemText,
  type WorkerLastStep,
  type WorkerWorkState,
  workerCwdGoneNextLine,
  WORKER_CWD_MOVED_NEXT_LINE,
} from "@botiverse/raft-shared";
import type { AgentVisibleDeliveryLedger } from "../agentVisibleDeliveryLedger";
import { removeWorkerLaunchFiles } from "../drivers/cliTransport";
import { cleanupWorkerLaunchProxies } from "../launchProxyCleanup";
import { logger } from "../logger";
import { resolveRaftHome } from "../raftHome";
import { heldObjectOf, objectName, type Delegation, type DelegationObject, type DelegationTable } from "./delegationTable";
import type { WorkerEventLog } from "./workerEventLog";
import type { HostedWorker, WorkerEndReason, WorkerHostDeps } from "./workerHost";
import { keepWorkerWorkingDirectory, removeWorkerDirectories, sweepEndedWorkerDirectories, workerConversationFile, workerKey, type WorkerKey, type WorkerName } from "./workerIdentity";
import { writeAgentStateText } from "../agentStateFiles";
import { endItemReasonOf, handBackReadsOf, tokenTotals, turnFailedItemReasonOf } from "./workerLaunchConfig";
import type { WorkerInboxItem, WorkerParentInbox } from "./workerParentInbox";
import { workerAlsoPostsText } from "./workerText";
import { collectWorkState, hasRepoUnder, WORK_STATE_BUDGET_MS, type CollectedWorkState } from "./workerWorkState";

const DEFAULT_DISPOSE_WAIT_MS = 25_000;
const ENDED_WORKERS_REMEMBERED = 500;
/** How long a Worker that ended itself may take to end its turn before its process goes anyway. */
const DEFAULT_SELF_END_GRACE_MS = 60_000;

/** What a Worker left in git, as counts (an end report under privacy mode carries only these). */
function workEndCounts(state: WorkerWorkState | null): WorkerEndReport["counts"] {
  const repos = state?.repos ?? [];
  return {
    repos: repos.length,
    reposWithWork: repos.filter(workerRepoHoldsWork).length,
    unpushed: repos.reduce((sum, repo) => sum + (repo.unpushed?.count ?? 0), 0),
    changed: repos.reduce((sum, repo) => sum + repo.changed, 0),
    untracked: repos.reduce((sum, repo) => sum + repo.untracked, 0),
    kept: state?.keptAt !== undefined,
    incomplete: state?.incomplete !== undefined,
  };
}

/** What `--also` granted a Worker and what it posted under it, and what it delivered (#31) (its delegation's), for its end item. */
export type AlsoGrant = Pick<Delegation, "also" | "alsoPosts" | "alsoPostsDropped" | "deliveredLines" | "deliveredCount">;

/**
 * An end item's tail as every end writes it: its own lines (the Worker's
 * tail, the end report, a kept directory), then the other conversations
 * it held (#22, workerEndOtherHeldLine), then what it posted under
 * `--also` (workerAlsoPostsText), then what it delivered during the run
 * (#31, formatWorkerDeliveredEndLines), then the app items it followed last
 * (workerFollowedEndLine); null when none.
 */
export function withEndLines(tail: string | null | undefined, worker: string, followed: readonly WorkerFollowedItem[], grant: AlsoGrant | null, others: readonly OtherHeld[] = []): string | null {
  const posted = grant?.also?.length ? workerAlsoPostsText(grant.also, grant.alsoPosts ?? [], grant.alsoPostsDropped ?? 0) : null;
  const delivered = formatWorkerDeliveredEndLines(grant?.deliveredLines ?? [], grant?.deliveredCount ?? 0);
  return [tail, workerEndOtherHeldLine(worker, others), posted, delivered, workerFollowedEndLine(worker, followed)].filter((line): line is string => Boolean(line)).join("\n") || null;
}

/**
 * What an ending Worker held (#22), read before it leaves the table: its
 * first conversation (its end item's), the others (a line of that item),
 * and the one each unfinished message is of (its hand-back's).
 */
export interface EndHeld {
  object: string;
  others: readonly string[];
  /** It held no full conversation (a Worker the table has, with none): its item says none comes back. */
  none: boolean;
  of(message: AgentMessage): string;
}

/** One of the other conversations an end item's line names (workerEndOtherHeldLine), with how many of its messages go back. */
export type OtherHeld = { object: string; handedBack: number };

/** How many of these messages go back with the Worker's first conversation (its item's head), and its other conversations with theirs (the line). */
export function handedBackByHeld(held: EndHeld, unfinished: readonly AgentMessage[]): { first: number; others: OtherHeld[] } {
  const count = (object: string) => unfinished.filter((message) => held.of(message) === object).length;
  return { first: count(held.object), others: held.others.map((object) => ({ object, handedBack: count(object) })) };
}

/** What a Worker that ends itself (or a person's Stop) writes, and whether it waits for its turn to end. */
export interface SelfEnd {
  item: (handedBack: number) => { text: WorkerInboxItemText; summary: string };
  afterTurn: boolean;
  turnHandled?: boolean;
}

/** How a Worker ends (`WorkerEnding.end`): one tagged request, each kind with what only it carries. */
export type EndRequest =
  /** Its process exited on its own (the code it reported). */
  | { kind: "exited"; exitCode: number | null | undefined }
  /** A turn failed: what that turn was handed goes back, and the item says why. */
  | { kind: "turn_failed"; failedTurn: FailedTurn }
  /** It ended itself (`raft worker end`), or a person stopped it: its own item. */
  | { kind: "self"; reason: Extract<WorkerEndReason, "done" | "waiting_on" | "stopped_by" | "stopped_by_person">; self: SelfEnd }
  /** Any other end (a stop, the parent's release or move, the daemon's shutdown, its expiry, a failed start); `parentRelease`: the parent host's release reason. */
  | { kind: "other"; reason: Exclude<WorkerEndReason, "exited">; parentRelease?: string };

/** The WorkerHost's state an end reads and writes (the same objects the host holds). */
export interface WorkerEndingHost {
  readonly parentInbox: WorkerParentInbox;
  readonly delegations: DelegationTable;
  readonly events: WorkerEventLog;
  readonly ledger: AgentVisibleDeliveryLedger;
  /** Workers that ended in this run, newest last: what their token, used after, is told. */
  readonly endedWorkers: Map<string, { object: string; objects: string[]; parentHandle: string }>;
  readonly parentReplies: Map<string, number>;
  readonly parentRepliesUsed: Set<string>;
  /** Workers already refused once for commits not pushed (#30): a Worker's key goes when it ends. */
  readonly unpushedRefused: Set<string>;
  readonly workers: Map<WorkerKey, HostedWorker>;
  workersOf(parentAgentId: string): HostedWorker[];
  notify(step: () => void): void;
  changed(): void;
  emit<K extends WorkerEventKind>(worker: HostedWorker, kind: K, data: WorkerEventData<K>): void;
  trace(name: string, worker: HostedWorker, attrs: Record<string, unknown>, status?: "ok" | "error"): void;
  now(): number;
  clearAnswerWatch(worker: HostedWorker): void;
}

export class WorkerEnding {
  constructor(
    private readonly deps: WorkerHostDeps,
    private readonly host: WorkerEndingHost,
  ) {}

  /**
   * The one stop (`raft worker stop`, a person's Stop, the parent's release):
   * what it holds unfinished and where to read it, taken before its end (as
   * its end takes them), then its end. `beforeEnd` runs between the two (the
   * API's `stop_requested` trace goes before the end, as it always did).
   */
  stop(worker: HostedWorker, request: EndRequest, beforeEnd?: () => void): { unfinished: AgentMessage[]; handBackReads: WorkerHandBackRead[]; ended: Promise<void> } {
    const unfinished = worker.deliveries.unfinished();
    const handBackReads = handBackReadsOf(unfinished);
    beforeEnd?.();
    return { unfinished, handBackReads, ended: this.end(worker, request) };
  }

  /**
   * Ends a Worker (once: a later end only cuts its turn's wait short and
   * shares the first one's promise). What it held goes back to the parent,
   * queued before routing ends; then its process goes, its repos are read,
   * its items are written and its hand-back released, and it leaves the table.
   */
  end(worker: HostedWorker, request: EndRequest): Promise<void> {
    // The request as the end reads it (each field only where its kind has it).
    const reason: WorkerEndReason = request.kind === "exited" ? "exited" : request.kind === "turn_failed" ? "turn_failed" : request.reason;
    const exitCode = request.kind === "exited" ? request.exitCode : undefined;
    const parentRelease = request.kind === "other" ? request.parentRelease : undefined;
    const self = request.kind === "self" ? request.self : undefined;
    const failedTurn = request.kind === "turn_failed" ? request.failedTurn : undefined;
    if (worker.ended) {
      worker.cutTurnWait?.();
      return worker.ended;
    }
    worker.ending = reason;
    worker.activity.quietWatch?.stop();
    // What the daemon saw it do, as it ends: its end item's line of its last output (none for a start that failed).
    const observedLine = reason === "start_failed" || worker.activity.turns === 0 ? null : formatWorkerEndObservedLine(worker.observed.endFacts());
    worker.observed.stop();
    worker.noOutput.stop();
    const { parentAgentId, name } = worker.info;
    // What it holds as it ends: its full holdings, in the order it took them (its object when the table has none).
    const heldObjects = this.host.delegations.holdingsOf(parentAgentId, name).flatMap((holding) => (holding.mode === "full" ? [holding.object] : []));
    const objects = heldObjects.length > 0 ? heldObjects.map((object) => object.target) : [worker.info.object.target];
    const none = heldObjects.length === 0 && this.host.delegations.workerOf(parentAgentId, name) !== null;
    const held: EndHeld = { object: objects[0]!, others: objects.slice(1), none, of: (message) => heldObjectOf(heldObjects, message)?.target ?? objects[0]! };
    this.host.endedWorkers.set(worker.info.key, { object: held.object, objects, parentHandle: worker.info.parentHandle });
    while (this.host.endedWorkers.size > ENDED_WORKERS_REMEMBERED) this.host.endedWorkers.delete(this.host.endedWorkers.keys().next().value!);
    if (worker.expiry) clearTimeout(worker.expiry);
    worker.expiry = null;
    // One that ended itself keeps its launch until its turn ends.
    if (!self?.afterTurn) worker.abort.abort();
    // Acked (plain at custody, a mention once handed over) and not finished: the hand-back's. A Worker that
    // ended itself handled what its turn was handed, except a person's message it never answered (`unfinished`).
    const unfinished = worker.deliveries.unfinished({ turnHandled: self !== undefined && self.turnHandled !== false });
    // A mention in flight goes back with the rest: settled here, so the Server does not send it to the parent again.
    worker.deliveries.settleInFlightMentions();
    // Mentions still queued were never acked: the Server sends them again, to the parent.
    const redelivered = worker.deliveries.queue.filter((delivery) => delivery.context.mentionDelivery).map((delivery) => delivery.message);
    const handBackReads = handBackReadsOf(unfinished);
    // Its progress line ends with it: the end item says where it got to.
    const progress = this.host.parentInbox.progressOf(parentAgentId, `worker:${name}`);
    const lastStep: WorkerLastStep = { progress: progress ? { text: progress.text, at: progress.createdAt } : null, doing: worker.info.doing || null };
    this.host.parentInbox.clearProgress(parentAgentId, `worker:${name}`);
    // An end it did not choose: the item says what it left in git, so it is written once its repos are read
    // (after its process is gone), and its hand-back is queued now and held until then.
    let pendingItem: WorkerEndItemReason | null = null;
    // The app items it follows (with their last notices), read before its delegation goes: its end item names them.
    const followed = this.host.delegations.followedItemsOf(parentAgentId, name);
    // Read from the record and its post holdings, not the one-holding view (`of`), which a Worker with no full
    // holding has none of (#22, Archer's blind spot): its --also posts are listed on its item all the same.
    const record = this.host.delegations.workerOf(parentAgentId, name);
    const alsoTargets = this.host.delegations.holdingsOf(parentAgentId, name).flatMap((holding) => (holding.mode === "post" ? [holding.object.target] : []));
    const grant: AlsoGrant | null = record ? { ...(alsoTargets.length > 0 ? { also: alsoTargets } : {}), ...(record.alsoPosts ? { alsoPosts: [...record.alsoPosts] } : {}), ...(record.alsoPostsDropped ? { alsoPostsDropped: record.alsoPostsDropped } : {}), ...(record.deliveredLines ? { deliveredLines: [...record.deliveredLines] } : {}), ...(record.deliveredCount ? { deliveredCount: record.deliveredCount } : {}) } : null;
    // An end it chose: its own item, written once its directory was kept or removed (a kept one is named in it).
    let pendingSelfItem: { text: WorkerInboxItemText; summary: string } | null = null;
    let holdTimer: NodeJS.Timeout | null = null;
    const handedBackCount = reason === "start_failed" ? 0 : unfinished.length;
    // Each conversation's own count: the head says its first's, the line for the others theirs.
    const byHeld = handedBackByHeld(held, reason === "start_failed" ? [] : unfinished);
    if (reason === "daemon_shutdown") {
      // The daemon stops: the record stays on disk, and its next start hands these back.
      this.host.delegations.removeWorker(parentAgentId, name, { keepForRestart: unfinished });
      this.host.notify(() => this.deps.onDelegationEnded?.(parentAgentId, name));
      this.host.changed();
    } else {
      // The hand-back is queued before routing ends, so no later delivery of the object overtakes it.
      const item = self
        ? self.item(byHeld.first)
        : reason === "expired"
          ? { kind: "expired" as const, duration: formatWorkerDuration(worker.expiresInMs) }
          : reason === "turn_failed" && failedTurn
            ? turnFailedItemReasonOf(failedTurn)
            : endItemReasonOf(reason, exitCode, worker.exitSignal, worker.info.cwd, worker.cwdMovedTo);
      // An end it chose waits for its directory's read only when a repo is under it (only then can it be kept).
      const selfWaits = Boolean(self) && hasRepoUnder(worker.info.workingDirectory);
      worker.endItemWritten = !(item && reason !== "start_failed" && (selfWaits || (!self && "kind" in item)));
      if (!worker.endItemWritten) {
        if ("kind" in item!) pendingItem = item;
        else pendingSelfItem = item!;
        this.host.parentInbox.holdHandBack(parentAgentId, name);
        this.host.parentInbox.addHandBack(parentAgentId, unfinished.map((message) => ({ message, worker: name, object: held.of(message) })));
        // At most its turn's end (an end it chose), the dispose wait and the repos' read: then the hand-back goes whatever happened to the item.
        const turnMs = self?.afterTurn ? this.deps.selfEndGraceMs ?? DEFAULT_SELF_END_GRACE_MS : 0;
        holdTimer = setTimeout(() => this.releaseHandBack(parentAgentId, name, handedBackCount), turnMs + (this.deps.disposeWaitMs ?? DEFAULT_DISPOSE_WAIT_MS) + (this.deps.workState?.budgetMs ?? WORK_STATE_BUDGET_MS) + 1_000);
        holdTimer.unref?.();
      } else {
        this.handBack(parentAgentId, name, held, reason === "start_failed" ? [] : unfinished, item, worker.launchId, followed, grant, observedLine);
      }
      // The people it held unanswered are the parent's to answer now (their wait goes on, on its timeline).
      for (const entry of this.host.events.waitingOf(parentAgentId)) {
        if (entry.launchId === worker.launchId && entry.holder === name) this.host.events.handToParent(parentAgentId, entry.messageId, "ended");
      }
      // Routing ends at once: the next delivery of the object is the parent's again.
      this.host.delegations.removeWorker(parentAgentId, name);
      this.host.notify(() => this.deps.onDelegationEnded?.(parentAgentId, name));
      this.host.changed();
    }
    // #22 part 6b: it holds nothing now, so a `stamp pr create` its last turn still runs records none; the file
    // goes with its state dir once its process is gone.
    try {
      const file = workerConversationFile(this.deps.dataDir, parentAgentId, name);
      if (existsSync(path.dirname(file))) writeAgentStateText(file, "");
    } catch (error) {
      logger.warn(`[Worker ${worker.info.key}] conversation file not emptied: ${error instanceof Error ? error.message : String(error)}`);
    }
    worker.deliveries.inTurn = [];
    worker.deliveries.interrupted = [];
    worker.deliveries.queue = [];
    this.host.clearAnswerWatch(worker);
    worker.deliveries.unanswered = [];
    for (const object of objects) {
      this.host.parentReplies.delete(`${parentAgentId}\u0000${object}`);
      this.host.parentRepliesUsed.delete(`${parentAgentId}\u0000${object}`);
    }
    if (worker.retry) clearTimeout(worker.retry);
    worker.retry = null;
    this.host.ledger.clearAgent(worker.info.key);
    worker.ended = (async () => {
      if (self?.afterTurn) {
        await this.turnOver(worker, this.deps.selfEndGraceMs ?? DEFAULT_SELF_END_GRACE_MS);
        worker.abort.abort();
      }
      await this.disposeSession(worker);
      // What it left in git, read now its process is gone and before its working directory goes (or is kept).
      let workState: WorkerWorkState | null = null;
      if (reason === "start_failed") this.removeFiles(parentAgentId, name);
      else {
        try {
          // A move's: the read ends by its deadline too.
          const budgetMs = worker.moveDeadline !== null ? Math.max(0, Math.min(this.deps.workState?.budgetMs ?? WORK_STATE_BUDGET_MS, worker.moveDeadline - this.host.now())) : undefined;
          workState = this.keepOrRemove(parentAgentId, name, await this.collect(parentAgentId, worker.info.workingDirectory, worker.gitDirs, budgetMs));
        } catch (error) {
          logger.warn(`[Worker ${worker.info.key}] working directory not handled: ${error instanceof Error ? error.message : String(error)}`);
          this.removeFiles(parentAgentId, name);
        }
      }
      worker.endWorkState = workState;
      if (reason === "daemon_shutdown") this.host.delegations.setRetiredReport(parentAgentId, name, { workState, lastStep });
      // A kept directory no item or answer names (a stop has no item of its own; an end it chose whose item
      // went before a repo was under its directory): an item of its own says where it is.
      const unnamed = reason === "stopped" ? !worker.stopAnswerWaits : self !== undefined && worker.endItemWritten;
      const keptLines = unnamed ? formatWorkerKeptLines(workState) : null;
      if (keptLines) {
        const stopped = reason === "stopped";
        // Stopped holding no conversation (#22): its head says none comes back.
        const text = stopped && held.none ? { head: formatWorkerEndItemWithoutConversation({ worker: name, reason: { kind: "stopped" } }), tail: keptLines } : formatWorkerStoppedKeptItem({ worker: name, object: held.object, kept: keptLines, stopped });
        this.host.parentInbox.addItem(parentAgentId, { target: `worker:${name}`, worker: name, object: stopped && held.none ? "" : held.object, launchId: worker.launchId, ...text, summary: workerEndItemSummary({ kind: "stopped" }) });
        this.deps.onParentItem?.(parentAgentId);
      }
      if (pendingItem || pendingSelfItem) {
        try {
          if (pendingItem) this.addEndItem(parentAgentId, name, held.none ? null : heldObjects[0] ?? worker.info.object, pendingItem, byHeld.first, null, { workState, lastStep, observedLine }, worker.launchId, followed, grant, byHeld.others, worker.moveLate === true);
          else {
            const kept = formatWorkerKeptLines(workState);
            // Its own tail and kept directory, then what it posted under --also and the app items it followed (as handBack writes them).
            const text = { ...pendingSelfItem!.text, tail: withEndLines([observedLine, pendingSelfItem!.text.tail, kept].filter(Boolean).join("\n"), name, followed, grant, byHeld.others) };
            this.host.parentInbox.addItem(parentAgentId, { target: `worker:${name}`, worker: name, object: held.none ? "" : held.object, launchId: worker.launchId, ...text, summary: pendingSelfItem!.summary });
            this.deps.onParentItem?.(parentAgentId);
          }
        } catch (error) {
          logger.warn(`[Worker ${worker.info.key}] end item not written: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (holdTimer) clearTimeout(holdTimer);
        this.releaseHandBack(parentAgentId, name, handedBackCount);
      }
      try {
        sweepEndedWorkerDirectories(this.deps.dataDir, this.host.now(), parentAgentId);
      } catch {
        // Swept again at the next end or start.
      }
      this.forget(worker);
      const stoppedBy = worker.endFacts?.stoppedBy?.trim();
      const waitingOn = worker.endFacts?.waitingOn?.trim();
      const note = workerEventNote(worker.endFacts?.note);
      const tokens = tokenTotals(worker.activity.tokens);
      this.host.emit(worker, "ended", {
        // `parent_moved`, `codex_access_changed`, `cwd_gone` and `cwd_moved` are not in the wire's reasons (WORKER_EVENT_END_REASONS): an older server would drop the event.
        reason: reason === "parent_moved" || reason === "codex_access_changed" || reason === "cwd_gone" || reason === "cwd_moved" ? "stopped" : reason,
        ...(stoppedBy && WORKER_STOPPED_BY_PATTERN.test(stoppedBy) ? { stoppedBy } : {}),
        ...(waitingOn && WORKER_STOPPED_BY_PATTERN.test(waitingOn) ? { waitingOn } : {}),
        ...(note ? { note } : {}),
        handedBack: reason === "start_failed" ? 0 : unfinished.length,
        durationMs: Math.max(0, Math.round(this.host.now() - worker.info.since)),
        ...(tokens ? { tokens } : {}),
        // Its end item as the parent reads it, for a parent that is on another Computer by its next start (sent only to a server that keeps it).
        ...(this.endReportOf(parentAgentId, worker.launchId, workState) ?? {}),
      });
      this.host.trace("daemon.worker.ended", worker, {
        reason,
        ...(workState ? { repos_count: workState.repos.length, work_kept: workState.keptAt !== undefined, ...(workState.incomplete ? { work_state_incomplete: workState.incomplete } : {}) } : {}),
        delegated_ms: Math.max(0, this.host.now() - worker.info.since),
        routed_count: worker.info.routed,
        handed_back_count: reason === "start_failed" ? 0 : unfinished.length,
        unfinished_count: unfinished.length,
        redelivered_count: redelivered.length,
        ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
        ...(parentRelease ? { parent_release_reason: parentRelease } : {}),
        // What it spent, on what: per-Worker usage, by the runtime and model it ran on.
        runtime: worker.info.runtimeId,
        ...(worker.info.model ? { model: worker.info.model } : {}),
        ...(worker.activity.tokens ? {
          tokens_scope: worker.activity.tokens.scope,
          tokens_input: worker.activity.tokens.input,
          tokens_output: worker.activity.tokens.output,
          ...(worker.activity.tokens.cacheRead !== undefined ? { tokens_cache_read: worker.activity.tokens.cacheRead } : {}),
          ...(worker.activity.tokens.cacheWrite !== undefined ? { tokens_cache_write: worker.activity.tokens.cacheWrite } : {}),
        } : {}),
      });
      try {
        this.deps.onWorkerEnded?.({
          parentAgentId: worker.info.parentAgentId,
          name: worker.info.name,
          reason,
          ...(exitCode !== undefined ? { exitCode } : {}),
          object: worker.info.object,
          unfinished,
          redelivered,
          handBackReads,
        });
      } catch (error) {
        logger.warn(`[Worker ${worker.info.key}] onWorkerEnded failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
    return worker.ended;
  }

  /**
   * The unfinished deliveries go back to the parent (queued now, before any
   * later delivery of the object can reach it), and the end item is written
   * for a reason that has one (a stop prints its own result; a failed start
   * handed nothing out).
   */
  private handBack(
    parentAgentId: string,
    worker: WorkerName,
    held: EndHeld,
    unfinished: readonly AgentMessage[],
    itemReason: WorkerEndItemReason | { text: WorkerInboxItemText; summary: string } | null,
    launchId: string | null = null,
    followed: readonly WorkerFollowedItem[] = [],
    grant: AlsoGrant | null = null,
    /** What the daemon saw (formatWorkerEndObservedLine): the first of its end lines. */
    observedLine: string | null = null,
  ): void {
    const ofLaunch = launchId ? { launchId } : {};
    const object = held.object;
    // Each message goes back with the conversation it came in.
    this.host.parentInbox.addHandBack(parentAgentId, unfinished.map((message) => ({ message, worker, object: held.of(message) })));
    const byHeld = handedBackByHeld(held, unfinished);
    // The other conversations it held, what it posted under --also (by message id), then the app items it followed: their notices are the parent's again (said on its end item's last line).
    const withTail = (tail: string | null | undefined): string | null => withEndLines([observedLine, tail].filter(Boolean).join("\n") || null, worker, followed, grant, byHeld.others);
    const ownTail = withTail(null);
    if (itemReason && "text" in itemReason) {
      this.host.parentInbox.addItem(parentAgentId, { target: `worker:${worker}`, worker, object: held.none ? "" : object, ...ofLaunch, ...itemReason.text, tail: withTail(itemReason.text.tail), summary: itemReason.summary });
    } else if (itemReason) {
      this.host.parentInbox.addItem(parentAgentId, {
        target: `worker:${worker}`,
        worker,
        // Holding no conversation (#22): the head without one, saying none comes back.
        object: held.none ? "" : object,
        ...ofLaunch,
        head: held.none ? formatWorkerEndItemWithoutConversation({ worker, reason: itemReason }) : formatWorkerEndItem({ worker, object, reason: itemReason, handedBack: byHeld.first }),
        ...(ownTail ? { tail: ownTail } : {}),
        summary: workerEndItemSummary(itemReason),
      });
    }
    // The item goes first (it says what comes back next), then what is handed back.
    if (itemReason) this.deps.onParentItem?.(parentAgentId);
    if (unfinished.length > 0) this.deps.onHandBack?.(parentAgentId);
  }

  /**
   * An end item that says where the Worker got to and what it left in git
   * (an end it did not choose: its hand-back was queued and held before its
   * repos were read). It wakes the parent; `releaseHandBack` lets the
   * hand-back follow.
   */
  addEndItem(
    parentAgentId: string,
    worker: WorkerName,
    /** Null: it held no conversation (#22): the head says none comes back, and the item names none. */
    object: DelegationObject | null,
    itemReason: WorkerEndItemReason,
    handedBack: number,
    olderNotHandedBack: { count: number; read: WorkerHandBackRead } | null,
    /** `observedLine`: what the daemon saw it do (a live end's; none after a restart, which kept no such facts). */
    report: { workState: WorkerWorkState | null; lastStep: WorkerLastStep | null; observedLine?: string | null },
    launchId: string | null,
    followed: readonly WorkerFollowedItem[] = [],
    grant: AlsoGrant | null = null,
    others: readonly OtherHeld[] = [],
    /** A move's end that finished after the pack (`moveLate`): its files stayed on this Computer. */
    late = false,
    /** #40 `--name`: a leftover's, from its record (no live Worker or table row names it after a restart); absent: the host's. */
    label?: string | null,
  ): WorkerInboxItem {
    const moved = itemReason.kind === "parent_moved";
    const item = this.host.parentInbox.addItem(parentAgentId, {
      target: `worker:${worker}`,
      worker,
      object: object?.target ?? "",
      ...(launchId ? { launchId } : {}),
      head: object ? formatWorkerEndItem({ worker, object: objectName(object), reason: itemReason, handedBack, olderNotHandedBack }) : formatWorkerEndItemWithoutConversation({ worker, reason: itemReason }),
      // The app items it followed are the parent's again: the last line (handBack's too).
      tail: withEndLines([report.observedLine, itemReason.kind === "cwd_gone" ? workerCwdGoneNextLine(existsSync(itemReason.path)) : itemReason.kind === "cwd_moved" ? WORKER_CWD_MOVED_NEXT_LINE : null, formatWorkerEndReport({ object: object ? objectName(object) : null, workState: report.workState, lastStep: report.lastStep, filesMoved: moved && !late, filesStayed: moved && late })].filter(Boolean).join("\n") || null, worker, followed, grant, others),
      summary: workerEndItemSummary(itemReason),
    }, label);
    this.deps.onParentItem?.(parentAgentId);
    return item;
  }

  /** The launch's end item(s) and what it left in git, as `ended.report` carries them; null without an item. */
  endReportOf(parentAgentId: string, launchId: string, workState: WorkerWorkState | null): { report: WorkerEndReport } | null {
    const items = this.host.parentInbox.launchItems(parentAgentId, launchId);
    const first = items[0];
    if (!first) return null;
    const text = (value: string | null | undefined) => {
      const kept = storableText(value ?? "").trim();
      return kept ? cutWhole(kept, WORKER_END_REPORT_TEXT_MAX_CHARS) : null;
    };
    // A kept directory's own item goes with the end item, under its tail.
    const tail = [first.tail, ...items.slice(1).flatMap((item) => [item.head, item.tail])].filter((line): line is string => Boolean(line && line.trim())).join("\n");
    const report: WorkerEndReport = {
      ...(text(first.head) ? { head: text(first.head)! } : {}),
      ...(text(first.quote) ? { quote: text(first.quote)! } : {}),
      ...(text(tail) ? { tail: text(tail)! } : {}),
      ...(first.summary && /^[^\r\n]{1,200}$/u.test(first.summary) ? { summary: first.summary } : {}),
      counts: workEndCounts(workState),
    };
    const parsed = workerEndReportSchema.safeParse(report);
    return parsed.success ? { report: parsed.data } : null;
  }

  /** The held hand-back of a Worker may go now (its end item is written, or the wait ran out). */
  releaseHandBack(parentAgentId: string, worker: WorkerName, handedBack: number): void {
    if (this.host.parentInbox.releaseHandBack(parentAgentId, worker) && handedBack > 0) this.deps.onHandBack?.(parentAgentId);
  }

  /** Reads a Worker's repos (workerWorkState.ts) with this host's limits. Never throws. */
  async collect(parentAgentId: string, cwd: string, gitDirs: readonly string[], budgetMs?: number): Promise<CollectedWorkState> {
    try {
      return await collectWorkState({
        cwd,
        parentWorkspace: path.join(this.deps.dataDir, parentAgentId),
        gitDirs,
        now: () => this.host.now(),
        ...(this.deps.workState?.runGit ? { runGit: this.deps.workState.runGit } : {}),
        ...(budgetMs !== undefined ? { budgetMs } : this.deps.workState?.budgetMs !== undefined ? { budgetMs: this.deps.workState.budgetMs } : {}),
        ...(this.deps.workState?.callTimeoutMs !== undefined ? { callTimeoutMs: this.deps.workState.callTimeoutMs } : {}),
      });
    } catch (error) {
      logger.warn(`[Worker ${parentAgentId}] repos not read: ${error instanceof Error ? error.message : String(error)}`);
      return { state: { repos: [], more: 0, lastGitDir: null }, keep: false };
    }
  }

  /**
   * Its working directory is kept in `workers-ended/<name>` when it held work
   * (its repos' paths then say where they are now), else removed with its
   * other files. The work state as the item tells it.
   */
  keepOrRemove(parentAgentId: string, name: WorkerName, collected: CollectedWorkState): WorkerWorkState {
    const keptAt = collected.keep ? keepWorkerWorkingDirectory(this.deps.dataDir, parentAgentId, name, this.host.now()) : null;
    if (keptAt) removeWorkerLaunchFiles(this.deps.slockHome ?? resolveRaftHome(), workerKey(parentAgentId, name));
    else this.removeFiles(parentAgentId, name);
    if (!keptAt) return collected.state;
    const from = `workers/${name}`;
    const moved = (shown: string) => shown === from ? keptAt : shown.startsWith(`${from}/`) ? `${keptAt}${shown.slice(from.length)}` : shown;
    return {
      ...collected.state,
      repos: collected.state.repos.map((repo) => ({ ...repo, path: moved(repo.path) })),
      ...(collected.state.lastGitDir ? { lastGitDir: moved(collected.state.lastGitDir) } : {}),
      keptAt,
    };
  }

  /** A Worker's working dir, its state dir (CLI ledger), its CLI transport and its proxy tokens. */
  removeFiles(parentAgentId: string, name: WorkerName): void {
    removeWorkerDirectories(this.deps.dataDir, parentAgentId, name);
    removeWorkerLaunchFiles(this.deps.slockHome ?? resolveRaftHome(), workerKey(parentAgentId, name));
  }

  /** Resolves once its session is idle (its turn ended), or after `graceMs`. */
  private async turnOver(worker: HostedWorker, graceMs: number): Promise<void> {
    const deadline = Date.now() + graceMs;
    let cut = false;
    worker.cutTurnWait = () => { cut = true; };
    while (Date.now() < deadline && !cut) {
      const session = worker.session;
      if (!session || session.status().value.kind === "idle") return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** The session disposed (OAR ends the process group); its files and its place in the table are `forget`'s. */
  private async disposeSession(worker: HostedWorker): Promise<void> {
    worker.unsubscribe?.();
    worker.unsubscribe = null;
    const session = worker.session;
    if (session) {
      // A move's end is done by its deadline: the dispose waits at most until the repos' read must start.
      const left = worker.moveDeadline !== null ? worker.moveDeadline - this.host.now() : Number.POSITIVE_INFINITY;
      const waitMs = Math.max(0, Math.min(this.deps.disposeWaitMs ?? DEFAULT_DISPOSE_WAIT_MS, left - Math.min(this.deps.workState?.budgetMs ?? WORK_STATE_BUDGET_MS, left / 2)));
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        session.dispose().catch(() => {}),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
    }
    if (session) this.deps.runtimeProcesses?.closed(worker.info.key);
  }

  /** The Worker's proxies unregistered, and it is gone from the table (its files went, or were kept, before). */
  private forget(worker: HostedWorker): void {
    cleanupWorkerLaunchProxies(worker.info.parentAgentId, worker.info.key, worker.launchId);
    if (this.host.workers.get(worker.info.key) === worker) this.host.workers.delete(worker.info.key);
    this.host.unpushedRefused.delete(worker.info.key);
    if (this.host.workersOf(worker.info.parentAgentId).length === 0) this.deps.onParentWorkersEnded?.(worker.info.parentAgentId);
    this.host.notify(() => this.deps.onParentWorkersChanged?.(worker.info.parentAgentId));
  }
}
