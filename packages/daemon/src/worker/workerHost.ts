// Worker v1: the daemon starts and stops a parent agent's Workers (phase 1a)
// and routes each Worker's delegated conversation to it (phase 1b).
//
// A Worker runs the parent's runtime, and its model and effort unless the
// start chose another of that runtime's (`workerLaunchConfig`), through the same OAR launch
// path as the parent (`prepareOarLaunch` -> `openOarSession`, with the same
// record retention and OOM preference), but it is not a hosted agent: it is
// never in the OAR host's process table, never in the legacy host's binding
// fence, and nothing of it is reported to the Server (no status, activity,
// session or process frames). Towards the Server it is the parent: the
// parent's agent id and runner credential; on this daemon it is its own key
// (workerIdentity.ts), with its own working directory, CLI transport, CLI
// ledger and credential proxy registration (`sap_` token).
//
// Each Worker has exactly one full holding in the delegation table
// (delegationTable.ts; a post holding per `--also`), made with it and ended
// with it. A delivery of the delegated conversation is taken here
// (`deliverDelegated`, from core.ts before the parent's host sees it), held in
// the Worker's own queue, and handed to its session in order, one input at a
// time between turns. Nothing of it touches the parent's ledgers: what the
// Worker's model is handed, and what its CLI reads through the proxy, is
// booked in the Worker's own visible-delivery ledger, behind its proxy
// registration's own inbox coordinator (`coordinatorFor`).
//
// Its unfinished deliveries go back to its parent when it ends (2a,
// workerParentInbox.ts); its proxy is scoped to its object (1c, workerScope.ts).
// Phase 2c: `raft worker` (workerApi.ts) starts, lists, tells and stops Workers
// for the parent, and a Worker reports and ends itself; its first input is the
// daemon's frame and the brief, its standing prompt the CLI cut to what its
// proxy allows (workerPrompt.ts); a lifetime (`--expires-in`) and a person's
// stop word end or interrupt it.

import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { FailedTurn, Session } from "@botiverse/oar";
import {
  hydrateRuntimeConfig,
  normalizeAgentInboxPurgeFilter,
  parseRaftRefTarget,
  runtimeConfigCodexAccess,
  type AgentConfig,
  type DaemonApiResponseByRoute,
  type AgentMessage,
  type RuntimeModelSet,
} from "@botiverse/raft-shared";
import type { AgentInboxPurgeRequest, AgentInboxPurgeResult } from "../agentHost/agentLifecycleHost";
import { withLocalRuntimeContext } from "../agentLaunchWorkspace";
import type { AgentDeliveryContext } from "../agentHost/agentLifecycleHost";
import { formatConcreteMessagesRuntimeInput } from "../agentRuntimeInput";
import { reportWorkerThirdPartyEventsDelivered, type AgentProxyInboxCoordinator } from "../agentCredentialProxy";
import { buildAgentProxyInboxCoordinator } from "../agentProxyInboxCoordinator";
import { AgentVisibleDeliveryLedger, canonicalVisibleTarget, formatAgentMessageThreadTarget, formatAgentMessageVisibleTarget, isThreadVisibleTarget } from "../agentVisibleDeliveryLedger";
import { getDriver } from "../drivers/index";
import type { SpawnContext } from "../drivers/types";
import { logger } from "../logger";
import { restrictingCodexAccess, runtimeRunsWithFullAccess } from "../procRuntimeAccess";
import { resolveRaftHome } from "../raftHome";
import { isGrokUnsupportedEffortError, openOarSession, prepareOarLaunch, withOarRecordRetention, type AgentRelease, type OpenOarSession, type WorkerParentLaunch } from "../agentHost/oarAgentHost";
import {
  ANTIGRAVITY_SYNTHETIC_WARNING_EVENT,
  detectAntigravitySyntheticWarning,
} from "../agentHost/antigravitySyntheticWarning";
import {
  CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT,
  claudeZeroUsageEmptyTurnTraceAttrs,
  detectOarClaudeZeroUsageEmptyTurn,
} from "../claudeZeroUsageEmptyTurn";
import { planOarBusyFallback, planOarDelivery, type OarDeliveryLaunch } from "../agentHost/oarDelivery";
import { prependOarFirstInputStandingPrompt, type PrepareOarLaunch } from "../agentHost/oarLaunch";
import { withOarOomPreference } from "../agentHost/oarOomPreference";
import type { ParentScopeView, WorkerScopeHolding, WorkerScopeView } from "./workerScope";
import { collectShown, collectShownInResponse, shownArtifactKey, type ShownRefs } from "./workerShown";
import {
  delegationConflictText,
  workerAlsoGrantedText,
  workerAlsoHeldText,
  workerAlsoNotAConversationText,
  workerAlsoTooManyText,
  workerDelegatedPostText,
  workerDelegatedText,
  workerDelegateHeldText,
  workerDelegateLimitText,
  workerDelegateOwnPostText,
  workerDelegatePostedByText,
  workerDelegatePostHeldText,
  workerDelegatePostNotAConversationText,
  workerEndedText,
  workerGaveBackItem,
  workerServerTookBackItem,
  workerSourceSharedText,
  workerLastHoldingRefusal,
  workerSelfEndWithoutConversationItem,
  workerUndelegatedText,
} from "./workerText";
import { adoptMovedHandBack, movedTotal, packHandBackForMove, type MovedCounts } from "./workerMovedHandBack";
import { askedPerson, exitSignalOf, handBackReadsOf, launchEffortOf, resetsAtIso, thirdPartyEventRelatedTarget, workerLaunchConfig, workerModelOf } from "./workerLaunchConfig";
import { MESSAGE_ID_PATTERN, WorkerActivity } from "./workerActivity";
import { DELIVERY_ORIGIN, needsNow, WorkerDeliveryQueue, type WorkerDelivery } from "./workerDeliveryQueue";
import { compactionRestandText, withCompactionRestand } from "./workerCompactionRestand";
import { withEndLines, WorkerEnding, type OtherHeld } from "./workerEnding";
import { WorkerStartChecks, WorkerStartFailed, WorkerStartRefused, type WorkerBase, type WorkerStartRefusalCode } from "./workerStartChecks";
import { WorkerEnvModelCache, type WorkerEnvModelLister } from "./workerEnvModels";

/** `raft worker start --also`: at most this many conversations. */
export const WORKER_ALSO_MAX = 5;
/** What `--also` takes: a conversation the parent may post in (a channel, a thread, a task's, a DM, a lounge). */
const ALSO_KINDS: ReadonlySet<string> = new Set(["channel", "channel-thread", "dm", "dm-thread", "lounge", "lounge-thread", "task"]);
import { WorkerParentInbox } from "./workerParentInbox";
import { WorkerEventLog, type WorkerEventLogDeps } from "./workerEventLog";
import { gitDirsOfInput, hasRepoUnder, rememberGitDirs, type RunGit } from "./workerWorkState";
import { WorkerObservedHub, type WorkerObserved, type WorkerObservedComputer, type WorkerObservedView } from "./workerObserved";
import { WorkerNoOutputWatch, type WorkerNoOutputFire } from "./workerNoOutput";
import { checkWorkerCwd, workerCwdStill } from "./workerCwd";
import {
  formatWorkerNoOutputItem,
  workerNoOutputSummary,
  WORKER_NO_OUTPUT_AFTER_DEFAULT_MS,
  formatWorkerDoneItem,
  formatWorkerEndReport,
  formatWorkerKeptLines,
  formatWorkerEndReportFromCounts,
  workerEndItemSummaryFromReason,
  workerEndReportSchema,
  cutWhole,
  storableText,
  isWorkerLaunchId,
  WORKER_END_REPORTS_MAX_PER_START,
  WORKER_EVENT_END_REASONS,
  type AgentStartWorkerEndReport,
  type WorkerEventEndReason,
  type WorkerLastStep,
  type WorkerWorkState,
  formatWorkerFrame,
  formatWorkerFrameWithoutConversation,
  thirdPartyEventInboxItemTarget,
  WORKER_END_FOLLOWED_TITLE_MAX_CHARS,
  thirdPartyEventShortId,
  type WorkerFollowedItemLast,
  formatWorkerReportItem,
  formatWorkerStoppedByItem,
  formatWorkerWaitingOnItem,
  isWorkerStopMessage,
  formatWorkerRunsOn,
  taskClosingLifecycleLine,
  WORKER_DEFAULT_EXPIRES_MS,
  workerEndItemSummary,
  workerReportSummary,
  workerDeliveredLine,
  workerLaunchId,
  formatWorkerStoppedInRaftItem,
  workerStoppedInRaftSummary,
  workersSnapshotText,
  type WorkersSnapshotRow,
  type WorkersSnapshotWireRow,
  type WorkerRunsOn,
  type WorkerHandedNote,
  formatWorkerHandedToParentText,
  parseAgentExternalSender,
  agentFormerSenderOf,
  type WorkerHandBackRead,
  type WorkerInboxItemText,
  type WorkerReportKind,
  WORKER_EVENT_IDS_MAX,
  WORKER_STOPPED_BY_PATTERN,
  WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT,
  workersSnapshotRowSchema,
  workersSnapshotWaitingSchema,
  type WorkerEventData,
  type WorkerEventKind,
  type WorkersSnapshotWaiting,
  DAEMON_CAPABILITY_WORKER_HOLDINGS,
  WORKER_HOLDINGS_FULL_MAX,
  WORKER_HOLDINGS_POST_MAX,
  workerHoldingsGate,
  workerHoldingsUpgradeRefusal,
  workerEndingNoteHeldSeveralLine,
  workerEndOtherHeldLine,
  SERVER_CAPABILITY_WORKER_HOLDINGS_V1,
  snapshotRowFor,
  type WorkerHolding,
  serverReadsWorkerObserved,
  WORKER_TOOL_NAME_PATTERN,
  workerOneLine as one,
  type WorkersSnapshotComputer,
  parseWorkerLabel,
  workerLabelOrNull,
  workerLabelRefusal,
  workerLabelTakenRefusal,
  SERVER_CAPABILITY_WORKER_LABEL_V1,
} from "@botiverse/raft-shared";
import { agentStateFile, writeAgentStateText } from "../agentStateFiles";
import { workerStandingPrompt } from "./workerPrompt";
import {
  canonicalTarget,
  DelegationTable,
  heldObjectOf,
  objectName,
  parseDelegationObject,
  sourceThreadName,
  requestTargetKey,
  scopeOf,
  type Delegation,
  type DelegationObject,
  type DelegationRequest,
  type HoldinglessWorker,
  type Holding,
  type ThreadTarget,
  type AppItemClaim,
  type AppItemTarget,
  parseAppItemTarget,
} from "./delegationTable";
import {
  ensureWorkerWorkingDirectory,
  listLeftoverWorkers,
  parseWorkerName,
  sweepEndedWorkerDirectories,
  workerWorkingDirectory,
  WorkerNameCounter,
  workerKey,
  workerConversationFile,
  workerConversationFileText,
  workerStateDir,
  type WorkerKey,
  type WorkerName,
} from "./workerIdentity";

/**
 * Why a Worker ended: its process exited on its own; it was stopped, or its
 * parent was (a person's stop, a delete); its parent's session ended any
 * other way (a crash and restart, a stall replacement, a spec restart), which
 * takes the Worker's conversation back (`parent_restarted`); or the daemon is
 * shutting down.
 */
export type WorkerEndReason = "exited" | "stopped" | "parent_restarted" | "daemon_shutdown"
  /** Its parent moved to another Computer (the move's stop): its end item says so; on the wire it is `stopped` (WORKER_EVENT_END_REASONS has no `parent_moved`). */
  | "parent_moved"
  /**
   * S-8: its parent's config gained a Codex access choice (Auto, or this
   * Computer's Codex config) it ran outside of (`parentConfigChanged`): its
   * end item says so; on the wire it is `stopped`, as `parent_moved`.
   */
  | "codex_access_changed"
  /**
   * #40: the directory it started in (`--cwd`) was gone when it was to take
   * its next input (the parent removed the worktree): its end item names it;
   * on the wire it is `stopped`, as `parent_moved`.
   */
  | "cwd_gone"
  /**
   * #45 (Tenny ecf3fa74): the directory it started in still exists but no longer resolves to the path the start
   * checked, or (a limited parent) no longer passes the workspace rule, before a launch or a new turn: its end item
   * says where it leads now; on the wire it is `stopped`, as `cwd_gone`.
   */
  | "cwd_moved"
  /** It never took its brief (telemetry; its caller got `WorkerStartFailed`). */
  | "start_failed"
  /** Phase 2c: it ended itself (`raft worker end --done / --waiting-on / --stopped-by`). */
  | "done" | "waiting_on" | "stopped_by"
  /** A person stopped it from the agent page's Workers panel (`agent:worker:stop`). */
  | "stopped_by_person"
  /** Its `--expires-in` ran out. */
  | "expired"
  /** A turn failed (a usage limit, a login, the provider): it took nothing more; what that turn had went back unhandled. */
  | "turn_failed";

/** One line of what went wrong, for `WorkerStartFailed`. */
function oneLineReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.split("\n")[0]!.trim() || (error instanceof Error ? error.name : "unknown");
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

/**
 * What became of a delivery of a delegated conversation (`deliverDelegated`):
 * `taken` into the Worker's custody (the caller acks it as for the parent);
 * `held_back` from both, not acked, so the Server sends it again: to the
 * Worker once it runs (`worker_starting`), or to the parent, its delegation
 * ended on the spot (`worker_missing`).
 */
export type DelegatedDelivery =
  | { kind: "taken"; worker: WorkerName }
  | { kind: "held_back"; worker: WorkerName; reason: "worker_starting" | "worker_missing" };

export interface WorkerStartRequest {
  parentAgentId: string;
  /** The caller's own id for this Worker: a start naming one a live Worker of the parent already has returns that Worker. */
  workerId?: string;
  /** The Worker's first input. */
  brief: string;
  /**
   * The conversation delegated to the Worker with its start (refused: no
   * Worker starts). #22: absent, it starts holding none (only when both sides
   * read holdings, `workerHoldingsGate`); `raft worker delegate` hands it some.
   */
  object?: DelegationRequest;
  /** Phase 2c: which of its dispatch rules the parent followed (`raft worker list` shows it). */
  rule?: string | null;
  /** Phase 2c: its lifetime (8h by default): it ends `expired` when that runs out. */
  expiresInMs?: number;
  /** `--no-output-after`: a running turn this long without output tells the parent once (0: off; absent: 20 min). */
  noOutputAfterMs?: number;
  /** A task conversation's title, for the frame. */
  taskTitle?: string | null;
  /** Phase 2c: the brief goes in the daemon's frame (formatWorkerFrame); false: the brief alone (tests of routing). */
  framed?: boolean;
  /** Another model of the parent's runtime (`--model`); absent or null: the parent's. */
  model?: string | null;
  /** Another reasoning effort (`--effort`); absent or null: the parent's (or, with another model, what that model takes). */
  reasoningEffort?: string | null;
  /**
   * Worker v1 step 2: another runtime (`--runtime`), on this Computer's own
   * sign-in and defaults for it; absent, null or the parent's own: the parent's.
   */
  runtime?: string | null;
  /** `--also`: conversations it may post in too (at most WORKER_ALSO_MAX); not delegated, they stay the parent's. */
  also?: readonly string[];
  /**
   * #40 `--cwd`: the directory its runtime and shell start in (absolute;
   * checked here, workerCwd.ts). Absent: its own directory. Raft writes
   * nothing there and never removes it.
   */
  cwd?: string;
  /**
   * #40 `--name`: the parent's name for it (checked here: the pattern, not
   * reserved, not another live Worker's). Display only: the id names it.
   */
  label?: string;
  /**
   * #proj-raft-computer:#180: a voice call's start (voiceWorkers.ts), not the
   * parent's. It skips only the server's `worker_v1` check: the voice flag
   * and DAEMON_CAPABILITY_AGENT_VOICE_WORKER gate it instead. Every other
   * check holds.
   */
  entry?: "voice_call";
}

export interface WorkerInfo {
  parentAgentId: string;
  /** The parent's handle (its `AgentConfig.name`), as what is refused to the Worker names it. */
  parentHandle: string;
  name: WorkerName;
  key: WorkerKey;
  workerId: string | null;
  /** #proj-raft-computer:#180: a voice call started it (voiceWorkers.ts); set by the start only, never by `raft worker start`. */
  entry: "voice_call" | null;
  object: DelegationObject;
  runtimeId: string;
  /** The runtime-native model id it was launched with (its parent's, or the start's `model`); null when the launch named none. */
  model: string | null;
  /** The reasoning effort it was launched with; null: the runtime's default. */
  reasoningEffort: string | null;
  /** The start chose its model or effort (`raft worker start --model / --effort`). */
  chosen: { model: boolean; effort: boolean };
  /** It runs on its parent's model and effort. */
  sameAsParent: boolean;
  /** A task conversation's title, as its start gave it. */
  taskTitle: string | null;
  /** Its own directory (`workers/wN`): every file of Raft's for its runtime; removed (or kept) when it ends. */
  workingDirectory: string;
  /**
   * #40 `--cwd`: the real path its runtime and shell start in, as the start
   * checked it; null: its own directory. Never removed, never kept-moved.
   */
  cwd: string | null;
  /** #40: Codex Auto with `cwd`: its sandbox keeps git read-only there, so it can change files but not commit (Tenny, bc8430d7). */
  cwdNoCommit: boolean;
  /** #40 `--name`: its parent's name for it, shown after its id to the parent and to people; never to a Worker. Null: none. */
  label: string | null;
  /** `starting` until its first input was taken. */
  state: "starting" | "running";
  rule: string | null;
  /** `--also`: where else it may post, as the start gave them. */
  also: string[];
  /** When it took its object (ms). */
  since: number;
  /**
   * What it holds, in the order it took them (the delegation table's
   * holdings): `object` is the first full holding, `also` the post holdings'
   * targets. A plain field, so a copy (`{ ...info }`) keeps it: the host
   * refreshes the three from the table before each copy it hands out
   * (`infoOf`).
   */
  holdings: WorkerHeld[];
  /** What it is doing, in a few words, from its session's activity. */
  doing: string;
  /** Its last message in a conversation it holds asked this person something (`@alice`), at this time (ISO): the newest of its holdings'. */
  waitingFor: { who: string; since: string } | null;
  /** Deliveries routed to it. */
  routed: number;
}

/** One conversation a Worker holds, as its `WorkerInfo` shows it: delegated (`full`), or one it may post in (`post`, `--also`); `since` in ms. */
export type WorkerHeld =
  | { mode: "full"; object: DelegationObject; since: number; /** Its last message there asked this person something. */ waitingFor: { who: string; since: string } | null }
  | { mode: "post"; target: string; since: number };

/** One Worker's end, as `onWorkerEnded` reports it. */
export interface WorkerEnded {
  parentAgentId: string;
  name: WorkerName;
  reason: WorkerEndReason;
  /** The process's exit code, for `exited`. */
  exitCode?: number | null;
  object: DelegationObject;
  /**
   * The seam for the hand-back (phase 2a): deliveries the Worker took and
   * acked to the Server but did not finish, oldest first: plain ones still
   * queued, and every one handed to its session in an input whose turn never
   * ended (OAR reports a turn's end, not what the model made of each message
   * in it, so "finished" is "its turn ended"). Nothing re-sends these.
   */
  unfinished: AgentMessage[];
  /**
   * Mentions it held but never acked (still queued): the Server sends each
   * again, to the parent now that the delegation is gone. Never handed back
   * as well.
   */
  redelivered: AgentMessage[];
  /**
   * Where the handed-back messages of each conversation start (`--after` the
   * seq just before the first), for what `raft worker stop` prints (phase 2c):
   * the task conversation and its source thread each get their own.
   */
  handBackReads: WorkerHandBackRead[];
}

export interface WorkerHostDeps {
  /** The agents dir (`<agents dir>/<agent id>` is an agent's workspace). */
  dataDir: string;
  /**
   * #200: whether an agent's daemon state is this daemon's to take at its
   * start (core.ts: the agent's workspace owner marker names this runner's
   * server). The agents dir is shared by every server's runner on a
   * Computer, each starting its own WorkerHost: the delegations, Worker
   * directories and Worker events a previous run left are handed back, kept
   * or removed only by the runner of their agent's server. One not known as
   * this daemon's is left alone, and taken at its agent's first launch here
   * (`parentLaunching`), if that ever comes. Absent: every agent's (a host
   * of one server, as in tests).
   */
  ownsAgentState?(agentId: string): boolean;
  slockHome?: string;
  slockCliPath: string;
  daemonApiKey: string;
  daemonVersion?: string | null;
  computerVersion?: string | null;
  /** The parent's committed launch on the OAR host (`OarAgentHost.workerParent`): its config and its current server features. */
  parent(agentId: string): WorkerParentLaunch | null;
  /** Worker v1 step 2: the runtimes this Computer reported ready (installed); absent: none other than the parent's. */
  readyRuntimes?(): readonly string[];
  /**
   * Its own sign-in for a runtime on this Computer (a runtime id; core maps `kimi-sdk` to its sign-in id), read
   * through the migration preflight's one read per runtime at a time (runtimePreflight.ts `signInStatus`).
   */
  signInStatus?(runtimeId: string): Promise<"signed_in" | "not_signed_in" | "unknown">;
  /** A used-up quota that holds now on the sign-in a Worker on another runtime uses (OarAgentHost.workerQuotaUsedUp). */
  quotaUsedUp?(parentAgentId: string, config: AgentConfig): { resetsAt: string | null } | null;
  /** That sign-in is recorded as rejected (OarAgentHost.workerCredentialInvalid): the preflight's second check. */
  credentialInvalid?(parentAgentId: string, config: AgentConfig): boolean;
  /** The environment a Worker's runtime starts in besides its launch config (the daemon's own); default `process.env`. */
  computerEnv?(): Readonly<Record<string, string | undefined>>;
  /**
   * The model list this Computer last read for a runtime (core.ts: `RuntimeModelSourceCache.peek`),
   * against which a start's `model` and `reasoningEffort` are checked; null or absent: none read.
   */
  runtimeModels?(runtimeId: string): RuntimeModelSet | null;
  /**
   * Reads the runtime's model list again (core.ts: a forced read into the
   * cache `runtimeModels` peeks; nothing for a runtime whose listing is
   * costly): a start whose --model the last list lacks asks once before it is
   * refused, as the list may predate a sign-in or an update. Never throws.
   */
  refreshRuntimeModels?(runtimeId: string): Promise<void>;
  /**
   * Lists a runtime's models with an env overlay (core.ts: OAR `listModels`
   * for an OAR-only runtime; null for others): `raft worker runtimes` for a
   * parent whose own runtime has no list read on this Computer, with the
   * parent's Environment Variables (WorkerEnvModelCache). The live list, or
   * null. Never logs the env.
   */
  listRuntimeModelsWithEnv?: WorkerEnvModelLister;
  /**
   * A Worker's turn failed with a used-up quota or a rejected sign-in, on its
   * parent's runtime and credential: core.ts records it in the parent's
   * provider limit ledger (`OarAgentHost.recordWorkerTurnFailure`), under the
   * parent's id. `launchConfig`: the Worker's own (its model's provider and
   * pool, which may not be the parent's).
   */
  onWorkerTurnFailed?(parentAgentId: string, outcome: FailedTurn, launchConfig: AgentConfig, worker: { crossRuntime: boolean }): void;
  /** Whether the agent runs on the legacy host instead (the refusal then names its next step). */
  parentOnLegacyHost?(agentId: string): boolean;
  /** The agent's last live Worker ended (`OarAgentHost.workersEnded`: a recycle it held off is decided again). */
  onParentWorkersEnded?(parentAgentId: string): void;
  /** One of the parent's Workers started running or ended: its idle status line says which Workers work (`OarAgentHost.workersChanged`). */
  onParentWorkersChanged?(parentAgentId: string): void;
  /** How long a person's message may wait unanswered (from its arrival, busy or idle) before it goes back to the parent (default 2 min). */
  humanAnswerWaitMs?: number;
  /** How long `send --interrupt` waits for the abort (default 5 s). */
  interruptAbortMs?: number;
  /** Reconciler step 5, the orphan sweep: a Worker's session opened (its runtime is recorded under its key) or was disposed. */
  runtimeProcesses?: { opened(key: string, launchId: string | null): void; closed(key: string): void };
  /**
   * Worker observability: a live Worker's runtime root pid, when the ledger records one of its own (null: none, or a
   * runtime host other sessions share), for its CPU and memory (workerObserved.ts).
   */
  runtimeRootOf?(key: string): number | null;
  /** RAFT_PRIVACY_MODE (the daemon's or its server's): `raft worker list` names its Workers' tools, never their targets. */
  privacyMode?(): boolean;
  /** Worker observability (tests): the hub of its Workers' observers (scan gate, CPU sampler, the Computer's load). */
  observedHub?: WorkerObservedHub;
  /** Called once per Worker that started (its `startWorker` resolved or was under way), whatever ended it. */
  onWorkerEnded?(ended: WorkerEnded): void;
  /** A parent has deliveries to be handed back (core.ts delivers them through its host, in order). */
  onHandBack?(parentAgentId: string): void;
  /**
   * App events a Worker took through an app item it follows: reported as
   * delivered under the parent's id (agentCredentialProxy
   * `reportWorkerThirdPartyEventsDelivered`), the Server's read of the event:
   * it is not sent again, and the item's next notice is pushed rather than
   * merged into this one unread.
   */
  reportThirdPartyEventsDelivered?(parentAgentId: string, eventIds: readonly string[]): void;
  /** A parent has a new unread `worker:<name>` item (a report, an end): core.ts hands it over, which wakes the parent. */
  onParentItem?(parentAgentId: string): void;
  /** A Worker started holding its object (core.ts puts the object in the parent's Focus, workerFocus.ts). */
  onDelegated?(parentAgentId: string, worker: WorkerName, object: string): void;
  /** A Worker's delegation ended (its object is the parent's again), or one of its holdings (`target`, #22): core.ts lets go of the Focus it took. */
  onDelegationEnded?(parentAgentId: string, worker: WorkerName, target?: string): void;
  /**
   * #22: what the connected server advertises (`machine:context`): a Worker
   * with no conversation, or with more than one, needs
   * SERVER_CAPABILITY_WORKER_HOLDINGS_V1 (`workerHoldingsGate`). Absent: none.
   */
  serverCapabilities?(): readonly string[] | null;
  /** What the Workers panel shows changed (a start, its first input taken, an end, a progress line): core.ts sends a snapshot soon. */
  onWorkersChanged?(): void;
  now?(): number;
  recordEvent?(name: string, attrs: Record<string, unknown>, status?: "ok" | "error" | "cancelled"): void;
  /** The OAR launch and open (the OAR host's by default; tests fake the runtime). */
  prepareLaunch?: PrepareOarLaunch;
  openSession?: OpenOarSession;
  platform?: NodeJS.Platform;
  /** How long a stop waits for OAR's dispose before it lets the Worker go anyway (OAR kills the group on its own grace). */
  disposeWaitMs?: number;
  /** A turn open this long with deliveries waiting is traced and its queue offered once more (10 minutes by default). */
  turnOpenRetryMs?: number;
  /** After a refused input with no turn open, the queue is offered again this much later (5 s by default). */
  rejectedRetryMs?: number;
  /** A Worker that ended itself may end its turn this long before its process goes anyway (60 s by default). */
  selfEndGraceMs?: number;
  /** A running turn with no runtime event this long is quiet (10 minutes by default, WORKER_QUIET_AFTER_MS). */
  quietAfterMs?: number;
  /** How a Worker's repos are read at its end (workerWorkState.ts): git and its limits, for tests. */
  workState?: { runGit?: RunGit; budgetMs?: number; callTimeoutMs?: number };
  /** How the Worker's conversation file is written (writeAgentStateText by default: a temp file, then a rename); for tests. */
  writeConversationFile?(file: string, text: string): void;
  /** The timeline's queue and waiting list (workerEventLog.ts): its timings, for tests. */
  eventLog?: Omit<WorkerEventLogDeps, "dataDir" | "now" | "recordEvent">;
}

export interface HostedWorker {
  info: WorkerInfo;
  /** Built from another runtime's defaults (`--runtime`, WorkerBase.cross): its hits are keyed as that runtime's sign-in. */
  crossRuntime: boolean;
  /** What it launches with: the parent's launch config with its own model and effort (`workerLaunchConfig`). */
  launchConfig: AgentConfig;
  launchId: string;
  abort: AbortController;
  launch: OarDeliveryLaunch | null;
  session: Session | null;
  unsubscribe: (() => void) | null;
  /**
   * #raft-airwing-1:#33: its standing prompt, to send again after a completed
   * compaction. Set only on a launch with no native carrier
   * (`standingPromptInFirstInput`, Cursor today), whose first input, the only
   * place it had the prompt, a compaction summarizes away.
   */
  restand: string | null;
  /** A completed compaction's re-send the open turn did not take: it goes ahead of the next input, and clears once that input lands. */
  restandPending: { since: number } | null;
  /** Its deliveries: queued, in flight, in the open turn, interrupted, unanswered (workerDeliveryQueue.ts). */
  deliveries: WorkerDeliveryQueue;
  /** The signal that ended its process, when it was killed by one (`SIGKILL`). */
  exitSignal: string | null;
  /** #45: the parent's workspace when its writes were limited at the start (`parentLimitedTo`); its `--cwd` is checked against it again when the parent's own is unknown. */
  cwdLimitedTo: string | null;
  /** #45 `cwd_moved`: where its `--cwd` led when it was found changed (the end item names it). */
  cwdMovedTo: string | null;
  /** Per task conversation it holds (its target): whether the last status line it was handed there closed the task (done or cancelled). */
  lastStatusLineClosed: Map<string, boolean>;
  /** Per full holding (its target): its last message there asked this person something (`WorkerInfo.waitingFor` is the newest). */
  waitingFor: Map<string, { who: string; since: string }>;
  /** The open turn (OAR's running span, by its `sinceSeq`) already traced as long and offered its queue once. */
  longTurnSince: number | null;
  /** A pending re-offer of the queue (a long turn, a refused input). */
  retry: NodeJS.Timeout | null;
  /** Set once, by whatever ends it first. */
  ending: WorkerEndReason | null;
  ended: Promise<void> | null;
  /** Its `--expires-in` timer. */
  expiry: NodeJS.Timeout | null;
  expiresInMs: number;
  /** A Worker that ended itself and waits for its turn to end: a later end (a stop, the daemon's, its exit) cuts the wait short. */
  cutTurnWait: (() => void) | null;
  /**
   * A person's messages it took, by id: each is handed back to the parent when
   * the Worker has not answered (posted in its object, or reacted to it)
   * `humanAnswerWaitMs` after it arrived, whether a turn still runs or the one
   * that read it ended (`steered`: it was put into a running turn).
   */
  answerWatch: Map<string, { since: number; steered: boolean; timer: NodeJS.Timeout; /** The full holding it came in (`holdingOfMessage`): a post there answers it, and an overdue hand-back names it. */ target: string }>;
  // Observability (workerEventLog.ts): its timeline's facts.
  /** Its turns, open tool calls, `doing`, tokens and quiet watch (workerActivity.ts). */
  activity: WorkerActivity;
  /** What the daemon saw it do: its last output, steps, CPU and memory (workerObserved.ts). */
  observed: WorkerObserved;
  /** The one notice to its parent when a running turn makes no output (workerNoOutput.ts). */
  noOutput: WorkerNoOutputWatch;
  /** Who stopped it and its own note, for its `ended` event. */
  endFacts: { stoppedBy?: string | null; waitingOn?: string | null; note?: string | null } | null;
  /** Its task holdings' other names, learnt from what it was handed: a task conversation's thread form (`#eng:abcd1234`) → that task's target. */
  objectAliases: Map<string, string>;
  /** The artifacts and attachments it was shown in its object (its brief, what it was handed or read), and the artifacts it pushed (workerShown.ts). */
  shown: ShownRefs;
  /** The cards it prepared, by message id. */
  cards: Set<string>;
  /** The app events (their ids) it was handed through an app item it follows: it may read them (`agent-event:<id>`). */
  appEvents: Set<string>;
  /** What its end read in git (and where its directory was kept), once read. */
  endWorkState: WorkerWorkState | null;
  /** `raft worker stop` waits for its end to say where a kept directory is: no item says it then. */
  stopAnswerWaits: boolean;
  /** Its end item was written at once (not held for its directory's read). */
  endItemWritten: boolean;
  /** Where it ran git or changed to, newest last (workerWorkState.ts `gitDirsOfInput`): its end reads those repos. */
  gitDirs: string[];
  /** Its shell's directory as its tool calls moved it (its working directory until a `cd`). */
  shellDir: string;
  /** Its parent is moving to another Computer: its end (dispose, the repos' read, the item) is done by then (ms). */
  moveDeadline: number | null;
  /** A move's end still under way when `endWorkersForMove` stopped waiting: the workspace was packed without what it writes after. */
  moveLate?: boolean;
  /** Its end (`endWorkersForMove`'s) settled. */
  endSettled?: boolean;
  /**
   * #22: every full conversation it has held, given back ones too (as the
   * server counts a launch's: part 5 posts the ending note only for one that
   * held exactly one): the delegate that makes it two tells the Worker.
   */
  everHeld: Set<string>;
}

/** A delegation the last run left (WorkerHost's constructor): its end item is written, its repos' report is added once read. */
interface LeftoverDelegation {
  parentAgentId: string;
  delegation: Delegation;
  itemId: string;
  handedBack: number;
  older: { count: number; read: WorkerHandBackRead } | null;
  lastStep: WorkerLastStep | null;
  /** #22: its other conversations (a line of its item), each with how many of its messages went back. */
  others: OtherHeld[];
}

/**
 * A Worker the last run left holding no conversation (WorkerHost's
 * constructor): its record, for its directory's read, its trace and its end
 * item (held until the read; null when an earlier start wrote it).
 */
interface LeftoverWithoutConversation {
  parentAgentId: string;
  record: HoldinglessWorker;
  itemId: string | null;
  lastStep: WorkerLastStep | null;
}

/** A Worker's own end (`raft worker end`): its item, and the note `--waiting-on` leaves. */
export type WorkerSelfEnd =
  | { how: "done"; text: string }
  | { how: "waiting_on"; who: string; text: string }
  | { how: "stopped_by"; who: string; text: string };

/** #22: `raft worker delegate` (workerApi.ts): conversations for a running Worker of the parent. */
export interface WorkerDelegateRequest {
  parentAgentId: string;
  worker: WorkerName;
  targets: readonly string[];
  postOnly?: boolean;
  note?: string | null;
  /** The task targets' records (their source message, title), as the CLI read them. */
  tasks?: ReadonlyArray<{ target: string; sourceMessageId: string | null; title?: string | null }>;
}

export type WorkerDelegateResult = DaemonApiResponseByRoute["workerDelegate"]["results"][number];
export type WorkerUndelegateResult = DaemonApiResponseByRoute["workerUndelegate"]["results"][number];

/** Why one holding comes back without the Worker ending (`releaseHolding`). */
type HoldingRelease =
  /** The parent's `raft worker undelegate`. */
  | { kind: "undelegated" }
  /** The Worker's own `raft worker end --object` (its item, its note). */
  | { kind: "self"; end: WorkerSelfEnd }
  /** An older server's record holds one conversation per Worker (contract §resync). */
  | { kind: "server_resync" };

/**
 * `WorkerInfo.object` of a Worker that started holding no conversation (#22)
 * and has held none since: never shown (what it holds is `holdings`; every
 * text reads that), never routed (routing reads the table).
 */
const NO_OBJECT: DelegationObject = { kind: "thread", target: "" as ThreadTarget };

/** A daemon start's `end_report` skips this many seqs past its launch's counter (events a crash may have numbered and not written). */
const LEFTOVER_END_REPORT_SEQ_GAP = 16;
/** Past a move's deadline, how long `endWorkersForMove` still waits for an end to write its item (its own steps are cut to the deadline). */
const MOVE_END_ITEM_GRACE_MS = 500;
/** How long `raft worker stop` waits for the end to say where a kept working directory is (past it, an item says it). */
const STOP_ANSWER_WAIT_MS = 10_000;
const DEFAULT_TURN_OPEN_RETRY_MS = 10 * 60_000;
const DEFAULT_REJECTED_RETRY_MS = 5_000;
/**
 * A person's message to a Worker in a running turn goes back to the parent
 * when not answered this long after it arrived: the order of a normal chat
 * reply (an agent without a Worker answers a person in a median 0.8 min on
 * /raft), well under the 10+ min turns that kept people waiting.
 */
const DEFAULT_HUMAN_ANSWER_WAIT_MS = 2 * 60_000;
/** How long `raft worker send --interrupt` waits for the runtime to accept the abort before saying it did not stop. */
const DEFAULT_INTERRUPT_ABORT_MS = 5_000;
/** The sent-on-behalf log, beside the parent's other daemon records: one JSON line per send. */
export const SENT_ON_BEHALF_LOG = "worker-sent-on-behalf.jsonl";
const SENT_ON_BEHALF_LOG_MAX_BYTES = 1024 * 1024;
/** A rule is logged with at most this many characters. */
const SENT_ON_BEHALF_RULE_MAX = 200;

/** A thread target's container (`#general`, `dm:@peer`, `lounge:@agent`) and short id (6–8 hex), or null for anything else. */
function threadFormParts(key: string): { container: string; shortId: string } | null {
  const ref = parseRaftRefTarget(key);
  if (ref?.kind !== "channel-thread" && ref?.kind !== "dm-thread" && ref?.kind !== "lounge-thread") return null;
  const shortId = ref.threadShortId.toLowerCase();
  if (!key.toLowerCase().endsWith(`:${shortId}`)) return null;
  return { container: key.slice(0, key.length - shortId.length - 1), shortId };
}

export class WorkerHost {
  private readonly workers = new Map<WorkerKey, HostedWorker>();
  /** #proj-runtime:#144 PR 2: fail-closed disconnect hold + per-parent reconnect revalidation hold. */
  private serverDisconnected = false;
  private readonly reconnectRevalidatingParents = new Set<string>();
  /** Workers that ended in this run, newest last: what their token, used after, is told. */
  private readonly endedWorkers = new Map<string, { object: string; objects: string[]; parentHandle: string }>();
  /** The Workers' own model-seen ledger, one per Worker key; never the parent's. */
  private readonly ledger = new AgentVisibleDeliveryLedger();
  private readonly names: WorkerNameCounter;
  private readonly delegations: DelegationTable;
  private readonly prepareLaunch: PrepareOarLaunch;
  private readonly openSession: OpenOarSession;
  private shuttingDown = false;
  /** Every Worker's timeline, queued for the server, and the agents' waiting lists (workerEventLog.ts). */
  readonly events: WorkerEventLog;
  /** Its Workers' ends: the hand-back, the end items, what they left in git, their dispose (workerEnding.ts). */
  private readonly ending: WorkerEnding;
  private readonly startChecks: WorkerStartChecks;
  /** `raft worker runtimes`: model lists read with a parent's env, per (runtime, env digest). */
  private readonly envModels: WorkerEnvModelCache;
  /** Its Workers' observers (workerObserved.ts): one scan gate and CPU sampler for the Computer. */
  readonly observedHub: WorkerObservedHub;

  constructor(private readonly deps: WorkerHostDeps) {
    this.observedHub = deps.observedHub ?? new WorkerObservedHub({
      now: () => this.now(),
      ...(deps.platform ? { platform: deps.platform } : {}),
      ...(deps.workState?.runGit ? { runGit: deps.workState.runGit } : {}),
      runtimeRootOf: (key) => deps.runtimeRootOf?.(key) ?? null,
    });
    this.startChecks = new WorkerStartChecks(deps);
    this.envModels = new WorkerEnvModelCache(() => this.now());
    // #200: only the agents of this daemon's server (`ownsAgentState`); another's is decided once, here.
    const ownership = new Map<string, boolean>();
    const owns = (agentId: string): boolean => {
      if (!deps.ownsAgentState) return true;
      let mine = ownership.get(agentId);
      if (mine === undefined) {
        mine = deps.ownsAgentState(agentId);
        ownership.set(agentId, mine);
      }
      return mine;
    };
    this.events = new WorkerEventLog({ ...deps.eventLog, dataDir: deps.dataDir, owns, ...(deps.now ? { now: deps.now } : {}), ...(deps.recordEvent ? { recordEvent: deps.recordEvent } : {}) });
    // A daemon start: what Workers a crashed daemon left on disk (their processes go with the orphan sweep)
    // is read for its repos, then kept or removed, in `leftoversHandled` (git is not run in a constructor).
    const leftoverDirs = listLeftoverWorkers(deps.dataDir);
    this.names = new WorkerNameCounter(deps.dataDir);
    this.delegations = new DelegationTable(deps.dataDir);
    this.prepareLaunch = deps.prepareLaunch ?? prepareOarLaunch;
    this.openSession = deps.openSession ?? openOarSession;
    this.parentInbox = new WorkerParentInbox(deps.dataDir, deps.now);
    this.parentInbox.labelOf = (parentAgentId, worker) => this.labelOf(parentAgentId, worker);
    // The parent took a Worker's end item: the server hands its report to no later start (end_report_taken).
    this.parentInbox.setOnEndItemTaken((parentAgentId, item) => this.endItemTaken(parentAgentId, item.launchId!, item.worker));
    // Its ends (workerEnding.ts), on this host's own state; the leftovers below already write end items through it.
    this.ending = new WorkerEnding(deps, {
      parentInbox: this.parentInbox,
      delegations: this.delegations,
      events: this.events,
      ledger: this.ledger,
      endedWorkers: this.endedWorkers,
      parentReplies: this.parentReplies,
      parentRepliesUsed: this.parentRepliesUsed,
      unpushedRefused: this.unpushedRefused,
      workers: this.workers,
      workersOf: (parentAgentId) => this.workersOf(parentAgentId),
      notify: (step) => this.notify(step),
      changed: () => this.changed(),
      emit: (worker, kind, data) => this.emit(worker, kind, data),
      trace: (name, worker, attrs, status) => this.trace(name, worker, attrs, status),
      now: () => this.now(),
      clearAnswerWatch: (worker) => this.clearAnswerWatch(worker),
    });
    // A daemon start: no Worker survived the last run (a crash, or the
    // shutdown that kept their records), so neither does any delegation. What
    // each took and did not finish goes back to its parent, with an end item;
    // the parent gets the messages once it runs (workerHandBackRelay.ts `flush`).
    // The hand-back and the item are written before the record goes: a crash
    // in between hands it back again at the next start, where it is a no-op
    // (below). What the Worker left in git is read after the constructor
    // (`leftoversHandled`) and added to the item, which (with its hand-back)
    // is held until then.
    // #200: another server's agent (or one not known as this one's) is not touched: its runner takes it, or this
    // daemon does at the agent's first launch here (`parentLaunching`).
    const leftovers = this.delegations.leftovers();
    const found = [...leftovers.map((each) => each.parentAgentId), ...leftoverDirs.map((each) => each.parentAgentId), ...this.events.notLoadedAgents()];
    for (const parentAgentId of new Set(found)) {
      if (owns(parentAgentId)) continue;
      this.leftoversNotTaken.add(parentAgentId);
      deps.recordEvent?.("daemon.worker.leftovers_not_owned", { agentId: parentAgentId });
    }
    this.leftoversHandled = this.takeLeftovers(
      leftovers.filter((each) => owns(each.parentAgentId)),
      leftoverDirs.filter((each) => owns(each.parentAgentId)),
      null,
      owns,
    );
  }

  /** #200: parents whose leftovers this daemon's start left alone (not known as its server's): `parentLaunching` takes them. */
  private readonly leftoversNotTaken = new Set<string>();

  /**
   * #200: the parent is launching on this daemon (oarAgentHost.ts, once its
   * workspace is checked as this server's and marked so): the leftovers its
   * start left alone, not knowing the agent as its own, are taken now, before
   * the parent can start a Worker, as a start takes them. Resolves once they
   * are handled (at once when there were none). Never throws or rejects: one
   * that fails is taken again at the agent's next launch here.
   */
  parentLaunching(parentAgentId: string): Promise<void> {
    return this.takeLeftoversOf(parentAgentId, "launch");
  }

  /**
   * #200: this daemon's server became known after its start (a raw daemon
   * learns it from `machine:context`): the leftovers its start left alone of
   * the agents now known as its own (`ownsAgentState`) are taken, as at a
   * start. One launched here first was taken then. Never throws or rejects.
   */
  serverKnown(): Promise<void> {
    const mine = [...this.leftoversNotTaken].filter((agentId) => {
      try {
        return this.deps.ownsAgentState?.(agentId) ?? true;
      } catch {
        return false;
      }
    });
    return Promise.all(mine.map((agentId) => this.takeLeftoversOf(agentId, "server_known"))).then(() => undefined);
  }

  private takeLeftoversOf(parentAgentId: string, when: "launch" | "server_known"): Promise<void> {
    if (!this.leftoversNotTaken.delete(parentAgentId)) return Promise.resolve();
    try {
      const leftovers = this.delegations.leftovers(parentAgentId);
      const dirs = listLeftoverWorkers(this.deps.dataDir).filter((each) => each.parentAgentId === parentAgentId);
      this.deps.recordEvent?.("daemon.worker.leftovers_taken_late", { agentId: parentAgentId, when, delegations_count: leftovers.reduce((count, each) => count + each.delegations.length + each.holdingless.length, 0), dirs_count: dirs.length });
      return this.takeLeftovers(leftovers, dirs, [parentAgentId], (agentId) => agentId === parentAgentId).catch((error: unknown) => {
        logger.warn(`[Worker ${parentAgentId}] leftovers not completed: ${error instanceof Error ? error.message : String(error)}`);
      });
    } catch (error) {
      // Its records stay on disk (each goes only after its hand-back is written): taken again at its next launch here.
      this.leftoversNotTaken.add(parentAgentId);
      this.deps.recordEvent?.("daemon.worker.leftovers_taken_late", { agentId: parentAgentId, when, failed: true }, "error");
      logger.warn(`[Worker ${parentAgentId}] leftovers not taken: ${error instanceof Error ? error.message : String(error)}`);
      return Promise.resolve();
    }
  }

  /**
   * A daemon start's leftovers (or, #200, one parent's at its first launch
   * here): no Worker survived the last run (a crash, or the shutdown that
   * kept their records), so neither does any delegation. `parents`: whose
   * Worker events are ended (null: every agent the event log loaded at the
   * start); `sweep`: whose ended Worker directories are swept.
   */
  private takeLeftovers(
    leftovers: ReturnType<DelegationTable["leftovers"]>,
    leftoverDirs: ReadonlyArray<{ parentAgentId: string; name: WorkerName }>,
    parents: readonly string[] | null,
    sweep: (agentId: string) => boolean,
  ): Promise<void> {
    const deps = this.deps;
    const ended: LeftoverDelegation[] = [];
    const holdingless: LeftoverWithoutConversation[] = [];
    for (const { parentAgentId, delegations, holdingless: records } of leftovers) {
      // A Worker it left holding no conversation: no message to hand back. Its directory is read with its own
      // git dirs (handleLeftovers); its end item says it held none (#22), held until then, and a trace records it.
      for (const record of records) {
        const progress = this.parentInbox.progressOf(parentAgentId, `worker:${record.worker}`);
        this.parentInbox.clearProgress(parentAgentId, `worker:${record.worker}`);
        const lastStep: WorkerLastStep | null = progress ? { progress: { text: progress.text, at: progress.createdAt }, doing: null } : record.endReport?.lastStep ?? null;
        let itemId: string | null = null;
        if (!this.leftoverEnded(parentAgentId, record)) {
          const item = this.ending.addEndItem(parentAgentId, record.worker, null, { kind: "daemon_restarted" }, 0, null, { workState: record.endReport?.workState ?? null, lastStep }, record.launchId ?? null, DelegationTable.followedItemsOf(record), record, [], false, workerLabelOrNull(record.label));
          this.parentInbox.holdItem(parentAgentId, item.itemId);
          itemId = item.itemId;
        }
        holdingless.push({ parentAgentId, record, itemId, lastStep });
      }
      for (const delegation of delegations) {
        const unfinished = delegation.unfinished ?? [];
        // Its progress line ended with it (a crash left it on disk): read for its item first.
        const progress = this.parentInbox.progressOf(parentAgentId, `worker:${delegation.worker}`);
        this.parentInbox.clearProgress(parentAgentId, `worker:${delegation.worker}`);
        // Handed back by a start that stopped before removing the record: its end item is written last, so
        // with it there everything is (a name is never given twice). Without it, addHandBack skips the
        // message ids already queued or handed back.
        if (this.leftoverEnded(parentAgentId, delegation)) continue;
        // The cap kept the newest: the rest are named in the item, read from just before the first of them.
        const dropped = delegation.olderDropped;
        const older = dropped ? { count: dropped.count, read: handBackReadsOf([dropped.first])[0] ?? null } : null;
        if (dropped) {
          deps.recordEvent?.("daemon.worker.handback_capped", { agentId: parentAgentId, worker: delegation.worker, dropped_count: dropped.count, handed_back_count: unfinished.length }, "error");
        }
        const lastStep: WorkerLastStep | null = progress ? { progress: { text: progress.text, at: progress.createdAt }, doing: null } : delegation.endReport?.lastStep ?? null;
        const olderNotHandedBack = older?.read ? { count: older.count, read: older.read } : null;
        // #22 follow-up: a Worker that held several gives each message back with its own conversation; the
        // item's head counts its first's, its line for the others theirs (as a live end writes it).
        const heldObjects = delegation.held ?? [delegation.object];
        const ofMessage = (message: AgentMessage) => heldObjectOf(heldObjects, message)?.target ?? delegation.object.target;
        const countOf = (object: string) => unfinished.filter((message) => ofMessage(message) === object).length;
        const others: OtherHeld[] = heldObjects.slice(1).map((object) => ({ object: object.target, handedBack: countOf(object.target) }));
        this.parentInbox.holdHandBack(parentAgentId, delegation.worker);
        this.parentInbox.addHandBack(parentAgentId, unfinished.map((message) => ({ message, worker: delegation.worker, object: ofMessage(message) })));
        const item = this.ending.addEndItem(parentAgentId, delegation.worker, delegation.object, { kind: "daemon_restarted" }, countOf(delegation.object.target), olderNotHandedBack, { workState: delegation.endReport?.workState ?? null, lastStep }, delegation.launchId ?? null, DelegationTable.followedItemsOf(delegation), delegation, others, false, workerLabelOrNull(delegation.label));
        this.parentInbox.holdItem(parentAgentId, item.itemId);
        ended.push({ parentAgentId, delegation, itemId: item.itemId, handedBack: unfinished.length, older: olderNotHandedBack, lastStep, others });
      }
      this.delegations.removeLeftover(parentAgentId);
      deps.recordEvent?.("daemon.worker.delegations_ended_at_start", {
        agentId: parentAgentId,
        count: delegations.length,
        handed_back_count: delegations.reduce((count, delegation) => count + (delegation.unfinished?.length ?? 0), 0),
        ...(records.length > 0 ? { without_conversation_count: records.length } : {}),
      });
    }
    // Every person's message a Worker of the last run held went back with the rest: the parent holds it now.
    this.events.workersGone(parents ?? undefined);
    return this.handleLeftovers(leftoverDirs, ended, holdingless, sweep);
  }

  /**
   * A leftover delegation already handed back (a start that stopped before
   * removing its record): an item of its Worker's launch is there. A record
   * from before launch ids falls back to a `daemon restarted` row of its
   * `worker:<name>` (a name is never given twice).
   */
  private leftoverEnded(parentAgentId: string, delegation: Pick<Delegation, "worker" | "launchId">): boolean {
    if (delegation.launchId) return this.parentInbox.hasLaunchItem(parentAgentId, delegation.launchId);
    return this.parentInbox.hasItem(parentAgentId, `worker:${delegation.worker}`, workerEndItemSummary({ kind: "daemon_restarted" }));
  }

  /**
   * A daemon start, after the constructor: each Worker directory the last run
   * left is read for its repos, kept in `workers-ended/` when it held work and
   * removed otherwise; then each delegation it left gets its end item (with
   * what was read now, or what its shutdown read) and its hand-back goes.
   * Kept directories past their 7 days go. Never rejects.
   */
  readonly leftoversHandled: Promise<void>;

  private async handleLeftovers(dirs: ReadonlyArray<{ parentAgentId: string; name: WorkerName }>, ended: readonly LeftoverDelegation[], holdingless: readonly LeftoverWithoutConversation[] = [], sweep: (agentId: string) => boolean = () => true): Promise<void> {
    // The constructor returns first (its owner wires the callbacks the items call).
    await Promise.resolve();
    const read = new Map<string, WorkerWorkState | null>();
    await Promise.all(dirs.map(async ({ parentAgentId, name }) => {
      const delegation = ended.find((each) => each.parentAgentId === parentAgentId && each.delegation.worker === name)?.delegation;
      const record = holdingless.find((each) => each.parentAgentId === parentAgentId && each.record.worker === name)?.record;
      try {
        const cwd = workerWorkingDirectory(this.deps.dataDir, parentAgentId, name);
        const collected = await this.ending.collect(parentAgentId, cwd, delegation?.gitDirs ?? record?.gitDirs ?? []);
        const workState = this.ending.keepOrRemove(parentAgentId, name, collected);
        read.set(`${parentAgentId}\u0000${name}`, workState);
        this.deps.recordEvent?.(workState?.keptAt ? "daemon.worker.leftover_kept" : "daemon.worker.leftover_removed", { agentId: parentAgentId, worker: name, repos_count: collected.state.repos.length, ...(collected.state.incomplete ? { incomplete: collected.state.incomplete } : {}) });
      } catch (error) {
        logger.warn(`[Worker ${parentAgentId}#worker:${name}] leftover not read: ${error instanceof Error ? error.message : String(error)}`);
        this.ending.removeFiles(parentAgentId, name);
      }
    }));
    for (const each of ended) {
      const { parentAgentId, delegation } = each;
      const key = `${parentAgentId}\u0000${delegation.worker}`;
      const workState = read.has(key) ? read.get(key)! : delegation.endReport?.workState ?? null;
      try {
        // Its item, written at the start, gets what was read now (or what its shutdown read).
        this.parentInbox.amendItem(parentAgentId, each.itemId, { tail: withEndLines(formatWorkerEndReport({ object: objectName(delegation.object), workState, lastStep: each.lastStep }), delegation.worker, DelegationTable.followedItemsOf(delegation), delegation, each.others) });
      } catch (error) {
        logger.warn(`[Worker ${key.replace("\u0000", "#worker:")}] end item not completed: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.parentInbox.releaseItem(parentAgentId, each.itemId);
      this.deps.onParentItem?.(parentAgentId);
      // Its `ended` went before this item existed (a shutdown), or never (a crash): the report alone, so the
      // server holds it for the parent's next start on any Computer (a move right after this start).
      this.leftoverEndReport(parentAgentId, delegation, workState);
      this.ending.releaseHandBack(parentAgentId, delegation.worker, each.handedBack);
    }
    // A Worker without a conversation: its item (written at the start, saying none comes back) gets what was
    // read now (or what its shutdown read), as a delegation's does; a trace records it.
    for (const { parentAgentId, record, itemId, lastStep } of holdingless) {
      const key = `${parentAgentId}\u0000${record.worker}`;
      const workState = read.has(key) ? read.get(key)! : record.endReport?.workState ?? null;
      if (itemId) {
        try {
          this.parentInbox.amendItem(parentAgentId, itemId, { tail: withEndLines(formatWorkerEndReport({ object: null, workState, lastStep }), record.worker, DelegationTable.followedItemsOf(record), record) });
        } catch (error) {
          logger.warn(`[Worker ${key.replace("\u0000", "#worker:")}] end item not completed: ${error instanceof Error ? error.message : String(error)}`);
        }
        this.parentInbox.releaseItem(parentAgentId, itemId);
        this.deps.onParentItem?.(parentAgentId);
        this.leftoverEndReport(parentAgentId, record, workState);
      }
      this.deps.recordEvent?.("daemon.worker.leftover_without_conversation", {
        agentId: parentAgentId,
        worker: record.worker,
        item_written: itemId !== null,
        has_end_report: Boolean(record.endReport),
        ...(workState ? { repos_count: workState.repos.length, work_kept: workState.keptAt !== undefined } : {}),
      });
    }
    try {
      sweepEndedWorkerDirectories(this.deps.dataDir, this.now(), undefined, sweep);
    } catch {
      // Swept again at the next start.
    }
  }

  /** A parent's `worker:<name>` items, their rows, its hand-back queue and notes. */
  readonly parentInbox: WorkerParentInbox;

  /**
   * A daemon start's end item of a launch whose `ended` is already sent (or
   * was never): `end_report` with its report, numbered past what this daemon
   * may have numbered before the crash (its seq counter is on disk, written
   * shortly after each event: the gap covers ones lost with the crash; gaps
   * are allowed). Only for a record with its launch id.
   */
  private leftoverEndReport(parentAgentId: string, delegation: Pick<Delegation, "worker" | "launchId">, workState: WorkerWorkState | null): void {
    const launchId = delegation.launchId;
    if (!launchId) return;
    const report = this.ending.endReportOf(parentAgentId, launchId, workState);
    if (!report) return;
    const next = this.events.nextSeqOf(parentAgentId, launchId);
    if (next === null) return;
    this.events.seedSeq(parentAgentId, launchId, next + LEFTOVER_END_REPORT_SEQ_GAP);
    this.notify(() => this.events.append({ agentId: parentAgentId, launchId, worker: delegation.worker, kind: "end_report", data: report }));
  }

  /** Launches whose end item the parent took, told once each (end_report_taken). */
  private readonly takenLaunches = new Set<string>();

  private endItemTaken(parentAgentId: string, launchId: string, worker: string): void {
    const key = `${parentAgentId}\u0000${launchId}`;
    if (this.takenLaunches.has(key) || !isWorkerLaunchId(launchId) || !parseWorkerName(worker)) return;
    this.takenLaunches.add(key);
    this.notify(() => this.events.append({ agentId: parentAgentId, launchId, worker, kind: "end_report_taken", data: {} }));
  }

  /**
   * `agent:start` `workerEndReports`: Worker ends the server holds whose items
   * the parent has not taken, wherever they ran (a move took it to another
   * Computer). Each becomes the parent's `worker:<name>` item unless an item of
   * its launch is here already; taking it tells the server (end_report_taken,
   * at its own seq: WORKER_EVENT_END_REPORT_TAKEN_SEQ). Returns how many were added.
   */
  addServerEndReports(parentAgentId: string, reports: readonly unknown[]): number {
    let added = 0;
    for (const raw of reports.slice(0, WORKER_END_REPORTS_MAX_PER_START)) {
      const entry = raw as Partial<AgentStartWorkerEndReport> | null;
      if (!entry || typeof entry !== "object" || typeof entry.launchId !== "string" || !isWorkerLaunchId(entry.launchId)) continue;
      const worker = typeof entry.worker === "string" ? parseWorkerName(entry.worker) : null;
      // #22: a server fills `objects` for this daemon (it advertises agent:worker-holdings): every conversation the
      // Worker held at its end, `object` first, `object` absent when it held none (then only its own head says it).
      const valid = (value: unknown): value is string => typeof value === "string" && /^\S{1,200}$/u.test(value);
      const objects = Array.isArray(entry.objects) ? entry.objects.filter(valid) : null;
      const object = valid(entry.object) ? entry.object : objects?.[0] ?? null;
      const report = workerEndReportSchema.safeParse(entry.report);
      if (!worker || !report.success) continue;
      // `objects: []` (part 5b): it held none at its end; its item says so, from its counts too (privacy mode).
      if (!object && objects?.length !== 0) continue;
      if (this.parentInbox.hasLaunchItem(parentAgentId, entry.launchId)) continue;
      const reason = typeof entry.reason === "string" && (WORKER_EVENT_END_REASONS as readonly string[]).includes(entry.reason) ? entry.reason as WorkerEventEndReason : null;
      const text = report.data.head
        ? { head: report.data.head, quote: report.data.quote ?? null, tail: report.data.tail ?? null }
        : (() => {
          const counted = formatWorkerEndReportFromCounts({ worker, object, reason, counts: report.data.counts });
          // A counts-only report of a Worker that held several: the others came back too (an item the daemon wrote says so itself).
          const others = workerEndOtherHeldLine(worker, (objects ?? []).slice(1).map((other) => ({ object: other, handedBack: 0 })));
          return others ? { ...counted, tail: [counted.tail, others].filter(Boolean).join("\n") } : counted;
        })();
      this.parentInbox.addItem(parentAgentId, { target: `worker:${worker}`, worker, object: object ?? "", launchId: entry.launchId, ...text, summary: report.data.summary ?? workerEndItemSummaryFromReason(reason) });
      added += 1;
    }
    if (added > 0) {
      this.deps.recordEvent?.("daemon.worker.end_reports_received", { agentId: parentAgentId, added_count: added, received_count: reports.length });
      this.deps.onParentItem?.(parentAgentId);
    }
    return added;
  }

  /**
   * What a live Worker's repos hold now (`raft worker end --done` is refused
   * once for commits it did not push, #30). Null for a Worker not running here.
   */
  /**
   * #30: the unpushed-commits refusal of `raft worker end --done` is given once
   * per Worker: true the first time (and marks it), false after, so the same
   * command again ends as it is.
   */
  firstUnpushedRefusal(key: string): boolean {
    if (this.unpushedRefused.has(key)) return false;
    this.unpushedRefused.add(key);
    return true;
  }

  /** Workers (by key) already refused once for commits not pushed (#30); WorkerEnding forgets a key when its Worker ends. */
  private readonly unpushedRefused = new Set<string>();

  async workStateOfWorker(key: string): Promise<WorkerWorkState | null> {
    const worker = this.workers.get(key as WorkerKey);
    if (!worker) return null;
    return (await this.ending.collect(worker.info.parentAgentId, worker.info.workingDirectory, worker.gitDirs)).state;
  }

  /** What the Worker holds acked and unfinished now, on disk with its delegation (a daemon start hands it back). */
  private persistUnfinished(worker: HostedWorker): void {
    if (worker.ending) return;
    this.delegations.setUnfinished(worker.info.parentAgentId, worker.info.name, worker.deliveries.unfinished());
  }

  /** Phase 2c (`end --waiting-on`): the Worker's note goes with the next message of its object that reaches the parent. */
  leaveNoteForParent(parentAgentId: string, worker: WorkerName, object: DelegationObject, text: string): void {
    this.parentInbox.leaveNote(parentAgentId, { worker, targets: scopeOf(object), endedAt: new Date((this.deps.now ?? Date.now)()).toISOString(), text });
  }

  /**
   * A start's conversation, checked as it always was (its kind, another
   * Worker holding it or a part of it, another Worker's --also), or the
   * refusal thrown.
   */
  private startObjectOf(parentAgentId: string, request: WorkerStartRequest, given: DelegationRequest): DelegationObject {
    const parsed = parseDelegationObject(given);
    if (!parsed.ok) {
      const topLevel = parsed.reason === "top_level" ? topLevelOf(given.target) : null;
      throw new WorkerStartRefused("object_not_delegable", topLevel ? { topLevel } : { reason: parsed.reason });
    }
    const conflict = this.delegations.conflictWith(parentAgentId, parsed.object);
    if (conflict) {
      // One Worker per conversation, whatever model the new start asked for: the refusal says what the holder runs on.
      const holder = this.workersOf(parentAgentId).find((worker) => worker.info.name === conflict.holder);
      const choseModel = Boolean(workerModelOf(request.model) ?? request.reasoningEffort?.trim());
      throw new WorkerStartRefused("object_delegated", { conflict, text: delegationConflictText(conflict, holder ? this.runsOnText(holder.info) : undefined, choseModel) });
    }
    // The other way round: a running Worker may post in this conversation from its --also. Every Worker is read
    // (posterOf), one holding no full conversation too (Archer: `list()` skips those, and the table's own check
    // then threw after the name and the directories were made). The step is to undelegate that post-only holding.
    const granter = this.delegations.posterOf(parentAgentId, parsed.object.target);
    if (granter) throw new WorkerStartRefused("worker_also_refused", { text: workerAlsoGrantedText(parsed.object.target, granter) });
    return parsed.object;
  }

  /**
   * `--also`: each a conversation (a channel, a thread, a task, a DM), at
   * most WORKER_ALSO_MAX, none with another Worker; one inside the object
   * itself, or given twice, is left out.
   */
  private alsoOf(parentAgentId: string, object: DelegationObject | null, given: readonly string[]): string[] {
    const own = object ? scopeOf(object) : [];
    const held = this.delegations.list(parentAgentId).flatMap((delegation) => scopeOf(delegation.object).map((target) => ({ target, worker: delegation.worker })));
    const kept = new Map<string, string>();
    for (const raw of given) {
      const target = raw.trim();
      const kind = parseRaftRefTarget(target)?.kind;
      if (!target || !kind || !ALSO_KINDS.has(kind)) throw new WorkerStartRefused("worker_also_refused", { text: workerAlsoNotAConversationText(target) });
      const key = requestTargetKey(target);
      const holder = held.find((each) => each.target === key);
      if (holder) throw new WorkerStartRefused("worker_also_refused", { text: workerAlsoHeldText(target, holder.worker) });
      if (!own.includes(key) && !kept.has(key)) kept.set(key, target);
    }
    if (kept.size > WORKER_ALSO_MAX) throw new WorkerStartRefused("worker_also_refused", { text: workerAlsoTooManyText(kept.size) });
    return [...kept.values()];
  }

  /** What a Worker runs on, as a refusal names its holder in parentheses (`claude / claude-opus-5-5`, without "same as yours"). */
  runsOnText(info: WorkerInfo): string {
    return formatWorkerRunsOn({ ...workerRunsOn(info), sameAsYours: false });
  }

  /**
   * `raft worker runtimes` (and the CLI's probe that this daemon can choose a
   * Worker's model): the parent's own runtime, its model and effort, the
   * list's default model, and the models, their levels and default level its list has (null: none read, or
   * a provider of its own). Refused as a start would be when the parent
   * cannot have Workers here.
   */
  async workerRuntimes(parentAgentId: string): Promise<DaemonApiResponseByRoute["workerRuntimes"]> {
    if (this.shuttingDown) throw new WorkerStartRefused("daemon_shutting_down");
    const parent = this.deps.parent(parentAgentId);
    if (!parent) throw new WorkerStartRefused(this.deps.parentOnLegacyHost?.(parentAgentId) ? "parent_on_legacy_host" : "parent_not_running", { object: "the conversation" });
    if (parent.serverFeatures.workerV1 !== true) throw new WorkerStartRefused("worker_v1_off");
    const rows = await this.startChecks.runtimeRows(parent);
    const owner = parent.serverFeatures.workerRuntimes?.owner;
    return {
      runtimes: await Promise.all(rows.map(async (row) => {
        const usable = row.state === "yours" || row.state === "ready";
        const listed = usable && row.base ? await this.liveModelsOf(row.base) : null;
        // Still none live: Raft's own names for it, marked as suggested (never used to refuse --model).
        const suggested = usable && row.base && !listed ? this.startChecks.suggestedModelsFor(row.base) : null;
        const catalog = listed ?? suggested;
        return {
          id: row.id,
          yours: row.state === "yours",
          state: row.state,
          ...(row.signIn ? { signIn: row.signIn } : {}),
          ...(row.state === "not_installed" ? {} : { quota: row.quota ? { kind: "used_up" as const, resetsAt: row.quota.resetsAt } : { kind: "not_checked" as const } }),
          // Another runtime's Worker starts on its own default model and effort: none of the parent's.
          model: row.state === "yours" ? workerModelOf(parent.launchConfig.model) : null,
          effort: row.state === "yours" ? launchEffortOf(parent.launchConfig) : null,
          ...(catalog?.default ? { defaultModel: catalog.default } : {}),
          models: catalog
            ? catalog.models.map((entry) => ({
              id: entry.id,
              ...(entry.supportedReasoningEfforts ? { efforts: [...entry.supportedReasoningEfforts] } : {}),
              ...(entry.defaultReasoningEffort ? { defaultEffort: entry.defaultReasoningEffort } : {}),
            }))
            : null,
          ...(suggested ? { modelsSuggested: true as const } : {}),
        };
      })),
      ...(owner !== undefined ? { turnOnBy: { owner: owner?.name ?? null } } : {}),
    };
  }

  /**
   * A usable runtime's live model list for `raft worker runtimes`: the one
   * this Computer last read, else (none, and the parent's own runtime has
   * Environment Variables) one read with them, as its launch would run.
   */
  private async liveModelsOf(base: WorkerBase): Promise<RuntimeModelSet | null> {
    const catalog = this.startChecks.catalogFor(base);
    if (catalog) return catalog;
    const list = this.deps.listRuntimeModelsWithEnv;
    const env = list ? this.startChecks.launchEnvOf(base) : null;
    if (!list || !env) return null;
    return this.envModels.read(base.runtimeId, env, list);
  }

  /**
   * The live Worker an earlier start with this `workerId` made, when it is
   * the one holding the object asked for (the id names the target, so it is);
   * null otherwise, and the start goes on (a different id is refused as
   * delegated).
   */
  private retriedStart(request: WorkerStartRequest): WorkerName | null {
    if (request.workerId === undefined) return null;
    // Never across entries: a CLI start cannot come back as a voice Worker, nor a voice start as the agent's own.
    const live = this.workersOf(request.parentAgentId).find((worker) => !worker.ending && worker.info.workerId === request.workerId && worker.info.entry === (request.entry ?? null));
    if (!live) return null;
    // A start without a conversation: the id alone names it (the CLI hashes the brief and the choices).
    if (!request.object) return live.info.name;
    const parsed = parseDelegationObject(request.object);
    if (!parsed.ok) return null;
    return this.delegations.conflictWith(request.parentAgentId, parsed.object)?.holder === live.info.name ? live.info.name : null;
  }

  /**
   * Starts a Worker of `parentAgentId` with its delegated object, and resolves
   * with its name once the runtime took the brief. The delegation is made
   * before anything starts (a refusal starts nothing and spends no name), and
   * routes the object's deliveries to the Worker from then on.
   */
  /** #40 `--name`: the name as kept (folded to lower case), or refused with Sage's text. Null without one. */
  private checkedLabel(parentAgentId: string, request: WorkerStartRequest): string | null {
    if (request.label === undefined) return null;
    const parsed = parseWorkerLabel(request.label);
    if (!parsed.ok) throw new WorkerStartRefused("worker_label_refused", { text: workerLabelRefusal(parsed.reason) });
    const holder = this.workersOf(parentAgentId).find((worker) => !worker.ending && worker.info.label === parsed.label);
    if (holder) throw new WorkerStartRefused("worker_label_refused", { text: workerLabelTakenRefusal(holder.info.name) });
    return parsed.label;
  }

  /** #40: a Worker's name of its parent's (a live Worker's, else its record's), for an item's head; null: none. */
  labelOf(parentAgentId: string, worker: string): string | null {
    const name = parseWorkerName(worker);
    if (!name) return null;
    const live = this.workers.get(workerKey(parentAgentId, name));
    return live ? live.info.label : workerLabelOrNull(this.delegations.workerOf(parentAgentId, name)?.label);
  }

  /**
   * #45: the parent's workspace when its own writes are limited to it, null when it runs with full access. Limited: a
   * Codex access choice it runs with or has taken (Auto, or this Computer's Codex config, whose roots Raft cannot
   * know), or a runtime, running or taken, not known to run with full access (RUNTIME_FULL_ACCESS: fail closed).
   * Whatever runtime the Worker runs on: the limit is the parent's.
   */
  private parentLimitedTo(parent: WorkerParentLaunch): string | null {
    const takenRuntime = parent.taken.runtime;
    const limited = this.startChecks.startCodexAccess(parent) !== null
      || !runtimeRunsWithFullAccess(parent.runtimeId)
      || (typeof takenRuntime === "string" && !runtimeRunsWithFullAccess(takenRuntime));
    // The workspace every launch gives the agent (oarAgentHost `agentWorkingDirectory`).
    return limited ? path.join(this.deps.dataDir, parent.agentId) : null;
  }

  /** #40 `--cwd`: the real path the Worker starts in (null without one), or refused with Sage's text (workerCwd.ts). Synchronous. */
  private checkedCwd(parent: WorkerParentLaunch, request: WorkerStartRequest, runtimeId: string): string | null {
    if (request.cwd === undefined) return null;
    const checked = checkWorkerCwd(request.cwd, { agentsDir: this.deps.dataDir, raftHome: this.deps.slockHome ?? null, parentAgentId: parent.agentId, parentLimitedTo: this.parentLimitedTo(parent), runtimeId });
    if (!checked.ok) throw new WorkerStartRefused("worker_cwd_refused", { text: checked.text });
    return checked.cwd;
  }

  async startWorker(request: WorkerStartRequest, listReadAgain = false): Promise<WorkerName> {
    if (this.shuttingDown) throw new WorkerStartRefused("daemon_shutting_down");
    let parent = this.deps.parent(request.parentAgentId);
    if (!parent) throw new WorkerStartRefused(this.deps.parentOnLegacyHost?.(request.parentAgentId) ? "parent_on_legacy_host" : "parent_not_running", { object: request.object?.target ?? "the work of its brief" });
    const workerV1Off = (launch: WorkerParentLaunch) => launch.serverFeatures.workerV1 !== true && request.entry !== "voice_call";
    if (workerV1Off(parent)) throw new WorkerStartRefused("worker_v1_off");
    // A retry of this start (the same workerId) that went through: its Worker, not a delegation conflict.
    const retried = this.retriedStart(request);
    if (retried) return retried;
    // Worker v1 step 2: --runtime another than the parent's: its checks first (they await its sign-in and defaults).
    const requestedRuntime = request.runtime?.trim() || null;
    // S-8: the parent's Codex access, running or taken but not restarted into, before anything else.
    this.startChecks.codexAccessRefusal(parent, request, requestedRuntime ?? parent.runtimeId);
    let base: WorkerBase = this.startChecks.ownRuntimeBase(parent);
    if (requestedRuntime !== null && requestedRuntime !== parent.runtimeId) {
      await this.startChecks.checkedCrossRuntime(parent, request, requestedRuntime);
      // Read again after the awaits (its sign-in, the Computer's defaults): the parent may have stopped, its
      // features may have changed (worker_v1, the runtime turned off), and its config (its credential) may have moved on.
      if (this.shuttingDown) throw new WorkerStartRefused("daemon_shutting_down");
      parent = this.deps.parent(request.parentAgentId);
      if (!parent) throw new WorkerStartRefused("parent_not_running", { object: request.object?.target ?? "the work of its brief" });
      if (workerV1Off(parent)) throw new WorkerStartRefused("worker_v1_off");
      // A retry of this start that went through meanwhile (the same workerId): its Worker, not a delegation conflict.
      // From this check to the delegation below nothing awaits (a refusal may: it starts nothing).
      const retriedMeanwhile = this.retriedStart(request);
      if (retriedMeanwhile) return retriedMeanwhile;
      if (parent.runtimeId === requestedRuntime) {
        // The parent restarted onto that runtime meanwhile: a Worker on its own runtime, keyed as the parent's (never as another runtime's).
        this.startChecks.codexAccessRefusal(parent, request, requestedRuntime);
        base = this.startChecks.ownRuntimeBase(parent);
      } else {
        // S-8: the parent's Codex access as it is now (it may have restarted with one meanwhile).
        this.startChecks.codexAccessRefusal(parent, request, requestedRuntime);
        const refusal = this.startChecks.crossRuntimeStateRefusal(parent, requestedRuntime);
        if (refusal) await this.startChecks.refuseCrossRuntime(parent, request, requestedRuntime, refusal.code, refusal.reason);
        base = this.startChecks.crossRuntimeBase(parent, requestedRuntime);
      }
    }
    // A --model the last list lacks: the list is read once more, then every check runs again (the read awaits).
    if (!listReadAgain && this.deps.refreshRuntimeModels && this.startChecks.modelUnlisted(base, request)) {
      await this.deps.refreshRuntimeModels(base.runtimeId).catch(() => undefined);
      return this.startWorker(request, true);
    }
    // #22: a start without a conversation holds none until `raft worker delegate`: only when both sides read holdings.
    const startObject = request.object ? this.startObjectOf(parent.agentId, request, request.object) : null;
    if (!request.object) {
      const gate = workerHoldingsGate({ kind: "start_empty" }, { daemon: [DAEMON_CAPABILITY_WORKER_HOLDINGS], server: this.deps.serverCapabilities?.() ?? [] });
      if (!gate.ok) throw new WorkerStartRefused("holdings_upgrade_required", { text: workerHoldingsUpgradeRefusal({ upgrade: gate.upgrade, action: "start_empty" }) });
    }
    const also = this.alsoOf(parent.agentId, startObject, request.also ?? []);
    const choice = this.startChecks.workerChoice(base, request, startObject?.target ?? "<conversation>");
    const launchConfig = workerLaunchConfig(base.launchConfig, choice);
    // #40 --cwd: checked on its real path, then the runtime's (synchronous: nothing awaits before the delegation below).
    const cwd = this.checkedCwd(parent, request, base.runtimeId);
    // #45: the limit it was checked against, for the checks again before its launch and each turn.
    const cwdLimitedTo = cwd !== null ? this.parentLimitedTo(parent) : null;
    // #40 --name: the pattern, not reserved, and free among its live Workers (the CLI checked the first two).
    const label = this.checkedLabel(parent.agentId, request);
    if (base.cross) {
      // On the config built after the await (synchronous, so nothing changes before the delegation below): a
      // rejection recorded meanwhile, then its quota last, on the sign-in and pool the chosen model draws on.
      if (this.deps.credentialInvalid?.(parent.agentId, launchConfig) === true) {
        await this.startChecks.refuseCrossRuntime(parent, request, base.runtimeId, "worker_runtime_credential_invalid", { kind: "credential_invalid" });
      }
      const quota = this.deps.quotaUsedUp?.(parent.agentId, launchConfig) ?? null;
      if (quota) await this.startChecks.refuseCrossRuntime(parent, request, base.runtimeId, "worker_runtime_quota_used_up", { kind: "quota_used_up", resetsAt: quota.resetsAt });
    }

    // From here to the launch nothing awaits: the check above and the delegation below are one step.
    const name = this.names.take(parent.agentId);
    const key = workerKey(parent.agentId, name);
    // The state directory first: it records that the working directory is this Worker's (workerIdentity.ts).
    const cliStateDir = path.join(workerStateDir(this.deps.dataDir, parent.agentId, name), "cli-state");
    mkdirSync(cliStateDir, { recursive: true, mode: 0o700 });
    let workingDirectory: string;
    try {
      workingDirectory = ensureWorkerWorkingDirectory(this.deps.dataDir, parent.agentId, name);
    } catch (error) {
      // Not made (or not the Worker's): only the record goes.
      rmSync(workerStateDir(this.deps.dataDir, parent.agentId, name), { recursive: true, force: true });
      throw error;
    }
    const worker: HostedWorker = {
      info: {
        parentAgentId: parent.agentId,
        parentHandle: parent.launchConfig.name,
        name,
        key,
        workerId: request.workerId ?? null,
        entry: request.entry ?? null,
        object: startObject ?? NO_OBJECT,
        runtimeId: base.runtimeId,
        // Raft's "default" names no model (the runtime picks one); the launch carries no resolved id, so none is shown.
        model: workerModelOf(launchConfig.model),
        reasoningEffort: launchEffortOf(launchConfig),
        chosen: { model: choice.model !== null, effort: Boolean(request.reasoningEffort?.trim()) },
        sameAsParent: !base.cross && workerModelOf(launchConfig.model) === workerModelOf(parent.launchConfig.model) && launchEffortOf(launchConfig) === launchEffortOf(parent.launchConfig),
        taskTitle: request.taskTitle?.trim() || null,
        workingDirectory,
        cwd,
        label,
        cwdNoCommit: cwd !== null && base.runtimeId === "codex" && runtimeConfigCodexAccess(hydrateRuntimeConfig(launchConfig)) === "auto",
        state: "starting",
        rule: request.rule?.trim() || null,
        also,
        since: this.now(),
        holdings: [],
        doing: "starting",
        waitingFor: null,
        routed: 0,
      },
      launchConfig,
      crossRuntime: base.cross,
      // Its own launch id (never one the Server issued): per-launch registries
      // (the managed MCP proxy, the CLI transport dir) keep it apart from the parent's.
      // The Server reads its prefix to tell a Worker's send from the parent's own (workerLaunchId.ts).
      launchId: workerLaunchId(name, randomUUID()),
      abort: new AbortController(),
      launch: null,
      session: null,
      unsubscribe: null,
      restand: null,
      restandPending: null,
      deliveries: new WorkerDeliveryQueue(name, (context) => {
        context.onMentionTransition?.("daemon_drained", "accepted");
        context.onMentionAck?.();
      }),
      answerWatch: new Map(),
      exitSignal: null,
      cwdLimitedTo,
      cwdMovedTo: null,
      lastStatusLineClosed: new Map(),
      waitingFor: new Map(),
      longTurnSince: null,
      retry: null,
      ending: null,
      ended: null,
      expiry: null,
      expiresInMs: request.expiresInMs ?? WORKER_DEFAULT_EXPIRES_MS,
      cutTurnWait: null,
      activity: new WorkerActivity({
        emit: (kind, data) => this.emit(worker, kind, data),
        trace: (name, attrs) => this.trace(name, worker, attrs),
        changed: () => this.changed(),
        now: () => this.now(),
        ending: () => Boolean(worker.ending),
        info: () => worker.info,
        deliveries: () => worker.deliveries,
      }),
      observed: this.observedHub.open(key, { cwd: workingDirectory, workspace: path.join(this.deps.dataDir, parent.agentId), gitDirs: () => worker.gitDirs }),
      // Set right below (it reads `observed`).
      noOutput: null as unknown as WorkerNoOutputWatch,
      endFacts: null,
      objectAliases: new Map(),
      shown: { artifacts: new Set(), attachments: new Set() },
      cards: new Set(),
      appEvents: new Set(),
      endWorkState: null,
      stopAnswerWaits: false,
      endItemWritten: false,
      // #40: with --cwd its shell starts there, and that repo is the first its end report reads (persisted below).
      gitDirs: cwd ? [cwd] : [],
      shellDir: cwd ?? workingDirectory,
      moveDeadline: null,
      everHeld: new Set(startObject ? [startObject.target] : []),
    };
    collectShown(request.brief, worker.shown);
    worker.activity.watchQuiet(this.deps.quietAfterMs);
    worker.observed.onScanned = (scan) => this.trace("daemon.worker.observed_scan", worker, { duration_ms: scan.durationMs, repo_count: scan.repos, unread_count: scan.unread, output: scan.output ?? "none", interval_ms: scan.intervalMs });
    // Its no-output notice (design §2): `--no-output-after`, kept on its record below; its clock starts no earlier than now.
    worker.noOutput = new WorkerNoOutputWatch(worker.observed, {
      now: () => this.now(),
      timer: (fn, ms) => this.observedHub.timer(fn, ms),
      ending: () => Boolean(worker.ending),
      hasUnreadItem: () => this.parentInbox.hasUnread(worker.info.parentAgentId, `worker:${worker.info.name}`),
      fire: (fire) => this.noOutputNotice(worker, fire),
      held: (reason, attrs) => this.trace("daemon.worker.no_output_held", worker, { reason, ...attrs }),
    }, request.noOutputAfterMs ?? WORKER_NO_OUTPUT_AFTER_DEFAULT_MS);
    worker.observed.onOutput = () => worker.noOutput.changed();
    const noOutputAfter = request.noOutputAfterMs !== undefined ? { noOutputAfterMs: request.noOutputAfterMs } : {};
    // The Worker and what this start hands it, in one step (one check, one write): its full holding (none for a start
    // without one, #22), and a post holding for each --also.
    const since = new Date(worker.info.since).toISOString();
    if (startObject) this.delegations.add(parent.agentId, { worker: name, object: startObject, since, launchId: worker.launchId, ...(also.length > 0 ? { also } : {}), ...noOutputAfter });
    else this.delegations.addWorker(parent.agentId, { worker: name, since, launchId: worker.launchId, ...noOutputAfter }, also.map((target): Holding => ({ worker: name, mode: "post", object: { kind: "post", target }, since })));
    this.syncHoldings(worker);
    if (cwd) this.delegations.setGitDirs(parent.agentId, name, worker.gitDirs);
    if (label) this.delegations.setLabel(parent.agentId, name, label);
    // Before its launch, whose environment names the file.
    this.writeConversationFile(worker);
    this.workers.set(key, worker);
    // Two tasks from one message: the Workers already on one of them hear that the thread it was asked in is shared now.
    const startSource = startObject ? sourceThreadName(startObject) : null;
    if (startObject && startSource) {
      for (const sharer of this.delegations.sharingSourceWith(parent.agentId, name)) {
        const other = this.workers.get(workerKey(parent.agentId, sharer.worker));
        if (other && !other.ending) this.queueFromDaemon(other, workerSourceSharedText({ sourceThread: startSource, worker: name, object: objectName(startObject) }));
      }
    }
    this.emit(worker, "handed_out", {
      // A start without a conversation (only to a server that reads holdings: the gate above) says what it holds: its post-only ones.
      ...(startObject ? { object: startObject.target, objectKind: startObject.kind } : { conversations: also.map((target) => ({ mode: "post" as const, object: target })) }),
      ...(/^[a-z0-9][a-z0-9_-]{0,31}$/.test(worker.info.runtimeId) ? { runtime: worker.info.runtimeId } : {}),
      ...(worker.info.model && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(worker.info.model) ? { model: worker.info.model } : {}),
      ...(workersSnapshotText(worker.info.rule) ? { rule: workersSnapshotText(worker.info.rule)! } : {}),
      // #40: sent only to a server that reads it, and never in privacy mode (workerEventLog.ts, workerEventForPrivacy).
      ...(worker.info.label ? { label: worker.info.label } : {}),
    });
    this.changed();
    // #40: the frame names where it starts (it stays) and its own directory (deleted when it ends).
    const frameCwd = cwd ? { cwd: { start: cwd, own: workingDirectory, noCommit: worker.info.cwdNoCommit } } : {};
    try {
      const firstInput = request.framed === false
        ? request.brief
        : startObject
          ? formatWorkerFrame({
            parentHandle: parent.launchConfig.name,
            object: objectName(startObject),
            kind: startObject.kind,
            taskTitle: request.taskTitle ?? null,
            brief: request.brief,
            // #22 part 7: what the standing prompt said about the start's own conversation.
            sourceThread: sourceThreadName(startObject),
            sharedWith: this.delegations.sharingSourceWith(parent.agentId, worker.info.name),
            also,
            ...frameCwd,
          })
          : formatWorkerFrameWithoutConversation({ parentHandle: parent.launchConfig.name, brief: request.brief, also, ...frameCwd });
      await this.launch(worker, parent, firstInput);
    } catch (error) {
      const reason = worker.ending ? `it ended while starting: ${worker.ending}` : oneLineReason(error);
      if (!worker.ending) {
        this.trace("daemon.worker.start_failed", worker, { error: error instanceof Error ? error.name : "unknown" }, "error");
        void this.ending.end(worker, { kind: "other", reason: "start_failed" });
      }
      // Its end (whatever ended it) is reported; the caller hears it did not start.
      await worker.ended;
      throw new WorkerStartFailed(startObject ? objectName(startObject) : null, reason, { cause: error });
    }
    // Running, and its lifetime armed, only for one that did not end while starting (a stop then must not flip it back).
    if (!worker.ending) {
      worker.info.state = "running";
      this.changed();
      this.notify(() => this.deps.onParentWorkersChanged?.(parent.agentId));
      worker.expiry = setTimeout(() => void this.ending.end(worker, { kind: "other", reason: "expired" }), worker.expiresInMs);
      worker.expiry.unref?.();
    }
    this.trace("daemon.worker.started", worker, {
      runtime: worker.info.runtimeId,
      ...(worker.info.model ? { model: worker.info.model } : {}),
      runtime_chosen: base.cross,
      model_chosen: worker.info.chosen.model,
      effort_chosen: worker.info.chosen.effort,
      object_kind: startObject?.kind ?? "none",
      expires_ms: worker.expiresInMs,
      has_rule: worker.info.rule !== null,
    });
    if (!worker.ending && startObject) this.notify(() => this.deps.onDelegated?.(parent.agentId, name, startObject.target));
    void this.drain(worker);
    return name;
  }

  /**
   * A person's Stop from the agent page's Workers panel (`agent:worker:stop`):
   * as `raft worker stop` (its unfinished deliveries go back, routing ends),
   * and the parent, which did nothing itself, gets an end item saying who
   * stopped it. `not_found` for a Worker that is not running (already ended:
   * a Stop is idempotent).
   */
  async stopByPerson(parentAgentId: string, name: string, stoppedBy: string | null): Promise<"stopped" | "not_found"> {
    const parsed = parseWorkerName(name.trim().toLowerCase());
    const worker = parsed ? this.workers.get(workerKey(parentAgentId, parsed)) : undefined;
    if (!worker || worker.ending) return "not_found";
    const who = stoppedBy?.trim() || null;
    const { name: workerName } = worker.info;
    const held = this.fullHeld(worker);
    const object = objectName(held[0] ?? worker.info.object);
    const none = held.length === 0 && this.delegations.workerOf(parentAgentId, workerName) !== null;
    worker.endFacts = { stoppedBy: who };
    const { ended: ending } = this.ending.stop(worker, {
      kind: "self",
      reason: "stopped_by_person",
      self: {
        item: (handedBack) => ({
          text: none ? workerSelfEndWithoutConversationItem({ worker: workerName, how: "stopped_by_person", who }) : formatWorkerStoppedInRaftItem({ worker: workerName, object, who, handedBack }),
          summary: workerStoppedInRaftSummary(who),
        }),
        afterTurn: false,
        turnHandled: false,
      },
    });
    this.trace("daemon.worker.person_stop", worker, { has_handle: who !== null });
    // The Stop is answered once it began; how the end went is the end's own telemetry, and a failure is logged.
    void ending.catch((error: unknown) => {
      logger.warn(`[Worker ${worker.info.key}] A person's Stop failed to end it: ${error instanceof Error ? error.message : String(error)}`);
    });
    return "stopped";
  }

  /** #22: the capabilities the holdings gate reads: this daemon's own (it reads holdings) and its server's. */
  private holdingsGate(held: number): ReturnType<typeof workerHoldingsGate> {
    return workerHoldingsGate({ kind: "delegate", held }, { daemon: [DAEMON_CAPABILITY_WORKER_HOLDINGS], server: this.deps.serverCapabilities?.() ?? [] });
  }

  /**
   * `raft worker delegate` (#22): hands a running Worker of the parent more
   * conversations, one result per target in the request's order. Each target
   * is checked (its kind, a retry, the limit, the gate, another Worker's
   * holding) and recorded (`addHolding`) in one synchronous step; then its
   * Focus, the source-sharing Workers, its `delegated` event and the
   * Worker's notice (`queueFromDaemon`). Deliveries of it route to the Worker
   * from the record on (held back while it starts, as at a start). Null: no
   * such Worker runs.
   */
  delegate(request: WorkerDelegateRequest): DaemonApiResponseByRoute["workerDelegate"] | null {
    const { parentAgentId, worker: name } = request;
    const worker = this.workers.get(workerKey(parentAgentId, name));
    if (!worker || worker.ending) return null;
    const results = request.targets.map((target) => (request.postOnly ? this.delegatePost(worker, target, request.note ?? null) : this.delegateFull(worker, target, request)));
    this.syncHoldings(worker);
    if (results.some((result) => result.outcome === "delegated")) {
      this.changed();
      this.notify(() => this.deps.onParentWorkersChanged?.(parentAgentId));
    }
    return { worker: name, results, ...this.heldAnswer(worker) };
  }

  /** What an answer says the Worker holds now: its full holdings (`objects`) and its post-only ones. */
  private heldAnswer(worker: HostedWorker): { objects: string[]; postOnly?: string[] } {
    const held = this.delegations.holdingsOf(worker.info.parentAgentId, worker.info.name);
    const postOnly = held.flatMap((holding) => (holding.mode === "post" ? [holding.object.target] : []));
    return { objects: held.flatMap((holding) => (holding.mode === "full" ? [objectName(holding.object)] : [])), ...(postOnly.length > 0 ? { postOnly } : {}) };
  }

  private delegateFull(worker: HostedWorker, target: string, request: WorkerDelegateRequest): WorkerDelegateResult {
    const { parentAgentId, name } = worker.info;
    const refused = (code: string, error: string, holder?: string): WorkerDelegateResult => ({ target, outcome: "refused", code, error, ...(holder ? { holder } : {}) });
    const ref = parseRaftRefTarget(target.trim());
    const record = request.tasks?.find((task) => requestTargetKey(task.target) === requestTargetKey(target));
    if (ref?.kind === "task" && !record) return refused("task_record_needed", "The task's record is needed: give its source message.");
    const parsed = parseDelegationObject({ target, ...(record ? { taskSourceMessageId: record.sourceMessageId } : {}) });
    if (!parsed.ok) {
      const topLevel = parsed.reason === "top_level" ? topLevelOf(target) : null;
      return refused("not_a_conversation", new WorkerStartRefused("object_not_delegable", topLevel ? { topLevel } : { reason: parsed.reason }).message);
    }
    const object = parsed.object;
    const held = this.delegations.holdingsOf(parentAgentId, name);
    // A retry: it holds it already.
    if (held.some((holding) => holding.mode === "full" && holding.object.target === object.target)) return { target, outcome: "already", object: objectName(held.find((holding) => holding.mode === "full" && holding.object.target === object.target)!.object), mode: "full", ...this.linkedOf(parentAgentId, object) };
    if (held.some((holding) => holding.mode === "post" && requestTargetKey(holding.object.target) === object.target)) return refused("held", workerDelegateOwnPostText(object.target, name), name);
    if (held.filter((holding) => holding.mode === "full").length >= WORKER_HOLDINGS_FULL_MAX) return refused("limit", workerDelegateLimitText(name, "full", WORKER_HOLDINGS_FULL_MAX));
    const gate = this.holdingsGate(held.length);
    if (!gate.ok) return refused("upgrade_required", workerHoldingsUpgradeRefusal({ upgrade: gate.upgrade, action: "delegate", target: one(object.target) }));
    // Another Worker's holding: a full one (or a part of one), or one it may post in. Its own scope may overlap (design Q10).
    const conflict = this.delegations.conflictWith(parentAgentId, object, name);
    if (conflict) return refused("held", workerDelegateHeldText(conflict), conflict.holder);
    const poster = this.delegations.posterOf(parentAgentId, object.target, name);
    if (poster) return refused("held", workerDelegatePostedByText(object.target, poster), poster);
    try {
      this.delegations.addHolding(parentAgentId, name, { worker: name, mode: "full", object, since: new Date(this.now()).toISOString() });
    } catch (error) {
      return refused("held", one(error instanceof Error ? error.message : String(error)));
    }
    // From here on its deliveries are the Worker's.
    this.writeConversationFile(worker);
    this.notify(() => this.deps.onDelegated?.(parentAgentId, name, object.target));
    const sourceThread = sourceThreadName(object);
    const sharedWith = this.delegations.sharingSourceWith(parentAgentId, name, object);
    if (sourceThread) {
      for (const sharer of sharedWith) {
        const other = this.workers.get(workerKey(parentAgentId, sharer.worker));
        if (other && !other.ending) this.queueFromDaemon(other, workerSourceSharedText({ sourceThread, worker: name, object: objectName(object) }));
      }
    }
    this.emitHolding(worker, "delegated", { mode: "full", object: object.target, objectKind: object.kind });
    // Its second conversation ever: from now on the server posts its ending note in none of them (#22 part 5), so it is told now.
    const wasOne = worker.everHeld.size === 1;
    worker.everHeld.add(object.target);
    const heldSeveralLine = wasOne && worker.everHeld.size === 2 ? workerEndingNoteHeldSeveralLine(worker.info.parentHandle) : null;
    // Its second full one now (its conversation file goes empty): a PR it opens must name its conversation.
    const holdsSeveral = held.filter((holding) => holding.mode === "full").length === 1;
    this.queueFromDaemon(worker, workerDelegatedText({ parentHandle: worker.info.parentHandle, object: objectName(object), kind: object.kind, taskTitle: record?.title?.trim() || null, sourceThread, sharedWith, note: request.note ?? null, heldSeveralLine, holdsSeveral }));
    this.trace("daemon.worker.delegated", worker, { mode: "full", object_kind: object.kind, held_count: held.length + 1, has_note: Boolean(request.note?.trim()) });
    return { target, outcome: "delegated", object: objectName(object), mode: "full", ...this.linkedOf(parentAgentId, object) };
  }

  /**
   * What the parent is told links to a conversation it handed over (design
   * §2: say it, link nothing): a thread's tasks held by its Workers, a task's
   * source thread and who holds it (null: the parent). Tasks of a thread no
   * Worker holds are not known here (the server has them; the CLI reads them).
   */
  private linkedOf(parentAgentId: string, object: DelegationObject): { linked?: Array<{ target: string; relation: "task_of_thread" | "source_thread"; holder: string | null }> } {
    const linked = object.kind === "task"
      ? (object.sourceThread ? [{ target: sourceThreadName(object)!, relation: "source_thread" as const, holder: this.delegations.holderOf(parentAgentId, object.sourceThread) }] : [])
      : this.delegations.tasksFromThread(parentAgentId, object.target).map((task) => ({ target: task.object, relation: "task_of_thread" as const, holder: task.worker as string }));
    return linked.length > 0 ? { linked } : {};
  }

  private delegatePost(worker: HostedWorker, given: string, note: string | null): WorkerDelegateResult {
    const { parentAgentId, name } = worker.info;
    const target = given.trim();
    const refused = (code: string, error: string, holder?: string): WorkerDelegateResult => ({ target: given, outcome: "refused", code, error, ...(holder ? { holder } : {}) });
    const kind = parseRaftRefTarget(target)?.kind;
    if (!target || !kind || !ALSO_KINDS.has(kind)) return refused("not_a_conversation", workerDelegatePostNotAConversationText(given));
    const key = requestTargetKey(target);
    const held = this.delegations.holdingsOf(parentAgentId, name);
    // A retry, or inside what it holds in full (it may post there already).
    if (held.some((holding) => holding.mode === "post" && requestTargetKey(holding.object.target) === key)) return { target: given, outcome: "already", object: target, mode: "post" };
    if (this.delegations.scopeOfWorker(parentAgentId, name).includes(key)) return { target: given, outcome: "already", object: key, mode: "full" };
    if (held.filter((holding) => holding.mode === "post").length >= WORKER_HOLDINGS_POST_MAX) return refused("limit", workerDelegateLimitText(name, "post", WORKER_HOLDINGS_POST_MAX));
    const gate = this.holdingsGate(held.length);
    if (!gate.ok) return refused("upgrade_required", workerHoldingsUpgradeRefusal({ upgrade: gate.upgrade, action: "delegate", target: one(target) }));
    const holder = this.delegations.list(parentAgentId).find((delegation) => delegation.worker !== name && this.delegations.scopeOfWorker(parentAgentId, delegation.worker).includes(key))?.worker;
    if (holder) return refused("held", workerDelegatePostHeldText(target, holder), holder);
    try {
      this.delegations.addHolding(parentAgentId, name, { worker: name, mode: "post", object: { kind: "post", target }, since: new Date(this.now()).toISOString() });
    } catch (error) {
      return refused("held", one(error instanceof Error ? error.message : String(error)));
    }
    this.emitHolding(worker, "delegated", { mode: "post", object: target });
    this.queueFromDaemon(worker, workerDelegatedPostText({ parentHandle: worker.info.parentHandle, object: target, note }));
    this.trace("daemon.worker.delegated", worker, { mode: "post", held_count: held.length + 1, has_note: Boolean(note?.trim()) });
    return { target: given, outcome: "delegated", object: target, mode: "post" };
  }

  /**
   * `raft worker undelegate` (#22): takes conversations back from a running
   * Worker, which keeps the rest (and runs on with none). Each is
   * `releaseHolding`'s: as `stop` for that one conversation. Null: no such
   * Worker runs.
   */
  undelegate(parentAgentId: string, name: WorkerName, targets: readonly string[]): DaemonApiResponseByRoute["workerUndelegate"] | null {
    const worker = this.workers.get(workerKey(parentAgentId, name));
    if (!worker || worker.ending) return null;
    const results = targets.map((target): WorkerUndelegateResult => {
      const holding = this.heldHolding(worker, target);
      if (!holding) return { target, outcome: "not_held" };
      // Tenny: its last full conversation only where the server can show a Worker holding none; else nothing changes.
      const gate = this.lastHoldingGate(worker, holding);
      if (!gate.ok) {
        this.trace("daemon.worker.undelegate_refused", worker, { code: "upgrade_required", upgrade: gate.upgrade });
        const shown = holding.mode === "full" ? objectName(holding.object) : holding.object.target;
        return { target, outcome: "refused", object: shown, mode: "full", code: "upgrade_required", error: workerLastHoldingRefusal({ upgrade: gate.upgrade, worker: name, object: shown, to: "parent" }) };
      }
      const released = this.releaseHolding(worker, holding, { kind: "undelegated" });
      return holding.mode === "full"
        ? { target, outcome: "undelegated", object: objectName(holding.object), mode: "full", handedBack: released.unfinished.length, reads: released.handBackReads.map((read) => ({ target: read.target, kind: read.kind, afterSeq: read.afterSeq })) }
        : { target, outcome: "undelegated", object: holding.object.target, mode: "post" };
    });
    return { worker: name, results, ...this.heldAnswer(worker) };
  }

  /**
   * Giving back this holding would leave the Worker with no full conversation (#22, Tenny): only when both
   * sides read holdings, as a start with none (`start_empty`). A server known to lack it, and one whose
   * `machine:context` hasn't come yet, both refuse, as delegate does. Any other holding: no gate.
   */
  private lastHoldingGate(worker: HostedWorker, holding: Holding): ReturnType<typeof workerHoldingsGate> {
    if (holding.mode !== "full" || this.fullHeld(worker).some((object) => object.target !== holding.object.target)) return { ok: true };
    return workerHoldingsGate({ kind: "start_empty" }, { daemon: [DAEMON_CAPABILITY_WORKER_HOLDINGS], server: this.deps.serverCapabilities?.() ?? [] });
  }

  /**
   * #22 part 6b: the Worker's `RAFT_CONVERSATION_FILE`, rewritten (atomically: a temp file beside it, then a
   * rename) after each change of what it holds in full: its only full holding, or empty. Never throws. A
   * failed write removes the file (best effort, Tenny): Stamp then records none, with its warning, rather
   * than a conversation the Worker may no longer hold.
   */
  private writeConversationFile(worker: HostedWorker): void {
    const { parentAgentId, name } = worker.info;
    const file = workerConversationFile(this.deps.dataDir, parentAgentId, name);
    try {
      (this.deps.writeConversationFile ?? writeAgentStateText)(file, workerConversationFileText(this.fullHeld(worker).map(objectName)));
    } catch (error) {
      let removed = false;
      try {
        rmSync(file, { force: true });
        removed = true;
      } catch {
        // Best effort: Stamp reads what is left (an unreadable file is none, with its warning).
      }
      logger.warn(`[Worker ${worker.info.key}] conversation file not written${removed ? ", removed" : ""}: ${error instanceof Error ? error.message : String(error)}`);
      this.trace("daemon.worker.conversation_file_failed", worker, { error: error instanceof Error ? error.name : "unknown", removed }, "error");
    }
  }

  /** The Worker's holding a request names: a full one by its conversation (a task's thread form too), else a post one. */
  private heldHolding(worker: HostedWorker, target: string): Holding | null {
    const key = requestTargetKey(target);
    const held = this.delegations.holdingsOf(worker.info.parentAgentId, worker.info.name);
    const aliasOf = worker.objectAliases.get(key);
    return held.find((holding) => holding.mode === "full" && (holding.object.target === key || holding.object.target === aliasOf))
      ?? held.find((holding) => holding.mode === "post" && requestTargetKey(holding.object.target) === key)
      ?? null;
  }

  /**
   * One holding comes back and the Worker keeps the rest (#22; survey §5,
   * `end` for one conversation). A full one: its messages are taken from
   * every collection (queued, in flight, in the turn, interrupted,
   * unanswered, their answer watches); what is unfinished goes back to the
   * parent, queued BEFORE routing ends (the table's holding goes after), so
   * no later delivery overtakes it; its waits are the parent's; its Focus,
   * its reply allowance, its wait and its aliases go. The Worker is told (an
   * undelegate, the server's record) or gets its own answer (its own end).
   */
  private releaseHolding(worker: HostedWorker, holding: Holding, why: HoldingRelease): { unfinished: AgentMessage[]; handBackReads: WorkerHandBackRead[] } {
    const { parentAgentId, name, parentHandle } = worker.info;
    if (holding.mode === "post") {
      this.delegations.removeHolding(parentAgentId, name, holding.object.target);
      this.emitHolding(worker, "undelegated", { mode: "post", object: holding.object.target });
      if (why.kind !== "self") this.queueFromDaemon(worker, workerUndelegatedText({ parentHandle, object: holding.object.target }));
      this.trace("daemon.worker.undelegated", worker, { mode: "post", why: why.kind });
      this.syncHoldings(worker);
      this.changed();
      return { unfinished: [], handBackReads: [] };
    }
    const object = holding.object;
    const fulls = this.fullHeld(worker);
    const of = (message: AgentMessage) => heldObjectOf(fulls, message)?.target === object.target;
    const { unfinished, redelivered } = worker.deliveries.takeHolding(of);
    for (const [id, watch] of worker.answerWatch) {
      if (watch.target !== object.target) continue;
      clearTimeout(watch.timer);
      worker.answerWatch.delete(id);
    }
    const keeps = fulls.filter((each) => each.target !== object.target).map(objectName);
    const shown = objectName(object);
    // Its own end: its note goes with the next message there that reaches the parent, and its item says it.
    if (why.kind === "self" && why.end.how === "waiting_on") this.leaveNoteForParent(parentAgentId, name, object, why.end.text);
    // The hand-back is queued first: routing ends below.
    this.parentInbox.addHandBack(parentAgentId, unfinished.map((message) => ({ message, worker: name, object: object.target })));
    if (why.kind === "self") {
      const end = why.end;
      const text = workerGaveBackItem({ worker: name, object: shown, how: end.how === "waiting_on" ? "waiting_on" : "done", ...(end.how === "waiting_on" ? { who: end.who } : {}), note: end.text, handedBack: unfinished.length, keeps });
      this.parentInbox.addItem(parentAgentId, { target: `worker:${name}`, worker: name, object: object.target, launchId: worker.launchId, ...text, summary: `gave back ${shown}` });
      this.deps.onParentItem?.(parentAgentId);
    } else if (why.kind === "server_resync") {
      const text = workerServerTookBackItem({ worker: name, object: shown, handedBack: unfinished.length, keeps });
      this.parentInbox.addItem(parentAgentId, { target: `worker:${name}`, worker: name, object: object.target, launchId: worker.launchId, ...text, summary: `took back ${shown}` });
      this.deps.onParentItem?.(parentAgentId);
    }
    // The people it held unanswered there are the parent's to answer now.
    for (const entry of this.events.waitingOf(parentAgentId)) {
      if (entry.launchId === worker.launchId && entry.holder === name && entry.object === object.target) this.events.handToParent(parentAgentId, entry.messageId, "ended");
    }
    // Routing ends: the next delivery there is the parent's again.
    this.delegations.removeHolding(parentAgentId, name, object.target);
    this.writeConversationFile(worker);
    this.persistUnfinished(worker);
    this.parentReplies.delete(`${parentAgentId}\u0000${object.target}`);
    this.parentRepliesUsed.delete(`${parentAgentId}\u0000${object.target}`);
    worker.waitingFor.delete(object.target);
    this.syncWaitingFor(worker);
    worker.lastStatusLineClosed.delete(object.target);
    for (const [alias, task] of worker.objectAliases) if (task === object.target) worker.objectAliases.delete(alias);
    this.notify(() => this.deps.onDelegationEnded?.(parentAgentId, name, object.target));
    this.emitHolding(worker, "undelegated", { mode: "full", object: object.target, objectKind: object.kind });
    if (why.kind !== "self") this.queueFromDaemon(worker, workerUndelegatedText({ parentHandle, object: shown }));
    this.trace("daemon.worker.undelegated", worker, { mode: "full", why: why.kind, object_kind: object.kind, handed_back_count: unfinished.length, redelivered_count: redelivered.length, kept_count: keeps.length });
    if (unfinished.length > 0) this.deps.onHandBack?.(parentAgentId);
    this.syncHoldings(worker);
    this.changed();
    this.notify(() => this.deps.onParentWorkersChanged?.(parentAgentId));
    return { unfinished, handBackReads: handBackReadsOf(unfinished) };
  }

  /**
   * The Workers panel's rows (`machine:workers:snapshot`): every live Worker
   * of every parent, with one-line text. `privacy`: no rule, progress line,
   * task title or tool. `observability`: with what its timeline's reader
   * shows (launch, turn, last event, doing, queued, oldest waiting), only for
   * a server that reads them (SERVER_CAPABILITY_WORKER_EVENTS_V1).
   */
  snapshotRows(privacy: boolean, observability = false, serverCapabilities: readonly string[] | null = []): WorkersSnapshotWireRow[] {
    const rows: WorkersSnapshotWireRow[] = [];
    // #22 (contract "After a gap"): what an older server's record holds no room for is taken back after the rows.
    const takeBack: Array<{ worker: HostedWorker; targets: string[] }> = [];
    for (const worker of this.workers.values()) {
      if (worker.ending) continue;
      const { info } = worker;
      const progress = privacy ? null : this.parentInbox.progressOf(info.parentAgentId, `worker:${info.name}`);
      const progressText = workersSnapshotText(progress?.text);
      const runtime = /^[a-z0-9][a-z0-9_-]{0,31}$/.test(info.runtimeId) ? info.runtimeId : null;
      const model = info.model && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(info.model) ? info.model : null;
      // Every holding, as the wire names it (`snapshotRowFor` gives the row a server of these capabilities reads).
      const holdings = this.delegations.holdingsOf(info.parentAgentId, info.name).map((holding): WorkerHolding => (holding.mode === "full"
        ? { mode: "full", object: holding.object.target, objectKind: holding.object.kind }
        : { mode: "post", object: holding.object.target }));
      const { row, undelegate } = snapshotRowFor({
        agentId: info.parentAgentId,
        worker: info.name,
        ...(runtime ? { runtime } : {}),
        ...(model ? { model } : {}),
        ...(!privacy && workersSnapshotText(info.taskTitle) ? { taskTitle: workersSnapshotText(info.taskTitle)! } : {}),
        ...(!privacy && workersSnapshotText(info.rule) ? { rule: workersSnapshotText(info.rule)! } : {}),
        // #40 `--name`: as `rule` (not in privacy mode), and only to a server that reads it (its strict parse).
        ...(!privacy && info.label && serverCapabilities?.includes(SERVER_CAPABILITY_WORKER_LABEL_V1) ? { label: info.label } : {}),
        since: new Date(info.since).toISOString(),
        state: info.state,
        ...(progress && progressText ? { progress: { text: progressText, at: progress.createdAt } } : {}),
        ...(observability ? this.observedFields(worker, privacy) : {}),
        // What the daemon saw it do: only to a server that reads it (an older one's strict parse drops the snapshot).
        ...(observability && serverReadsWorkerObserved(serverCapabilities) ? this.observedWireFields(worker, privacy) : {}),
      }, holdings, serverCapabilities ?? []);
      // Unknown capabilities (no context yet): the old shape, and nothing taken back.
      if (undelegate.length > 0 && serverCapabilities !== null) takeBack.push({ worker, targets: undelegate.map((holding) => holding.object) });
      // Holding none, to an older server: left out (it holds no messages).
      if (!row) continue;
      const parsed = workersSnapshotRowSchema.safeParse(row);
      // A row that does not fit the wire schema is left out, never the snapshot (the server's parse is strict).
      if (!parsed.success) {
        const fields = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "")))].join(",");
        logger.warn(`[Worker ${info.key}] Left out of the Workers snapshot: its row does not fit (${fields})`);
        this.trace("daemon.worker.snapshot_row_dropped", worker, { fields }, "error");
        continue;
      }
      rows.push(parsed.data);
    }
    // The server's record wins (design §9.1): each is handed back as an undelegate would, and the parent is told.
    for (const { worker, targets } of takeBack) {
      for (const target of targets) {
        const holding = this.heldHolding(worker, target);
        if (holding && !worker.ending) this.releaseHolding(worker, holding, { kind: "server_resync" });
      }
    }
    return rows;
  }

  /**
   * A Worker changed a task's status (`raft task update`, the proxy saw it land): output, as a post is (design
   * decision 5). Only its own task gets this far (the proxy's scope refuses any other).
   */
  noteWorkerTaskStatus(key: string, target: string): void {
    const worker = this.workers.get(key as WorkerKey);
    if (!worker || worker.ending) return;
    worker.observed.noteOutput("task", target);
  }

  /**
   * What `raft worker list` shows of what the daemon saw a live Worker do (null: not running here). `steps`: its last
   * steps too (a list filtered to it); in privacy mode tool names only.
   */
  observedOf(key: string, options: { steps: boolean }): WorkerObservedView | null {
    const worker = this.workers.get(key as WorkerKey);
    if (!worker || worker.ending) return null;
    return worker.observed.view(worker.activity.quietWatch?.lastEventAt ?? null, { privacy: this.deps.privacyMode?.() === true, steps: options.steps });
  }

  /**
   * The no-output notice (workerNoOutput.ts): a `worker:<name>` item that wakes the parent as a report does, with what
   * the daemon saw (its last output and commit, its last action and steps, its progress line, CPU and the Computer).
   * False: not written (it is ending). Nothing is stopped.
   */
  private async noOutputNotice(worker: HostedWorker, fire: WorkerNoOutputFire): Promise<boolean> {
    if (worker.ending) return false;
    const read = await worker.observed.lastCommit();
    if (worker.ending) return false;
    const now = this.now();
    const { parentAgentId, name } = worker.info;
    const observed = worker.observed;
    const privacy = this.deps.privacyMode?.() === true;
    const view = observed.view(worker.activity.quietWatch?.lastEventAt ?? null, { privacy, steps: true });
    const progress = this.parentInbox.progressOf(parentAgentId, `worker:${name}`);
    const progressAt = progress ? Date.parse(progress.createdAt) : Number.NaN;
    const objects = this.fullHeld(worker).map(objectName);
    const noOutputMs = Math.max(0, now - fire.since);
    const text = formatWorkerNoOutputItem({
      worker: name,
      objects,
      noOutputMs,
      lastOutput: observed.lastOutput ? { ageMs: Math.max(0, now - observed.lastOutput.at), kind: observed.lastOutput.kind, ...(observed.lastOutput.where ? { where: observed.lastOutput.where } : {}) } : null,
      startedAgoMs: Math.max(0, now - worker.info.since),
      lastCommit: read.commit ? { sha: read.commit.sha, ageMs: Math.max(0, now - read.commit.at), ...(read.repos > 1 ? { repo: read.commit.repo } : {}), ...(read.commit.at < worker.info.since ? { beforeStart: true } : {}) } : null,
      unread: [...new Set([...observed.unread, ...read.unread])],
      lastAction: view.lastActionAgeMs !== undefined ? { ageMs: view.lastActionAgeMs, ...(view.tool ? { tool: view.tool } : {}) } : null,
      turnStartedAgoMs: Math.max(0, now - (observed.turnStartedAt ?? fire.since)),
      steps: (view.steps ?? []).map((step) => ({ tool: step.tool, ...(step.target ? { target: step.target } : {}) })),
      progress: progress && Number.isFinite(progressAt) ? { text: progress.text, ageMs: Math.max(0, now - progressAt) } : null,
      ...(view.cpuPct !== undefined ? { cpuPct: view.cpuPct } : {}),
      ...(view.rssBytes !== undefined ? { rssBytes: view.rssBytes } : {}),
      computer: this.observedHub.computer(),
      waited: fire.waited,
    });
    // No launch id: that marks an end item (a daemon start takes an item of the launch for its end item written), as a report's has none.
    this.parentInbox.addItem(parentAgentId, { target: `worker:${name}`, worker: name, object: objects[0] ?? "", ...text, summary: workerNoOutputSummary(noOutputMs) });
    this.trace("daemon.worker.no_output_notice", worker, {
      no_output_ms: noOutputMs,
      after_ms: worker.noOutput.afterMs,
      output_kind: observed.lastOutput?.kind ?? "none",
      waited: fire.waited ? (fire.waited.ended ? "call_ended" : "cap") : "no",
      unread_count: read.unread.length,
    });
    // The timeline's `no_output` (docs/contracts/worker-events.md): no target or Worker text, only what `quiet` says. The
    // item's text stays on this Computer.
    this.emitNoOutput(worker, fire.since);
    this.deps.onParentItem?.(parentAgentId);
    return true;
  }

  /** The Computer its Workers run on (`raft worker list`): cores, load (not on Windows), live Workers. */
  observedComputer(): WorkerObservedComputer {
    return this.observedHub.computer();
  }

  /** A row's observability fields (docs/contracts/worker-events.md). */
  private observedFields(worker: HostedWorker, privacy: boolean): Partial<WorkersSnapshotRow> {
    const doing = worker.activity.doingOf();
    const tool = doing === "tool" && !privacy ? worker.activity.toolOf() : null;
    const lastEventAt = worker.activity.quietWatch?.lastEventAt ?? null;
    const oldest = this.events.waitingOf(worker.info.parentAgentId).find((entry) => entry.launchId === worker.launchId && entry.holder === worker.info.name);
    return {
      launchId: worker.launchId,
      ...(worker.activity.turn ? { turnStartedAt: new Date(worker.activity.turn.startedAt).toISOString() } : {}),
      ...(lastEventAt !== null ? { lastEventAt: new Date(lastEventAt).toISOString() } : {}),
      doing,
      ...(tool ? { tool } : {}),
      queued: worker.deliveries.queue.length,
      ...(oldest ? { oldestWaitingAt: new Date(oldest.sinceMs).toISOString() } : {}),
    };
  }

  /**
   * A row's fields of what the daemon saw (docs/contracts/worker-events.md, "What the daemon saw"), for a server
   * with SERVER_CAPABILITY_WORKER_OBSERVED_V1: its last output's time and kind, its CPU and memory while a turn runs
   * (a sample from an earlier turn is not now's), and its last steps by tool name only (none in privacy mode, as
   * `tool`; a name that is not WORKER_TOOL_NAME_PATTERN is left out). Never a target or a duration.
   */
  private observedWireFields(worker: HostedWorker, privacy: boolean): Partial<WorkersSnapshotWireRow> {
    const observed = worker.observed;
    const usage = observed.turnRunning ? observed.usage : null;
    const steps = privacy ? [] : [...observed.steps].reverse()
      .filter((step) => WORKER_TOOL_NAME_PATTERN.test(step.tool))
      .map((step) => ({ tool: step.tool, at: new Date(step.at).toISOString() }));
    return {
      ...(observed.lastOutput ? { lastOutputAt: new Date(observed.lastOutput.at).toISOString(), outputKind: observed.lastOutput.kind } : {}),
      ...(usage?.cpuPct !== undefined ? { cpuPct: Math.max(0, Math.round(usage.cpuPct)) } : {}),
      ...(usage?.rssBytes !== undefined ? { rssBytes: Math.max(0, Math.round(usage.rssBytes)) } : {}),
      ...(steps.length > 0 ? { steps } : {}),
      // The threshold its notice uses (its record's `--no-output-after`, else the default; 0: off).
      ...(worker.noOutput ? { noOutputAfterMs: worker.noOutput.afterMs } : {}),
    };
  }

  /** The snapshot's top-level `computer` (cores, 1-minute load; no load on Windows), for a server that reads it. */
  snapshotComputer(): WorkersSnapshotComputer {
    const { cores, load1 } = this.observedHub.computer();
    return { cores, ...(load1 !== undefined ? { load1 } : {}) };
  }

  /**
   * The snapshot's `waiting`: people's messages nobody answered yet, per
   * agent the oldest WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT, whoever holds
   * them (a Worker, or the parent after a hand-back). Each is checked against
   * the wire schema: one that does not fit is left out, never the snapshot.
   */
  snapshotWaiting(): WorkersSnapshotWaiting[] {
    const perAgent = new Map<string, number>();
    const out: WorkersSnapshotWaiting[] = [];
    for (const entry of this.events.allWaiting()) {
      const count = perAgent.get(entry.agentId) ?? 0;
      if (count >= WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT) continue;
      const parsed = workersSnapshotWaitingSchema.safeParse({
        agentId: entry.agentId,
        object: entry.object,
        messageId: entry.messageId,
        sinceAt: new Date(entry.sinceMs).toISOString(),
        holder: entry.holder,
        launchId: entry.launchId,
        ...(entry.from ? { from: entry.from } : {}),
      });
      if (!parsed.success) continue;
      perAgent.set(entry.agentId, count + 1);
      out.push(parsed.data);
    }
    return out;
  }

  /**
   * `delegated` / `undelegated` (#22): only for a server that reads holdings, or one not known yet (its context
   * still to come: the queue sends it then). An older one gets neither (the contract); its record comes from the
   * snapshot. A delegate passes the gate, so only an undelegate can meet such a server.
   */
  private emitHolding<K extends "delegated" | "undelegated">(worker: HostedWorker, kind: K, data: WorkerEventData<K>): void {
    const capabilities = this.deps.serverCapabilities?.() ?? null;
    if (capabilities !== null && !capabilities.includes(SERVER_CAPABILITY_WORKER_HOLDINGS_V1)) {
      this.trace("daemon.worker.holding_event_skipped", worker, { kind });
      return;
    }
    this.emit(worker, kind, data);
  }

  /**
   * `no_output`: only for a server that reads it (SERVER_CAPABILITY_WORKER_OBSERVED_V1), or one not known yet (the
   * queue checks again when it sends). `tool` goes as `quiet`'s does: stripped when sent in privacy mode.
   */
  private emitNoOutput(worker: HostedWorker, sinceMs: number): void {
    const capabilities = this.deps.serverCapabilities?.() ?? null;
    if (capabilities !== null && !serverReadsWorkerObserved(capabilities)) {
      this.trace("daemon.worker.no_output_event_skipped", worker, {});
      return;
    }
    const doing = worker.activity.doingOf();
    const tool = doing === "tool" ? worker.activity.toolOf() : null;
    const lastActionAt = worker.activity.quietWatch?.lastEventAt ?? null;
    this.emit(worker, "no_output", {
      sinceAt: new Date(sinceMs).toISOString(),
      ...(lastActionAt !== null ? { lastActionAt: new Date(lastActionAt).toISOString() } : {}),
      ...(doing === "model" || doing === "tool" ? { doing } : {}),
      ...(tool ? { tool } : {}),
    });
  }

  /** One event on the Worker's timeline; a failure never touches the Worker. */
  private emit<K extends WorkerEventKind>(worker: HostedWorker, kind: K, data: WorkerEventData<K>): void {
    this.notify(() => this.events.append({ agentId: worker.info.parentAgentId, launchId: worker.launchId, worker: worker.info.name, kind, data }));
  }

  /** Any Worker lives (the snapshot's 15 s heartbeat runs only then). */
  hasLiveWorkers(): boolean {
    for (const worker of this.workers.values()) if (!worker.ending) return true;
    return false;
  }

  /** The Workers panel's rows changed: a snapshot goes soon (core.ts coalesces). */
  private changed(): void {
    this.notify(() => this.deps.onWorkersChanged?.());
  }

  stopWorker(parentAgentId: string, name: WorkerName, reason: Exclude<WorkerEndReason, "exited"> = "stopped"): Promise<void> {
    const worker = this.workers.get(workerKey(parentAgentId, name));
    return worker ? this.ending.end(worker, { kind: "other", reason }) : Promise.resolve();
  }

  /**
   * `raft worker stop`: what it held goes back (queued before routing ends)
   * and it ends `stopped`; resolves with what was handed back and where to
   * read it, without waiting for its process to go.
   */
  stopWorkerWithResult(parentAgentId: string, name: WorkerName, reason: string | null): { unfinished: AgentMessage[]; handBackReads: WorkerHandBackRead[] } | null {
    const worker = this.workers.get(workerKey(parentAgentId, name));
    if (!worker || worker.ending) return null;
    // What it held is taken before the trace and its end, as always.
    const { unfinished, handBackReads, ended } = this.ending.stop(worker, { kind: "other", reason: "stopped" }, () => {
      this.trace("daemon.worker.stop_requested", worker, { has_reason: Boolean(reason?.trim()) });
    });
    void ended;
    return { unfinished, handBackReads };
  }

  /**
   * `raft worker stop` (workerApi.ts): as `stopWorkerWithResult`, and waits
   * for its end (at most `waitMs`) so the answer can say where its working
   * directory was kept (`kept`, null when it was not). An end that takes
   * longer says it in an item instead.
   */
  async stopWorkerAndWait(parentAgentId: string, name: WorkerName, reason: string | null, waitMs = STOP_ANSWER_WAIT_MS): Promise<{ unfinished: AgentMessage[]; handBackReads: WorkerHandBackRead[]; kept: string | null } | null> {
    const worker = this.workers.get(workerKey(parentAgentId, name));
    if (!worker || worker.ending) return null;
    // Only a directory with a repo under it can be kept: otherwise the answer goes at once, as before.
    const waits = hasRepoUnder(worker.info.workingDirectory);
    worker.stopAnswerWaits = waits;
    const result = this.stopWorkerWithResult(parentAgentId, name, reason);
    if (!result || !waits) return result ? { ...result, kept: null } : null;
    let timer: NodeJS.Timeout | undefined;
    const done = await Promise.race([
      (worker.ended ?? Promise.resolve()).then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
    if (!done) {
      worker.stopAnswerWaits = false;
      return { ...result, kept: null };
    }
    return { ...result, kept: formatWorkerKeptLines(worker.endWorkState) };
  }

  /** What a Worker's token is told once it has ended. */
  endedText(key: string): string {
    return workerEndedText(this.endedWorker(key));
  }

  /** Whether this Worker still holds its object (its delegation is on record); with `target` (#22), that conversation. */
  holdsObject(parentAgentId: string, name: string, target?: string): boolean {
    if (target === undefined) return this.delegations.list(parentAgentId).some((delegation) => delegation.worker === name);
    const worker = parseWorkerName(name);
    return worker !== null && this.delegations.holdingsOf(parentAgentId, worker).some((holding) => holding.mode === "full" && holding.object.target === canonicalTarget(target));
  }

  /** A side step for core.ts (Focus): its failure never touches a Worker's start or end. */
  private notify(step: () => void): void {
    try {
      step();
    } catch (error) {
      logger.warn(`[Worker] ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A live Worker's latest progress line (`raft worker list`), if it sent one. */
  progressOf(parentAgentId: string, name: WorkerName): { text: string; createdAt: string } | null {
    const progress = this.parentInbox.progressOf(parentAgentId, `worker:${name}`);
    return progress ? { text: progress.text, createdAt: progress.createdAt } : null;
  }

  /** A copy of the Worker's info, its holdings (with `object` and `also`) as the table has them now. */
  private infoOf(worker: HostedWorker): WorkerInfo {
    this.syncHoldings(worker);
    return { ...worker.info, holdings: [...worker.info.holdings] };
  }

  /**
   * The Worker's `holdings`, `object` (its first full holding) and `also`
   * (its post holdings) from the table. A Worker the table has no holding of
   * (ending, or not recorded yet) keeps what it showed last.
   */
  private syncHoldings(worker: HostedWorker): void {
    const held = this.delegations.holdingsOf(worker.info.parentAgentId, worker.info.name);
    // Holding none on record (#22: its last one came back): `object` stays the last it showed.
    if (held.length === 0 && !this.delegations.workerOf(worker.info.parentAgentId, worker.info.name)) return;
    const at = (since: string | undefined) => (since ? Date.parse(since) || worker.info.since : worker.info.since);
    worker.info.holdings = held.map((holding): WorkerHeld => (holding.mode === "full" ? { mode: "full", object: holding.object, since: at(holding.since), waitingFor: worker.waitingFor.get(holding.object.target) ?? null } : { mode: "post", target: holding.object.target, since: at(holding.since) }));
    const first = held.find((holding) => holding.mode === "full");
    if (first) worker.info.object = first.object;
    worker.info.also = held.flatMap((holding) => (holding.mode === "post" ? [holding.object.target] : []));
  }

  listWorkers(parentAgentId: string): WorkerInfo[] {
    return this.workersOf(parentAgentId).filter((worker) => !worker.ending).map((worker) => this.infoOf(worker));
  }

  /** The parent's live Worker named by `what`: its object (any spelling of it, or a part of a task's scope) or its name. */
  findWorker(parentAgentId: string, what: string): WorkerInfo | null {
    return this.findWorkers(parentAgentId, what)[0] ?? null;
  }

  /** `raft worker list <filter>`: as `findWorker`, but every Worker a shared source thread names (two tasks from one message). */
  findWorkers(parentAgentId: string, what: string): WorkerInfo[] {
    const name = parseWorkerName(what.trim().toLowerCase());
    const live = this.workersOf(parentAgentId).filter((worker) => !worker.ending);
    const byName = name ? live.find((worker) => worker.info.name === name) : undefined;
    if (byName) return [this.infoOf(byName)];
    // #40 `--name`: then its name (the charset never reads as a conversation).
    const label = workerLabelOrNull(what.trim().toLowerCase());
    const byLabel = label ? live.find((worker) => worker.info.label === label) : undefined;
    if (byLabel) return [this.infoOf(byLabel)];
    const key = requestTargetKey(what);
    return live.filter((worker) => this.delegations.scopeOfWorker(worker.info.parentAgentId, worker.info.name).includes(key)).map((worker) => this.infoOf(worker));
  }

  /**
   * `raft worker send`: the parent's text reaches its Worker as a message from
   * the parent with target `worker:parent`, in its queue like any delivery.
   * Never acked to the Server (it never came from there) and never handed back.
   */
  /**
   * Where it landed, once the daemon handed it over: `into_turn` (steered into
   * the running turn), `now` (it was idle: a turn of its own), `after_turn`
   * (it waits for the turn's end: the runtime cannot steer, or refused).
   * Null when no such Worker runs.
   */
  /**
   * #37 `broadcast`: the one message went to this many Workers at once
   * (`raft worker send --all / --to`); the Worker sees Raft's notice above it
   * and is told no reply is needed. Never with `interrupt`.
   */
  async sendFromParent(parentAgentId: string, name: WorkerName, text: string, { interrupt = false, broadcast }: { interrupt?: boolean; broadcast?: number } = {}): Promise<"into_turn" | "now" | "after_turn" | "interrupted" | null> {
    const worker = this.workers.get(workerKey(parentAgentId, name));
    if (!worker || worker.ending) return null;
    const wasIdle = (worker.session?.status().value.kind ?? "idle") === "idle";
    // `--interrupt`: its running turn is aborted as a person's stop word aborts it; this starts the next one.
    // Never while it starts (that turn is its brief): then it is an ordinary send.
    let interrupted = false;
    let abortLate = false;
    if (interrupt && !wasIdle && worker.session && worker.info.state === "running") {
      const undo = worker.deliveries.interruptTurn(worker.session);
      const abort = await worker.deliveries.abortWithin(this.deps.interruptAbortMs ?? DEFAULT_INTERRUPT_ABORT_MS);
      this.trace("daemon.worker.parent_interrupt", worker, { outcome: abort === "accepted" ? "stopped" : abort === "refused" ? "abort_failed" : "abort_late" }, abort === "accepted" ? "ok" : "error");
      // It ended while the abort was answered: the message has no Worker to go to.
      if (worker.ending) return null;
      interrupted = abort === "accepted";
      // Refused: its turn goes on with what it had, and the result says where the message went instead.
      if (abort === "refused") undo();
      // Late: the abort may still take effect, so the bookkeeping stays and the message waits for the next turn.
      abortLate = abort === "late";
    }
    const message: AgentMessage = {
      message_id: `worker-parent-${randomUUID()}`,
      channel_type: "dm",
      channel_name: "parent",
      sender_name: worker.info.parentHandle,
      sender_type: "agent",
      content: text,
      timestamp: new Date(this.now()).toISOString(),
      // Shown as its target (formatAgentMessageTarget): never a conversation on the Server.
      display_target: "worker:parent",
      ...(broadcast !== undefined ? { worker_broadcast: { count: broadcast } } : {}),
    } as AgentMessage & { display_target: string };
    worker.deliveries.queue.push({ message, context: {}, fromParent: true });
    // What its parent hands it (an artifact's link) it may open, as what its brief shows.
    collectShown(text, worker.shown);
    this.trace("daemon.worker.parent_sent", worker, { bytes: Buffer.byteLength(text), ...(broadcast !== undefined ? { broadcast: true } : {}) });
    const delivery = worker.deliveries.queue[worker.deliveries.queue.length - 1]!;
    if (interrupted) {
      void this.drain(worker);
      return "interrupted";
    }
    // Queued, never steered into the turn an abort may still stop (`interruptedTurnOpen` holds steering back);
    // drained now in case that turn already ended while the abort was answered.
    if (abortLate) {
      void this.drain(worker);
      return "after_turn";
    }
    // Since the delivery queue (#17282) this answer comes 1–3 microtasks after drain's own steps (promise adoption): a send racing `turn_ended` may say `after_turn` where it said `into_turn` / `now`; its side effects are unchanged.
    const landed = await this.drain(worker);
    if (!worker.deliveries.inTurn.includes(delivery)) return "after_turn";
    return landed === "steered" ? "into_turn" : landed === "prompted" ? "now" : wasIdle ? "now" : "into_turn";
  }

  /** #37: one event in the parent's log for a `raft worker send --all / --to`, with its counts (each Worker's own log has its `parent_sent`). */
  traceParentBroadcast(parentAgentId: string, attrs: { all: boolean; recipients_count: number; sent_count: number; refused_count: number; bytes: number }): void {
    this.deps.recordEvent?.("daemon.worker.parent_broadcast", { agentId: parentAgentId, ...attrs }, attrs.sent_count > 0 ? "ok" : "error");
  }

  /** The Worker of a registration (its Worker key) while it runs, for its own `report` / `end`. */
  workerOfKey(key: string): WorkerInfo | null {
    const worker = this.workers.get(key as WorkerKey);
    return worker && !worker.ending ? this.infoOf(worker) : null;
  }

  /**
   * `raft worker report`: an item in its parent's inbox (`worker:<name>`),
   * which wakes the parent; the Worker keeps going. `progress` is no item: it
   * replaces the Worker's one progress line (its unread items stay), which
   * wakes nothing.
   */
  report(key: string, kind: WorkerReportKind, text: string): WorkerInfo | null {
    const worker = this.workers.get(key as WorkerKey);
    if (!worker || worker.ending) return null;
    const { parentAgentId, name } = worker.info;
    const object = objectName(worker.info.object);
    const line = workersSnapshotText(text);
    this.emit(worker, "reported", { reportKind: kind, ...(line ? { text: line } : {}) });
    if (kind === "progress") {
      const { replaced } = this.parentInbox.setProgress(parentAgentId, { target: `worker:${name}`, worker: name, object, text });
      this.trace("daemon.worker.reported", worker, { kind, replaced });
      this.changed();
      return this.infoOf(worker);
    }
    this.parentInbox.addItem(parentAgentId, { target: `worker:${name}`, worker: name, object, ...formatWorkerReportItem({ worker: name, object, kind, text }), summary: workerReportSummary(kind) });
    // #31: each delivery is its own item (never replaced), and its first line is kept for the end item.
    if (kind === "delivered") this.delegations.addDelivered(parentAgentId, name, workerDeliveredLine(text));
    this.trace("daemon.worker.reported", worker, { kind });
    this.deps.onParentItem?.(parentAgentId);
    return this.infoOf(worker);
  }

  /** The app items this Worker follows (`raft worker list`), in the order it followed them. */
  followsOf(parentAgentId: string, name: WorkerName): string[] {
    return this.delegations.appItemsOf(parentAgentId, name);
  }

  /**
   * `raft worker follow`: the app item's notices come to the Worker while it
   * holds its object (`deliverDelegated`), and to the parent again when it
   * ends. Null: the Worker is gone.
   */
  follow(key: string, item: AppItemTarget): { info: WorkerInfo; claim: AppItemClaim } | null {
    const worker = this.workers.get(key as WorkerKey);
    if (!worker || worker.ending) return null;
    const claim = this.delegations.claimAppItem(worker.info.parentAgentId, worker.info.name, item);
    this.trace("daemon.worker.app_item_followed", worker, { outcome: claim.ok ? (claim.already ? "already" : "followed") : claim.reason });
    if (claim.ok && !claim.already) this.changed();
    return { info: this.infoOf(worker), claim };
  }

  /**
   * `raft worker end`: the Worker ends itself with its own end item; the
   * object is the parent's again at once. Its process goes once its turn ends
   * (it was told to end its turn), so the command's own answer reaches it.
   */
  endFromWorker(key: string, end: WorkerSelfEnd): WorkerInfo | null {
    const worker = this.workers.get(key as WorkerKey);
    if (!worker || worker.ending) return null;
    const { parentAgentId, name } = worker.info;
    // What it holds as it ends (#22): the item's head names the first; its note goes on each.
    const held = this.fullHeld(worker);
    const object = objectName(held[0] ?? worker.info.object);
    if (end.how === "waiting_on") for (const each of held.length > 0 ? held : [worker.info.object]) this.leaveNoteForParent(parentAgentId, name, each, end.text);
    worker.endFacts = {
      note: end.text,
      ...(end.how === "stopped_by" ? { stoppedBy: end.who.replace(/^@/u, "") } : {}),
      ...(end.how === "waiting_on" ? { waitingOn: end.who.replace(/^@/u, "") } : {}),
    };
    if (end.how === "done") this.trace("daemon.worker.reported", worker, { kind: "done" });
    const item = (handedBack: number): { text: WorkerInboxItemText; summary: string } => {
      // Holding none (#22 follow-up): the head says none comes back, never the last one it showed.
      if (held.length === 0 && this.delegations.workerOf(parentAgentId, name)) {
        const summary = end.how === "done" ? workerEndItemSummary({ kind: "done" }) : workerEndItemSummary({ kind: end.how, who: end.who });
        return { text: workerSelfEndWithoutConversationItem({ worker: name, how: end.how, who: end.how === "done" ? null : end.who, note: end.text }), summary };
      }
      switch (end.how) {
        case "done":
          return { text: formatWorkerDoneItem({ worker: name, object, text: end.text, handedBack }), summary: workerEndItemSummary({ kind: "done" }) };
        case "waiting_on":
          return { text: formatWorkerWaitingOnItem({ worker: name, object, who: end.who, note: end.text, handedBack }), summary: workerEndItemSummary({ kind: "waiting_on", who: end.who }) };
        case "stopped_by":
          return {
            text: formatWorkerStoppedByItem({ worker: name, object, who: end.who, closedTask: this.closedTask(worker), note: end.text, handedBack }),
            summary: workerEndItemSummary({ kind: "stopped_by", who: end.who }),
          };
      }
    };
    void this.ending.end(worker, { kind: "self", reason: end.how, self: { item, afterTurn: true } });
    return this.infoOf(worker);
  }

  /**
   * `raft worker end --object X --done | --waiting-on @x` (#22, design §3):
   * that conversation comes back to the parent with its own item (and the
   * note, for `--waiting-on`), as an undelegate would hand it back; the
   * Worker keeps the rest and runs on (with none, too). Null: the Worker is
   * gone; `ok: false`: it does not hold that one (`held`: what it holds).
   */
  endObjectFromWorker(key: string, target: string, end: Exclude<WorkerSelfEnd, { how: "stopped_by" }>): { ok: true; object: string; keeps: string[] } | { ok: false; held: string[] } | { ok: false; refused: string } | null {
    const worker = this.workers.get(key as WorkerKey);
    if (!worker || worker.ending) return null;
    const holding = this.heldHolding(worker, target);
    if (!holding || holding.mode !== "full") return { ok: false, held: this.fullHeld(worker).map(objectName) };
    // Tenny: its last one only where the server can show a Worker holding none; else nothing changes.
    const gate = this.lastHoldingGate(worker, holding);
    if (!gate.ok) {
      this.trace("daemon.worker.end_object_refused", worker, { code: "upgrade_required", upgrade: gate.upgrade });
      return { ok: false, refused: workerLastHoldingRefusal({ upgrade: gate.upgrade, worker: worker.info.name, object: objectName(holding.object), to: "worker" }) };
    }
    if (end.how === "done") this.trace("daemon.worker.reported", worker, { kind: "done", per_object: true });
    this.releaseHolding(worker, holding, { kind: "self", end });
    return { ok: true, object: objectName(holding.object), keeps: this.fullHeld(worker).map(objectName) };
  }

  /**
   * A Worker's send landed (the proxy saw its answer): one line in the
   * sent-on-behalf log, and "waiting for @x" when it asked a named person
   * something.
   */
  noteWorkerSent(key: string, sent: { target: string; messageId: string | null; content: string | null }): void {
    const worker = this.workers.get(key as WorkerKey);
    if (!worker) return;
    const at = new Date(this.now()).toISOString();
    const { parentAgentId, name } = worker.info;
    try {
      const file = agentStateFile(this.deps.dataDir, parentAgentId, SENT_ON_BEHALF_LOG);
      // One old copy: at 1 MB the log moves to `.1` (replacing the one before) and starts again.
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= SENT_ON_BEHALF_LOG_MAX_BYTES) renameSync(file, `${file}.1`);
      const rule = worker.info.rule && worker.info.rule.length > SENT_ON_BEHALF_RULE_MAX ? `${worker.info.rule.slice(0, SENT_ON_BEHALF_RULE_MAX - 1)}…` : worker.info.rule;
      appendFileSync(file, `${JSON.stringify({ at, worker: name, object: worker.info.object.target, target: sent.target, rule, messageId: sent.messageId })}\n`, { mode: 0o600 });
    } catch (error) {
      logger.warn(`[Worker ${worker.info.key}] sent-on-behalf log not written: ${error instanceof Error ? error.message : String(error)}`);
    }
    // It posted in its object itself: the people waiting there were answered (a task's source thread is the parent's).
    // Its object by either name (a task conversation is also a thread).
    const sentKey = requestTargetKey(sent.target);
    // A post under its --also grant: listed in its end item.
    if (sent.messageId && worker.info.also.some((target) => requestTargetKey(target) === sentKey)) {
      this.delegations.addAlsoPost(parentAgentId, name, { target: sent.target, messageId: sent.messageId });
    }
    // The conversation it posted in, when it holds it: a full holding by its name, or a task holding by the thread form it learnt.
    const answered = this.fullHeld(worker).find((object) => object.target === sentKey)?.target ?? worker.objectAliases.get(sentKey) ?? null;
    if (answered) {
      // A post in a conversation it holds is output (a progress report is not: that is its own word).
      worker.observed.noteOutput("message", answered);
      if (worker.activity.turn && sent.messageId && worker.activity.turn.sent.length < WORKER_EVENT_IDS_MAX && MESSAGE_ID_PATTERN.test(sent.messageId)) worker.activity.turn.sent.push(sent.messageId);
      // Answered: what it was handed there. One still queued or in flight it has not seen yet stays, for its post after it;
      // one of another conversation it holds stays too (a post in one answers no one in another).
      const unseen = new Set([...worker.deliveries.queue, ...worker.deliveries.inFlight].map((delivery) => delivery.message.message_id));
      const there = (message: AgentMessage) => this.holdingOfMessage(worker, message).target === answered;
      // Their waits end; one it has not seen yet keeps its wait, and goes to the parent when that runs out.
      for (const [id, watch] of worker.answerWatch) {
        if (unseen.has(id) || watch.target !== answered) continue;
        clearTimeout(watch.timer);
        worker.answerWatch.delete(id);
      }
      // The people waiting in that conversation were answered (the parent's ones too), except for what it has not seen yet.
      this.events.settle(parentAgentId, (entry) => entry.object === answered && !unseen.has(entry.messageId), "worker", "replied");
      worker.deliveries.unanswered = worker.deliveries.unanswered.filter((delivery) => unseen.has(delivery.message.message_id) || !there(delivery.message));
      this.persistUnfinished(worker);
    }
    // Its message in a conversation it holds (a task's source thread too) asked someone there, or no one.
    const askedIn = sentKey ? this.fullHeld(worker).find((object) => scopeOf(object).includes(sentKey)) : undefined;
    if (askedIn) {
      const asked = askedPerson(sent.content ?? "", worker.info.parentHandle);
      if (asked) worker.waitingFor.set(askedIn.target, { who: asked, since: at });
      else worker.waitingFor.delete(askedIn.target);
      this.syncWaitingFor(worker);
    }
    this.trace("daemon.worker.sent", worker, { messageId: sent.messageId });
  }

  /**
   * A Worker's reaction landed on a message (`raft message react`, through its
   * proxy): a person's message it reacted to is settled, as a reply would
   * settle it. Its wait ends and it is no longer handed back as unanswered.
   * `messageId` is as the Worker gave it (a full id or an 8+ character prefix).
   */
  noteWorkerReacted(key: string, messageId: string): void {
    const worker = this.workers.get(key as WorkerKey);
    if (!worker || worker.ending) return;
    const id = messageId.trim().toLowerCase();
    if (!id) return;
    const matches = (seen: string | undefined) => typeof seen === "string" && (seen.toLowerCase() === id || (id.length >= 8 && seen.toLowerCase().startsWith(id)));
    this.events.settle(worker.info.parentAgentId, (entry) => matches(entry.messageId), "worker", "reacted");
    const settled = worker.deliveries.unanswered.filter((delivery) => matches(delivery.message.message_id));
    if (settled.length === 0) return;
    for (const delivery of settled) {
      const watch = worker.answerWatch.get(delivery.message.message_id!);
      if (watch) clearTimeout(watch.timer);
      worker.answerWatch.delete(delivery.message.message_id!);
    }
    worker.deliveries.unanswered = worker.deliveries.unanswered.filter((delivery) => !settled.includes(delivery));
    this.persistUnfinished(worker);
    this.trace("daemon.worker.reacted", worker, { count: settled.length });
  }

  /**
   * The parent's send landed (through its proxy): people waiting in that
   * conversation were answered, whether a Worker still holds them or it was
   * handed back (`human_settled`, by the parent).
   */
  noteParentSent(parentAgentId: string, sent: { target: string; messageId: string | null }): void {
    const key = requestTargetKey(sent.target);
    if (!key) return;
    const settled = this.events.settle(parentAgentId, (entry) => entry.object === key || entry.alias === key, "parent", "replied");
    this.parentAnswered(parentAgentId, settled.map((entry) => entry.messageId));
  }

  /** The parent's reaction landed on a message (a full id or an 8+ character prefix): a person's message waiting for an answer is settled. */
  noteParentReacted(parentAgentId: string, messageId: string): void {
    const id = messageId.trim().toLowerCase();
    if (!id) return;
    const settled = this.events.settle(parentAgentId, (entry) => entry.messageId.toLowerCase() === id || (id.length >= 8 && entry.messageId.toLowerCase().startsWith(id)), "parent", "reacted");
    this.parentAnswered(parentAgentId, settled.map((entry) => entry.messageId));
  }

  /**
   * The parent answered these while a Worker of it still held them: that
   * Worker no longer hands them back (its wait ends, they are no longer
   * unanswered), so no `handed_to_parent` follows the `human_settled`.
   */
  private parentAnswered(parentAgentId: string, messageIds: readonly string[]): void {
    if (messageIds.length === 0) return;
    const ids = new Set(messageIds);
    for (const worker of this.workersOf(parentAgentId)) {
      if (worker.ending) continue;
      let changed = false;
      for (const id of ids) {
        const watch = worker.answerWatch.get(id);
        if (watch) {
          clearTimeout(watch.timer);
          worker.answerWatch.delete(id);
          changed = true;
        }
      }
      const before = worker.deliveries.unanswered.length;
      worker.deliveries.unanswered = worker.deliveries.unanswered.filter((delivery) => !ids.has(delivery.message.message_id ?? ""));
      if (changed || worker.deliveries.unanswered.length !== before) {
        this.persistUnfinished(worker);
        this.trace("daemon.worker.parent_answered", worker, { count: ids.size });
      }
    }
  }

  /**
   * core.ts `agent:deliver`, before the parent's host: what becomes of a
   * delivery of a conversation delegated to one of the parent's Workers
   * (`DelegatedDelivery`). Null: not delegated, the parent's as before.
   */
  deliverDelegated(parentAgentId: string, message: AgentMessage, context: AgentDeliveryContext = {}): DelegatedDelivery | null {
    // An app's notice on an item a Worker follows (`raft worker follow`) is that Worker's too.
    const appItem = thirdPartyEventInboxItemTarget(message)?.target ?? null;
    const name = this.delegations.holderOf(parentAgentId, formatAgentMessageVisibleTarget(message))
      ?? this.delegations.holderOfAppItem(parentAgentId, appItem)
      ?? this.relatedHolder(parentAgentId, message, appItem);
    if (!name) return null;
    const worker = this.workers.get(workerKey(parentAgentId, name));
    if (!worker) {
      // A delegation outlived its Worker (a bug: both go in `end`'s first step). It ends here, and the
      // delivery is not acked: the Server's next send of it reaches the parent.
      this.delegations.removeWorker(parentAgentId, name);
      logger.error(`[Worker ${parentAgentId}#worker:${name}] delegation without its Worker ended (worker_missing); delivery left to the Server's re-send`);
      this.deps.recordEvent?.("daemon.worker.delegation_ended", { agentId: parentAgentId, worker: name, reason: "worker_missing", messageId: message.message_id }, "error");
      return { kind: "held_back", worker: name, reason: "worker_missing" };
    }
    // What its followed item's notice said last (a PR's checks, its merge): its end item says it.
    const last = appItem ? followedItemLastOf(message) : null;
    if (appItem && last) this.delegations.setAppItemLast(parentAgentId, name, appItem, last);
    // Nothing is handed to a Worker before it took its brief: a start that fails hands out nothing.
    if (worker.info.state !== "running") return { kind: "held_back", worker: name, reason: "worker_starting" };
    if (context.mentionDelivery) context.onMentionTransition?.("daemon_received", "accepted");
    const id = message.message_id;
    const queued = id ? [...worker.deliveries.queue, ...worker.deliveries.inFlight, ...worker.deliveries.inTurn].find((delivery) => delivery.message.message_id === id) : undefined;
    if (queued) {
      // A Server re-send of one it holds.
      if (context.mentionDelivery) context.onMentionTransition?.("daemon_pending", "coalesced");
    } else if (id && worker.deliveries.taken.has(id)) {
      // Already handed over and finished: told, never sent again.
      if (context.mentionDelivery) context.onMentionTransition?.("daemon_drained", "accepted");
      context.onMentionAck?.();
    } else {
      if (id) worker.deliveries.taken.add(id);
      collectShown(message, worker.shown);
      const eventId = message.third_party_event?.id;
      if (appItem && typeof eventId === "string" && eventId) {
        worker.appEvents.add(eventId.toLowerCase());
        // Handed to the Worker: read, as the parent's (the Server does not send it again, and pushes the item's next notice).
        try {
          (this.deps.reportThirdPartyEventsDelivered ?? reportWorkerThirdPartyEventsDelivered)(parentAgentId, [eventId]);
        } catch (error) {
          logger.warn(`[Worker ${worker.info.key}] app event delivery report failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const alias = this.learnAlias(worker, message);
      const via = this.deliveredVia(worker, { message, context });
      worker.deliveries.queue.push({ message, context });
      worker.info.routed += 1;
      if (id && MESSAGE_ID_PATTERN.test(id)) {
        const sender = message.sender_type === "human" ? "human" as const : message.sender_type === "system" ? "system" as const : "agent" as const;
        this.emit(worker, "delivered", { messageId: id, sender, via });
      }
      // The conversation it came in, as the Worker holds it (its first when none of its holdings has that name: an app item's notice).
      const heldIn = this.holdingOfMessage(worker, message).target;
      // The person it waits for there answered: it waits no more.
      const waited = worker.waitingFor.get(heldIn);
      // A sender the Server marks as not a live account is not the one it waits for: that name is no one's handle now.
      if (waited && message.sender_name && message.sender_no_current_handle !== true && `@${message.sender_name}`.toLowerCase() === waited.who.toLowerCase()) {
        worker.waitingFor.delete(heldIn);
        this.syncWaitingFor(worker);
      }
      // A person's explicit stop interrupts its turn at once; it reads the message next and ends itself (its frame says how).
      if (message.sender_type === "human" && typeof message.content === "string" && isWorkerStopMessage(message.content) && worker.session && worker.session.status().value.kind !== "idle") {
        this.trace("daemon.worker.stop_word_interrupt", worker, { messageId: id });
        worker.deliveries.interruptTurn(worker.session);
        worker.deliveries.pendingAbort = null;
      }
      this.persistUnfinished(worker);
      // The task conversation's status lines: the last one says whether someone closed the task (its end item says so).
      const task = this.fullHeld(worker).find((object) => object.kind === "task" && object.target === requestTargetKey(formatAgentMessageVisibleTarget(message)));
      if (task) {
        const line = taskClosingLifecycleLine(message);
        if (line) worker.lastStatusLineClosed.set(task.target, line.closed);
      }
      this.trace("daemon.worker.delivery_taken", worker, { messageId: id, queued: worker.deliveries.queue.length });
      // A person's message while a turn runs: put into that turn where the runtime can (drain), and handed back
      // to the parent if the Worker has not answered it in time.
      // A stop word is an instruction to the Worker, not a question: nothing to answer, never handed back.
      const stopWord = typeof message.content === "string" && isWorkerStopMessage(message.content);
      // The wait runs from its arrival, whether a turn runs now or the Worker is idle, and outlives the turn that reads it.
      if (id && message.sender_type === "human" && !stopWord) this.watchAnswer(worker, id, heldIn);
      if (id && message.sender_type === "human" && !stopWord) {
        this.events.waitStart({
          agentId: parentAgentId, object: heldIn, ...(alias ? { alias } : {}),
          ...(typeof message.channel_id === "string" && message.channel_id ? { channelId: message.channel_id } : {}),
          ...(typeof message.parent_channel_id === "string" && message.parent_channel_id ? { parentChannelId: message.parent_channel_id } : {}),
          // Only a person's handle that reads as one (the snapshot's `from` pattern), and only of a live account:
          // a sender the Server marked `sender_no_current_handle` is named by no handle (the fixed word of
          // formatAgentFormerSender holds a space, which `from` cannot carry), so the wait names no one.
          ...(message.sender_no_current_handle !== true && typeof message.sender_name === "string" && WORKER_STOPPED_BY_PATTERN.test(message.sender_name) ? { from: message.sender_name } : {}),
          messageId: id, sinceMs: this.now(), holder: name, launchId: worker.launchId, worker: name,
        });
      }
      if (message.sender_type === "human" && !stopWord) worker.deliveries.unanswered.push({ message, context });
      void this.drain(worker);
    }
    return { kind: "taken", worker: name };
  }

  /**
   * Drop or update unshown queued messages on this parent's Workers (and in the
   * parent's pending hand-back queue) when the server purges a channel or a
   * deleted/edited message.
   */
  purgeInboxMessages(parentAgentId: string, request: AgentInboxPurgeRequest): AgentInboxPurgeResult {
    const filter = normalizeAgentInboxPurgeFilter(request);
    if (filter.isEmpty) return { removedCount: 0, updatedCount: 0 };
    let removedCount = 0;
    let updatedCount = 0;
    for (const worker of this.workers.values()) {
      if (worker.info.parentAgentId !== parentAgentId) continue;
      const mutated = worker.deliveries.mutate(filter);
      removedCount += mutated.removedCount;
      updatedCount += mutated.updatedCount;
      for (const id of new Set([...mutated.droppedMessageIds, ...filter.messageIds])) {
        const watch = worker.answerWatch.get(id);
        if (watch) {
          clearTimeout(watch.timer);
          worker.answerWatch.delete(id);
        }
      }
      if (mutated.dirty) this.persistUnfinished(worker);
    }
    const handBack = this.parentInbox.mutateHandBack(parentAgentId, filter);
    return {
      removedCount: removedCount + handBack.removedCount,
      updatedCount: updatedCount + handBack.updatedCount,
    };
  }

  setServerDisconnected(disconnected: boolean): void {
    if (this.serverDisconnected === disconnected) return;
    this.serverDisconnected = disconnected;
    if (disconnected) return;
    for (const worker of this.workers.values()) {
      if (this.reconnectRevalidatingParents.has(worker.info.parentAgentId)) continue;
      if (!worker.ending && worker.info.state === "running" && worker.deliveries.queue.length > 0) {
        void this.drain(worker);
      }
    }
  }

  setReconnectRevalidating(parentAgentId: string, active: boolean): void {
    if (active) {
      this.reconnectRevalidatingParents.add(parentAgentId);
      return;
    }
    this.reconnectRevalidatingParents.delete(parentAgentId);
    if (this.serverDisconnected) return;
    for (const worker of this.workers.values()) {
      if (worker.info.parentAgentId !== parentAgentId) continue;
      if (!worker.ending && worker.info.state === "running" && worker.deliveries.queue.length > 0) {
        void this.drain(worker);
      }
    }
  }

  listHeldInboxMessages(parentAgentId: string): readonly AgentMessage[] {
    const held: AgentMessage[] = [];
    for (const worker of this.workers.values()) {
      if (worker.info.parentAgentId !== parentAgentId) continue;
      held.push(...worker.deliveries.listHeldMessages());
    }
    held.push(...this.parentInbox.listHandBackMessages(parentAgentId));
    return held;
  }

  getAgentsWithHeldInboxMessages(): string[] {
    const ids = new Set<string>(this.parentInbox.parentIdsWithHandBack());
    for (const worker of this.workers.values()) {
      if (worker.deliveries.listHeldMessages().length > 0) {
        ids.add(worker.info.parentAgentId);
      }
    }
    return [...ids];
  }

  /** A message of one of its task conversations names it as a thread too: that name is that task holding's (for a reply addressed by it). */
  private learnAlias(worker: HostedWorker, message: AgentMessage): string | null {
    const key = requestTargetKey(formatAgentMessageVisibleTarget(message));
    const task = this.fullHeld(worker).find((object) => object.kind === "task" && object.target === key);
    if (!task) return null;
    const thread = requestTargetKey(formatAgentMessageThreadTarget(message));
    // Only a whole thread form (`#general:` from a delivery without its thread's name is none).
    if (!thread || !isThreadVisibleTarget(thread) || !threadFormParts(thread) || thread === task.target) return null;
    worker.objectAliases.set(thread, task.target);
    return thread;
  }

  /** The objects of the Worker's full holdings, in the order it took them. */
  private fullHeld(worker: HostedWorker): DelegationObject[] {
    return this.delegations.holdingsOf(worker.info.parentAgentId, worker.info.name).flatMap((holding) => (holding.mode === "full" ? [holding.object] : []));
  }

  /** The full holding a delivered message is of (by its conversation's name), or the Worker's first (an app item's notice, a related one). */
  private holdingOfMessage(worker: HostedWorker, message: AgentMessage): DelegationObject {
    return heldObjectOf(this.fullHeld(worker), message) ?? worker.info.object;
  }

  /** `WorkerInfo.waitingFor`: the newest of its holdings' waits. */
  private syncWaitingFor(worker: HostedWorker): void {
    worker.info.waitingFor = [...worker.waitingFor.values()].reduce<{ who: string; since: string } | null>((newest, each) => (!newest || each.since >= newest.since ? each : newest), null);
  }

  /** How a delivery the Worker takes now is routed (its `delivered` event): a turn of its own, into the running turn, or behind it. */
  private deliveredVia(worker: HostedWorker, delivery: WorkerDelivery): "new_turn" | "steered" | "queued" {
    const session = worker.session;
    if (!session) return "queued";
    const status = session.status().value;
    if (status.kind === "idle") return worker.deliveries.prompting || worker.deliveries.queue.length > 0 ? "queued" : "new_turn";
    if (status.kind === "running" && needsNow(delivery) && !worker.deliveries.interruptedTurnOpen && planOarDelivery(worker.launch, session).action === "busy_steer") return "steered";
    return "queued";
  }

  /**
   * A message of the thread a task was asked in, while that task is with one
   * of the parent's Workers: it stays the parent's (the person asked there),
   * with a line naming the Worker and how to pass it on. Unchanged otherwise.
   */
  withSourceLine(parentAgentId: string, message: AgentMessage): AgentMessage {
    try {
      const source = this.delegations.sourceOf(parentAgentId, formatAgentMessageVisibleTarget(message));
      return source ? { ...message, worker_source: source } : message;
    } catch {
      return message;
    }
  }

  /**
   * Whether the message is of a conversation delegated to one of the
   * parent's Workers. Read-only (a start's own inputs are filtered by it,
   * never delivered), and never throws.
   */
  isDelegated(parentAgentId: string, message: AgentMessage): boolean {
    try {
      return this.delegations.holderOf(parentAgentId, formatAgentMessageVisibleTarget(message)) !== null;
    } catch {
      return false;
    }
  }

  /**
   * What the proxy scopes a request by (workerScope.ts), from the
   * registration that sent it: a Worker's registration (owned by its Worker
   * key) gets its Worker's view, null once that Worker is gone; any other is
   * its agent's, which may be a parent.
   */
  scopeFor(owner: string, agentId: string): { worker: WorkerScopeView | null } | { parent: ParentScopeView } {
    if (owner === agentId) return { parent: this.parentScopeView(agentId) };
    const worker = this.workers.get(owner as WorkerKey);
    // One that ended itself keeps its process until its turn ends; its token is told it has ended.
    if (!worker || worker.ending || worker.info.parentAgentId !== agentId) return { worker: null };
    const key = worker.info.key;
    // What it holds now (read for this request: a holding taken or given back since applies at once).
    const holdings = this.delegations.holdingsOf(worker.info.parentAgentId, worker.info.name)
      .map((holding): WorkerScopeHolding => (holding.mode === "full" ? { mode: "full", object: holding.object } : { mode: "post", object: holding.object }));
    const targets = this.delegations.scopeOfWorker(worker.info.parentAgentId, worker.info.name);
    const idMatcher = (messageId: string) => {
      const id = messageId.trim().toLowerCase();
      return (seen: string) => id.length > 0 && (seen.toLowerCase() === id || (id.length >= 8 && seen.toLowerCase().startsWith(id)));
    };
    return {
      worker: {
        holdings,
        workerName: worker.info.name,
        parentHandle: worker.info.parentHandle,
        followsAppItem: (target) => this.delegations.appItemsOf(worker.info.parentAgentId, worker.info.name).includes(target.trim() as AppItemTarget),
        wasHandedAppEvent: (eventId) => {
          const id = eventId.trim().toLowerCase();
          if (!id) return false;
          return [...worker.appEvents].some((seen) => seen === id || (id.length >= 8 && seen.startsWith(id)));
        },
        sawMessageInScope: (messageId) => {
          const matches = idMatcher(messageId);
          if ([...worker.deliveries.taken].some(matches)) return true;
          return targets.some((target) => [...(this.ledger.getMessageIdSet(key, target) ?? [])].some(matches));
        },
        sawArtifact: (id) => worker.shown.artifacts.has(id.toLowerCase()),
        sawAttachment: (id) => worker.shown.attachments.has(id.trim().toLowerCase()),
        ownCard: (messageId) => [...worker.cards].some(idMatcher(messageId)),
        recordShown: (responseText) => collectShownInResponse(responseText, worker.shown),
        recordArtifact: (id) => { const artifact = shownArtifactKey(id); if (artifact) worker.shown.artifacts.add(artifact); },
        recordCard: (messageId) => { worker.cards.add(messageId); },
      },
    };
  }

  /**
   * Phase 2c (`end --stopped-by @<who>`): the end item, "closed the task"
   * when the last status line the Worker was handed closed it.
   */
  stoppedByEndItem(parentAgentId: string, name: WorkerName, who: string, note: string, handedBack: number): WorkerInboxItemText | null {
    const worker = this.workers.get(workerKey(parentAgentId, name));
    if (!worker) return null;
    const object = objectName(this.fullHeld(worker)[0] ?? worker.info.object);
    return formatWorkerStoppedByItem({ worker: name, object, who, closedTask: this.closedTask(worker), note, handedBack });
  }

  /**
   * Whether the `--stopped-by` item says the task was closed: the last status
   * line its first conversation was handed, when that is a task (the item
   * names it); else (#22 follow-up: a task held after a thread) whether one of
   * its tasks was closed. With one task, that task's, as before.
   */
  private closedTask(worker: HostedWorker): boolean {
    const held = this.fullHeld(worker);
    const first = held[0] ?? worker.info.object;
    if (first.kind === "task") return worker.lastStatusLineClosed.get(first.target) ?? false;
    return held.some((object) => object.kind === "task" && worker.lastStatusLineClosed.get(object.target) === true);
  }

  /** An ended Worker's object and parent (this run only), for what its token is told if used after. */
  endedWorker(key: string): { object: string; objects: string[]; parentHandle: string } | null {
    return this.endedWorkers.get(key) ?? null;
  }

  private parentScopeView(parentAgentId: string): ParentScopeView {
    return {
      holderOf: (target) => this.parentHolderOf(parentAgentId, target),
      sourceOf: (target) => {
        const key = requestTargetKey(target);
        return key ? this.delegations.sourceOf(parentAgentId, key) : null;
      },
      hasReply: (object) => (this.parentReplies.get(`${parentAgentId}\u0000${object}`) ?? 0) > 0,
      useReply: (object) => { if (this.takeParentReply(parentAgentId, object)) this.parentRepliesUsed.add(`${parentAgentId}\u0000${object}`); },
      replyUsed: (object) => this.parentRepliesUsed.has(`${parentAgentId}\u0000${object}`),
      holderOfThreadForm: (target) => {
        // A thread short id may be cut to 6 characters: a prefix of the alias's (8) in the same container names it.
        const wanted = threadFormParts(requestTargetKey(target));
        if (!wanted || wanted.shortId.length < 6) return null;
        for (const each of this.workersOf(parentAgentId)) {
          if (each.ending) continue;
          for (const [alias, task] of each.objectAliases) {
            const known = threadFormParts(alias);
            if (known !== null && known.container === wanted.container && known.shortId.startsWith(wanted.shortId)) return this.parentHolderOf(parentAgentId, task);
          }
        }
        return null;
      },
      heldByWorker: (name) => {
        const parsed = parseWorkerName(name.trim().toLowerCase());
        const worker = parsed ? this.workers.get(workerKey(parentAgentId, parsed)) : undefined;
        if (!parsed || !worker) return null;
        return this.delegations.holdingsOf(parentAgentId, parsed).flatMap((holding) => (holding.mode === "full" ? [holding.object.target] : []));
      },
    };
  }

  /**
   * An app's notice about what a Worker opened there (Stamp's PR, created with
   * the Worker's `RAFT_CONVERSATION`): the Server names that conversation
   * (`third_party_event.related_target`, only one this agent can open). The
   * Worker of this agent that holds exactly it follows the item from now on,
   * as `raft worker follow` would (its later notices, its end item, `raft
   * worker list`); one that follows the cap's worth already still gets this one.
   * Null: no item, no such conversation, or no Worker holds it (the parent's).
   */
  private relatedHolder(parentAgentId: string, message: AgentMessage, appItem: string | null): WorkerName | null {
    const related = thirdPartyEventRelatedTarget(message);
    const item = appItem ? parseAppItemTarget(appItem) : null;
    if (!related || !item) return null;
    const name = this.delegations.holderOf(parentAgentId, requestTargetKey(related));
    if (!name) return null;
    const worker = this.workers.get(workerKey(parentAgentId, name));
    if (worker && !worker.ending) {
      const claim = this.delegations.claimAppItem(parentAgentId, name, item);
      this.trace("daemon.worker.app_item_followed", worker, { outcome: claim.ok ? (claim.already ? "already" : "followed") : claim.reason, via: "related_target" });
      if (claim.ok && !claim.already) this.changed();
    }
    return name;
  }

  /** The Worker holding this conversation (`ParentScopeView.holderOf`). */
  private parentHolderOf(parentAgentId: string, target: string): ReturnType<ParentScopeView["holderOf"]> {
    // An app item a Worker follows shows as with that Worker too (its notices go there).
    const name = this.delegations.holderOf(parentAgentId, requestTargetKey(target)) ?? this.delegations.holderOfAppItem(parentAgentId, target.trim());
    if (!name) return null;
    // The holding of that name (an app item's: the Worker's first).
    const held = this.delegations.holdingsOf(parentAgentId, name).flatMap((holding) => (holding.mode === "full" ? [holding.object.target] : []));
    const object = held.find((each) => each === canonicalTarget(requestTargetKey(target))) ?? held[0];
    if (!object) return null;
    const progress = this.progressOf(parentAgentId, name);
    const at = progress ? Date.parse(progress.createdAt) : Number.NaN;
    return {
      worker: name,
      object,
      progress: progress ? { text: progress.text, ageMs: Number.isNaN(at) ? 0 : Math.max(0, this.now() - at) } : null,
    };
  }

  /** `unreadSummary` (target -> count) without the parent's delegated conversations. */
  withoutDelegatedTargets(parentAgentId: string, unreadSummary: Record<string, number> | undefined): Record<string, number> | undefined {
    if (!unreadSummary) return unreadSummary;
    if (!this.delegations.list(parentAgentId).length) return unreadSummary;
    return Object.fromEntries(Object.entries(unreadSummary).filter(([target]) => this.delegations.holderOf(parentAgentId, target) === null));
  }

  /**
   * The parent's launch was given up (OarAgentHost `onAgentReleased`): its
   * credential is gone, so are its Workers. A stop stops them; any other end
   * of its session takes them back (`parent_restarted`).
   */
  parentReleased(parentAgentId: string, release: AgentRelease): void {
    const moveDeadline = this.movingParents.get(parentAgentId) ?? null;
    const reason: WorkerEndReason = this.shuttingDown ? "daemon_shutdown" : moveDeadline !== null ? "parent_moved" : release.cause === "stopped" ? "stopped" : "parent_restarted";
    for (const worker of this.workersOf(parentAgentId)) {
      if (moveDeadline !== null) worker.moveDeadline = moveDeadline;
      void this.ending.stop(worker, { kind: "other", reason, parentRelease: release.reason }).ended;
    }
  }

  /**
   * S-8: the running parent took a new config (OarAgentHost
   * `onAgentConfigTaken`: an `agent:config` push or a rebound start). Its own
   * session keeps its old access until it restarts once idle, and its live
   * Workers keep it from being idle; so a Codex access choice it gained
   * (Auto, or this Computer's Codex config; `restrictingCodexAccess`, the
   * rule a start and `raft proc` use) ends at once every Worker that runs
   * outside it: one on another runtime, or one on Codex launched with
   * another access (All Access, or the other choice). The rest run on; with
   * no choice, nothing ends. Each end is a normal one: its end item says why,
   * and what it held goes back to the parent.
   */
  parentConfigChanged(parentAgentId: string, config: AgentConfig): void {
    const access = restrictingCodexAccess(config.runtime, runtimeConfigCodexAccess(hydrateRuntimeConfig(config)));
    if (!access) return;
    for (const worker of this.workersOf(parentAgentId)) {
      if (worker.ending) continue;
      if (!worker.crossRuntime && runtimeConfigCodexAccess(hydrateRuntimeConfig(worker.launchConfig)) === access) continue;
      this.trace("daemon.worker.codex_access_end", worker, { codex_access: access, cross_runtime: worker.crossRuntime });
      void this.ending.stop(worker, { kind: "other", reason: "codex_access_changed" }).ended;
    }
  }

  /** Parents being moved to another Computer (their stop is the move's), by the time their Workers' ends must be done. */
  private readonly movingParents = new Map<string, number>();

  /**
   * The move's stop step (core.ts `stopMovingAgent`): the parent is about to
   * be stopped because it moves to another Computer. Its Workers then end
   * `parent_moved` (not `stopped`), and each end (its dispose, its repos'
   * read, its item, its kept directory) is done within `maxMs` from now.
   * `endWorkersForMove` waits for them; `parentMoveCancelled` undoes this
   * when the stop did not happen.
   */
  parentMoving(parentAgentId: string, maxMs: number): void {
    const deadline = this.now() + Math.max(0, maxMs);
    this.movingParents.set(parentAgentId, deadline);
    for (const worker of this.workersOf(parentAgentId)) worker.moveDeadline = Math.min(worker.moveDeadline ?? deadline, deadline);
  }

  parentMoveCancelled(parentAgentId: string): void {
    this.movingParents.delete(parentAgentId);
  }

  /**
   * Ends what is left of the moving parent's Workers (`parent_moved`; one
   * ending already goes on with its own end, cut to the deadline) and waits
   * for every end, at most until the deadline `parentMoving` set (and a
   * little past it, for the item to be written). Before the workspace is
   * packed: a kept `workers-ended/<name>` moves with it. `timedOut`: an end
   * was still under way (its process may still be going; its item and
   * directory are written when it finishes).
   */
  async endWorkersForMove(parentAgentId: string): Promise<{ count: number; timedOut: boolean; waitedMs: number }> {
    const startedMs = this.now();
    const deadline = this.movingParents.get(parentAgentId) ?? startedMs;
    const workers = this.workersOf(parentAgentId);
    const ends = workers.map((worker) => {
      worker.moveDeadline = Math.min(worker.moveDeadline ?? deadline, deadline);
      return this.ending.end(worker, { kind: "other", reason: "parent_moved" }).finally(() => { worker.endSettled = true; });
    });
    let timer: NodeJS.Timeout | undefined;
    const timedOut = ends.length > 0 && await Promise.race([
      Promise.all(ends).then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), Math.max(0, deadline - this.now()) + MOVE_END_ITEM_GRACE_MS); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
    // What an end still under way writes from now on (its kept directory, its item) is not in the pack.
    if (timedOut) for (const worker of workers) if (!worker.endSettled) worker.moveLate = true;
    this.movingParents.delete(parentAgentId);
    return { count: workers.length, timedOut, waitedMs: Math.max(0, this.now() - startedMs) };
  }

  /**
   * The move's stop step, its Workers ended (core.ts `stopMovingAgent`):
   * what they handed back, the parent's unread Worker items and the notes go
   * into its workspace, so they move with it (workerMovedHandBack.ts).
   */
  packHandBackForMove(parentAgentId: string): MovedCounts {
    return packHandBackForMove(this.deps.dataDir, parentAgentId, this.parentInbox);
  }

  /**
   * `agent:start`, before the server's end reports: what a move packed in the
   * workspace is back in the parent's record, for the start's flush to hand
   * over (the items first, then the deliveries).
   */
  adoptMovedHandBack(parentAgentId: string): MovedCounts {
    const adopted = adoptMovedHandBack(this.deps.dataDir, parentAgentId, this.parentInbox);
    if (movedTotal(adopted) > 0) {
      this.deps.recordEvent?.("daemon.worker.moved_hand_back_adopted", { agentId: parentAgentId, count: adopted.handBack, items_count: adopted.items, notes_count: adopted.notes });
      if (adopted.items > 0) this.deps.onParentItem?.(parentAgentId);
      this.deps.onHandBack?.(parentAgentId);
    }
    return adopted;
  }

  /** The parent's running Workers, for its idle status line (`Idle · w1 working on #eng:#7 since 09:40Z`). */
  runningWorkersOf(parentAgentId: string): Array<{ name: string; object: string; since: string }> {
    return this.workersOf(parentAgentId)
      .filter((worker) => worker.info.state === "running" && !worker.ending)
      .map((worker) => ({ name: worker.info.name, object: objectName(worker.info.object), since: new Date(worker.info.since).toISOString() }));
  }

  /** A `raft worker start` was refused (`daemon.worker.start_refused`): its code, and what was asked for. */
  noteStartRefused(parentAgentId: string, code: WorkerStartRefusalCode, objectKind: "task" | "thread" | "none"): void {
    this.deps.recordEvent?.("daemon.worker.start_refused", { agentId: parentAgentId, code, object_kind: objectKind }, "ok");
  }

  /** The parent's Workers that hold an object (starting ones too, not ending ones), for the idle task reminder. */
  holdingWorkersOf(parentAgentId: string): Array<{ name: string; object: string; since: string }> {
    return this.workersOf(parentAgentId)
      .filter((worker) => !worker.ending)
      .map((worker) => ({ name: worker.info.name, object: objectName(worker.info.object), since: new Date(worker.info.since).toISOString() }));
  }

  /** The parent's live Workers (starting ones included): while any, the parent is not idle. */
  liveWorkerCount(parentAgentId: string): number {
    return this.workersOf(parentAgentId).length;
  }

  /** Of liveWorkerCount, those on another runtime's sign-in (agentIdle.ts `crossRuntimeWorkers`). */
  liveCrossRuntimeWorkerCount(parentAgentId: string): number {
    return this.workersOf(parentAgentId).filter((worker) => worker.crossRuntime).length;
  }

  /** The daemon stops: every Worker ends (none is restored at the next start). */
  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all([...this.workers.values()].map((worker) => this.ending.end(worker, { kind: "other", reason: "daemon_shutdown" })));
    // Their `ended` events and the waiting list, on disk for the next start; nothing is written after.
    this.events.stop();
  }

  private workersOf(parentAgentId: string): HostedWorker[] {
    return [...this.workers.values()].filter((worker) => worker.info.parentAgentId === parentAgentId);
  }

  /**
   * #45 (Tenny ecf3fa74): its `--cwd` checked again where it is used, since the start's check ran once and the
   * directory can be replaced afterwards (by a link to anywhere): the same real path, and for a parent whose writes
   * are limited (as `parentLimitedTo` decides now; the start's limit when the parent is not running), still inside
   * its workspace. False: it is ending, `cwd_gone` (nothing there) or `cwd_moved`.
   */
  private cwdStillChecked(worker: HostedWorker): boolean {
    const stored = worker.info.cwd;
    if (!stored || worker.ending) return !worker.ending;
    const parent = this.deps.parent(worker.info.parentAgentId);
    const still = workerCwdStill(stored, (parent ? this.parentLimitedTo(parent) : null) ?? worker.cwdLimitedTo);
    if (still.kind === "ok") return true;
    if (still.kind === "moved") worker.cwdMovedTo = still.now;
    void this.ending.end(worker, { kind: "other", reason: still.kind === "gone" ? "cwd_gone" : "cwd_moved" });
    return false;
  }

  private async launch(worker: HostedWorker, parent: WorkerParentLaunch, brief: string): Promise<void> {
    const { signal } = worker.abort;
    // #45: never a session in a --cwd that changed since the start's check (the gap before its first launch).
    if (!this.cwdStillChecked(worker)) throw new Error("its --cwd changed before its launch");
    // What it holds as it launches: its start's conversation, or none (#22).
    const launchHeld = this.fullHeld(worker);
    // `RAFT_CONVERSATION` (Stamp records it on a PR it opens): its only full holding. The runtime's environment
    // is set once, here, and every process the runtime starts inherits it, so a holding taken or given back
    // later cannot change it (docs/contracts/worker-holdings.md, "RAFT_CONVERSATION").
    const only = launchHeld.length === 1 ? objectName(launchHeld[0]!) : null;
    const launchConversation = only && /^(#|dm:@)/u.test(only) ? only : null;
    const config = withLocalRuntimeContext(
      // Never the parent's session: a Worker starts its own.
      { ...worker.launchConfig, sessionId: null },
      parent.agentId,
      worker.info.workingDirectory,
    );
    const ctx: SpawnContext = {
      agentId: parent.agentId,
      worker: {
        key: worker.info.key,
        cliStateDir: path.join(workerStateDir(this.deps.dataDir, parent.agentId, worker.info.name), "cli-state"),
        // Where an app (Stamp) records its notices about what the Worker opens belong
        // (deliverDelegated routes them back here). The Server takes `#...` and `dm:@...` only.
        // #22: only its one conversation; a Worker that starts holding none gets none (never a guess).
        // It is the runtime's environment, fixed for the session: see `launchConversation`.
        ...(launchConversation ? { conversation: launchConversation } : {}),
        // #22 part 6b: every Worker's, whatever it holds; the file follows its holdings (writeConversationFile).
        conversationFile: workerConversationFile(this.deps.dataDir, parent.agentId, worker.info.name),
      },
      config,
      // Its own standing prompt: Raft's CLI cut to what its proxy allows (workerPrompt.ts); the frame and brief are its first input.
      // #22 part 7: it names no conversation (its holdings change while it runs); the start's are in the frame.
      standingPrompt: workerStandingPrompt({ parentHandle: parent.launchConfig.name }),
      prompt: brief,
      workingDirectory: worker.info.workingDirectory,
      // #40 --cwd: only where the session (or process) starts, and Codex Auto's writable roots; every file of Raft's stays in its own directory.
      ...(worker.info.cwd ? { sessionCwd: worker.info.cwd } : {}),
      slockCliPath: this.deps.slockCliPath,
      daemonApiKey: this.deps.daemonApiKey,
      daemonVersion: this.deps.daemonVersion,
      computerVersion: this.deps.computerVersion,
      slockHome: this.deps.slockHome,
      launchId: worker.launchId,
      processInstanceId: randomUUID(),
      launchSignal: signal,
      // The Worker's own inbox coordinator: its reads and sends go by its own ledger and queue.
      agentCredentialProxyInboxCoordinator: this.coordinatorFor(worker, parent),
    };
    const launch = withOarOomPreference(
      withOarRecordRetention(await this.prepareLaunch(ctx)),
      path.join(this.deps.slockHome ?? resolveRaftHome(), "oar-launch"),
      this.deps.platform,
    );
    worker.launch = {
      busyDelivery: launch.busyDelivery,
      ...(launch.promptFirst ? { promptFirst: launch.promptFirst } : {}),
    };
    // #33: no native carrier, so a compaction drops the standing prompt with the first input: sent again after one.
    worker.restand = launch.standingPromptInFirstInput === true && ctx.standingPrompt ? ctx.standingPrompt : null;
    this.checkpoint(worker);
    const open = (targetLaunch: typeof launch) => {
      const attempt = () => {
        this.checkpoint(worker);
        // #45: again as the session opens (after the awaits above, and on each retry of the open).
        if (!this.cwdStillChecked(worker)) throw new Error("its --cwd changed before its launch");
        return this.openSession(targetLaunch);
      };
      return targetLaunch.openGate ? targetLaunch.openGate(attempt, signal) : attempt();
    };
    let session: Session;
    try {
      session = await open(launch);
    } catch (error) {
      this.checkpoint(worker);
      if (!isGrokUnsupportedEffortError(launch.runtimeId, launch, error)) throw error;
      const requestedEffort = launch.options.effort;
      const { effort: _omittedEffort, ...optionsWithoutEffort } = launch.options;
      logger.info(`[Worker ${worker.info.key}] Grok does not advertise a thought_level option; retrying OAR open without effort=${requestedEffort}`);
      session = await open({ ...launch, options: optionsWithoutEffort });
    }
    worker.session = session;
    // Reconciler step 5: its runtime is recorded for the orphan sweep under its own key.
    this.deps.runtimeProcesses?.opened(worker.info.key, worker.launchId);
    this.checkpoint(worker);
    worker.unsubscribe = session.events((event) => {
      if (event.sessionId !== session.id) return;
      // Anything its runtime does, a sub-agent's work too, is a sign of life (`lastEventAt`, quiet).
      worker.activity.quietWatch?.event();
      // Where it runs git, a sub-agent's calls too: its end reads those repos.
      if ((event.kind === "tool_call_started" || event.kind === "tool_call_input") && typeof event.input === "string" && event.input.trim()) this.noteGitDirs(worker, event.input);
      if (event.agentPath.length > 0) return;
      if (event.kind === "turn_ended") this.onTurnEnded(worker, event.seq);
      if (event.kind === "compaction_ended" && event.outcome === "completed") this.onCompacted(worker, session);
      worker.activity.noteActivity(event);
      // What the daemon sees it do (workerObserved.ts): its turns are scanned, its tool calls are its steps.
      if (event.kind === "turn_started") worker.observed.turnStarted();
      else if (event.kind === "turn_ended") worker.observed.turnEnded();
      else if (event.kind === "tool_call_started" && typeof event.tool === "string") worker.observed.noteToolCall(event.tool, event.input, typeof event.callId === "string" ? event.callId : undefined);
      else if (event.kind === "tool_call_ended" && typeof event.callId === "string") worker.observed.noteToolEnded(event.callId);
      // Its whole input, when it came after the start (it names the call's target).
      else if (event.kind === "tool_call_input" && typeof event.callId === "string") worker.observed.noteToolInput(event.callId, event.input);
      // Its no-output clock: a turn starts or ends it; a call's end may be the long build its notice waited for.
      if (event.kind === "turn_started" || event.kind === "turn_ended" || event.kind === "tool_call_ended") worker.noOutput.changed();
      if (event.kind === "exited") {
        worker.exitSignal = exitSignalOf(event.code, event.reason);
        void this.ending.end(worker, { kind: "exited", exitCode: event.code });
      }
    }, { cursor: { sessionId: session.id, afterSeq: -1 } });
    await launch.sessionOpened?.(session);
    this.checkpoint(worker);
    if (launch.firstInputReady) {
      await launch.firstInputReady(session, signal);
      this.checkpoint(worker);
    }
    const firstInput = prependOarFirstInputStandingPrompt(launch, ctx.standingPrompt, brief);
    const outcome = await session.prompt(firstInput, { origin: DELIVERY_ORIGIN });
    this.checkpoint(worker);
    if (outcome.kind === "rejected") throw new Error(`first input rejected: ${outcome.code}`);
  }

  /**
   * A turn ended. Whether one is still open is OAR's own session status, read
   * once its records settle (the event can come before the status moves).
   */
  private onTurnEnded(worker: HostedWorker, turnEndSeq?: number): void {
    setImmediate(() => {
      const status = worker.session?.status().value;
      if (worker.ending || !status || status.kind !== "idle") return;
      // A failed turn handled nothing it was handed (a usage limit, a login, the provider): never settled as handled.
      if (status.lastTurnOutcome?.kind === "failed") return void this.onTurnFailed(worker, status.lastTurnOutcome);
      // #proj-runtime:#125 & #proj-runtime:#148: Antigravity synthetic `⚠` CLI
      // notices and Claude zero-usage empty turns must never settle Worker
      // deliveries as handled.
      if (
        status.lastTurnOutcome?.kind === "completed"
        && (worker.launchConfig.runtime === "antigravity" || worker.launchConfig.runtime === "claude")
        && worker.session
      ) {
        const records = worker.session.records();
        let resolvedSeq = turnEndSeq;
        if (resolvedSeq === undefined) {
          for (let i = records.length - 1; i >= 0; i -= 1) {
            const rec = records[i]!;
            if (rec.kind === "frame" && rec.sessionId === worker.session.id && rec.agentPath.length === 0 && rec.body.events.some((ev) => ev.kind === "turn_ended")) {
              resolvedSeq = rec.seq;
              break;
            }
          }
        }
        if (worker.launchConfig.runtime === "antigravity") {
          const syntheticWarning = resolvedSeq !== undefined ? detectAntigravitySyntheticWarning(records, resolvedSeq) : null;
          if (syntheticWarning) {
            logger.warn(
              `[Worker ${worker.info.key}] Antigravity synthetic warning (classification=${syntheticWarning.classification}, warning_fingerprint=${syntheticWarning.warningFingerprint}, len=${syntheticWarning.textLength}): ${syntheticWarning.localLogText}`,
            );
            this.trace(ANTIGRAVITY_SYNTHETIC_WARNING_EVENT, worker, {
              runtime: worker.launchConfig.runtime,
              model: worker.launchConfig.model,
              classification: syntheticWarning.classification,
              text_length: syntheticWarning.textLength,
              warning_fingerprint: syntheticWarning.warningFingerprint,
            }, "error");
            return void this.onTurnFailed(
              worker,
              syntheticWarning.outcome,
              `antigravity_synthetic_warning:${syntheticWarning.classification}:${syntheticWarning.warningFingerprint}`,
            );
          }
        } else if (worker.launchConfig.runtime === "claude") {
          const claudeEmptyTurn = resolvedSeq !== undefined ? detectOarClaudeZeroUsageEmptyTurn(records, resolvedSeq) : null;
          if (claudeEmptyTurn) {
            logger.warn(
              `[Worker ${worker.info.key}] Claude zero-usage empty turn (host=oar, num_turns=${claudeEmptyTurn.metadata.numTurns}, stop_reason=${claudeEmptyTurn.metadata.stopReason ?? "none"}, result_text_present=${claudeEmptyTurn.metadata.resultTextPresent}): ${claudeEmptyTurn.localLogText}`,
            );
            this.trace(CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT, worker, {
              runtime: worker.launchConfig.runtime,
              model: worker.launchConfig.model,
              ...claudeZeroUsageEmptyTurnTraceAttrs(claudeEmptyTurn.metadata, "oar"),
            }, "error");
            return void this.onTurnFailed(
              worker,
              claudeEmptyTurn.outcome,
              "claude_zero_usage_empty_turn",
            );
          }
        }
      }
      // The aborted turn's own end settles nothing; the next turn that ends (it was handed them again with
      // the stop, and read them) handled them.
      worker.deliveries.turnEnded();
      worker.longTurnSince = null;
      this.persistUnfinished(worker);
      void this.drain(worker);
    });
  }

  /**
   * Its turn failed: what that turn was handed (and what is queued) goes back
   * to the parent unhandled, with an end item that wakes it, and the Worker
   * ends: on the same login the next turn would likely fail the same way.
   */
  private onTurnFailed(worker: HostedWorker, outcome: FailedTurn, traceReasonOverride?: string): void {
    this.trace("daemon.worker.turn_failed", worker, {
      failure: outcome.failure,
      reason: (traceReasonOverride ?? outcome.reason).slice(0, 200),
      ...(outcome.status !== undefined ? { status: outcome.status } : {}),
      ...(outcome.failure === "quota" && resetsAtIso(outcome.resetsAt) ? { resets_at: resetsAtIso(outcome.resetsAt) } : {}),
      in_turn: worker.deliveries.inTurn.length,
      queued: worker.deliveries.queue.length,
    }, "error");
    // The parent's sign-in hit it: its ledger learns, as from its own turn, in the pool of the Worker's own model (its provider may not be the parent's).
    if (outcome.failure === "quota" || outcome.failure === "auth") {
      this.notify(() => this.deps.onWorkerTurnFailed?.(worker.info.parentAgentId, outcome, worker.launchConfig, { crossRuntime: worker.crossRuntime }));
    }
    void this.ending.end(worker, { kind: "turn_failed", failedTurn: outcome });
  }

  /**
   * #raft-airwing-1:#33: a compaction completed on a launch with no native
   * standing-prompt carrier (`worker.restand`). A turn is open and can be
   * steered: the standing prompt goes into it again, after the lead-in, with
   * nothing after it. Idle, or the steer was refused: it goes ahead of the
   * next input (`restandPending`). A launch with a carrier, or a compaction
   * that did not complete, sends nothing.
   */
  private onCompacted(worker: HostedWorker, session: Session): void {
    const standing = worker.restand;
    if (!standing || worker.ending) return;
    const pending = () => {
      if (worker.ending) return;
      worker.restandPending = { since: this.now() };
      this.trace("daemon.worker.compaction_restand", worker, { via: "next_input" });
      // The turn may have ended while the steer was answered, with input waiting: it goes in now, carrying the re-send.
      if (worker.deliveries.queue.length > 0) void this.drain(worker);
    };
    const status = session.status().value;
    if (status.kind !== "running" || !session.steer || worker.deliveries.interruptedTurnOpen || planOarDelivery(worker.launch, session).action !== "busy_steer") return pending();
    session.steer(compactionRestandText(standing), { origin: DELIVERY_ORIGIN }).then(
      (outcome) => {
        if (outcome.kind !== "accepted") return pending();
        this.trace("daemon.worker.compaction_restand", worker, { via: "into_turn" });
      },
      (error: unknown) => {
        logger.warn(`[Worker ${worker.info.key}] standing prompt not steered after a compaction: ${error instanceof Error ? error.message : String(error)}`);
        pending();
      },
    );
  }

  /**
   * The runtime input for `messages`: after a compaction the open turn did not
   * take (`restandPending`), the standing prompt goes ahead of it. `landed`
   * clears that once the input is in, unless another compaction came meanwhile.
   */
  private runtimeInput(worker: HostedWorker): { input: (messages: AgentMessage[]) => string; landed: () => void } {
    const pending = worker.restandPending;
    const standing = pending ? worker.restand : null;
    return {
      input: (messages) => {
        const input = formatConcreteMessagesRuntimeInput(messages, getDriver(worker.info.runtimeId));
        return standing ? withCompactionRestand(standing, input) : input;
      },
      landed: () => {
        if (pending && worker.restandPending === pending) worker.restandPending = null;
      },
    };
  }

  /**
   * Puts what is queued into the running turn (OAR `steer`), in arrival order
   * (an agent's message queued before a person's goes in with it). A refused
   * or failed steer keeps it queued: drained at once when the turn ended
   * meanwhile, else at its end.
   */
  private async steerQueued(worker: HostedWorker, session: Session): Promise<boolean> {
    const runtimeInput = this.runtimeInput(worker);
    // What became of it is handled in `onLanded`, synchronously after the queue's `land`: no end comes in between.
    return worker.deliveries.steer(session, runtimeInput.input, () => Boolean(worker.ending), (steered) => {
      // It ended meanwhile: its end counted them (`unfinished` reads `inFlight`).
      if (steered.kind === "ended") return false;
      if (steered.kind === "refused") {
        const { outcome, failure, landed } = steered;
        this.trace("daemon.worker.steer_rejected", worker, { code: failure !== null ? "threw" : outcome?.kind === "rejected" ? outcome.code : "unknown", count: landed.length });
        if (failure !== null) logger.warn(`[Worker ${worker.info.key}] steer failed: ${failure}`);
        // The turn may have ended while the steer was answered (its end's drain saw `prompting`): drain now.
        if (session.status().value.kind === "idle") void this.drain(worker);
        return false;
      }
      if (steered.kind === "stopped") {
        // A stop word aborted the turn it went into: never that turn's to settle; offered again with the next input.
        this.trace("daemon.worker.input_reoffered", worker, { count: steered.landed.length, why: "stop_word" });
        void this.drain(worker);
        return false;
      }
      const { landed } = steered;
      runtimeInput.landed();
      this.ledger.recordConsumed(worker.info.key, { messages: landed.map((delivery) => delivery.message), source: "worker_delivery_input" });
      for (const delivery of landed) {
        const watch = delivery.message.message_id ? worker.answerWatch.get(delivery.message.message_id) : undefined;
        if (watch) watch.steered = true;
        worker.deliveries.settleMention(delivery);
      }
      this.trace("daemon.worker.input_steered", worker, { count: landed.length });
      this.persistUnfinished(worker);
      // The turn may have ended meanwhile: OAR's status says. What came while the steer was answered goes in now.
      this.onTurnEnded(worker);
      if (worker.deliveries.queue.length > 0) void this.drain(worker);
      return true;
    });
  }

  private watchAnswer(worker: HostedWorker, messageId: string, target: string): void {
    if (worker.answerWatch.has(messageId)) return;
    const since = this.now();
    const timer = setTimeout(() => this.answerOverdue(worker, messageId), this.deps.humanAnswerWaitMs ?? DEFAULT_HUMAN_ANSWER_WAIT_MS);
    timer.unref?.();
    worker.answerWatch.set(messageId, { since, steered: false, timer, target });
  }

  private clearAnswerWatch(worker: HostedWorker): void {
    for (const watch of worker.answerWatch.values()) clearTimeout(watch.timer);
    worker.answerWatch.clear();
  }

  /**
   * A person's message the Worker has not answered in time (no post in its
   * object, no reaction on it, since it arrived): it goes back to the parent
   * (one reply there allowed), and the Worker is told not to answer it. That
   * holds while its turn runs and after the turn that read it ended (the
   * Worker idle): a turn's end is no answer.
   */
  private answerOverdue(worker: HostedWorker, messageId: string): void {
    const watch = worker.answerWatch.get(messageId);
    worker.answerWatch.delete(messageId);
    if (!watch || worker.ending || !worker.session) return;
    // Never hand back or queue a synthetic `fromParent` notice naming sender/messageId
    // while disconnected or awaiting reconnect revalidation: the message stays in
    // `worker.deliveries` for revalidation to drop or refresh.
    if (this.serverDisconnected || this.reconnectRevalidatingParents.has(worker.info.parentAgentId)) return;
    const idle = worker.session.status().value.kind === "idle";
    // Taken from wherever it is (a mention queued or mid-steer settled: the parent has it now); none holds it: nothing to hand back.
    const delivery = worker.deliveries.takeForHandBack(messageId);
    if (!delivery) return;
    const now = this.now();
    const { parentAgentId, name, parentHandle } = worker.info;
    // The conversation it came in, as the Worker holds it: the note, the hand-back and the parent's one reply name that one.
    const object = watch.target;
    const handed: WorkerHandedNote = {
      worker: name,
      object,
      steered: watch.steered,
      waitedMs: Math.max(0, now - watch.since),
      turnMs: idle || worker.activity.turnStartedAt === null ? null : Math.max(0, now - worker.activity.turnStartedAt),
      doing: idle ? null : worker.info.doing ?? null,
      ...(idle ? { idle: true } : {}),
    };
    this.parentInbox.addHandBack(parentAgentId, [{ message: { ...delivery.message, worker_handed: handed }, worker: name, object }]);
    // Its timeline: it waited the full wait (`human_waiting`), then went to the parent.
    this.events.noteWaiting(parentAgentId, messageId);
    this.events.handToParent(parentAgentId, messageId, "overdue", { launchId: worker.launchId, worker: name, sinceMs: watch.since });
    this.allowParentReply(parentAgentId, object);
    this.deps.onHandBack?.(parentAgentId);
    // The Worker is told, with its next input (into the turn where it can steer).
    // Idle, this is its next input (a short turn of its own): it must not answer the person after the parent.
    this.queueFromDaemon(worker, formatWorkerHandedToParentText({
      messageId,
      sender: delivery.message.sender_name ?? null,
      externalSender: parseAgentExternalSender(delivery.message.external_sender),
      former: agentFormerSenderOf(delivery.message),
      parentHandle,
      at: new Date(now),
      waitMs: this.deps.humanAnswerWaitMs ?? DEFAULT_HUMAN_ANSWER_WAIT_MS,
    }));
    this.persistUnfinished(worker);
    this.trace("daemon.worker.handed_to_parent", worker, {
      messageId,
      steered: watch.steered,
      idle,
      wait_ms: handed.waitedMs,
      ...(handed.turnMs !== null ? { turn_ms: handed.turnMs } : {}),
      count: 1,
    });
  }

  /** The parent's other live Workers on tasks from the same source thread as this one's task, oldest first. */
  sharingSourceWith(parentAgentId: string, worker: WorkerName): Array<{ worker: WorkerName; object: string }> {
    return this.delegations.sharingSourceWith(parentAgentId, worker);
  }

  /** A line from the daemon to the Worker, as its parent's (`worker:parent`), with its next input. */
  private queueFromDaemon(worker: HostedWorker, text: string): void {
    const message: AgentMessage = {
      message_id: `worker-daemon-${randomUUID()}`,
      channel_type: "dm",
      channel_name: "parent",
      sender_name: "raft",
      sender_type: "system",
      content: text,
      timestamp: new Date(this.now()).toISOString(),
      display_target: "worker:parent",
    } as AgentMessage & { display_target: string };
    worker.deliveries.queue.push({ message, context: {}, fromParent: true });
    void this.drain(worker);
  }

  private readonly parentReplies = new Map<string, number>();
  /** Objects whose one reply the parent posted (its refusal there says so), until the Worker ends. */
  private readonly parentRepliesUsed = new Set<string>();

  private allowParentReply(parentAgentId: string, object: string): void {
    const key = `${parentAgentId}\u0000${object}`;
    this.parentReplies.set(key, (this.parentReplies.get(key) ?? 0) + 1);
  }

  /** The parent's one reply to a message handed back from this object (`answerOverdue`): used up by a post the Server sent. */
  private takeParentReply(parentAgentId: string, object: string): boolean {
    const key = `${parentAgentId}\u0000${object}`;
    const left = this.parentReplies.get(key) ?? 0;
    if (left <= 0) return false;
    if (left === 1) this.parentReplies.delete(key);
    else this.parentReplies.set(key, left - 1);
    return true;
  }

  private scheduleRetry(worker: HostedWorker, delayMs: number, then: () => void): void {
    if (worker.retry || worker.ending) return;
    worker.retry = setTimeout(() => {
      worker.retry = null;
      if (!worker.ending) then();
    }, delayMs);
    worker.retry.unref?.();
  }

  private scheduleLongTurnRetry(worker: HostedWorker, session: Session, sinceSeq: number): void {
    if (worker.longTurnSince === sinceSeq) return;
    const openedAt = Date.now();
    this.scheduleRetry(worker, this.deps.turnOpenRetryMs ?? DEFAULT_TURN_OPEN_RETRY_MS, () => {
      const now = session.status().value;
      if (now.kind !== "running" || now.sinceSeq !== sinceSeq || worker.deliveries.queue.length === 0) return void this.drain(worker);
      worker.longTurnSince = sinceSeq;
      this.trace("daemon.worker.turn_open_long", worker, { queued: worker.deliveries.queue.length, open_ms: Date.now() - openedAt }, "error");
      void this.drain(worker, { force: true });
    });
  }

  /**
   * Hands what is queued to the session as one input (in arrival order), using
   * the shared OAR delivery rule (`planOarDelivery` / `planOarBusyFallback`)
   * with Worker-specific policies (`needsNow`, `interruptedTurnOpen`,
   * `turnOpenRetryMs` last-resort `force`).
   */
  private async drain(worker: HostedWorker, { force = false }: { force?: boolean } = {}): Promise<"prompted" | "steered" | "held"> {
    const session = worker.session;
    if (
      worker.ending
      || !session
      || worker.info.state !== "running"
      || worker.deliveries.prompting
      || worker.deliveries.queue.length === 0
      || this.serverDisconnected
      || this.reconnectRevalidatingParents.has(worker.info.parentAgentId)
    ) {
      return "held";
    }
    const status = session.status().value;
    const plan = planOarDelivery(worker.launch, session);
    // A person's message, or the parent's (`raft worker send`), goes into the running turn where the launch + session can steer:
    // the Worker sees it at its next step instead of after the turn.
    // Never into a turn a stop word aborted: what it gets would be cleared with it; the next turn takes it.
    if (plan.action === "busy_steer" && status.kind === "running" && !force && !worker.deliveries.interruptedTurnOpen && worker.deliveries.queue.some(needsNow)) {
      return (await this.steerQueued(worker, session)) ? "steered" : "held";
    }
    if (!plan.idle && !(plan.promptFirst && status.kind === "running") && !force) {
      // A turn is open: its end drains. One open too long with deliveries waiting is traced, and offered them once.
      if (status.kind === "running") this.scheduleLongTurnRetry(worker, session, status.sinceSeq);
      return "held";
    }
    // #40: a new turn in a --cwd that is gone (the parent removed the worktree) would fail every tool: it ends instead.
    // #45: so does one in a --cwd that now leads somewhere else, or (a limited parent) outside its workspace.
    if (!this.cwdStillChecked(worker)) return "held";
    const runtimeInput = this.runtimeInput(worker);
    // What became of it is handled in `onLanded`, synchronously after the queue's `land`: no end comes in between.
    return worker.deliveries.drain<"prompted" | "steered" | "held">(session, runtimeInput.input, () => Boolean(worker.ending), (drained) => {
      // It ended meanwhile: its end counted them (`unfinished` reads `inFlight`).
      if (drained.kind === "ended") return "held";
      if (drained.kind === "threw") {
        const { error } = drained;
        logger.warn(`[Worker ${worker.info.key}] input not handed over: ${error instanceof Error ? error.message : String(error)}`);
        return "held";
      }
      if (drained.kind === "rejected") {
        // Kept, oldest first: a busy session drains at its turn end; with no turn open, offered again shortly.
        const { outcome, landed } = drained;
        if (plan.promptFirst && outcome.code === "busy") {
          if (worker.deliveries.queue.length === 0) return "held";
          // OpenCode (`promptFirst`): a real turn was running when prompt was sent.
          const nowStatus = session.status().value;
          if (nowStatus.kind === "idle") {
            // The turn ended while the prompt was being answered: drain now as a fresh prompt.
            return this.drain(worker);
          }
          if (
            nowStatus.kind === "running"
            && !force
            && !worker.deliveries.interruptedTurnOpen
            && !this.serverDisconnected
            && !this.reconnectRevalidatingParents.has(worker.info.parentAgentId)
            && planOarBusyFallback(worker.launch, session) === "steer"
            && worker.deliveries.queue.some(needsNow)
          ) {
            return this.steerQueued(worker, session).then((steered) => (steered ? "steered" : "held"));
          }
          if (nowStatus.kind === "running") this.scheduleLongTurnRetry(worker, session, nowStatus.sinceSeq);
          return "held";
        }
        this.trace("daemon.worker.input_rejected", worker, { code: outcome.code, count: landed.length }, "error");
        if (session.status().value.kind === "idle") this.scheduleRetry(worker, this.deps.rejectedRetryMs ?? DEFAULT_REJECTED_RETRY_MS, () => void this.drain(worker));
        return "held";
      }
      if (drained.kind === "stopped") {
        // A stop word aborted the turn this started: never that turn's to settle; offered again with the next input.
        this.trace("daemon.worker.input_reoffered", worker, { count: drained.landed.length, why: "stop_word" });
        void this.drain(worker);
        return "held";
      }
      const { landed } = drained;
      runtimeInput.landed();
      // Handed in full: exact ids and seqs for its sends, never a boundary (not proof of what came before).
      this.ledger.recordConsumed(worker.info.key, { messages: landed.map((delivery) => delivery.message), source: "worker_delivery_input" });
      for (const delivery of landed) worker.deliveries.settleMention(delivery);
      this.trace("daemon.worker.input_handed", worker, { count: landed.length, ...(force ? { forced: true } : {}) });
      // Its turn may have ended before the prompt's answer came back: OAR's status says. What came meanwhile goes in now.
      this.onTurnEnded(worker);
      if (worker.deliveries.queue.length > 0) void this.drain(worker);
      return "prompted";
    });
  }

  /**
   * The inbox coordinator of the Worker's proxy registration, over the
   * Worker's own ledger (keyed by its Worker key) and queue: the proxy's
   * freshness holds, seen seqs on sends and read bookkeeping work for the
   * Worker as for any agent, and nothing it reads or sends is booked to its
   * parent. No activity is reported for it.
   */
  private coordinatorFor(worker: HostedWorker, parent: WorkerParentLaunch): AgentProxyInboxCoordinator {
    const key = worker.info.key;
    const queued = (target?: string) => worker.deliveries.queue
      .filter((delivery) => !delivery.fromParent)
      .map((delivery) => delivery.message)
      .filter((message) => target === undefined || canonicalVisibleTarget(formatAgentMessageVisibleTarget(message)) === canonicalVisibleTarget(target));
    return buildAgentProxyInboxCoordinator({
      agentId: parent.agentId,
      serverUrl: parent.launchConfig.serverUrl,
      daemonApiKey: this.deps.daemonApiKey,
      fetchImpl: (url, init) => fetch(url, init),
      getBoundary: (target) => this.ledger.getBoundary(key, target),
      getPendingMessages: (target) => queued(target),
      isMessageModelSeen: ({ target, message }) => this.ledger.isModelSeen(key, target, message),
      getExactSeenSeqs: (target) => this.ledger.getExactSeenSeqs(key, target),
      getAllPendingMessages: () => queued(),
      consumeVisibleMessages: (input) => {
        const consumed = this.ledger.recordConsumed(key, input);
        if (!consumed) return;
        // Read through its CLI: never handed to its session again; a mention read is settled.
        const read = worker.deliveries.queue.filter((delivery) => consumed.shouldSuppress(delivery.message));
        worker.deliveries.queue = worker.deliveries.queue.filter((delivery) => !consumed.shouldSuppress(delivery.message));
        this.persistUnfinished(worker);
        for (const delivery of read) worker.deliveries.settleMention(delivery);
      },
      learnConversationId: ({ conversationId, targets, name }) => this.ledger.learnConversationId(key, conversationId, targets, name),
      recordHeldWriteSpan: (input) => this.ledger.recordHeldWriteSpan(key, input),
      recordCutPreviewsShown: (input) => this.ledger.recordCutPreviewShown(key, input),
      heldCutPreviewUnseen: () => parent.launchConfig.heldCutPreviewUnseen === true,
      getHeldWriteSpan: ({ target, writeKey }) => this.ledger.getHeldWriteSpan(key, target, writeKey),
      getThreadTargetOfMessage: ({ parentTarget, messageId }) => this.ledger.threadTargetOfMessage(key, parentTarget, messageId),
      recordTrace: (name, attrs, status) => this.deps.recordEvent?.(name, { ...attrs, worker: worker.info.name }, status),
      // A Worker reports no activity to the Server.
      recordFreshnessDecisionActivity: () => {},
    });
  }

  /** A tool call's input: the directories it names for git are remembered (and kept with its delegation for a daemon start). */
  private noteGitDirs(worker: HostedWorker, input: string): void {
    if (worker.ending || input.length > 64 * 1024) return;
    const { dirs, shellDir } = gitDirsOfInput(input, worker.shellDir);
    worker.shellDir = shellDir;
    if (dirs.length > 0 && rememberGitDirs(worker.gitDirs, dirs)) this.delegations.setGitDirs(worker.info.parentAgentId, worker.info.name, worker.gitDirs);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Throws once the Worker is ending (a stop, an exit), so a start under way goes no further. */
  private checkpoint(worker: HostedWorker): void {
    if (worker.ending) throw new Error(`worker ${worker.info.key} ended while starting (${worker.ending})`);
  }

  private trace(name: string, worker: HostedWorker, attrs: Record<string, unknown>, status: "ok" | "error" = "ok"): void {
    this.deps.recordEvent?.(name, {
      agentId: worker.info.parentAgentId,
      worker: worker.info.name,
      launchId: worker.launchId,
      ...attrs,
    }, status);
  }
}

/** What a Worker runs on, as the receipt, `raft worker list` and the refusals say it (its effort only when the start chose it). */
export function workerRunsOn(info: WorkerInfo): WorkerRunsOn {
  return { runtime: info.runtimeId, model: info.model, effort: info.chosen.effort ? info.reasoningEffort : null, sameAsYours: info.sameAsParent };
}

/** `#eng` / `dm:@alice` as a refusal names them, when the target is a channel's or a DM's top level. */
function topLevelOf(target: string): { target: string; kind: "channel" | "dm" } | null {
  const ref = parseRaftRefTarget(target.trim());
  if (ref?.kind === "channel") return { target: `#${ref.channelName}`, kind: "channel" };
  if (ref?.kind === "lounge") return { target: `lounge:@${ref.agentName}`, kind: "channel" };
  if (ref?.kind === "dm") return { target: `dm:@${ref.peerName.replace(/~(?:agent|human)$/iu, "")}`, kind: "dm" };
  return null;
}

/**
 * What an app's notice says, for the end item's line of a followed item: the
 * title, the item's name and `closed` the Server pushed with it
 * (`inbox_item_row`, folded and inert), else its content's first line (as
 * the inbox shows it), and its short id; null without a title.
 */
function followedItemLastOf(message: AgentMessage): WorkerFollowedItemLast | null {
  const row = message.third_party_event?.inbox_item_row;
  const title = typeof row?.title === "string" && row.title.trim()
    ? row.title
    : typeof message.content === "string" ? (message.content.split("\n", 1)[0] ?? "").replace(/^(?:Third-party|System) [a-z_]+: /u, "") : "";
  const kept = cutWhole(storableText(title).trim(), WORKER_END_FOLLOWED_TITLE_MAX_CHARS * 2);
  if (!kept) return null;
  const objectTitle = typeof row?.object_title === "string" ? cutWhole(storableText(row.object_title).trim(), WORKER_END_FOLLOWED_TITLE_MAX_CHARS * 2) : "";
  const at = typeof message.timestamp === "string" && !Number.isNaN(Date.parse(message.timestamp)) ? message.timestamp : new Date().toISOString();
  // Its short id: the parent reads it again with `raft message read --target agent-event:<id>`.
  const event = typeof message.third_party_event?.id === "string" ? thirdPartyEventShortId(message.third_party_event) : "";
  return { title: kept, at, ...(objectTitle ? { objectTitle } : {}), ...(row?.object_state === "closed" ? { closed: true as const } : {}), ...(/^[0-9a-f]{8}$/u.test(event) ? { event } : {}) };
}

