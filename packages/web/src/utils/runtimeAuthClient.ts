import {
  MACHINE_OPERATION_POLL_MS,
  RUNTIME_AUTH_LOGOUT_RELAY_BUDGET_MS,
  RUNTIME_AUTH_V1_RUNTIMES,
  RUNTIME_LIMIT_RESET_CLAUDE_RELAY_BUDGET_MS,
  RUNTIME_LIMIT_RESET_RELAY_BUDGET_MS,
  RUNTIME_UPGRADE_RELAY_BUDGET_MS,
  RUNTIME_UPDATE_CHECK_MAX_AGE_MS,
  RUNTIME_INSTALL_PLAN_RELAY_BUDGET_MS,
  RUNTIME_INSTALL_RELAY_BUDGET_MS,
  asMachineOperationId,
  currentTimeMs,
  asRuntimeAuthLoginId,
  isRuntimeAuthRuntime,
  runtimeAuthLoginEventSchema,
  runtimeAuthLoginResultSchema,
  runtimeAuthLogoutNeedsCapability,
  runtimeAuthProviderConnectResultSchema,
  runtimeAuthProvidersResultSchema,
  runtimeAuthSupports,
  runtimeLimitResetResultSchema,
  runtimeLimitResetsReadResultSchema,
  runtimeUpgradeResultSchema,
  runtimeInstallPlanSchema,
  runtimeInstallResultSchema,
} from "@botiverse/raft-shared";
import type {
  MachineOperationView,
  RuntimeAccountUsageProvider,
  RuntimeAccountUsageSnapshot,
  RuntimeLimitResetResult,
  RuntimeAuthLoginEventPush,
  RuntimeAuthLoginId,
  RuntimeAuthLoginRegion,
  RuntimeAuthLoginResultPush,
  RuntimeAuthLogoutResult,
  RuntimeAuthProviderConnectInput,
  RuntimeAuthProviderConnectResult,
  RuntimeAuthProvidersResult,
  RuntimeAuthRuntime,
  RuntimeAuthStatus,
  RuntimeAuthStatusReport,
  RuntimeLimitResetIdempotencyKey,
  RuntimeLimitResetKind,
  RuntimeLimitResetsReadResult,
  RuntimeUpgradeResult,
  RuntimeUpdateCheck,
  RuntimeUpdates,
  RuntimeInstallPlan,
  RuntimeInstallResult,
} from "@botiverse/raft-shared";
import type { Socket } from "socket.io-client";
import api from "../api/client";
import { getSocket, onSocketCreated } from "../api/socket";
import { RUNTIME_USAGE_REQUEST_HEADERS, usageSnapshotOf } from "./runtimeAccountUsageClient";

/**
 * task #17: the web side of logging a Computer's Claude Code / Codex in and
 * out (docs/contracts/runtime-auth.md). One read per (server, Computer),
 * cached in memory and re-read when the server says the Computer sent a new
 * status (`machine:runtime_auth:updated`, content-free). Login links and codes
 * arrive on this person's own sockets only, filtered by login id by the caller.
 *
 * Nothing here logs: the pasted code, and a provider's API key, go into one
 * request body each and nowhere else.
 */

export const RUNTIME_AUTH_CLIENT_CACHE_MS = 30_000;

/** `computer_not_attached`: no person attached this Computer, so nobody can relay a login for it. */
export type RuntimeAuthAvailability = "ok" | "computer_offline" | "computer_upgrade_required" | "computer_not_attached";

export interface RuntimeAuthView {
  status: RuntimeAuthStatusReport | null;
  availability: RuntimeAuthAvailability;
  /**
   * The runtimes this Computer signs in and out from here (its daemon's
   * capabilities); the others need a newer Computer. Absent from a server that
   * predates Kimi and Qoder: Claude Code and Codex then. A server-gated runtime
   * (Antigravity) is named only where the server offers it.
   */
  runtimes?: readonly RuntimeAuthRuntime[];
  /**
   * The runtimes this Computer signs out from here. Absent from a server that
   * predates Antigravity's sign-out: every runtime it signs in that has a
   * logout then, except one whose logout needs a newer daemon (Antigravity).
   */
  logoutRuntimes?: readonly RuntimeAuthRuntime[];
  canAct: boolean;
  /**
   * Claude limit resets on this Computer (behind claude_limit_reset_v2, for a
   * person who may act): `ok`, or `computer_upgrade_required` when its daemon
   * lacks the capability (an older Computer, or one not on Linux). Absent:
   * nothing to show.
   */
  claudeLimitResets?: "ok" | "computer_upgrade_required";
  /**
   * What this viewer may do with those resets, beside `claudeLimitResets`
   * (`canUse`: a redeem; `canConsent`: a read with consent at the 5-hour
   * limit). The current server sends both true: everyone it sends the resets
   * to (the person who connected the Computer, an owner or admin) may use
   * them. An older server sent both false to an owner or admin who did not
   * connect it, who may then only view them where the read needs no consent
   * (`claudeLimitResetOffer`). Absent: both allowed (the server enforces either way).
   */
  claudeLimitResetAccess?: { canUse: boolean; canConsent: boolean };
  /**
   * Upgrade a runtime's command-line tool from here: present only when the server offers it, the
   * viewer may act and the Computer runs a runtime's updater. Absent: no button.
   */
  runtimeUpgrade?: true;
  /**
   * With `runtimeUpgrade`: the runtimes this Computer last reported it can
   * upgrade (their OAR runtime has an updater). Upgrade is offered for these.
   */
  upgradableRuntimes?: readonly RuntimeAuthRuntime[];
  /**
   * With `runtimeUpgrade`: the Computer's read-only update check for those of
   * `upgradableRuntimes` it checked (a Computer and server with
   * SERVER_CAPABILITY_RUNTIME_UPDATE_CHECK_V1). The card offers Upgrade only
   * where it found a newer version (`runtimeUpdateOf`). Absent, or no entry
   * for the runtime: an older Computer or server; Upgrade as before.
   */
  runtimeUpdates?: RuntimeUpdates;
  /**
   * Install a runtime that is not on this Computer from here: present only
   * when the server offers it, the viewer may act (the same people as Upgrade)
   * and the Computer runs a runtime's installer. Absent: no Install.
   */
  runtimeInstall?: true;
  /**
   * With `runtimeInstall`: the runtimes this Computer last reported it can
   * install (not installed, and their OAR runtime has an installer). Install
   * is offered for these.
   */
  installableRuntimes?: readonly RuntimeAuthRuntime[];
}

/** Whether Upgrade is offered for this runtime here: the server's say-so, a viewer who may act, and a runtime the Computer can upgrade. */
export function runtimeUpgradeOffered(view: RuntimeAuthView | null, runtime: RuntimeAuthRuntime | null): boolean {
  return Boolean(view?.runtimeUpgrade && view.canAct && runtime && view.upgradableRuntimes?.includes(runtime));
}

/**
 * The Computer's update check for a runtime Upgrade is offered for, or null
 * when it reported none (an older Computer or server, a runtime OAR has no
 * check for). Only the card reads it: the agent form's `runtime_outdated`
 * line and the sign-in notice's `version_unsupported` offer Upgrade for a CLI
 * known to be too old. A check older than RUNTIME_UPDATE_CHECK_MAX_AGE_MS
 * counts as none.
 */
export function runtimeUpdateOf(view: RuntimeAuthView | null, runtime: RuntimeAuthRuntime | null, nowMs = currentTimeMs()): RuntimeUpdateCheck | null {
  if (!runtime || !runtimeUpgradeOffered(view, runtime)) return null;
  const update = view?.runtimeUpdates?.[runtime];
  if (!update) return null;
  // Older than the Computer keeps an answer (a stored report the server kept renewing): no answer, Upgrade as before.
  const checkedAtMs = Date.parse(update.checkedAt);
  return Number.isFinite(checkedAtMs) && nowMs - checkedAtMs <= RUNTIME_UPDATE_CHECK_MAX_AGE_MS ? update : null;
}

/** Whether Install is offered for this runtime here: the server's say-so, a viewer who may act, and a runtime the Computer can install. */
export function runtimeInstallOffered(view: RuntimeAuthView | null, runtime: RuntimeAuthRuntime | null): boolean {
  return Boolean(view?.runtimeInstall && view.canAct && runtime && view.installableRuntimes?.includes(runtime));
}

/** Whether this Computer signs the runtime in and out from here, or needs upgrading first. */
export function runtimeAuthComputerSupports(view: RuntimeAuthView, runtime: RuntimeAuthRuntime): boolean {
  return (view.runtimes ?? RUNTIME_AUTH_V1_RUNTIMES).includes(runtime);
}

/** Whether this Computer signs the runtime out from here (an older one may sign it in but not out: Antigravity). */
export function runtimeAuthComputerSignsOut(view: RuntimeAuthView, runtime: RuntimeAuthRuntime): boolean {
  if (!runtimeAuthSupports(runtime, "logout")) return false;
  if (view.logoutRuntimes) return view.logoutRuntimes.includes(runtime);
  return !runtimeAuthLogoutNeedsCapability(runtime) && runtimeAuthComputerSupports(view, runtime);
}

export const RUNTIME_AUTH_UPDATED_EVENT = "machine:runtime_auth:updated";
export const RUNTIME_AUTH_LOGIN_EVENT = "runtime_auth:login:event";
export const RUNTIME_AUTH_LOGIN_RESULT_EVENT = "runtime_auth:login:result";

export type RuntimeAuthLoginEventMessage = RuntimeAuthLoginEventPush & { serverId: string };
export type RuntimeAuthLoginResultMessage = RuntimeAuthLoginResultPush & { serverId: string };

/** The socket surface this client needs: listen and stop listening. */
export type RuntimeAuthSocket = Pick<Socket, "on" | "off">;

/**
 * Where the client finds the socket: the current instance, and a call when a
 * new instance replaces it (a reconnect drops every listener on the old one).
 */
export interface RuntimeAuthSocketSource {
  current(): RuntimeAuthSocket | null;
  onReplaced(listener: () => void): () => void;
}

/** Past the server's relay budget, for the last poll and transport. */
const MACHINE_OPERATION_SLACK_MS = 10_000;

/**
 * Every request here names its server (`serverId`, sent as X-Server-Id): the
 * URL carries a server id the server checks the header against
 * (requireServerMatchesParam), and the current server may have changed since
 * the caller took it, or while a Computer operation is polled. Left to the
 * client's interceptor, the header would be the current server's and the
 * request a 400 `server_id_mismatch` (#proj-frontend:#141).
 */
export interface RuntimeAuthHttp {
  get<T>(url: string, serverId: string): Promise<T>;
  post<T>(url: string, body: unknown, serverId: string): Promise<T>;
}

/**
 * A failed read of a Computer operation's answer that will not pass by
 * reading again: a 4xx other than 408 (timeout) and 429 (rate limit). A 404
 * (expired, another replica's restart) is the usual one; a 400 or 403 means
 * this read is refused as asked, and repeating it every poll until the budget
 * ends only hides that. A 401 reaching here is past the client's refresh and
 * its one retry (api/client.ts, which resends the same X-Server-Id): the
 * session is gone. A 5xx or a lost connection is a blip: read again.
 */
export function machineOperationPollGivesUp(status: number | null): boolean {
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** Thrown by `startLogin` (no valid login id) or a provider call (no valid result) when the server's answer does not check out. */
export class RuntimeAuthMalformedResponseError extends Error {
  constructor() {
    super("The server answered in a shape this page does not read");
  }
}

/** The runtime's status in a view, or null when the Computer has not reported it. */
export function runtimeAuthStatusOf(view: RuntimeAuthView | null, runtime: RuntimeAuthRuntime): RuntimeAuthStatus | null {
  return view?.status?.runtimes[runtime] ?? null;
}

function viewKey(serverId: string, machineId: string): string {
  return `${serverId}\0${machineId}`;
}

function base(serverId: string, machineId: string): string {
  return `/servers/${encodeURIComponent(serverId)}/machines/${encodeURIComponent(machineId)}/runtime-auth`;
}

type LoginHandlers = {
  event: (message: RuntimeAuthLoginEventMessage) => void;
  result: (message: RuntimeAuthLoginResultMessage) => void;
};

/** The routing fields every login push carries, checked; null when any is off. */
function loginPushHeader(payload: unknown): { serverId: string; machineId: string; runtime: RuntimeAuthRuntime; loginId: RuntimeAuthLoginId } | null {
  if (!payload || typeof payload !== "object") return null;
  const { serverId, machineId, runtime, loginId } = payload as Record<string, unknown>;
  if (typeof serverId !== "string" || typeof machineId !== "string" || !isRuntimeAuthRuntime(runtime)) return null;
  const id = typeof loginId === "string" ? asRuntimeAuthLoginId(loginId) : null;
  return id ? { serverId, machineId, runtime, loginId: id } : null;
}

export interface BrokenRuntimeUpgradeEntry {
  readonly runtime: RuntimeAuthRuntime;
  readonly state: { readonly kind: "done"; readonly result: Extract<RuntimeUpgradeResult, { kind: "broken" }> };
}

const EMPTY_BROKEN_UPGRADES: readonly BrokenRuntimeUpgradeEntry[] = [];

export class RuntimeAuthClient {
  /**
   * A POST that waits on the Computer (#otter-lounge:#1): the edge in front of
   * the API closes a request that sends nothing for 30 s, so the server starts
   * it (`respondAsync`) and this reads its answer until the server's own relay
   * budget (plus slack) is over. An older server answers directly. The answer's
   * status and body come back as the direct request's would have: a failure
   * throws with `response` as the HTTP error would. No answer in time throws
   * with no response, an outcome never learned, as a cut request did.
   */
  private async postWaitingOnComputer<T>(serverId: string, url: string, body: Record<string, unknown>, budgetMs: number): Promise<T> {
    const started = await this.http.post<T | { operationId?: unknown }>(url, { ...body, respondAsync: true }, serverId);
    const operationId = asMachineOperationId((started as { operationId?: unknown } | null)?.operationId);
    if (!operationId) return started as T;
    const deadline = this.now() + budgetMs + MACHINE_OPERATION_SLACK_MS;
    const path = `/servers/${encodeURIComponent(serverId)}/machine-operations/${operationId}`;
    while (this.now() < deadline) {
      await this.sleep(MACHINE_OPERATION_POLL_MS);
      let view: MachineOperationView;
      try {
        view = await this.http.get<MachineOperationView>(path, serverId);
      } catch (error) {
        // Gone or refused (machineOperationPollGivesUp): never learned. A blip: read again.
        if (machineOperationPollGivesUp(runtimeAuthRequestError(error).status)) break;
        continue;
      }
      if (view.state !== "done") continue;
      if (view.status >= 400) throw Object.assign(new Error(`Request failed with status code ${view.status}`), { response: { status: view.status, data: view.body } });
      return view.body as T;
    }
    throw new Error("The Computer's answer did not arrive in time");
  }

  private readonly cache = new Map<string, { value: RuntimeAuthView; expiresAt: number }>();
  private readonly reads = new Map<string, Promise<RuntimeAuthView>>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly brokenUpgrades = new Map<string, Map<RuntimeAuthRuntime, BrokenRuntimeUpgradeEntry>>();
  private readonly brokenUpgradeSnapshots = new Map<string, readonly BrokenRuntimeUpgradeEntry[]>();
  private readonly brokenUpgradeListeners = new Map<string, Set<() => void>>();
  private readonly loginHandlers = new Set<LoginHandlers>();
  /** The socket instance the handlers below are on, or null when none is needed. */
  private attached: RuntimeAuthSocket | null = null;
  private stopReplacedWatch: (() => void) | null = null;

  constructor(
    private readonly http: RuntimeAuthHttp,
    private readonly socketSource: RuntimeAuthSocketSource,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  read(serverId: string, machineId: string): Promise<RuntimeAuthView> {
    const key = viewKey(serverId, machineId);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) return Promise.resolve(cached.value);
    const pending = this.reads.get(key);
    if (pending) return pending;
    const request = this.http.get<RuntimeAuthView>(base(serverId, machineId), serverId).then((value) => {
      if (this.reads.get(key) === request) {
        this.cache.set(key, { value, expiresAt: this.now() + RUNTIME_AUTH_CLIENT_CACHE_MS });
      }
      this.reconcileBrokenUpgrades(serverId, machineId, value);
      return value;
    }).finally(() => {
      if (this.reads.get(key) === request) this.reads.delete(key);
    });
    this.reads.set(key, request);
    return request;
  }

  /** Drops the cached view so the next read asks the server, and tells every watcher. */
  invalidate(serverId: string, machineId: string): void {
    const key = viewKey(serverId, machineId);
    this.cache.delete(key);
    this.reads.delete(key);
    this.notify(machineId);
  }

  /**
   * Calls `onChange` whenever this Computer's status may have changed (a new
   * report, a login or logout from this page). The watcher re-reads.
   */
  watch(machineId: string, onChange: () => void): () => void {
    let set = this.listeners.get(machineId);
    if (!set) {
      set = new Set();
      this.listeners.set(machineId, set);
    }
    set.add(onChange);
    this.syncSocket();
    return () => {
      const current = this.listeners.get(machineId);
      current?.delete(onChange);
      if (current && current.size === 0) this.listeners.delete(machineId);
      this.syncSocket();
    };
  }

  /**
   * Listens for login events and results on this person's sockets. Pushes
   * whose routing fields, login id or payload do not check out are dropped here.
   */
  onLogin(handlers: LoginHandlers): () => void {
    this.loginHandlers.add(handlers);
    this.syncSocket();
    return () => {
      this.loginHandlers.delete(handlers);
      this.syncSocket();
    };
  }

  /**
   * Starts a login on the Computer; the id is checked before anyone may use it.
   * `region`: the one the person chose, for a runtime whose login asks for one (Kimi).
   * `providerId`: the provider to sign in, for a runtime that signs in per provider (Pi, OpenCode).
   * `oauthMethod`: the OAuth sign-in the person chose, by its label, for a runtime that offers several (OpenCode).
   */
  async startLogin(serverId: string, machineId: string, runtime: RuntimeAuthRuntime, region?: RuntimeAuthLoginRegion, providerId?: string, oauthMethod?: string): Promise<{ loginId: RuntimeAuthLoginId }> {
    const body = region || providerId || oauthMethod
      ? { ...(region ? { region } : {}), ...(providerId ? { providerId } : {}), ...(oauthMethod ? { oauthMethod } : {}) }
      : undefined;
    const answer = await this.http.post<{ loginId?: unknown } | null>(`${base(serverId, machineId)}/${runtime}/login`, body, serverId);
    const loginId = typeof answer?.loginId === "string" ? asRuntimeAuthLoginId(answer.loginId) : null;
    if (!loginId) throw new RuntimeAuthMalformedResponseError();
    return { loginId };
  }

  /** Sends the one-time code to that Computer's login. Never log `code`. */
  async submitCode(serverId: string, machineId: string, runtime: RuntimeAuthRuntime, loginId: RuntimeAuthLoginId, code: string): Promise<void> {
    await this.http.post(`${base(serverId, machineId)}/${runtime}/login/${encodeURIComponent(loginId)}/code`, { code }, serverId);
  }

  async cancelLogin(serverId: string, machineId: string, runtime: RuntimeAuthRuntime, loginId: RuntimeAuthLoginId): Promise<void> {
    await this.http.post(`${base(serverId, machineId)}/${runtime}/login/${encodeURIComponent(loginId)}/cancel`, undefined, serverId);
  }

  /** `providerId`: the one provider to sign out, for a runtime that signs in per provider (Pi). */
  async logout(serverId: string, machineId: string, runtime: RuntimeAuthRuntime, providerId?: string): Promise<RuntimeAuthLogoutResult> {
    const { result } = await this.postWaitingOnComputer<{ result: RuntimeAuthLogoutResult }>(
      serverId,
      `${base(serverId, machineId)}/${runtime}/logout`,
      providerId ? { providerId } : {},
      RUNTIME_AUTH_LOGOUT_RELAY_BUDGET_MS,
    );
    return result;
  }

  /**
   * Runs the runtime's own updater on the Computer (a person pressed Upgrade)
   * and answers its outcome, checked here. `brokenOutcome: true` tells the
   * server this page reads `kind: "broken"` (an older tab gets `failed` instead);
   * `failedReason: true`, that it reads `failed`'s `reason` (an older tab gets none).
   * The Computer re-detects its runtimes afterwards and reports the new status on its own.
   */
  async upgradeRuntime(serverId: string, machineId: string, runtime: RuntimeAuthRuntime): Promise<RuntimeUpgradeResult> {
    const url = `/servers/${encodeURIComponent(serverId)}/machines/${encodeURIComponent(machineId)}/runtimes/${runtime}/upgrade`;
    const answer = await this.postWaitingOnComputer<{ result?: unknown } | null>(serverId, url, { brokenOutcome: true, failedReason: true }, RUNTIME_UPGRADE_RELAY_BUDGET_MS);
    const parsed = runtimeUpgradeResultSchema.safeParse(answer?.result);
    if (!parsed.success) throw new RuntimeAuthMalformedResponseError();
    if (parsed.data.kind === "broken") {
      this.recordBrokenUpgrade(serverId, machineId, runtime, parsed.data);
    } else if (parsed.data.kind === "upgraded" || parsed.data.kind === "current" || parsed.data.kind === "unchanged") {
      this.clearBrokenUpgrade(serverId, machineId, runtime);
    }
    return parsed.data;
  }

  /**
   * Broken upgrade outcomes remembered for this Computer so the Computer page
   * keeps showing the reinstall guidance even after the post-failure rescan
   * removes the broken runtime chip and unmounts its hover card. Returns a
   * referentially stable snapshot for `useSyncExternalStore`.
   */
  brokenUpgradesOf(serverId: string, machineId: string): readonly BrokenRuntimeUpgradeEntry[] {
    return this.brokenUpgradeSnapshots.get(viewKey(serverId, machineId)) ?? EMPTY_BROKEN_UPGRADES;
  }

  watchBrokenUpgrades(serverId: string, machineId: string, onChange: () => void): () => void {
    const key = viewKey(serverId, machineId);
    let set = this.brokenUpgradeListeners.get(key);
    if (!set) {
      set = new Set();
      this.brokenUpgradeListeners.set(key, set);
    }
    set.add(onChange);
    return () => {
      const current = this.brokenUpgradeListeners.get(key);
      current?.delete(onChange);
      if (current && current.size === 0) this.brokenUpgradeListeners.delete(key);
    };
  }

  private recordBrokenUpgrade(
    serverId: string,
    machineId: string,
    runtime: RuntimeAuthRuntime,
    result: Extract<RuntimeUpgradeResult, { kind: "broken" }>,
  ): void {
    const key = viewKey(serverId, machineId);
    let map = this.brokenUpgrades.get(key);
    if (!map) {
      map = new Map();
      this.brokenUpgrades.set(key, map);
    }
    map.set(runtime, { runtime, state: { kind: "done", result } });
    this.brokenUpgradeSnapshots.set(key, [...map.values()]);
    this.notifyBrokenUpgrades(key);
  }

  private clearBrokenUpgrade(serverId: string, machineId: string, runtime: RuntimeAuthRuntime): void {
    const key = viewKey(serverId, machineId);
    const map = this.brokenUpgrades.get(key);
    if (!map || !map.delete(runtime)) return;
    if (map.size === 0) {
      this.brokenUpgrades.delete(key);
      this.brokenUpgradeSnapshots.delete(key);
    } else {
      this.brokenUpgradeSnapshots.set(key, [...map.values()]);
    }
    this.notifyBrokenUpgrades(key);
  }

  private reconcileBrokenUpgrades(serverId: string, machineId: string, view: RuntimeAuthView): void {
    const key = viewKey(serverId, machineId);
    const map = this.brokenUpgrades.get(key);
    if (!map || map.size === 0) return;
    let changed = false;
    for (const runtime of [...map.keys()]) {
      const status = view.status?.runtimes[runtime];
      if (status && status.kind !== "unavailable") {
        map.delete(runtime);
        changed = true;
      }
    }
    if (!changed) return;
    if (map.size === 0) {
      this.brokenUpgrades.delete(key);
      this.brokenUpgradeSnapshots.delete(key);
    } else {
      this.brokenUpgradeSnapshots.set(key, [...map.values()]);
    }
    this.notifyBrokenUpgrades(key);
  }

  private notifyBrokenUpgrades(key: string): void {
    const set = this.brokenUpgradeListeners.get(key);
    if (!set) return;
    for (const listener of [...set]) listener();
  }

  /**
   * What installing the runtime on the Computer would run (a person pressed
   * Install), read there without running anything, checked here. Only the
   * runtime is sent: the commands are the Computer's to say.
   */
  async runtimeInstallPlan(serverId: string, machineId: string, runtime: RuntimeAuthRuntime): Promise<RuntimeInstallPlan> {
    const url = `/servers/${encodeURIComponent(serverId)}/machines/${encodeURIComponent(machineId)}/runtimes/${runtime}/install-plan`;
    const answer = await this.postWaitingOnComputer<{ plan?: unknown } | null>(serverId, url, {}, RUNTIME_INSTALL_PLAN_RELAY_BUDGET_MS);
    const parsed = runtimeInstallPlanSchema.safeParse(answer?.plan);
    if (!parsed.success) throw new RuntimeAuthMalformedResponseError();
    return parsed.data;
  }

  /**
   * Runs the runtime's own installer on the Computer (the person confirmed
   * its plan) and answers its outcome, checked here. Only the runtime is
   * named; `failureReason: true` says this page reads a `failed` result's
   * OAR reason (runtimeInstallCopy), `outputTail: true` its redacted last
   * lines of output (RuntimeInstallOutcome; answered to this person only).
   * The Computer re-detects its runtimes afterwards on its own.
   */
  async installRuntime(serverId: string, machineId: string, runtime: RuntimeAuthRuntime): Promise<RuntimeInstallResult> {
    const url = `/servers/${encodeURIComponent(serverId)}/machines/${encodeURIComponent(machineId)}/runtimes/${runtime}/install`;
    const answer = await this.postWaitingOnComputer<{ result?: unknown } | null>(serverId, url, { failureReason: true, outputTail: true }, RUNTIME_INSTALL_RELAY_BUDGET_MS);
    const parsed = runtimeInstallResultSchema.safeParse(answer?.result);
    if (!parsed.success) throw new RuntimeAuthMalformedResponseError();
    if (parsed.data.kind === "installed" || parsed.data.kind === "already_installed") {
      this.clearBrokenUpgrade(serverId, machineId, runtime);
    }
    return parsed.data;
  }

  /**
   * Spends one of the runtime account's limit resets on the Computer (Codex).
   * `idempotencyKey` names one confirmed click: pass the same key to retry an
   * attempt whose outcome was never learned (a timeout, `unknown`), so the
   * retry never spends a second reset. Answers the outcome and the usage the
   * Computer read right after it (null when it could not), checked here.
   */
  async redeemLimitReset(
    serverId: string,
    machineId: string,
    provider: RuntimeAccountUsageProvider,
    idempotencyKey: RuntimeLimitResetIdempotencyKey,
    /** Claude: the one kind the person chose. Naming it also tells the server this page reads every result shape. */
    kind?: RuntimeLimitResetKind,
  ): Promise<{ result: RuntimeLimitResetResult; snapshot: RuntimeAccountUsageSnapshot | null }> {
    const url = `/servers/${encodeURIComponent(serverId)}/machines/${encodeURIComponent(machineId)}/runtime-account-usage/${provider}/limit-reset`;
    const answer = await this.postWaitingOnComputer<{ result?: unknown; snapshot?: unknown } | null>(
      serverId,
      url,
      // onboardingRequiredReason: this page reads `unsupported: onboarding_required`.
      kind ? { idempotencyKey, kind, onboardingRequiredReason: true } : { idempotencyKey },
      kind ? RUNTIME_LIMIT_RESET_CLAUDE_RELAY_BUDGET_MS : RUNTIME_LIMIT_RESET_RELAY_BUDGET_MS,
    );
    const result = runtimeLimitResetResultSchema.safeParse(answer?.result);
    if (!result.success) throw new RuntimeAuthMalformedResponseError();
    return { result: result.data, snapshot: answer?.snapshot ? usageSnapshotOf(answer.snapshot) : null };
  }

  /**
   * Reads which limit resets the Claude account holds on the Computer (it
   * opens Claude Code's own command for each kind and cancels it). Only on a
   * person's click. `consent`: the person accepted that, at the 5-hour limit,
   * opening the command can use the older program's 5-hour reset.
   */
  async readLimitResets(serverId: string, machineId: string, consent: boolean): Promise<RuntimeLimitResetsReadResult> {
    const url = `/servers/${encodeURIComponent(serverId)}/machines/${encodeURIComponent(machineId)}/runtime-account-usage/claude/limit-resets/read`;
    const answer = await this.postWaitingOnComputer<{ result?: unknown } | null>(
      serverId,
      url,
      // onboardingRequiredReason: this page reads `unsupported: onboarding_required`.
      consent ? { consent: true, onboardingRequiredReason: true } : { onboardingRequiredReason: true },
      RUNTIME_LIMIT_RESET_CLAUDE_RELAY_BUDGET_MS,
    );
    const parsed = runtimeLimitResetsReadResultSchema.safeParse(answer?.result);
    if (!parsed.success) throw new RuntimeAuthMalformedResponseError();
    return parsed.data;
  }

  /** The providers a runtime with `connect_provider` (Qwen Code, Pi) offers on the Computer, read there. */
  async listProviders(serverId: string, machineId: string, runtime: RuntimeAuthRuntime): Promise<RuntimeAuthProvidersResult> {
    const answer = await this.http.get<{ result?: unknown } | null>(`${base(serverId, machineId)}/${runtime}/providers`, serverId);
    const parsed = runtimeAuthProvidersResultSchema.safeParse(answer?.result);
    if (!parsed.success) throw new RuntimeAuthMalformedResponseError();
    return parsed.data;
  }

  /**
   * Saves a provider's API key on the Computer. The key goes into this one
   * request body and nowhere else; never log `input`. The status is re-read
   * by the caller once the Computer answers.
   */
  async connectProvider(serverId: string, machineId: string, runtime: RuntimeAuthRuntime, input: RuntimeAuthProviderConnectInput): Promise<RuntimeAuthProviderConnectResult> {
    const answer = await this.http.post<{ result?: unknown } | null>(`${base(serverId, machineId)}/${runtime}/connect-provider`, input, serverId);
    const parsed = runtimeAuthProviderConnectResultSchema.safeParse(answer?.result);
    if (!parsed.success) throw new RuntimeAuthMalformedResponseError();
    return parsed.data;
  }

  clear(): void {
    this.cache.clear();
    this.reads.clear();
  }

  private notify(machineId: string): void {
    for (const listener of [...(this.listeners.get(machineId) ?? [])]) listener();
  }

  private readonly handleUpdated = (payload: { machineId?: unknown } | null) => {
    const machineId = payload?.machineId;
    if (typeof machineId !== "string") return;
    // The event names only the Computer: drop every server's view of it.
    for (const key of [...this.cache.keys(), ...this.reads.keys()]) {
      if (key.endsWith(`\0${machineId}`)) {
        this.cache.delete(key);
        this.reads.delete(key);
      }
    }
    this.notify(machineId);
  };

  private readonly handleLoginEvent = (payload: unknown) => {
    const header = loginPushHeader(payload);
    const event = header ? runtimeAuthLoginEventSchema.safeParse((payload as { event?: unknown }).event) : null;
    if (!header || !event?.success) return;
    for (const handlers of [...this.loginHandlers]) handlers.event({ ...header, event: event.data });
  };

  private readonly handleLoginResult = (payload: unknown) => {
    const header = loginPushHeader(payload);
    const result = header ? runtimeAuthLoginResultSchema.safeParse((payload as { result?: unknown }).result) : null;
    if (!header || !result?.success) return;
    for (const handlers of [...this.loginHandlers]) handlers.result({ ...header, result: result.data });
  };

  /**
   * Keeps the handlers on the socket instance in use while anyone listens: a
   * reconnect makes a new instance (the old one lost every listener), so the
   * handlers move to it.
   */
  private syncSocket(): void {
    const needed = this.listeners.size > 0 || this.loginHandlers.size > 0;
    if (needed && !this.stopReplacedWatch) {
      this.stopReplacedWatch = this.socketSource.onReplaced(() => this.syncSocket());
    } else if (!needed && this.stopReplacedWatch) {
      this.stopReplacedWatch();
      this.stopReplacedWatch = null;
    }
    const target = needed ? this.socketSource.current() : null;
    if (target === this.attached) return;
    const previous = this.attached;
    if (previous) {
      previous.off(RUNTIME_AUTH_UPDATED_EVENT, this.handleUpdated);
      previous.off(RUNTIME_AUTH_LOGIN_EVENT, this.handleLoginEvent);
      previous.off(RUNTIME_AUTH_LOGIN_RESULT_EVENT, this.handleLoginResult);
    }
    this.attached = target;
    if (target) {
      target.on(RUNTIME_AUTH_UPDATED_EVENT, this.handleUpdated);
      target.on(RUNTIME_AUTH_LOGIN_EVENT, this.handleLoginEvent);
      target.on(RUNTIME_AUTH_LOGIN_RESULT_EVENT, this.handleLoginResult);
    }
  }
}

/** The API client's requests, each sent as for the server it names (X-Server-Id). */
export const runtimeAuthApiHttp: RuntimeAuthHttp = {
  get: async <T,>(url: string, serverId: string) => (await api.get<T>(url, { headers: { "X-Server-Id": serverId } })).data,
  // A limit reset answers with a usage snapshot: say this build reads window scopes.
  post: async <T,>(url: string, body: unknown, serverId: string) =>
    (await api.post<T>(url, body ?? {}, { headers: { ...RUNTIME_USAGE_REQUEST_HEADERS, "X-Server-Id": serverId } })).data,
};

export const runtimeAuthClient = new RuntimeAuthClient(
  runtimeAuthApiHttp,
  { current: () => getSocket(), onReplaced: (listener) => onSocketCreated(() => listener()) },
);

/** The server's error code on a failed request (`{code}` in the body), and its HTTP status. */
export function runtimeAuthRequestError(error: unknown): { status: number | null; code: string | null } {
  const response = (error as { response?: { status?: unknown; data?: { code?: unknown } } } | null)?.response;
  return {
    status: typeof response?.status === "number" ? response.status : null,
    code: typeof response?.data?.code === "string" ? response.data.code : null,
  };
}
