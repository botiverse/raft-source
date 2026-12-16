import { randomUUID } from "node:crypto";
import {
  AGENT_SERVER_FEATURE_KEYS,
  clearClockTimeout,
  currentRandomUnit,
  currentTimeMs,
  FIRST_PARTY_APP_GUIDE_ENTRIES,
  normalizeAgentServerFeatures,
  readWorkerRuntimesFeature,
  setClockTimeout,
  type AgentServerFeatureKey,
  type AgentServerFeatures,
  type FirstPartyAppGuideEntry,
  type ServerFeaturesMessage,
} from "@botiverse/raft-shared";
import { axSurface } from "./agentRuntimeInput";

/**
 * Picking up a Server's feature flag changes in running agents (task
 * #proj-workspace:#30; contract in shared `featuresChanged.ts`).
 *
 * The flag-derived `AgentConfig` fields (`AGENT_SERVER_FEATURE_KEYS`) are
 * computed by the Server at `agent:start`. When the Server says a flag may have
 * changed (`server:features-changed`), and once after every (re)connect
 * (changes are not replayed), the daemon asks for the current values over the
 * machine WebSocket (`server:features:request` → `server:features`), never
 * through the agent API. The rule: server- or Computer-level data (flags,
 * config) goes over the Computer's own WebSocket; data that one agent itself
 * may see (its unread, its tasks) is fetched with that agent's credential
 * through the agent API, only via `fetchAgentApiAsAgent`, read-only, the
 * Server deciding visibility by the agent's own rules. The answer goes to both agent hosts
 * (`applyServerFeatures`, through the host router): every agent's config is
 * updated, a running agent whose session drifted from it is stopped once it is
 * idle (an agent idle at the answer within a random window,
 * ServerFeaturesStopWindow; `serverFeaturesDrift`, reconciler step 6; one kind of runtime spec
 * drift since step 7, runtimeSpec.ts) so its next wake starts on the new
 * prompt, and on the legacy host that next start tells it what
 * changed (`formatServerFeaturesNotice`).
 */

/** A request goes out a uniform random 0..30 s after the trigger, so one flag change does not make every Computer ask at once. */
export const SERVER_FEATURES_REFRESH_MAX_DELAY_MS = 30_000;

/**
 * An agent that is idle when a server features answer drifts its session
 * (serverFeaturesDrift) is stopped a uniform random 0..10 minutes later, not
 * at once: one flag change reaches every Computer within the refresh delay
 * above, and an immediate stop of every idle agent (each revoking its runner
 * credential) is a burst the Server feels (#proj-deploy:#68, 2026-12-07).
 * A wake inside the window ends it: the agent is stopped then and starts on
 * the new instructions with that wake (ServerFeaturesStopWindow).
 */
export const SERVER_FEATURES_IDLE_STOP_MAX_DELAY_MS = 10 * 60_000;

export interface ServerFeaturesStopWindowOptions {
  /** In [0, 1); picks each window's length. */
  random?: () => number;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  maxDelayMs?: number;
}

/**
 * The idle stops a server features answer spreads (both agent hosts), one
 * per agent, owned by the process (or session) that drifted: a window held
 * for another owner is no window (that process is gone or replaced). Nothing
 * is decided here: the host opens a window only for an agent it would
 * otherwise stop now, asks `holds` before such a stop, and decides again
 * when the window's `onDue` runs. A later answer while a window runs joins
 * it (no new length, no second stop); `cancel` ends it (a wake, the
 * process's end, a change undone), `cancelAll` at shutdown.
 */
export class ServerFeaturesStopWindow<Owner> {
  private readonly windows = new Map<string, { owner: Owner; timer: unknown; dueAtMs: number }>();
  private readonly random: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly maxDelayMs: number;

  constructor(options: ServerFeaturesStopWindowOptions = {}) {
    this.random = options.random ?? currentRandomUnit;
    this.setTimer = options.setTimeout ?? ((callback, ms) => {
      // Never keeps the daemon process alive on its own.
      const handle = setClockTimeout(callback, ms) as { unref?: () => void };
      handle.unref?.();
      return handle;
    });
    this.clearTimer = options.clearTimeout ?? clearClockTimeout;
    this.maxDelayMs = Math.max(0, options.maxDelayMs ?? SERVER_FEATURES_IDLE_STOP_MAX_DELAY_MS);
  }

  /**
   * Open a window for `owner` (one already open for it is kept), `onDue`
   * running once at its end. Returns the window's length in ms, or null when
   * none is open: a zero length means stop now.
   */
  open(agentId: string, owner: Owner, onDue: () => void, nowMs: number = currentTimeMs()): number | null {
    const current = this.windows.get(agentId);
    if (current?.owner === owner) return Math.max(0, current.dueAtMs - nowMs);
    if (current) this.cancel(agentId);
    const delayMs = Math.min(this.maxDelayMs, Math.max(0, Math.floor(this.random() * this.maxDelayMs)));
    if (delayMs <= 0) return null;
    const entry = { owner, dueAtMs: nowMs + delayMs, timer: null as unknown };
    entry.timer = this.setTimer(() => {
      if (this.windows.get(agentId) !== entry) return;
      this.windows.delete(agentId);
      onDue();
    }, delayMs);
    this.windows.set(agentId, entry);
    return delayMs;
  }

  /** Whether a window runs for this agent's `owner`. */
  holds(agentId: string, owner: Owner): boolean {
    return this.windows.get(agentId)?.owner === owner;
  }

  /** End the window of this agent (of `owner` only, when given); true when one ran. */
  cancel(agentId: string, owner?: Owner): boolean {
    const current = this.windows.get(agentId);
    if (!current || (owner !== undefined && current.owner !== owner)) return false;
    this.clearTimer(current.timer);
    this.windows.delete(agentId);
    return true;
  }

  cancelAll(): void {
    for (const agentId of [...this.windows.keys()]) this.cancel(agentId);
  }

  get size(): number {
    return this.windows.size;
  }
}

export interface ServerFeaturesRefreshOptions {
  /** Sends `server:features:request` with this id. */
  send(requestId: string): void;
  now?: () => number;
  /** In [0, 1); picks the delay. */
  random?: () => number;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  newRequestId?: () => string;
  maxDelayMs?: number;
}

/**
 * Coalesces triggers into one delayed request and accepts only the answer to
 * the latest one. Per connection: `reset()` on disconnect.
 */
export class ServerFeaturesRefresh {
  private timer: unknown = null;
  private outstanding: { requestId: string; sentAtMs: number } | null = null;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly newRequestId: () => string;
  private readonly maxDelayMs: number;

  constructor(private readonly options: ServerFeaturesRefreshOptions) {
    this.now = options.now ?? currentTimeMs;
    this.random = options.random ?? currentRandomUnit;
    this.setTimer = options.setTimeout ?? ((callback, ms) => {
      // Never keeps the daemon process alive on its own.
      const handle = setClockTimeout(callback, ms) as { unref?: () => void };
      handle.unref?.();
      return handle;
    });
    this.clearTimer = options.clearTimeout ?? clearClockTimeout;
    this.newRequestId = options.newRequestId ?? randomUUID;
    this.maxDelayMs = Math.max(0, options.maxDelayMs ?? SERVER_FEATURES_REFRESH_MAX_DELAY_MS);
  }

  /**
   * Ask for the current values after a random delay. While a delay is running
   * further calls join it. A call after a request went out starts a new delay:
   * the newer request then supersedes the older one, whose answer is ignored.
   */
  schedule(): void {
    if (this.timer !== null) return;
    const delayMs = Math.min(this.maxDelayMs, Math.max(0, Math.floor(this.random() * this.maxDelayMs)));
    this.timer = this.setTimer(() => this.fire(), delayMs);
  }

  private fire(): void {
    this.timer = null;
    const requestId = this.newRequestId();
    this.outstanding = { requestId, sentAtMs: this.now() };
    this.options.send(requestId);
  }

  /** The request waiting for an answer, if any (for logs and traces). */
  get outstandingRequest(): { readonly requestId: string; readonly sentAtMs: number } | null {
    return this.outstanding;
  }

  /**
   * The features of `msg` when it answers the latest outstanding request and
   * names the connection's own Server; otherwise null (the caller logs it) and
   * the request stays outstanding.
   */
  acceptReply(msg: ServerFeaturesMessage, connectionServerId: string | null): AgentServerFeatures | null {
    if (!this.outstanding || msg.requestId !== this.outstanding.requestId) return null;
    if (!connectionServerId || msg.serverId !== connectionServerId) return null;
    const features = readAgentServerFeatures(msg.features);
    if (!features) return null;
    this.outstanding = null;
    return features;
  }

  /** Disconnect (or shutdown): no delay running, no request outstanding. */
  reset(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.outstanding = null;
  }
}

/**
 * The known server features of a wire value, each in its expected shape: a
 * boolean only when `true`, `inboxItemsLaunchAt` only as a string beside
 * `inboxItems: true`, `enabledApps` only as an array of strings. Null when the
 * value is not an object. Unknown fields are dropped, and so is a
 * `workerRuntimes` of any other shape (`readWorkerRuntimesFeature`): its
 * Workers then run only on the agent's own runtime.
 */
export function readAgentServerFeatures(value: unknown): AgentServerFeatures | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const features: AgentServerFeatures = {};
  for (const key of AGENT_SERVER_FEATURE_KEYS) {
    if (key === "enabledApps" || key === "inboxItemsLaunchAt" || key === "workerRuntimes") continue;
    if (raw[key] === true) features[key] = true;
  }
  if (features.inboxItems === true && typeof raw.inboxItemsLaunchAt === "string") features.inboxItemsLaunchAt = raw.inboxItemsLaunchAt;
  if (Array.isArray(raw.enabledApps)) {
    features.enabledApps = raw.enabledApps.filter((appId): appId is string => typeof appId === "string");
  }
  const workerRuntimes = readWorkerRuntimesFeature(raw.workerRuntimes);
  if (workerRuntimes) features.workerRuntimes = workerRuntimes;
  return features;
}

/** The feature keys whose normalized values differ (for traces). */
export function changedAgentServerFeatureKeys(before: AgentServerFeatures, after: AgentServerFeatures): AgentServerFeatureKey[] {
  const left = normalizeAgentServerFeatures(before);
  const right = normalizeAgentServerFeatures(after);
  return AGENT_SERVER_FEATURE_KEYS.filter((key) => key === "enabledApps"
    ? left.enabledApps.join("\n") !== right.enabledApps.join("\n")
    : key === "workerRuntimes"
      ? JSON.stringify(left.workerRuntimes ?? null) !== JSON.stringify(right.workerRuntimes ?? null)
      : left[key] !== right[key]);
}

/**
 * Whether a running session must be restarted to pick up `changedKeys`
 * (against what it started with). Keys that change the standing prompt
 * (`enabledApps`, `dmReplyPlacement`, `reminderApp`, `vaultApp`, `inboxItems`,
 * `inboxItemsLaunchAt`) or what the spawn publishes to the CLI (`passiveAx`)
 * need a restart; `agentContextView` changes only what the daemon keeps and
 * answers, never the session; `turnEndCompaction` and
 * `wakeRecycleWarm` only what a turn end (and, for the second, the next start)
 * decides; `silentTurnEnd` only what the OAR host decides at a turn's long
 * silence; `wakeRecycleActivityEntry` only what a recycled start shows in the
 * Activity Log; `continuationTool` only what the next launch offers (the answer
 * tool, fixed for a launch with its token); `agentFocus` only how a later
 * delivery is shown; `inboxNoticeServerRows` only how the daemon builds the
 * next wake-up notice; `heldCutPreviewUnseen` only what the daemon books from
 * a held response; `oarTaskWriteFreshness` only what the OAR host proxy attests
 * and books on task writes and visible reads; `oarAntigravityListTimeoutTrial`
 * only what the next Antigravity open passes; `openToolCap` only what both hosts decide of a
 * turn's silent open tool; `workerV1` only whether the next Worker of the agent may
 * start; `workerRuntimes` only what the next Worker may run on; and `taskConversations`, `subagentDelegation`, `piSessionRotation`,
 * `wakeRecycleOar` and `wakeRecycleTierGate` nothing (retired, kept for older Computers). A key
 * that does not need a restart still updates the config the next spawn reads.
 */
export function serverFeatureChangeNeedsRestart(
  changedKeys: readonly AgentServerFeatureKey[],
): boolean {
  return changedKeys.some((key) => {
    // Read by nothing: always true from current Servers (pi session rotation is
    // always on, gated only by RAFT_PI_SESSION_ROTATION=0), sent for older Computers.
    if (key === "piSessionRotation") return false;
    // View Context state lives in the daemon (index, captured requests), not in the prompt or the spawn.
    if (key === "agentContextView") return false;
    // Read by nothing: always true from current Servers (OAR wake recycle is
    // always on, gated only by RAFT_WAKE_RECYCLE=0), sent for older Computers.
    if (key === "wakeRecycleOar") return false;
    // Read by nothing: always true from current Servers (the cache-tier gate is
    // always on), sent for older Computers.
    if (key === "wakeRecycleTierGate") return false;
    // Read at each turn end by both hosts, never baked into a running session.
    if (key === "turnEndCompaction") return false;
    // Read at each turn end and at the next start's recycle decision (both hosts), never by a running session.
    if (key === "wakeRecycleWarm") return false;
    // Read by the OAR host when a turn's 60-minute silence is reached, never baked into a running session.
    if (key === "silentTurnEnd") return false;
    // Read by both daemon hosts at turn end / re-wake timer fire, never baked into a running session.
    if (key === "transientFailureAutoRewake") return false;
    // Read by both daemon hosts at turn end when reporting failed turns, never baked into a running session.
    if (key === "failedTurnNotice") return false;
    // Read when a start's recycle is applied (both hosts), to show an Activity Log entry; never by the session.
    if (key === "wakeRecycleActivityEntry") return false;
    // Read when a launch registers its managed MCP endpoint (the answer tool and its env var): the next start.
    if (key === "continuationTool") return false;
    // Read when a delivery is shown, never baked into a running session.
    if (key === "agentFocus") return false;
    // Read by the daemon each time it builds a wake-up notice (whether it asks the Server for its rows), never by the session.
    if (key === "inboxNoticeServerRows") return false;
    // Read at each held response, never by the session.
    if (key === "heldCutPreviewUnseen") return false;
    // Read on each OAR host proxy task write / visible response, never by the session (#proj-raft-computer:#206).
    if (key === "oarTaskWriteFreshness") return false;
    // Read by the OAR host when an Antigravity session opens, never by a running session (#proj-raft-computer:#151).
    if (key === "oarAntigravityListTimeoutTrial") return false;
    // Read by both hosts at each health check (the open tool cap), never by the session.
    if (key === "openToolCap") return false;
    // Read at each screen send (agentHost/oarBottegaScreen.ts), never by the session.
    if (key === "bottegaScreen") return false;
    // Read when a Worker starts (worker/workerHost.ts), never by the agent's own session.
    if (key === "workerV1") return false;
    // Read when a Worker starts or `raft worker runtimes` lists them, never by the agent's own session:
    // the Computer's owner turning a runtime on or off must not restart its agents.
    if (key === "workerRuntimes") return false;
    // Read by nothing: always true from current Servers (task v2 is the only
    // implementation), sent for older Computers.
    if (key === "taskConversations") return false;
    // Read by nothing: always true from current Servers (the sub-agent section
    // follows only the runtime's support), sent for older Computers.
    if (key === "subagentDelegation") return false;
    return true;
  });
}

/**
 * Reconciler step 6: the keys a running session has drifted on, read on
 * demand (nothing stores a pending restart): what it started with against
 * what it should run with now, empty unless the change needs a restart
 * (serverFeatureChangeNeedsRestart). A change undone before the session was
 * restarted is no drift.
 */
export function serverFeaturesDrift(
  startedWith: AgentServerFeatures,
  desired: AgentServerFeatures,
): AgentServerFeatureKey[] {
  const changed = changedAgentServerFeatureKeys(startedWith, desired);
  return serverFeatureChangeNeedsRestart(changed) ? changed : [];
}

/**
 * The boolean features an agent is told about, with the phrase for each
 * direction. Every key that restarts an agent's process for its prompt is named
 * here, so such a restart never goes unexplained. `passiveAx` changes how the
 * daemon runs the agent, not its instructions, and is not named.
 */
const NAMED_BOOLEAN_FEATURES: readonly {
  key: AgentServerFeatureKey;
  on: string;
  off: string;
}[] = [
  // The bundled CLI's `raft reminder` follows the flag (features.reminderApp):
  // the same commands now call the Reminder app.
  {
    key: "reminderApp",
    on: "reminders moved to the Reminder app (`raft reminder` commands now work with it)",
    off: "new reminders use `raft reminder schedule` again (the ones made in the Reminder app stay there)",
  },
  // The Vault line of "Credential handling" (shared raftCliGuide.ts): only the
  // instructions change; the app itself may or may not be installed.
  {
    key: "vaultApp",
    on: "your instructions now cover asking for credentials through the Vault app",
    off: "your instructions no longer cover the Vault app",
  },
  // The DM rule in the Tasks section (shared raftCliGuide.ts,
  // `dm_reply_placement_prompt`): only the instructions change.
  {
    key: "dmReplyPlacement",
    on: "your instructions now cover where to confirm and report work asked for in a DM with one person",
    off: "your instructions no longer cover where to confirm and report work asked for in a DM with one person",
  },
  // The Inline views entry of the command list (shared raftCliGuide.ts
  // GEN_UI_COMMANDS_ENTRY, #proj-chat:#74): only the instructions change.
  {
    key: "genUi",
    on: "your instructions now cover attaching an interactive view to a message (`raft message send --ui`)",
    off: "your instructions no longer cover attaching an interactive view to a message (`raft message send --ui` is refused)",
  },
];

/**
 * What changed between the features a session last ran with (`before`) and
 * the ones it starts with now (`after`), as the notice's phrases: first-party
 * apps first (in `table` order; an app without a `name` is not named), then
 * the named booleans. Empty when nothing an
 * agent would notice changed.
 */
export function describeAgentServerFeatureChanges(
  before: AgentServerFeatures,
  after: AgentServerFeatures,
  options: { table?: readonly FirstPartyAppGuideEntry[] } = {},
): string[] {
  const left = normalizeAgentServerFeatures(before);
  const right = normalizeAgentServerFeatures(after);
  const phrases: string[] = [];
  for (const entry of options.table ?? FIRST_PARTY_APP_GUIDE_ENTRIES) {
    if (!entry.name) continue;
    const wasOn = left.enabledApps.includes(entry.appId);
    const isOn = right.enabledApps.includes(entry.appId);
    if (!wasOn && isOn) phrases.push(entry.command ? `${entry.name} turned on (\`${entry.command}\`)` : `${entry.name} turned on`);
    if (wasOn && !isOn) phrases.push(entry.command ? `${entry.name} turned off (\`${entry.command}\` no longer works here)` : `${entry.name} turned off`);
  }
  for (const feature of NAMED_BOOLEAN_FEATURES) {
    const wasOn = left[feature.key] === true;
    const isOn = right[feature.key] === true;
    if (wasOn !== isOn) phrases.push(isOn ? feature.on : feature.off);
  }
  return phrases;
}

export const formatServerFeaturesNotice = axSurface(
  "Notice in an agent's first input, right before its wake or catch-up content, after the server's feature flags changed what it can use or its instructions since its session last ran (server:features); null when nothing an agent would notice changed.",
  (before: AgentServerFeatures, after: AgentServerFeatures): string | null => {
    const phrases = describeAgentServerFeatureChanges(before, after);
    if (phrases.length === 0) return null;
    return `Raft notice: this server's features changed: ${phrases.join("; ")}. Your standing instructions now describe what is available here; where your notes (MEMORY.md and the rest) say otherwise, follow the instructions and update the notes. No reply is needed.\n\n`;
  },
  {
    examples: [
      { title: "an app on, a feature off", args: [{ vaultApp: true, enabledApps: [] }, { enabledApps: ["artifacts"] }] },
      { title: "an app off", args: [{ enabledApps: ["artifacts"] }, { enabledApps: [] }] },
      { title: "instructions only", args: [{ enabledApps: [] }, { vaultApp: true, enabledApps: [] }] },
      { title: "nothing an agent would notice", args: [{ passiveAx: true, enabledApps: [] }, { enabledApps: [] }] },
    ],
  },
);
