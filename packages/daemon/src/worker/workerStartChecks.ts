// Worker v1: whether a Worker may start, and on what (moved verbatim from
// workerHost.ts): the refusals a start answers with (`WorkerStartRefused`,
// `WorkerStartFailed`), the runtimes a Worker of the parent could run on here
// with their sign-in and quota (`runtimeRows`, `raft worker runtimes`), the
// checks of a `--runtime` start, and the model and effort a start chose
// (`workerChoice`). It reads the WorkerHost's deps, never its Workers or
// delegations.

import { formatWorkerDuration, getRuntimeInfo, hydrateRuntimeConfig, runtimeConfigCodexAccess, runtimeConfigToLaunchFields, RUNTIME_MODELS, workerChoicePinnedRefusal, workerComputerPinnedRefusal, workerEffortUnknownRefusal, workerModelUnknownRefusal, workerCodexAccessPendingRefusal, workerRuntimeCodexAccessRefusal, workerRuntimeRefusal, workerRuntimeVerdict, workerOneLine as one, workerOneLineValues, workerTopLevelRefusal, WORKERS_NOT_ON, type AgentConfig, type CodexAccess, type DaemonApiResponseByRoute, type RuntimeModelSet, type WorkerRuntimeRefusalReason } from "@botiverse/raft-shared";
import { OAR_HOSTED_RUNTIMES, type WorkerParentLaunch } from "../agentHost/oarAgentHost";
import { startCodexAccess } from "../procRuntimeAccess";
import type { DelegationConflict, DelegationParseRefusal } from "./delegationTable";
import type { WorkerHostDeps, WorkerStartRequest } from "./workerHost";
import { launchEffortOf, workerChoicePin, workerChoicePinValue, workerCrossRuntimeLaunchConfig, workerModeFor, workerModelOf, type WorkerChoice } from "./workerLaunchConfig";
import { delegationConflictText } from "./workerText";

export type WorkerStartRefusalCode =
  /** The parent's Server has `worker_v1` off. */
  | "worker_v1_off"
  /** The parent has no committed, running session on this Computer's OAR host. */
  | "parent_not_running"
  /** The parent runs on this Computer's legacy host, which has no Workers. */
  | "parent_on_legacy_host"
  | "daemon_shutting_down"
  /** The object cannot be delegated (`reason`): a channel or DM top level, not a conversation, a task without its source. */
  | "object_not_delegable"
  /** #22: a start with no conversation while this Computer or its server cannot read holdings (`workerHoldingsGate`); thrown with its text. */
  | "holdings_upgrade_required"
  /** The object, or a part of its scope, is with another Worker (`conflict`). */
  | "object_delegated"
  /** `--model` is not in the model list this Computer last read for the parent's runtime. */
  | "worker_model_unknown"
  /** `--effort` is not a level the Worker's model takes, by that list. */
  | "worker_effort_unknown"
  /** The parent's environment sets a variable that would override `--model` or `--effort` (`workerChoicePin`). */
  | "worker_choice_pinned"
  /** S-8: the parent, on another runtime, has taken a Codex config with an access choice it has not restarted into (`codexAccessRefusal`). */
  | "worker_codex_access_pending"
  // Worker v1 step 2, `--runtime`, in the order they are checked (each with its own text, `workerRuntimeRefusal`):
  /** S-8: the parent runs with a Codex access choice (Auto, or this Computer's Codex config); a Worker on another runtime would run outside it (`codexAccessRefusal`). */
  | "worker_runtime_codex_access"
  /** Not a runtime Raft runs. */
  | "worker_runtime_unknown"
  /** Not installed on this Computer (not among the runtimes it reported ready). */
  | "worker_runtime_not_installed"
  /** The Server does not run it here (`workerRuntimes.serverAllows`, or an older Server that says nothing). */
  | "worker_runtime_not_allowed"
  /** The Computer's owner has not turned it on for Workers (`workerRuntimes.ownerTurnedOn`). */
  | "worker_runtime_not_turned_on"
  /** This Computer's OAR host cannot run it (`OAR_HOSTED_RUNTIMES`). */
  | "worker_runtime_no_oar_host"
  /** This Computer's own sign-in for it reads signed out. */
  | "worker_runtime_not_signed_in"
  /** A used-up quota holds on this Computer's sign-in for it (the provider-limit ledger). */
  | "worker_runtime_quota_used_up"
  /** Its sign-in reads signed in, but the ledger holds a rejection of it (runtimePreflight.ts's second check). */
  | "worker_runtime_credential_invalid"
  /** An `--also` that is not a conversation, is with another Worker, or one too many; or the object is in a running Worker's `--also` (its own text). */
  | "worker_also_refused"
  /** #40 `--cwd`: a directory a Worker may not start in, or a runtime that cannot start elsewhere (its own text, workerCwd.ts). */
  | "worker_cwd_refused"
  /** #40 `--name`: outside the charset, reserved, or another live Worker's (its own text). */
  | "worker_label_refused";

/**
 * What the parent is told (the lines the CLI prints after `Error: `), with its
 * next step where it has one; a delegation conflict names its holder instead.
 * `object`: the conversation it asked to delegate.
 */
const REFUSAL_TEXT: Record<WorkerStartRefusalCode, (object: string) => string> = {
  worker_v1_off: () => WORKERS_NOT_ON,
  parent_not_running: () => "You have no running session on this Computer to start a Worker beside.",
  // Reviewed text (Sage): exactly these two lines.
  parent_on_legacy_host: (object) => `Workers are not available to you: you run on an older runtime host.\nNext: handle ${one(object)} yourself.`,
  daemon_shutting_down: () => "This Computer is shutting down; no Worker can start now.",
  object_not_delegable: () => "This conversation cannot be given to a Worker",
  holdings_upgrade_required: () => "A Worker with no conversation needs an upgrade first.",
  object_delegated: () => "This conversation is already with a Worker.",
  // Always thrown with their own text (`detail.text`: the models or levels to choose from).
  worker_model_unknown: () => "That model is not one this Computer lists for your runtime.",
  worker_effort_unknown: () => "That effort is not one the model takes.",
  worker_choice_pinned: () => "Your environment sets the model or effort the Worker would run on.",
  // Always thrown with their own text (`workerRuntimeCodexAccessRefusal`, `workerRuntimeRefusal`).
  worker_codex_access_pending: () => "Your Codex access changed; start Workers once you have restarted into it.",
  worker_runtime_codex_access: () => "Your Codex access keeps your Workers on your own runtime.",
  worker_runtime_unknown: () => "That is not a runtime Raft runs.",
  worker_runtime_not_installed: () => "That runtime is not installed on this Computer.",
  worker_runtime_not_allowed: () => "This server does not run that runtime's Workers on this Computer.",
  worker_runtime_not_turned_on: () => "That runtime is not turned on for Workers on this Computer.",
  worker_runtime_no_oar_host: () => "This Computer cannot run that runtime's Workers.",
  worker_runtime_not_signed_in: () => "That runtime is not signed in on this Computer.",
  worker_runtime_credential_invalid: () => "That runtime's sign-in on this Computer no longer works.",
  worker_runtime_quota_used_up: () => "That runtime's quota on this Computer is used up.",
  worker_also_refused: () => "That --also cannot be given to a Worker.",
  // Always thrown with its own text (`workerCwdRefusal`).
  worker_cwd_refused: () => "A Worker cannot start in that directory. No Worker was started.",
  // Always thrown with its own text (`workerLabelRefusal`, `workerLabelTakenRefusal`).
  worker_label_refused: () => "That --name cannot be given. No Worker was started.",
};

export class WorkerStartRefused extends Error {
  override readonly name = "WorkerStartRefused";
  constructor(
    readonly code: WorkerStartRefusalCode,
    readonly detail: { reason?: DelegationParseRefusal; conflict?: DelegationConflict; object?: string; topLevel?: { target: string; kind: "channel" | "dm" }; text?: string } = {},
  ) {
    super(detail.text ?? (detail.conflict
      ? delegationConflictText(detail.conflict)
      : detail.topLevel
        ? workerTopLevelRefusal(one(detail.topLevel.target), detail.topLevel.kind)
        : `${REFUSAL_TEXT[code](detail.object ?? "it")}${detail.reason ? ` (${detail.reason})` : code === "object_not_delegable" ? "." : ""}`));
  }
}

/**
 * A Worker that was going to start did not (its launch or first input
 * failed, or it ended first). Nothing of its object was handed to it (a
 * delivery is held back from a starting Worker), so the parent still has it.
 * The message is the two lines the CLI prints after `Error: `.
 */
export class WorkerStartFailed extends Error {
  override readonly name = "WorkerStartFailed";
  /** `target` null: a start without a conversation (#22; a draft for Sage). */
  constructor(readonly target: string | null, readonly reason: string, options?: { cause?: unknown }) {
    super(
      target === null
        ? `The Worker did not start (${one(reason)}). Nothing was handed out.\nNext: do the work of its brief yourself, or try again: raft worker start`
        : `The Worker for ${one(target)} did not start (${one(reason)}). Nothing was handed out.\n`
          + `Next: handle ${one(target)} yourself, or try again: raft worker start --target "${one(target)}"`,
      options,
    );
  }
}

/** How long a runtime's sign-in read may take before it is shown and taken as `unknown`. */
export const WORKER_SIGN_IN_READ_MS = 5_000;

/** What a Worker is built from: the parent's own runtime and launch config, or (`cross`) another runtime's on this Computer's defaults. */
export interface WorkerBase {
  runtimeId: string;
  launchConfig: AgentConfig;
  cross: boolean;
}

/** A runtime's sign-in for a Worker: the read, or `expired` (a rejection the ledger holds on the Worker's key). */
type WorkerSignIn = "signed_in" | "not_signed_in" | "unknown" | "expired";

/** One runtime as `raft worker runtimes` and a start's checks see it (`runtimeRows`). */
interface WorkerRuntimeRowState {
  id: string;
  state: NonNullable<DaemonApiResponseByRoute["workerRuntimes"]["runtimes"][number]["state"]>;
  /** Usable ones: what a Worker on it would be launched from. */
  base?: WorkerBase;
  signIn?: WorkerSignIn;
  quota?: { resetsAt: string | null } | null;
}

/**
 * The start checks of a WorkerHost, on its deps (the same object, so a
 * dep set later is read here too).
 */
export class WorkerStartChecks {
  constructor(private readonly deps: WorkerHostDeps) {}

  /**
   * The model list a Worker's model and effort are checked against: the one
   * this Computer last read for the parent's runtime, with its own sign-in.
   * A parent on its own provider (a custom endpoint, a provider key) is not
   * served by that list, and the daemon keeps none of the provider's own: null,
   * so a chosen model is taken as given and a wrong one fails at launch.
   */
  catalogFor(base: WorkerBase): RuntimeModelSet | null {
    const provider = (hydrateRuntimeConfig(base.launchConfig) as { provider?: { kind?: string } }).provider;
    if (provider && provider.kind !== "default") return null;
    const catalog = this.deps.runtimeModels?.(base.runtimeId) ?? null;
    return catalog && catalog.models.length > 0 ? catalog : null;
  }

  /**
   * A base whose models come from the runtime's own provider: no list of
   * Raft's (live or suggested) serves it.
   */
  private ownProvider(base: WorkerBase): boolean {
    const provider = (hydrateRuntimeConfig(base.launchConfig) as { provider?: { kind?: string } }).provider;
    return Boolean(provider && provider.kind !== "default");
  }

  /**
   * The env a launch on the parent's own runtime adds to the Computer's (its
   * Environment Variables), when it has any: `raft worker runtimes` lists
   * with it when the Computer's own list is empty. Null for another
   * runtime's base (its Worker runs without the parent's env) or a provider
   * of its own.
   */
  launchEnvOf(base: WorkerBase): Record<string, string> | null {
    if (base.cross || this.ownProvider(base)) return null;
    const env = runtimeConfigToLaunchFields(hydrateRuntimeConfig(base.launchConfig)).envVars ?? {};
    return Object.keys(env).length > 0 ? env : null;
  }

  /**
   * Raft's built-in model names for a runtime, for `raft worker runtimes`
   * only when no live list was read: a suggestion, never checked on this
   * Computer, and never used to refuse a --model (`modelUnlisted` reads
   * `catalogFor` only). Without `default` (no model named). Null: none, or a
   * provider of its own.
   */
  suggestedModelsFor(base: WorkerBase): RuntimeModelSet | null {
    if (this.ownProvider(base)) return null;
    const models = (RUNTIME_MODELS[base.runtimeId] ?? []).filter((entry) => entry.id.trim().toLowerCase() !== "default");
    return models.length > 0 ? { models } : null;
  }

  /** A start's --model is not in the list this Computer last read for the Worker's runtime (none read: not unlisted). */
  modelUnlisted(base: WorkerBase, request: WorkerStartRequest): boolean {
    const model = workerModelOf(request.model);
    const known = model !== null ? this.catalogFor(base) : null;
    return known !== null && !known.models.some((entry) => entry.id === model);
  }

  /**
   * Worker v1 step 2: each runtime a Worker of the parent could run on here,
   * its own first, then every other one installed, allowed or turned on
   * (runtime ids Raft knows), with its state (the checks of a start, in their
   * order), its sign-in and quota (ready ones only) and, for a usable one,
   * its launch config: this Computer's own defaults for it. The features
   * are the parent's current ones (`workerParent`: the latest
   * `server:features`), never a copy.
   */
  async runtimeRows(parent: WorkerParentLaunch): Promise<WorkerRuntimeRowState[]> {
    const feature = parent.serverFeatures.workerRuntimes;
    const installed = new Set(this.deps.readyRuntimes?.() ?? []);
    const others = [...new Set([...installed, ...(feature?.serverAllows ?? []), ...(feature?.ownerTurnedOn ?? [])])]
      .filter((id) => id !== parent.runtimeId && getRuntimeInfo(id) !== undefined)
      .sort();
    const own: WorkerRuntimeRowState = { id: parent.runtimeId, state: "yours", base: { runtimeId: parent.runtimeId, launchConfig: parent.launchConfig, cross: false } };
    const rows = await Promise.all(others.map(async (id): Promise<WorkerRuntimeRowState> => {
      const state = this.runtimeStateOf(parent, id);
      if (state !== "ready") return { id, state };
      const base = this.crossRuntimeBase(parent, id);
      const signIn = await this.signInOf(parent.agentId, base);
      const quota = this.deps.quotaUsedUp?.(parent.agentId, base.launchConfig) ?? null;
      return { id, state, base, signIn, quota };
    }));
    return [own, ...rows];
  }

  /**
   * Whether a Worker of the parent may run on `runtimeId` here, before its
   * sign-in: the checks of a start in their order (installed, allowed by the
   * Server, turned on by the Computer's owner, an OAR launch here), from the
   * parent's current features. Synchronous, so a start can ask again after
   * its awaits.
   */
  private runtimeStateOf(parent: WorkerParentLaunch, runtimeId: string): WorkerRuntimeRowState["state"] {
    if (runtimeId === parent.runtimeId) return "yours";
    const installed = this.deps.readyRuntimes?.() ?? [];
    const verdict = workerRuntimeVerdict(parent.serverFeatures.workerRuntimes, parent.runtimeId, runtimeId);
    return !installed.includes(runtimeId) ? "not_installed"
      : verdict === "not_allowed" ? "not_allowed"
      : verdict === "not_turned_on" ? "not_turned_on"
      : !OAR_HOSTED_RUNTIMES.has(runtimeId) ? "no_oar_host"
      : "ready";
  }

  /**
   * Its sign-in, in the preflight's order (runtimePreflight.ts): signed out
   * first, then a rejection the ledger holds on the key the Worker would use
   * (`expired`), then what the read said. The read is the preflight's (one
   * per runtime at a time), within WORKER_SIGN_IN_READ_MS (else `unknown`; a
   * read that fails is `unknown` too).
   */
  private async signInOf(parentAgentId: string, base: WorkerBase): Promise<WorkerSignIn> {
    const read = await this.signInReadOf(base.runtimeId);
    if (read === "not_signed_in") return read;
    return this.deps.credentialInvalid?.(parentAgentId, base.launchConfig) === true ? "expired" : read;
  }

  private async signInReadOf(runtimeId: string): Promise<"signed_in" | "not_signed_in" | "unknown"> {
    if (!this.deps.signInStatus) return "unknown";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.deps.signInStatus(runtimeId).catch(() => "unknown" as const),
        new Promise<"unknown">((resolve) => { timer = setTimeout(() => resolve("unknown"), WORKER_SIGN_IN_READ_MS); timer.unref?.(); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** A Worker on `runtimeId` instead of the parent's: that runtime's own defaults (workerCrossRuntimeLaunchConfig), from the parent's config now. */
  crossRuntimeBase(parent: WorkerParentLaunch, runtimeId: string): WorkerBase {
    return { runtimeId, launchConfig: workerCrossRuntimeLaunchConfig(parent.launchConfig, runtimeId), cross: true };
  }

  /** The runtimes a Worker can start on now (the parent's own, then each ready one not signed out and not out of quota). */
  private readyOf(rows: readonly WorkerRuntimeRowState[]): Array<{ id: string; yours: boolean }> {
    return rows
      .filter((row) => row.state === "yours" || (row.state === "ready" && row.signIn !== "not_signed_in" && row.signIn !== "expired" && !row.quota))
      .map((row) => ({ id: row.id, yours: row.state === "yours" }));
  }

  /** A start refused on another runtime: its own text, with the runtimes ready now (the whole list read only to say it). */
  async refuseCrossRuntime(parent: WorkerParentLaunch, request: WorkerStartRequest, runtimeId: string, code: WorkerStartRefusalCode, reason: WorkerRuntimeRefusalReason): Promise<never> {
    const start = {
      target: request.object?.target ?? "<conversation>",
      runtime: runtimeId,
      rule: request.rule?.trim() || null,
      expiresIn: request.expiresInMs !== undefined ? formatWorkerDuration(request.expiresInMs) : null,
    };
    const ready = this.readyOf(await this.runtimeRows(parent).catch(() => [{ id: parent.runtimeId, state: "yours" as const }]));
    throw new WorkerStartRefused(code, { text: workerRuntimeRefusal(workerOneLineValues(start), workerOneLineValues(reason), workerOneLineValues(ready)) });
  }

  /** The state checks for `runtimeId`, in their order: the first that fails (synchronous, so a start can ask again without yielding), or null for `ready`. */
  crossRuntimeStateRefusal(parent: WorkerParentLaunch, runtimeId: string): { code: WorkerStartRefusalCode; reason: WorkerRuntimeRefusalReason } | null {
    if (getRuntimeInfo(runtimeId) === undefined) return { code: "worker_runtime_unknown", reason: { kind: "unknown" } };
    const state = this.runtimeStateOf(parent, runtimeId);
    if (state === "not_installed") return { code: "worker_runtime_not_installed", reason: { kind: "not_installed" } };
    if (state === "not_allowed") return { code: "worker_runtime_not_allowed", reason: { kind: "not_allowed" } };
    if (state === "not_turned_on") {
      const owner = parent.serverFeatures.workerRuntimes?.owner;
      return { code: "worker_runtime_not_turned_on", reason: { kind: "not_turned_on", turnOnBy: owner === undefined ? null : { owner: owner?.name ?? null } } };
    }
    if (state === "no_oar_host") return { code: "worker_runtime_no_oar_host", reason: { kind: "no_oar_host" } };
    return null;
  }

  /**
   * S-8: the Codex access choice a new Worker of the parent stays within, on
   * the rule `raft proc` uses (`startCodexAccess`): the one the config the
   * parent has taken names (a push it has not restarted into yet), else the
   * one its running launch has; null for none.
   */
  startCodexAccess(parent: WorkerParentLaunch): CodexAccess | null {
    return startCodexAccess({ runtime: parent.runtimeId, codexAccess: runtimeConfigCodexAccess(hydrateRuntimeConfig(parent.launchConfig)) }, parent.taken);
  }

  /**
   * A Worker on the parent's own runtime: the parent's running config, on
   * Codex with the access a start stays within (S-8: a choice the parent has
   * taken but not restarted into, so a Worker started after an
   * `agent:config` push to Auto never runs with the All Access its parent's
   * session still has).
   */
  ownRuntimeBase(parent: WorkerParentLaunch): WorkerBase {
    const access = this.startCodexAccess(parent);
    if (parent.runtimeId !== "codex" || !access || runtimeConfigCodexAccess(hydrateRuntimeConfig(parent.launchConfig)) === access) {
      return { runtimeId: parent.runtimeId, launchConfig: parent.launchConfig, cross: false };
    }
    const runtimeConfig = { ...hydrateRuntimeConfig(parent.launchConfig), codexAccess: access } as AgentConfig["runtimeConfig"];
    return { runtimeId: parent.runtimeId, launchConfig: { ...parent.launchConfig, runtimeConfig }, cross: false };
  }

  /**
   * S-8: a start from a parent with a Codex access choice (task #113), in its
   * running config or in one it has taken but not restarted into
   * (`startCodexAccess`). `--runtime` another than the parent's is refused
   * before anything starts, whatever that runtime's state: a Worker there
   * runs with that runtime's own access, outside the mode the parent's owner
   * chose. One on Codex, the parent's runtime, runs with that choice
   * (`ownRuntimeBase`). A parent on another runtime that has taken a Codex
   * config with a choice starts none until it restarts into it. Synchronous,
   * so a start asks again after its awaits.
   */
  codexAccessRefusal(parent: WorkerParentLaunch, request: WorkerStartRequest, runtimeId: string): void {
    const codexAccess = this.startCodexAccess(parent);
    if (!codexAccess) return;
    if (runtimeId === parent.runtimeId) {
      if (parent.runtimeId === "codex") return;
      throw new WorkerStartRefused("worker_codex_access_pending", { text: workerCodexAccessPendingRefusal({ codexAccess }) });
    }
    const start = {
      target: request.object?.target ?? "<conversation>",
      runtime: runtimeId,
      rule: request.rule?.trim() || null,
      expiresIn: request.expiresInMs !== undefined ? formatWorkerDuration(request.expiresInMs) : null,
    };
    throw new WorkerStartRefused("worker_runtime_codex_access", { text: workerRuntimeCodexAccessRefusal(workerOneLineValues(start), { runtime: one(parent.runtimeId), codexAccess }) });
  }

  /**
   * `--runtime` another than the parent's: the checks in their order, each
   * refused with its own text before anything starts, for that one runtime
   * (the full list only to word a refusal); then its sign-in. The caller
   * checks the state again on the parent's features after this await and
   * builds the Worker's config from the parent's config then.
   */
  async checkedCrossRuntime(parent: WorkerParentLaunch, request: WorkerStartRequest, runtimeId: string): Promise<void> {
    this.codexAccessRefusal(parent, request, runtimeId);
    const refusal = this.crossRuntimeStateRefusal(parent, runtimeId);
    if (refusal) return this.refuseCrossRuntime(parent, request, runtimeId, refusal.code, refusal.reason);
    // The preflight's order (runtimePreflight.ts): signed out, then a rejection the ledger holds; the quota comes last (startWorker).
    const signIn = await this.signInOf(parent.agentId, this.crossRuntimeBase(parent, runtimeId));
    if (signIn === "not_signed_in") return this.refuseCrossRuntime(parent, request, runtimeId, "worker_runtime_not_signed_in", { kind: "not_signed_in" });
    if (signIn === "expired") return this.refuseCrossRuntime(parent, request, runtimeId, "worker_runtime_credential_invalid", { kind: "credential_invalid" });
  }

  /**
   * The model and effort a start asked for, checked against the model list
   * this Computer last read for the parent's runtime. Without one (never read,
   * or the runtime said it cannot list now) a chosen model or effort is taken
   * as given: the runtime refuses an unknown one at launch, and the start
   * fails with its reason (`WorkerStartFailed`).
   */
  workerChoice(base: WorkerBase, request: WorkerStartRequest, target: string): WorkerChoice {
    // Raft's `default` (any case) names no model: as no --model (`workerModelOf`).
    const model = workerModelOf(request.model);
    const effort = request.reasoningEffort?.trim() || null;
    if (model === null && effort === null) return { model: null, reasoningEffort: undefined };
    // An env var that would win over the launch's model or effort: the Worker would run on the parent's while the receipt said otherwise.
    if (base.cross) {
      // Another runtime: what pins it is this Computer's environment for it, not the parent's (Sage's text).
      const env = this.deps.computerEnv?.() ?? process.env;
      const pin = workerChoicePin(base.launchConfig, { model, effort: effort !== null }, env);
      if (pin) {
        throw new WorkerStartRefused("worker_choice_pinned", {
          text: workerComputerPinnedRefusal(workerOneLineValues({ runtime: base.runtimeId, flag: pin.flag, value: workerChoicePinValue(base.launchConfig, pin.variable, env) })),
        });
      }
    } else {
      const pin = workerChoicePin(base.launchConfig, { model, effort: effort !== null });
      if (pin) throw new WorkerStartRefused("worker_choice_pinned", { text: workerChoicePinnedRefusal(workerOneLineValues(pin)) });
    }
    const known = this.catalogFor(base);
    const parentModel = workerModelOf(base.launchConfig.model);
    if (model !== null && known && this.modelUnlisted(base, request)) {
      throw new WorkerStartRefused("worker_model_unknown", {
        text: workerModelUnknownRefusal(workerOneLineValues({ target, runtime: base.runtimeId, model, available: known.models.map((entry) => entry.id), own: parentModel ?? known.default ?? null, chosenRuntime: base.cross ? base.runtimeId : null })),
      });
    }
    // The model it will run: the chosen one, else the parent's (Raft's `default` is the list's own default).
    const runs = model ?? parentModel ?? known?.default ?? null;
    const entry = known && runs ? known.models.find((candidate) => candidate.id === runs) : undefined;
    // `supportedReasoningEfforts` absent: the runtime did not say, so the level is passed through.
    const accepted = entry?.supportedReasoningEfforts;
    // Another model: the parent's fast mode (and its tier) only when that model runs it.
    const mode = model !== null ? workerModeFor(base.launchConfig, model, entry) : undefined;
    const withMode = (choice: WorkerChoice): WorkerChoice => (mode ? { ...choice, mode } : choice);
    if (effort !== null) {
      if (accepted && !accepted.includes(effort)) {
        throw new WorkerStartRefused("worker_effort_unknown", {
          text: workerEffortUnknownRefusal(workerOneLineValues({ target, runtime: base.runtimeId, model: runs!, effort, accepted, chosenModel: model, chosenRuntime: base.cross ? base.runtimeId : null })),
        });
      }
      return withMode({ model, reasoningEffort: effort });
    }
    // Another model without --effort: the parent's level when that model takes it, else that model's own default.
    const parentEffort = launchEffortOf(base.launchConfig);
    if (accepted && parentEffort !== null && !accepted.includes(parentEffort)) return withMode({ model, reasoningEffort: entry?.defaultReasoningEffort ?? null });
    return withMode({ model, reasoningEffort: undefined });
  }
}
