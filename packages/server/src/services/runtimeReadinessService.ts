// #proj-raft-computer:#68 (readiness PR 1): the server side of agent readiness.
//
// - Stores the latest `machine:runtime_readiness` report per Computer
//   (computer_readiness_reports), dropping a report whose `seq` is not above
//   the stored one.
// - Adds its own facts (Computer offline as the outage machinery counts it:
//   reconnecting inside its 60 s dwell, offline once told, restarting when
//   planned and offline 5 min after its last heartbeat, updating while the
//   upgrade it was sent runs; below the enforced version floor; a runtime
//   detection confirmed missing) and
//   composes with the shared `composeReadiness`, per agent and per runtime.
// - Trims per viewer before anything leaves the server (Tenny #1): the
//   Computer's owner, the agent's owner and server admins see the reason;
//   everyone else the state alone.
// - Tells the owner once when a blocked login fact appears in a report, one
//   DM per fact listing the affected agents, and again only after it was gone.
//   The notice is claimed in the report's own transaction (race-safe).
// - Sums up per Computer what a person must act on (`composeReadinessAttention`)
//   for the machine list, with who can fix each (their display name).
//
// The server never enforces a daemon-reported fact (it does not stop waking
// for one): the daemon that saw it holds the agents, and a lost "recovered"
// report must not block them here forever.

import { openAgentRowSecretsIsolated } from "./agentSecretCrypto";
import {
  DAEMON_CAPABILITY_BUILTIN_OPTIMISTIC_PRESET_MODELS,
  DAEMON_CAPABILITY_RUNTIME_PI_SDK,
  agentReadinessChain,
  composeReadiness,
  composeReadinessAttention,
  hydrateRuntimeConfig,
  isModelOfferedInClosedCatalog,
  normalizeComputerReleaseVersion,
  staticComputerFeatureRequirementForAgent,
  trimReadinessAttentionForViewer,
  type AgentActivity,
  type MachineRuntimeModelCatalog,
  type ReadinessAttention,
  readinessLoginKey,
  runtimeAuthRuntimeFor,
  runtimeHasClosedModelCatalog,
  runtimeReadinessChain,
  sameReadinessResource,
  sharedCredentialsAuthRuntime,
  trimReadinessForViewer,
  type ComputerReadiness,
  type Readiness,
  type ReadinessFact,
  type RuntimeConfigHydrationInput,
  type RuntimeReadinessReport,
} from "@botiverse/raft-shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agentConfigChangeEvents, agents, computerOutageOccurrences, computerReadinessReports, computers, computerUpgradeRequests, machines, serverMembers, users } from "../db/schema";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import {
  builtInCatalogModelNeedingNewerComputer,
  builtInPresetGapForConfig,
} from "./builtinModelCatalogCompatibility";
import { computerOutageIsOpen } from "./computerOutageNotificationService";
import { agentFindableBy, type AgentFinder } from "./agentMemberListPolicy";
import { machineRuntimeModelCatalogService } from "./machineRuntimeModelCatalogService";
import { effectiveMachineRuntimesForServer } from "./machineRuntimeAvailability";

// ── Server facts ──

export interface ComputerServerFactInput {
  online: boolean;
  /** Epoch ms of the last heartbeat. */
  lastSeenAtMs: number | null;
  /**
   * While offline, the Computer outage machinery's open occurrence
   * (computerOutageNotificationService): `pending` inside its 60 s dwell,
   * `notified` once the owner was told `computer.offline`; null when there is
   * none (a planned stop / restart / upgrade or a shutdown, which it does not
   * count as an outage). `managed: false` (a legacy daemon, or a revoked
   * Computer) has no outage machinery: offline is offline.
   */
  outage: { state: "pending" | "notified"; sinceMs: number } | null;
  /**
   * The upgrade the server sent it and that is still open
   * (computer_upgrade_requests, outcome null): while it is offline before
   * the request's deadline it is updating. Null when none.
   */
  upgrade: { requestedAtMs: number; deadlineAtMs: number } | null;
  managed: boolean;
  /** Below the version floor while it is enforced (isMachineAgentWorkHeld / versionGate.enforced). */
  versionHeld: boolean;
  /** Raft Desktop's bundled Computer (installKind `electron`): its copy says to update Raft Desktop. */
  managedByDesktop: boolean;
  /**
   * The Computer's reported version (`computerVersion`, falling back to
   * `daemonVersion`), used for shipped feature-version floors
   * (`#proj-runtime:#150`). Null/absent when unknown (fails quiet).
   */
  computerVersion?: string | null;
  /**
   * The runtimes the Computer has, when its detection confirmed them
   * (`runtimeDetection.status === "complete"`); null otherwise. A Computer
   * that never reports detection is unknown, never missing (Archer #5).
   */
  confirmedRuntimes: readonly string[] | null;
  /**
   * Latest model lists reported by the Computer per runtime
   * (`MachineRuntimeModelCatalogService`). Absent or empty for a runtime means
   * unknown, never unavailable.
   */
  modelCatalog?: MachineRuntimeModelCatalog | null;
  /**
   * True when this Computer advertises `builtin-optimistic-preset-models@1`
   * (#proj-runtime:#165): Built-in readiness comes solely from `builtInPresetGap`
   * (capability + computerVersion + static shared tables), never a Redis slice.
   */
  builtinOptimisticModelsCapable?: boolean;
}

/** A planned restart that has not come back this long after the last heartbeat is offline. */
export const COMPUTER_RESTART_GRACE_MS = 5 * 60_000;

/** The facts the server itself sees about one Computer, for the runtimes its agents need. */
export function serverFactsForComputer(input: ComputerServerFactInput, neededRuntimes: Iterable<string>, nowMs: number): ReadinessFact[] {
  if (!input.online) {
    // An offline Computer: nothing else about it is current. Read from the
    // outage machinery, so readiness and its `computer.offline` notice agree.
    const computer = { kind: "computer" } as const;
    const lastSeen = input.lastSeenAtMs ?? nowMs;
    const offline = (since: number): ReadinessFact[] => [{ resource: computer, code: "computer_offline", behaviour: "blocked", since }];
    if (!input.managed) return offline(lastSeen);
    // The owner was told it is offline: that wins over a planned stop.
    if (input.outage?.state === "notified") return offline(input.outage.sinceMs);
    // The upgrade the server sent it is running, until the request's
    // deadline; past it (not settled yet), offline.
    if (input.upgrade) {
      if (nowMs >= input.upgrade.deadlineAtMs) return offline(lastSeen);
      return [{ resource: computer, code: "computer_updating", behaviour: "waiting", since: input.upgrade.requestedAtMs, until: input.upgrade.deadlineAtMs }];
    }
    if (input.outage?.state === "pending") return [{ resource: computer, code: "computer_reconnecting", behaviour: "advisory", since: input.outage.sinceMs }];
    // A planned stop / restart: restarting for 5 min after the last heartbeat, then offline since then.
    if (nowMs - lastSeen >= COMPUTER_RESTART_GRACE_MS) return offline(lastSeen);
    return [{ resource: computer, code: "computer_restarting", behaviour: "waiting", since: lastSeen }];
  }
  const facts: ReadinessFact[] = [];
  if (input.versionHeld) {
    facts.push({ resource: { kind: "computer" }, code: "computer_too_old", behaviour: "blocked", since: nowMs, params: { managedByDesktop: input.managedByDesktop } });
  }
  if (input.confirmedRuntimes) {
    const present = new Set(input.confirmedRuntimes);
    for (const runtime of new Set(neededRuntimes)) {
      if (!present.has(runtime)) facts.push({ resource: { kind: "runtime", runtime }, code: "runtime_missing", behaviour: "blocked", since: nowMs });
    }
  }
  return facts;
}

// ── Composition ──

export type ReadinessAgentInput = RuntimeConfigHydrationInput & {
  id: string;
  runtime: string;
  /**
   * When this agent's model/runtime config was last set (latest
   * `agent_config_change_events.changed_at`, else `agents.created_at`);
   * never `agents.updated_at` (which changes on every status write).
   * Absent = unknown for the stale-catalog guard.
   */
  modelSetAt?: Date | string | null;
};

/** True when an agent currently has a live warm session (not cold/offline/errored). */
export function isLiveSessionActivity(activity: AgentActivity | null | undefined): boolean {
  return activity === "online" || activity === "working" || activity === "thinking";
}

function parseTimestampMs(value: Date | string | null | undefined): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string" && value.length > 0) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Latest config-change timestamp (`runtime` / `model` / `reasoningEffort`) per
 * agent from `agent_config_change_events`. Callers fall back to `agents.createdAt`
 * for agents with no recorded change event (e.g. created before the table existed).
 */
export async function loadAgentModelSetAt(
  agentIds: readonly string[],
  executor: DatabaseExecutor = getDb(),
): Promise<Map<string, Date>> {
  const byAgent = new Map<string, Date>();
  const uniqueIds = [...new Set(agentIds)];
  if (uniqueIds.length === 0) return byAgent;
  const rows = await executor.select({
    agentId: agentConfigChangeEvents.agentId,
    changedAt: sql<Date | string | null>`max(${agentConfigChangeEvents.changedAt})`,
  })
    .from(agentConfigChangeEvents)
    .where(inArray(agentConfigChangeEvents.agentId, uniqueIds))
    .groupBy(agentConfigChangeEvents.agentId);
  for (const row of rows) {
    const ms = parseTimestampMs(row.changedAt);
    if (ms !== null) byAgent.set(row.agentId, new Date(ms));
  }
  return byAgent;
}

/**
 * #proj-runtime:#121: derive a `model_unavailable` readiness fact when an
 * online Computer's fresh reported catalog for a strict closed-catalog runtime
 * no longer offers the agent's explicit configured model.
 *
 * Five strict guards (zero false positives):
 * 1. Computer is online.
 * 2. Runtime declares `closedModelCatalog: true` in `RUNTIMES`.
 * 3. Agent has an explicit model (non-empty, not "default" / "auto").
 * 4. Computer has a non-empty reported catalog slice for that runtime with a
 *    parseable `updatedAt` strictly newer than the agent's `modelSetAt` (a stale
 *    catalog never blocks a newer model choice, and status writes never clear it).
 * 5. The configured model matches no listed catalog entry (`id === model` or
 *    effort-suffixed `model.startsWith(id + "-")`).
 *
 * While a warm session is live, emits `advisory` so a working agent does not
 * read as broken; when no session is running, emits `blocked`.
 */
export function agentModelUnavailableFact(
  agent: ReadinessAgentInput,
  computer: Pick<ComputerServerFactInput, "online" | "modelCatalog">,
  options?: { hasLiveSession?: boolean },
): ReadinessFact | null {
  if (!computer.online) return null;
  if (!runtimeHasClosedModelCatalog(agent.runtime)) return null;
  const model = typeof agent.model === "string" ? agent.model.trim() : "";
  if (!model || model === "default" || model === "auto") return null;
  const slice = computer.modelCatalog?.runtimes?.[agent.runtime];
  // #proj-runtime:#165: a truncated list is display-only, never authoritative for absence checks.
  if (!slice || slice.models.length === 0 || slice.truncated === true) return null;
  const catalogUpdatedAtMs = parseTimestampMs(slice.updatedAt);
  const modelSetAtMs = parseTimestampMs(agent.modelSetAt);
  if (catalogUpdatedAtMs === null || modelSetAtMs === null || catalogUpdatedAtMs <= modelSetAtMs) {
    return null;
  }
  const offeredIds = slice.models.map((entry) => entry.id);
  if (isModelOfferedInClosedCatalog(model, offeredIds)) return null;
  return {
    resource: { kind: "model", key: agentLoginKey(agent), model },
    code: "model_unavailable",
    behaviour: options?.hasLiveSession ? "advisory" : "blocked",
    since: catalogUpdatedAtMs,
    params: { model },
  };
}

/**
 * #proj-runtime:#150 (cs70): derive a `computer_feature_too_old` readiness fact
 * when an online Computer above the enforced floor (`!versionHeld`) is too old
 * for the agent's configured runtime/model setting:
 * 1. Shipped static feature floor (`antigravity` explicit model selection below
 *    Computer `1.25.8`, #15445) -> `advisory` (agent still runs default model).
 * 2. Dynamic Built-in catalog mismatch (`builtin` agent whose server-listed
 *    model is absent from this older Computer's reported non-empty `builtin`
 *    catalog, e.g. MiniMax-M4) -> `advisory` while a warm session is live,
 *    `blocked` when cold (matching `model_unavailable`).
 */
export function agentComputerFeatureTooOldFact(
  agent: ReadinessAgentInput,
  computer: Pick<
    ComputerServerFactInput,
    "online" | "versionHeld" | "managedByDesktop" | "computerVersion" | "modelCatalog" | "builtinOptimisticModelsCapable"
  >,
  nowMs: number,
  options?: { hasLiveSession?: boolean },
): ReadinessFact | null {
  if (!computer.online || computer.versionHeld) return null;
  const rawModel = typeof agent.model === "string" ? agent.model : "";
  const trimmedModel = rawModel.trim();
  if (!trimmedModel) return null;

  const staticGap = staticComputerFeatureRequirementForAgent({
    runtime: agent.runtime,
    model: trimmedModel,
    computerVersion: computer.computerVersion,
  });
  if (staticGap) {
    return {
      resource: { kind: "model", key: agentLoginKey(agent), model: rawModel },
      code: "computer_feature_too_old",
      behaviour: "advisory",
      since: nowMs,
      params: {
        featureKind: staticGap.featureKind,
        runtime: agent.runtime,
        model: trimmedModel,
        minVersion: staticGap.minVersion,
        currentVersion: staticGap.currentVersion,
        managedByDesktop: computer.managedByDesktop,
      },
    };
  }

  if (agent.runtime === "builtin") {
    const hydrated = hydrateRuntimeConfig(agent);
    if (computer.builtinOptimisticModelsCapable === true) {
      const gap = builtInPresetGapForConfig(hydrated, {
        hasOptimisticCapability: true,
        computerVersion: computer.computerVersion,
      });
      if (!gap) return null;
      return {
        resource: { kind: "model", key: agentLoginKey(agent), model: rawModel },
        code: "computer_feature_too_old",
        behaviour: options?.hasLiveSession ? "advisory" : "blocked",
        since: nowMs,
        params: {
          featureKind: "builtin_catalog_model",
          runtime: "builtin",
          model: gap.modelId,
          minVersion: gap.minVersion,
          currentVersion: gap.currentVersion,
          managedByDesktop: computer.managedByDesktop,
        },
      };
    }
    // Legacy (<= 1.67.0) Computer without `builtin-optimistic-preset-models@1`.
    // Removal plan (2026-12-15, #proj-runtime:#165): remove once <= 1.67.0 drops
    // below 1% of connected Computers in connection telemetry.
    const slice = computer.modelCatalog?.runtimes?.builtin;
    if (!slice || slice.models.length === 0 || slice.truncated === true) return null;
    const supportedModelIds = new Set(slice.models.map((entry) => entry.id));
    const missingCatalogModel = builtInCatalogModelNeedingNewerComputer(
      hydrated,
      supportedModelIds,
      { truncated: slice.truncated === true },
    );
    if (missingCatalogModel) {
      return {
        resource: { kind: "model", key: agentLoginKey(agent), model: rawModel },
        code: "computer_feature_too_old",
        behaviour: options?.hasLiveSession ? "advisory" : "blocked",
        since: parseTimestampMs(slice.updatedAt) ?? nowMs,
        params: {
          featureKind: "builtin_catalog_model",
          runtime: "builtin",
          model: missingCatalogModel,
          minVersion: null,
          currentVersion: normalizeComputerReleaseVersion(computer.computerVersion),
          managedByDesktop: computer.managedByDesktop,
        },
      };
    }
  }

  return null;
}

/** The login an agent depends on: its Computer's machine login for its runtime, else its own (the daemon's rule). */
export function agentLoginKey(agent: ReadinessAgentInput): string {
  return readinessLoginKey(agent.id, sharedCredentialsAuthRuntime(agent));
}

export function composeAgentReadiness(agent: ReadinessAgentInput, facts: readonly ReadinessFact[], nowMs: number): Readiness {
  return composeReadiness(facts, agentReadinessChain({ agentId: agent.id, runtime: agent.runtime, loginKey: agentLoginKey(agent), model: agent.model }), nowMs);
}

/** A Computer's own readiness and each listed runtime's (Computer → runtime → its machine login). */
export function composeComputerReadiness(runtimes: readonly string[], facts: readonly ReadinessFact[], nowMs: number): ComputerReadiness {
  const own = composeReadiness(facts, [{ kind: "server" }, { kind: "computer" }], nowMs);
  const perRuntime: Record<string, Readiness> = {};
  for (const runtime of runtimes) {
    const authRuntime = runtimeAuthRuntimeFor(runtime);
    perRuntime[runtime] = composeReadiness(facts, runtimeReadinessChain(runtime, authRuntime ? `shared:${authRuntime}` : null), nowMs);
  }
  return { ...own, runtimes: perRuntime };
}

/**
 * Tenny #1: who sees the reason. The Computer's owner (its recorded owner, or
 * whoever connected it), the agent's owner, and the server's admins.
 */
export function canSeeReadinessReason(input: {
  viewerUserId: string;
  viewerIsServerAdmin: boolean;
  computerOwnerUserIds: ReadonlyArray<string | null | undefined>;
  agentOwnerUserId?: string | null;
}): boolean {
  if (input.viewerIsServerAdmin) return true;
  if (input.agentOwnerUserId && input.agentOwnerUserId === input.viewerUserId) return true;
  return input.computerOwnerUserIds.some((id) => id === input.viewerUserId);
}

export function trimComputerReadinessForViewer(readiness: ComputerReadiness, canSeeReason: boolean): ComputerReadiness {
  if (canSeeReason) return readiness;
  const runtimes: Record<string, Readiness> = {};
  for (const [runtime, each] of Object.entries(readiness.runtimes)) runtimes[runtime] = trimReadinessForViewer(each, false);
  return { ...trimReadinessForViewer(readiness, false), runtimes };
}

// ── Storage ──

/**
 * Store `report` as the Computer's latest unless one with the same or a
 * higher `seq` is already stored, and claim the notices it brings, in one
 * transaction on the Computer's row: the blocked login facts that just
 * appeared and were not told within READINESS_RENOTIFY_AFTER_MS
 * (readinessFactsToNotify) are marked told at `receivedAt` before the row is
 * released, so two reports racing never both tell the owner. A claim nobody
 * could be told about is given back (releaseReadinessNotices). Returns the
 * facts it replaced and the facts to tell now, or null when the report was dropped.
 */
export async function storeRuntimeReadinessReport(
  machineId: string,
  report: RuntimeReadinessReport,
  receivedAt: Date,
  executor: DatabaseExecutor = getDb(),
): Promise<{ previous: ReadinessFact[]; toNotify: ReadinessFact[] } | null> {
  return executor.transaction(async (tx) => {
    // The row exists before it is locked, so a first report and a racing
    // second one serialize on it too (seq 0: any real report is above it).
    await tx.insert(computerReadinessReports)
      .values({ machineId, seq: 0, facts: [], receivedAt })
      .onConflictDoNothing({ target: computerReadinessReports.machineId });
    const [current] = await tx.select({ seq: computerReadinessReports.seq, facts: computerReadinessReports.facts, notified: computerReadinessReports.notified })
      .from(computerReadinessReports)
      .where(eq(computerReadinessReports.machineId, machineId))
      .for("update");
    if (!current || report.seq <= current.seq) return null;
    const previous = Array.isArray(current.facts) ? current.facts : [];
    const toNotify = readinessFactsToNotify(previous, report.facts, current.notified ?? {}, receivedAt.getTime());
    const claimed = Object.fromEntries(toNotify.map((fact) => [readinessNoticeKey(fact)!, receivedAt.getTime()]));
    await tx.update(computerReadinessReports)
      .set({ seq: report.seq, facts: report.facts, receivedAt, notified: pruneReadinessNotified({ ...(current.notified ?? {}), ...claimed }, receivedAt.getTime()) })
      .where(eq(computerReadinessReports.machineId, machineId));
    return { previous, toNotify };
  });
}

/** The stored daemon facts of each Computer (none: no report yet). */
export async function loadRuntimeReadinessFacts(machineIds: readonly string[], executor: DatabaseExecutor = getDb()): Promise<Map<string, ReadinessFact[]>> {
  const byMachine = new Map<string, ReadinessFact[]>();
  if (machineIds.length === 0) return byMachine;
  const rows = await executor.select({ machineId: computerReadinessReports.machineId, facts: computerReadinessReports.facts })
    .from(computerReadinessReports)
    .where(inArray(computerReadinessReports.machineId, [...new Set(machineIds)]));
  for (const row of rows) byMachine.set(row.machineId, Array.isArray(row.facts) ? row.facts : []);
  return byMachine;
}

// ── Notice: appear → tell the owner once → close on recovery ──

/**
 * The blocked facts of `next` that `previous` did not have (same resource and
 * code). A fact that stays is not news; one that went away and comes back is.
 */
export function newlyBlockedFacts(previous: readonly ReadinessFact[], next: readonly ReadinessFact[]): ReadinessFact[] {
  return next.filter((fact) => fact.behaviour === "blocked"
    && !previous.some((before) => before.code === fact.code && sameReadinessResource(before.resource, fact.resource)));
}

/** How long a (login key, code) told to its owner is not told again. */
export const READINESS_RENOTIFY_AFTER_MS = 24 * 60 * 60_000;

/**
 * The codes the owner is told about: those the notice has copy for
 * (agentReadinessBlockedNoticeText). Any other code, known or not, is shown
 * but never sent as a DM, so a report full of made-up codes tells nobody.
 */
export const READINESS_NOTICE_CODES: ReadonlySet<string> = new Set(["verification_required"]);

/** At most this many (login key, code) are remembered per Computer; older first out. */
export const READINESS_NOTIFIED_MAX_KEYS = 100;

/**
 * The remembered notices worth keeping: those told within
 * READINESS_RENOTIFY_AFTER_MS (an older one no longer holds a notice back),
 * at most READINESS_NOTIFIED_MAX_KEYS of them, newest first.
 */
export function pruneReadinessNotified(notified: Readonly<Record<string, number>>, nowMs: number): Record<string, number> {
  return Object.fromEntries(Object.entries(notified)
    .filter(([, at]) => typeof at === "number" && nowMs - at < READINESS_RENOTIFY_AFTER_MS)
    .sort(([, a], [, b]) => b - a)
    .slice(0, READINESS_NOTIFIED_MAX_KEYS));
}

/** The notice identity of a fact: its login key and code. */
export function readinessNoticeKey(fact: ReadinessFact): string | null {
  return fact.resource.kind === "login" ? `${fact.resource.key}|${fact.code}` : null;
}

/**
 * What to tell now: the blocked login facts that just appeared and were not
 * told within READINESS_RENOTIFY_AFTER_MS. A person's Retry ends a hold and,
 * while the account is still not verified, the next call brings it back:
 * that must not tell the owner again. The rule is the window alone (the
 * server is not told why a fact went away); a fact that comes back a day
 * later is told again.
 */
export function readinessFactsToNotify(
  previous: readonly ReadinessFact[],
  next: readonly ReadinessFact[],
  notified: Readonly<Record<string, number>>,
  nowMs: number,
): ReadinessFact[] {
  return newlyBlockedFacts(previous, next).filter((fact) => {
    if (!READINESS_NOTICE_CODES.has(fact.code)) return false;
    const key = readinessNoticeKey(fact);
    if (!key) return false;
    const last = notified[key];
    return typeof last !== "number" || nowMs - last >= READINESS_RENOTIFY_AFTER_MS;
  });
}

/**
 * Give back notices claimed at `claimedAtMs` that nobody was told (no one to
 * tell, or the post failed): only while the claim is still that one, so a
 * later report's claim stays.
 */
export async function releaseReadinessNotices(machineId: string, keys: readonly string[], claimedAtMs: number, executor: DatabaseExecutor = getDb()): Promise<void> {
  for (const key of keys) {
    await executor.update(computerReadinessReports)
      .set({ notified: sql`${computerReadinessReports.notified} - ${key}::text` })
      .where(and(eq(computerReadinessReports.machineId, machineId), sql`${computerReadinessReports.notified} ->> ${key}::text = ${String(claimedAtMs)}::text`));
  }
}

/**
 * Who is told about a login fact, and about which agents: the agents on the
 * Computer whose chain has that login; a machine login's to the Computer's
 * owner, an agent's own login's to that agent's owner. Null when nobody can
 * be: a key no agent bound to this Computer uses (an `agent:<id>` of an agent
 * elsewhere, a made-up `shared:` runtime) tells nobody.
 */
export function readinessNoticePlan(
  fact: ReadinessFact,
  agents: ReadonlyArray<ReadinessAgentInput & { name: string; ownerUserId: string | null }>,
  computerOwnerUserId: string | null,
): { recipientUserId: string; agents: Array<{ id: string; name: string }> } | null {
  if (fact.resource.kind !== "login") return null;
  const key = fact.resource.key;
  const affected = agents.filter((agent) => agentLoginKey(agent) === key);
  if (affected.length === 0) return null;
  const recipientUserId = key.startsWith("shared:") ? computerOwnerUserId : affected[0]!.ownerUserId;
  if (!recipientUserId) return null;
  return { recipientUserId, agents: affected.map(({ id, name }) => ({ id, name })) };
}

// ── Read side: one Computer's inputs, then per agent and viewer ──

export interface ComputerReadinessInputs {
  server: ComputerServerFactInput;
  /** The Computer's recorded owner and whoever connected it: both see its reasons. */
  ownerUserIds: Array<string | null>;
  /** Who fixes the Computer's problems (its recorded owner, else whoever connected it): their server member display name. */
  ownerName: string | null;
  /** The stored daemon facts (its logins). */
  daemonFacts: ReadinessFact[];
}

/**
 * Everything composition needs about each Computer, read once per list.
 * `versionHeld`: the caller's already-checked set (agent list), else asked.
 */
export async function loadComputerReadinessInputs(
  machineIds: readonly string[],
  orchestrator: {
    getMachineStatus(machineId: string): Promise<"online" | "offline">;
    getMachineRuntimeDetection(machineId: string): Promise<{ status: string } | null>;
    isMachineAgentWorkHeld(machineId: string): Promise<boolean>;
    getMachineComputerVersion?(machineId: string): Promise<string | null>;
    machineCapabilityIfKnown?(machineId: string, capability: string): Promise<boolean | null>;
  },
  versionHeld?: ReadonlySet<string>,
  executor: DatabaseExecutor = getDb(),
): Promise<Map<string, ComputerReadinessInputs>> {
  const ids = [...new Set(machineIds)];
  const result = new Map<string, ComputerReadinessInputs>();
  if (ids.length === 0) return result;
  const [rows, daemonFacts, managedRows, outageRows, upgradeRows] = await Promise.all([
    executor.select({
      id: machines.id,
      serverId: machines.serverId,
      userId: machines.userId,
      ownerUserId: machines.ownerUserId,
      lastHeartbeat: machines.lastHeartbeat,
      runtimes: machines.runtimes,
      installKind: machines.installKind,
      computerVersion: machines.computerVersion,
      daemonVersion: machines.daemonVersion,
    }).from(machines).where(inArray(machines.id, ids)),
    loadRuntimeReadinessFacts(ids, executor),
    executor.select({ machineId: computers.machineId }).from(computers)
      .where(and(inArray(computers.machineId, ids), isNull(computers.revokedAt))),
    // Through `machines` so the lookup is on (server_id, machine_id), the open-only
    // index's key. With bound ids alone the generic plan skips that index and
    // walks every pending/notified entry of (state, notify_after) on each call.
    executor.select({ machineId: computerOutageOccurrences.machineId, state: computerOutageOccurrences.state, firstOfflineAt: computerOutageOccurrences.firstOfflineAt })
      .from(machines)
      .innerJoin(computerOutageOccurrences, and(
        eq(computerOutageOccurrences.serverId, machines.serverId),
        eq(computerOutageOccurrences.machineId, machines.id),
        computerOutageIsOpen,
      ))
      .where(inArray(machines.id, ids)),
    executor.select({ machineId: computerUpgradeRequests.machineId, requestedAt: computerUpgradeRequests.requestedAt, deadlineAt: computerUpgradeRequests.deadlineAt })
      .from(computerUpgradeRequests)
      .where(and(inArray(computerUpgradeRequests.machineId, ids), isNull(computerUpgradeRequests.outcome))),
  ]);
  const upgrades = new Map<string, { requestedAtMs: number; deadlineAtMs: number }>();
  for (const row of upgradeRows) {
    const current = upgrades.get(row.machineId);
    if (!current || row.requestedAt.getTime() > current.requestedAtMs) upgrades.set(row.machineId, { requestedAtMs: row.requestedAt.getTime(), deadlineAtMs: row.deadlineAt.getTime() });
  }
  const names = new Map<string, string>();
  for (const [serverId, owners] of groupBy(rows, (row) => row.serverId, (row) => row.ownerUserId ?? row.userId)) {
    for (const [id, name] of await loadMemberDisplayNames(serverId, owners, executor)) names.set(id, name);
  }
  const managed = new Set(managedRows.map((row) => row.machineId));
  const outages = new Map(outageRows.map((row) => [row.machineId, { state: row.state as "pending" | "notified", sinceMs: row.firstOfflineAt.getTime() }]));
  await mapWithConcurrency(rows, 16, async (row) => {
    const [status, detection, held, modelCatalog, liveComputerVersion, piSdkCapable, builtinOptimisticCapable] = await Promise.all([
      orchestrator.getMachineStatus(row.id),
      orchestrator.getMachineRuntimeDetection(row.id).catch(() => null),
      versionHeld ? Promise.resolve(versionHeld.has(row.id)) : orchestrator.isMachineAgentWorkHeld(row.id).catch(() => false),
      machineRuntimeModelCatalogService.read(row.id).catch(() => null),
      orchestrator.getMachineComputerVersion
        ? orchestrator.getMachineComputerVersion(row.id).catch(() => null)
        : Promise.resolve(null),
      Array.isArray(row.runtimes) && row.runtimes.includes("pi") && !row.runtimes.includes("pi-sdk") && orchestrator.machineCapabilityIfKnown
        ? orchestrator.machineCapabilityIfKnown(row.id, DAEMON_CAPABILITY_RUNTIME_PI_SDK).catch(() => null)
        : Promise.resolve(null),
      orchestrator.machineCapabilityIfKnown
        ? orchestrator.machineCapabilityIfKnown(row.id, DAEMON_CAPABILITY_BUILTIN_OPTIMISTIC_PRESET_MODELS).catch(() => null)
        : Promise.resolve(null),
    ]);
    const confirmedRuntimes = detection?.status === "complete"
      ? (effectiveMachineRuntimesForServer(row.runtimes ?? [], { legacyPiSdkCompat: piSdkCapable === false }) ?? [])
      : null;
    result.set(row.id, {
      server: {
        online: status === "online",
        lastSeenAtMs: row.lastHeartbeat?.getTime() ?? null,
        outage: outages.get(row.id) ?? null,
        upgrade: upgrades.get(row.id) ?? null,
        managed: managed.has(row.id),
        versionHeld: held,
        managedByDesktop: row.installKind === "electron",
        computerVersion: liveComputerVersion?.trim() || row.computerVersion?.trim() || row.daemonVersion?.trim() || null,
        confirmedRuntimes,
        modelCatalog,
        builtinOptimisticModelsCapable: builtinOptimisticCapable === true,
      },
      ownerUserIds: [row.ownerUserId, row.userId],
      ownerName: names.get(row.ownerUserId ?? row.userId) ?? null,
      daemonFacts: daemonFacts.get(row.id) ?? [],
    });
  });
  return result;
}

function groupBy<T>(items: readonly T[], key: (item: T) => string, value: (item: T) => string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const item of items) out.set(key(item), [...(out.get(key(item)) ?? []), value(item)]);
  return out;
}

/**
 * Display names of these users as members of `serverId` (display name, else
 * name): who can fix a problem, shown to viewers who may not see the reason.
 * Never an email or any other account field; a non-member has none.
 */
export async function loadMemberDisplayNames(serverId: string, userIds: ReadonlyArray<string | null | undefined>, executor: DatabaseExecutor = getDb()): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const rows = await executor.select({ id: users.id, name: users.name, displayName: users.displayName })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(eq(serverMembers.serverId, serverId), inArray(serverMembers.userId, ids)));
  for (const row of rows) names.set(row.id, row.displayName || row.name);
  return names;
}

export type ReadinessOwnedAgent = ReadinessAgentInput & { creatorType?: string | null; creatorId?: string | null; assistantOwnerUserId?: string | null };

/** An agent's owner: a personal assistant's person, else the person who created it. */
export function readinessAgentOwnerUserId(agent: ReadinessOwnedAgent): string | null {
  return agent.assistantOwnerUserId ?? (agent.creatorType === "user" ? agent.creatorId ?? null : null);
}

/**
 * Who reads readiness. `isGuest`: a server guest (role `guest`) gets who
 * fixes it (`actor`) and how (`action`), never their name (Tenny, #14587
 * follow-up): a guest is outside the server and should not learn who owns
 * which Computer.
 */
export interface ReadinessViewer {
  userId: string;
  isServerAdmin: boolean;
  isGuest?: boolean;
}

/** The readiness viewer for a server role (`getActorServerRoleInServer`). */
export function readinessViewerForRole(userId: string, role: string | null | undefined): ReadinessViewer {
  return { userId, isServerAdmin: role === "owner" || role === "admin", isGuest: role === "guest" };
}

/** Who fixes a composed readiness, by name: the Computer's owner, or the agent's owner. None for a guest. */
function withActorName<T extends { actor: Readiness["actor"] }>(value: T, viewer: ReadinessViewer, computerOwnerName: string | null, agentOwnerName: string | null | undefined): T & { actorName?: string } {
  if (viewer.isGuest) return value;
  const name = value.actor === "computer_owner" ? computerOwnerName : value.actor === "agent_owner" ? agentOwnerName ?? null : null;
  return name ? { ...value, actorName: name } : value;
}

/** One agent's readiness as `viewer` may see it. `agentOwnerName`: its owner's member display name, when known. */
export function agentReadinessForViewer(
  agent: ReadinessOwnedAgent,
  computer: ComputerReadinessInputs,
  viewer: ReadinessViewer,
  nowMs: number,
  agentOwnerName?: string | null,
  options?: { hasLiveSession?: boolean },
): Readiness {
  const modelFact = agentModelUnavailableFact(agent, computer.server, options);
  const featureFloorFact = agentComputerFeatureTooOldFact(agent, computer.server, nowMs, options);
  const facts = [
    ...serverFactsForComputer(computer.server, [agent.runtime], nowMs),
    ...(modelFact ? [modelFact] : []),
    ...(featureFloorFact ? [featureFloorFact] : []),
    ...computer.daemonFacts,
  ];
  const composed = composeAgentReadiness(agent, facts, nowMs);
  const readiness = composed.state === "blocked" || composed.state === "waiting" || composed.state === "advisory"
    ? withActorName(composed, viewer, computer.ownerName, agentOwnerName)
    : composed;
  const agentOwnerUserId = readinessAgentOwnerUserId(agent);
  return trimReadinessForViewer(readiness, canSeeReadinessReason({
    viewerUserId: viewer.userId,
    viewerIsServerAdmin: viewer.isServerAdmin,
    computerOwnerUserIds: computer.ownerUserIds,
    agentOwnerUserId,
  }));
}

/** A Computer's readiness (itself and each of its runtimes) as `viewer` may see it. */
export function computerReadinessForViewer(
  runtimes: readonly string[],
  computer: ComputerReadinessInputs,
  viewer: ReadinessViewer,
  nowMs: number,
): ComputerReadiness {
  const facts = [...serverFactsForComputer(computer.server, [], nowMs), ...computer.daemonFacts];
  const composed = composeComputerReadiness(runtimes, facts, nowMs);
  const name = (each: Readiness) => (each.state === "blocked" || each.state === "waiting" ? withActorName(each, viewer, computer.ownerName, null) : each);
  const named: ComputerReadiness = { ...name(composed), runtimes: Object.fromEntries(Object.entries(composed.runtimes).map(([runtime, each]) => [runtime, name(each)])) };
  return trimComputerReadinessForViewer(named, canSeeReadinessReason({
    viewerUserId: viewer.userId,
    viewerIsServerAdmin: viewer.isServerAdmin,
    computerOwnerUserIds: computer.ownerUserIds,
  }));
}

// ── Needs attention (the machine list) ──

/**
 * The agents on these Computers (not deleted) that `finder` may find, for the
 * needs-attention summary: another person's personal assistant is left out
 * (agentFindableBy), as in the machine list's own counts, so its id, the
 * count and its owner's name never reach a member who cannot see it.
 */
export async function loadReadinessAgentsByMachine(machineIds: readonly string[], finder: AgentFinder, executor: DatabaseExecutor = getDb()): Promise<Map<string, ReadinessOwnedAgent[]>> {
  const byMachine = new Map<string, ReadinessOwnedAgent[]>();
  if (machineIds.length === 0) return byMachine;
  const rows = await executor.select({
    id: agents.id,
    machineId: agents.machineId,
    runtime: agents.runtime,
    model: agents.model,
    runtimeConfig: agents.runtimeConfig,
    reasoningEffort: agents.reasoningEffort,
    envVars: agents.envVars,
    creatorType: agents.creatorType,
    creatorId: agents.creatorId,
    assistantOwnerUserId: agents.assistantOwnerUserId,
    createdAt: agents.createdAt,
  }).from(agents).where(and(inArray(agents.machineId, [...new Set(machineIds)]), isNull(agents.deletedAt), agentFindableBy(finder)));
  const closedCatalogAgentIds = rows
    .filter((row) => runtimeHasClosedModelCatalog(row.runtime))
    .map((row) => row.id);
  const modelSetAtByAgent = closedCatalogAgentIds.length > 0
    ? await loadAgentModelSetAt(closedCatalogAgentIds, executor)
    : new Map<string, Date>();
  for (const { machineId, createdAt, ...agent } of rows) {
    if (!machineId) continue;
    const modelSetAt = runtimeHasClosedModelCatalog(agent.runtime)
      ? (modelSetAtByAgent.get(agent.id) ?? createdAt)
      : null;
    byMachine.set(machineId, [...(byMachine.get(machineId) ?? []), { ...openAgentRowSecretsIsolated(agent), modelSetAt }]);
  }
  return byMachine;
}

/**
 * A Computer's "needs attention" as `viewer` may see it: what a person must
 * act on (composeReadinessAttention), each with who fixes it by name. A
 * viewer who may not see the Computer's reasons keeps the count and the names.
 */
export function computerAttentionForViewer(
  computer: ComputerReadinessInputs,
  computerAgents: readonly ReadinessOwnedAgent[],
  update: "available" | "required" | null,
  viewer: ReadinessViewer,
  nowMs: number,
  agentOwnerNames: ReadonlyMap<string, string> = new Map(),
  liveAgentIds?: ReadonlySet<string>,
): ReadinessAttention {
  const modelFacts: ReadinessFact[] = [];
  for (const agent of computerAgents) {
    const hasLiveSession = liveAgentIds?.has(agent.id) === true;
    const fact = agentModelUnavailableFact(agent, computer.server, { hasLiveSession });
    if (fact) modelFacts.push(fact);
    const featureFact = agentComputerFeatureTooOldFact(agent, computer.server, nowMs, { hasLiveSession });
    if (featureFact) modelFacts.push(featureFact);
  }
  const facts = [...serverFactsForComputer(computer.server, computerAgents.map((agent) => agent.runtime), nowMs), ...modelFacts, ...computer.daemonFacts];
  const attention = composeReadinessAttention({
    facts,
    agents: computerAgents.map((agent) => ({ id: agent.id, chain: agentReadinessChain({ agentId: agent.id, runtime: agent.runtime, loginKey: agentLoginKey(agent), model: agent.model }) })),
    update,
    nowMs,
  });
  const byId = new Map(computerAgents.map((agent) => [agent.id, agent]));
  const named = {
    ...attention,
    items: attention.items.map((item) => {
      const owner = item.actor === "agent_owner" ? byId.get(item.agentIds?.[0] ?? "") : undefined;
      return withActorName(item, viewer, computer.ownerName, owner ? agentOwnerNames.get(readinessAgentOwnerUserId(owner) ?? "") : null);
    }),
  };
  return trimReadinessAttentionForViewer(named, canSeeReadinessReason({
    viewerUserId: viewer.userId,
    viewerIsServerAdmin: viewer.isServerAdmin,
    computerOwnerUserIds: computer.ownerUserIds,
  }));
}
