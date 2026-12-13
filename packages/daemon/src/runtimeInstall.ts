import type { InstallationProbe, InstallationSnapshot, InstallPlan, InstallPlanner, InstallResult, Installer, Runtime } from "@botiverse/oar";
import {
  errorClassOf,
  redactDiagnosticText,
  RUNTIME_INSTALL_OUTPUT_TAIL_MAX_CHARS,
  RUNTIME_INSTALL_OUTPUT_TAIL_MAX_LINES,
  RUNTIME_INSTALL_TIMEOUT_MS,
  runtimeInstallPlanSchema,
  runtimeInstallFailureReasonOf,
  runtimeInstallResultSchema,
  runtimeUpgradeVersion,
  type RuntimeAuthRuntime,
  type RuntimeInstallPlan,
  type RuntimeInstallResult,
} from "@botiverse/raft-shared";
import { withRaftRuntimeFloor } from "./raftRuntimeFloor";

/**
 * Installs a runtime that is not on this Computer when a person pressed
 * Install on the web and confirmed the plan (`machine:runtime:install_plan`,
 * `machine:runtime:install`, DAEMON_CAPABILITY_RUNTIME_INSTALL). Never on its
 * own: Raft does not install runtimes automatically. The request names only
 * the runtime: what runs is the vendor's official installer as OAR knows it
 * (`Runtime.installPlan` / `Runtime.install`), at the vendor's latest
 * version, never a command from the web.
 *
 * - The plan's steps (display strings, which can name a home path) go only
 *   in the answer to the person who asked (the server may hold it in their
 *   machine operation until read, at most 10 min): never logged, traced or
 *   audited (the trace has the step count).
 * - The installer's output leaves the Computer only redacted (`outputTail`:
 *   `redactInstallOutput`; credentials, URL queries and user info, e-mail
 *   addresses and home paths masked) and only
 *   for a `failed` outcome: its last 2 KB traced as `output_tail` with which
 *   check failed (`failureTrace`), and its last lines of that
 *   (`answeredOutputTail`) answered as `outputTail` when the request asks
 *   for it (the server asks only for the page of the person who pressed
 *   Install, and answers only them). Otherwise only the outcome's kind and
 *   version are answered (a `failed` one's exit code, and OAR's reason when
 *   the request asks for it), the output's length traced.
 * - Every event names this Computer's OS and CPU as `target` (`linux-x64`,
 *   `darwin-arm64`, `win32-x64`: Node's platform and arch, the npm install
 *   events' naming).
 * - A runtime with parallel release lines (OpenCode: `installLines`) is
 *   installed on the line Raft offers for it (INSTALL_LINES: OpenCode 2.x,
 *   #oar-raft:#41); one with lines but none chosen here is not offered. An
 *   OpenCode 1.x already on the Computer stays: OAR answers
 *   `already_installed` and replaces nothing.
 */
export type RuntimeInstallHostMessage =
  | { type: "machine:runtime:install_plan:result"; requestId: string; result: RuntimeInstallPlan }
  | { type: "machine:runtime:install:result"; requestId: string; result: RuntimeInstallResult };

export interface RuntimeInstallHostDeps {
  /** OAR's runtime for this sign-in id (the same loader the sign-ins and Upgrade use). */
  loadRuntime(id: RuntimeAuthRuntime): Promise<Runtime>;
  send(message: RuntimeInstallHostMessage): void;
  /** Re-detects the runtimes and reports them (as `machine:runtimes:rescan` does): the card leaves "not installed". */
  rescan(): void;
  recordEvent(name: string, attrs: Record<string, string | number | boolean | undefined>): void;
  now(): number;
  /** Whether Raft runs this runtime on this Computer at all (Qoder and Qwen Code not on Windows); every runtime when absent. */
  runsHere?(id: RuntimeAuthRuntime): boolean;
  /** OAR's bound for the installer run; RUNTIME_INSTALL_TIMEOUT_MS when absent. */
  timeoutMs?: number;
  /** This Computer's OS and CPU for the events; `installTarget()` when absent. */
  target?: string;
}

/** This Computer's OS and CPU as the npm install events name them: Node's `platform-arch` (`linux-x64`, `darwin-arm64`, `win32-x64`). */
export function installTarget(platform: string = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`;
}

/**
 * Which check made an install `failed`, as the event's `reason` names it
 * (OAR's `planInstaller`: after the installer ran, only a usable
 * installation its probe finds is `installed`, whatever the installer exited
 * with). From OAR's own reason when it gives one (OAR 0.138, `oarEventReason`):
 * - `download_failed`: curl could not download the installer script;
 * - `non_script_response`: the download was not a script (no `#!`); nothing ran;
 * - `timeout`: OAR stopped it at the bound (OAR `timed_out`);
 * - `installer_exit`: it exited non-zero (OAR `installer_failed` with a code);
 * - `no_exit_code`: it ended with no exit code otherwise (OAR `installer_failed`, null);
 * - `not_found_after`: exit 0, no copy where OAR looks (OAR `not_found_after_install`);
 * - `unusable_after`: exit 0, a copy that failed OAR's readiness, identity or
 *   version check, `probe_code` says which (OAR `unusable_after_install`);
 * - a newer OAR reason as OAR spells it when it fits
 *   RUNTIME_INSTALL_FAILURE_REASON_PATTERN, else `other`.
 * Without one (an exit 0 after which OAR's probe threw, or an OAR that gives
 * none), Raft's own reading of the exit code, OAR's output notes and the
 * probe run once more (`raftFailureReason`), which can also say
 * `probe_error` (the probe threw) and `found_on_recheck` (Raft's own probe
 * finds it now; OAR's did not a moment before).
 */
export type InstallFailureReason =
  | "download_failed"
  | "non_script_response"
  | "timeout"
  | "no_exit_code"
  | "installer_exit"
  | "not_found_after"
  | "unusable_after"
  | "probe_error"
  | "found_on_recheck"
  | (string & Record<never, never>);

/** OAR's notes in a failed install's output (shared/install.js, shared/executable/isolated.js). */
const OAR_TIMEOUT_NOTE = "[oar: stopped the installer after ";
const OAR_PROBE_ERROR_NOTE = "[oar: the installation probe after the installer failed:";

/** What a failed install is traced with: the check that failed and the redacted end of the installer's output. */
export interface InstallFailureTrace {
  reason: InstallFailureReason;
  /** OAR's own reason as received (RUNTIME_INSTALL_FAILURE_REASON_PATTERN, else `other`); absent when OAR gave none and `reason` is Raft's reading. */
  oar_reason?: string;
  /** OAR's code for an installation it found but refused (`readiness_failed`, `unrecognized_executable`, `version_unsupported`, …). */
  probe_code?: string;
  /** The output's last OUTPUT_TAIL_CHARS, redacted (`outputTail`); absent when it printed nothing. */
  output_tail?: string;
}

/** How much of a failed installer's output the event keeps: its end, where an installer says why it stopped. */
export const OUTPUT_TAIL_CHARS = RUNTIME_INSTALL_OUTPUT_TAIL_MAX_CHARS;
/** Redacted before it is cut to OUTPUT_TAIL_CHARS, so a credential the cut would split is still whole when it is masked. */
const OUTPUT_TAIL_WINDOW_CHARS = 4 * OUTPUT_TAIL_CHARS;

/**
 * The last OUTPUT_TAIL_WINDOW_CHARS of `output`, starting at a line (or, in
 * one long line, a word) boundary: a fragment cut from the middle of a token
 * or path matches no redaction rule, and redaction can shrink the window
 * below OUTPUT_TAIL_CHARS so its start would be kept.
 */
function tailWindow(output: string): string {
  if (output.length <= OUTPUT_TAIL_WINDOW_CHARS) return output;
  const window = output.slice(-OUTPUT_TAIL_WINDOW_CHARS);
  const line = window.indexOf("\n");
  if (line >= 0) return window.slice(line + 1);
  const word = window.search(/\s/u);
  return word >= 0 ? window.slice(word + 1) : "";
}

const INSTALL_OUTPUT_MASK = "***REDACTED***";

/**
 * What an installer prints that `redactDiagnosticText` leaves readable,
 * masked the same way (its output can reach the person who pressed Install,
 * not only the trace):
 * - the user of a non-http URL with no password (`git+ssh://<token>@10.0.0.5/…`,
 *   `ssh://<token>@host`): http(s) URLs' user info and connection strings'
 *   passwords are already masked, and an address with a domain is masked as
 *   an e-mail address;
 * - a value after a name ending in `key` (`key=…`, `signing-key: …`,
 *   `"publicKey": "…"`) that looks like a secret: 16+ characters of a
 *   token's alphabet with a digit (so `sort key: name` stays readable).
 */
const INSTALL_OUTPUT_RULES: readonly RegExp[] = [
  /(?<![A-Za-z0-9+.-])((?!https?:\/\/)[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s:/?#@"'<>*]+(?=@)/giu,
  /((?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]*key["']?\s*[:=]\s*["']?)(?=[A-Za-z0-9+/=_.~-]{16})(?=[A-Za-z0-9+/=_.~-]*[0-9])[A-Za-z0-9+/=_.~-]+/giu,
];

/** `redactDiagnosticText` and then INSTALL_OUTPUT_RULES, each hit replaced by `***REDACTED***` (a label kept). */
export function redactInstallOutput(text: string): string {
  let out = redactDiagnosticText(text);
  for (const rule of INSTALL_OUTPUT_RULES) out = out.replace(rule, (_match, label: string) => `${label}${INSTALL_OUTPUT_MASK}`);
  return out;
}

/**
 * The end of an installer's output for the event: terminal escapes and other
 * control characters dropped, `redactInstallOutput` (credentials, URL query
 * and user info, e-mail addresses, home paths masked) over its last 8 KB from
 * a line boundary (`tailWindow`), then its last OUTPUT_TAIL_CHARS. Empty
 * output gives undefined.
 */
export function outputTail(output: string): string | undefined {
  const window = tailWindow(output)
    // eslint-disable-next-line no-control-regex -- terminal escapes are what is being removed
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
    // eslint-disable-next-line no-control-regex -- control characters other than tab and newline
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "");
  const tail = redactInstallOutput(window).slice(-OUTPUT_TAIL_CHARS).trim();
  return tail.length > 0 ? tail : undefined;
}

/**
 * The `outputTail` answered to the person who pressed Install: `outputTail`'s
 * last RUNTIME_INSTALL_OUTPUT_TAIL_MAX_LINES lines (so also at most
 * OUTPUT_TAIL_CHARS), blank lines dropped; undefined when nothing is left.
 */
export function answeredOutputTail(output: string): string | undefined {
  const lines = (outputTail(output) ?? "").split("\n").filter((line) => line.trim().length > 0);
  const tail = lines.slice(-RUNTIME_INSTALL_OUTPUT_TAIL_MAX_LINES).join("\n");
  return tail.length > 0 ? tail : undefined;
}

/** The shape of OAR's probe code kept on the event (`readiness_failed`, …). */
const PROBE_CODE_PATTERN = /^[a-z_]{1,40}$/u;

/** A failed `InstallResult` as the trace reads it: OAR's reason and probe code are absent before OAR 0.138, and `reason` after an exit 0 whose probe threw. */
type FailedOutcome = { exitCode: number | null; output: string; reason?: string; probeCode?: string };

/**
 * Why a `failed` install failed, read on the Computer: OAR's reason when it
 * gives one (`oarEventReason`; nothing is probed again); otherwise Raft's
 * reading of the outcome and, after an exit 0, the runtime's probe run
 * again (`after`; `"threw"` when it threw). With the output's redacted tail
 * (`outputTail`).
 */
export function failureTrace(outcome: FailedOutcome, after?: InstallationSnapshot | "threw"): InstallFailureTrace {
  const { exitCode, output } = outcome;
  const trace: InstallFailureTrace = typeof outcome.reason === "string"
    ? { reason: oarEventReason(outcome.reason, exitCode), oar_reason: runtimeInstallFailureReasonOf(outcome.reason) }
    : { reason: raftFailureReason(exitCode, output, after) };
  if (trace.reason === "unusable_after") {
    const code = typeof outcome.reason === "string" ? outcome.probeCode : after && after !== "threw" && after.kind === "unsupported" ? after.code : undefined;
    if (code !== undefined && PROBE_CODE_PATTERN.test(code)) trace.probe_code = code;
  }
  const tail = outputTail(output);
  if (tail !== undefined) trace.output_tail = tail;
  return trace;
}

/**
 * OAR's reason as the event's `reason`: the words the event used before OAR
 * gave one, where one says the same (so queries on them keep counting),
 * OAR's own words for what Raft could not tell before, and an unknown
 * reason as OAR spells it when it fits the pattern, else `other`.
 */
export function oarEventReason(reason: string, exitCode: number | null): InstallFailureReason {
  switch (reason) {
    case "timed_out": return "timeout";
    case "installer_failed": return exitCode === null ? "no_exit_code" : "installer_exit";
    case "not_found_after_install": return "not_found_after";
    case "unusable_after_install": return "unusable_after";
    default: return runtimeInstallFailureReasonOf(reason);
  }
}

/** Raft's own reading, only when OAR gives no reason (#17185). */
function raftFailureReason(exitCode: number | null, output: string, after: InstallationSnapshot | "threw" | undefined): InstallFailureReason {
  if (exitCode === null) return output.includes(OAR_TIMEOUT_NOTE) ? "timeout" : "no_exit_code";
  if (exitCode !== 0) return "installer_exit";
  if (output.includes(OAR_PROBE_ERROR_NOTE) || after === "threw") return "probe_error";
  if (after?.kind === "available") return "found_on_recheck";
  if (after?.kind === "unsupported") return "unusable_after";
  return "not_found_after";
}

/**
 * Runtimes with nothing to install from the web: Kimi Code runs on the
 * bundled SDK (it moves with the Computer). Pi runs on the user-installed
 * `pi` CLI (`@earendil-works/pi-coding-agent`), which OAR 0.139+ installs.
 */
const NOT_INSTALLABLE: ReadonlySet<RuntimeAuthRuntime> = new Set(["kimi"]);

/** The release line Install puts on a runtime that has several (OAR `installLines`): new OpenCode installs are 2.x (tygg, #oar-raft:#41). */
const INSTALL_LINES: Readonly<Partial<Record<RuntimeAuthRuntime, string>>> = { opencode: "v2" };

/** The line to pass OAR for this runtime: INSTALL_LINES' when the runtime offers it, undefined for one without lines, null when it has lines but not that one. */
function installLineOf(id: RuntimeAuthRuntime, runtime: Pick<Runtime, "installLines">): string | undefined | null {
  if (!runtime.installLines || runtime.installLines.length === 0) return undefined;
  const line = INSTALL_LINES[id];
  return line && runtime.installLines.some((entry) => entry.line === line) ? line : null;
}

/** Whether to load the runtime at all to ask `runtimeInstallable` (Kimi Code never is). */
export function runtimeMayBeInstallable(id: RuntimeAuthRuntime): boolean {
  return !NOT_INSTALLABLE.has(id);
}

/**
 * Whether the web may offer Install for this runtime: its OAR runtime has an
 * installer and its planner and an installation probe, and either declares
 * no parallel release lines or offers the one Raft installs (INSTALL_LINES).
 */
export function runtimeInstallable(id: RuntimeAuthRuntime, runtime: Pick<Runtime, "installation" | "install" | "installPlan" | "installLines">): boolean {
  return runtimeMayBeInstallable(id)
    && Boolean(runtime.installation && runtime.install && runtime.installPlan)
    && installLineOf(id, runtime) !== null;
}

export class RuntimeInstallHost {
  /** One install per runtime at a time: a second request answers `in_progress`. */
  private readonly running = new Set<RuntimeAuthRuntime>();

  private readonly target: string;

  constructor(private readonly deps: RuntimeInstallHostDeps) {
    this.target = deps.target ?? installTarget();
  }

  /** What Install would run here, read without running anything. */
  async plan(requestId: string, runtimeId: RuntimeAuthRuntime): Promise<void> {
    const startedAt = this.deps.now();
    let result: RuntimeInstallPlan;
    try {
      result = await this.readPlan(runtimeId);
    } catch {
      result = { kind: "error", code: "internal" };
    }
    this.deps.recordEvent("daemon.runtime.install.plan", {
      runtime: runtimeId,
      target: this.target,
      outcome: result.kind,
      ...(result.kind === "unsupported" ? { reason: result.reason } : {}),
      step_count: result.kind === "error" ? undefined : (result.steps?.length ?? 0),
      duration_ms: this.deps.now() - startedAt,
    });
    this.deps.send({ type: "machine:runtime:install_plan:result", requestId, result });
  }

  /**
   * `options.failureReason` / `options.outputTail`: the request reads a
   * `failed` result's `reason` / redacted `outputTail` (`machine:runtime:install`'s fields).
   */
  async install(requestId: string, runtimeId: RuntimeAuthRuntime, options: InstallResultOptions = {}): Promise<void> {
    if (this.running.has(runtimeId)) {
      this.answer(requestId, runtimeId, { kind: "error", code: "in_progress" }, { durationMs: 0 });
      return;
    }
    this.running.add(runtimeId);
    const startedAt = this.deps.now();
    let result: RuntimeInstallResult;
    let outputLength: number | undefined;
    let failure: InstallFailureTrace | undefined;
    let errorClass: string | undefined;
    try {
      const outcome = await this.run(runtimeId, { failureReason: options.failureReason === true, outputTail: options.outputTail === true });
      result = outcome.result;
      outputLength = outcome.outputLength;
      failure = outcome.failure;
    } catch (error) {
      result = { kind: "error", code: "internal" };
      errorClass = errorClassOf(error);
    } finally {
      this.running.delete(runtimeId);
    }
    // The runtime is there now (or was all along, unseen): versions, sign-in and models are read again.
    if (result.kind === "installed" || result.kind === "already_installed") this.deps.rescan();
    this.answer(requestId, runtimeId, result, { durationMs: this.deps.now() - startedAt, outputLength, failure, errorClass });
  }

  /** The runtime's planner and installer, when the web may install it here; otherwise why not, as OAR would say it. */
  private async installer(runtimeId: RuntimeAuthRuntime): Promise<
    | { ok: true; installPlan: InstallPlanner; install: Installer; installation: InstallationProbe | undefined; line: string | undefined }
    | { ok: false; unsupported: { kind: "unsupported"; reason: "bundled" | "platform" } }
  > {
    if (!runtimeMayBeInstallable(runtimeId)) return { ok: false, unsupported: { kind: "unsupported", reason: "bundled" } };
    if (this.deps.runsHere && !this.deps.runsHere(runtimeId)) return { ok: false, unsupported: { kind: "unsupported", reason: "platform" } };
    const runtime = await this.deps.loadRuntime(runtimeId);
    // No installer: nothing to install here (OAR's word for a bundled SDK).
    if (!runtime.install || !runtime.installPlan) return { ok: false, unsupported: { kind: "unsupported", reason: "bundled" } };
    // Lines but not the one Raft installs: no line, so OAR answers `line_required` (Raft never picks another).
    const line = installLineOf(runtimeId, runtime) ?? undefined;
    return { ok: true, installPlan: runtime.installPlan.bind(runtime), install: runtime.install.bind(runtime), installation: installationWithRaftFloor(runtimeId, runtime), line };
  }

  private async readPlan(runtimeId: RuntimeAuthRuntime): Promise<RuntimeInstallPlan> {
    const found = await this.installer(runtimeId);
    if (!found.ok) return found.unsupported;
    return installPlanForServer(await found.installPlan(found.line ? { line: found.line } : undefined));
  }

  private async run(runtimeId: RuntimeAuthRuntime, options: InstallResultOptions): Promise<{ result: RuntimeInstallResult; outputLength?: number; failure?: InstallFailureTrace }> {
    const found = await this.installer(runtimeId);
    if (!found.ok) return { result: found.unsupported };
    // The plan's line; OAR probes first and runs nothing for one already there (an OpenCode 1.x included).
    const outcome = await found.install({ timeoutMs: this.deps.timeoutMs ?? RUNTIME_INSTALL_TIMEOUT_MS, ...(found.line ? { line: found.line } : {}) });
    const result = installResultForServer(outcome, options);
    const outputLength = "output" in outcome ? outcome.output.length : undefined;
    if (outcome.kind !== "failed") return { result, ...(outputLength === undefined ? {} : { outputLength }) };
    return { result, outputLength: outcome.output.length, failure: await this.failureOf(outcome, found.installation) };
  }

  /**
   * The trace of a failed install. OAR's reason says which check failed when
   * it gives one. Without it, after an exit 0 OAR's probe found no usable
   * copy: it runs once more to say which (not when OAR's output already says
   * its probe threw). Never turns the `failed` answer into an internal error:
   * a trace that cannot be read is `probe_error`.
   */
  private async failureOf(outcome: FailedOutcome, installation: InstallationProbe | undefined): Promise<InstallFailureTrace> {
    try {
      const probeAgain = typeof outcome.reason !== "string" && outcome.exitCode === 0 && installation !== undefined && !outcome.output.includes(OAR_PROBE_ERROR_NOTE);
      const after = probeAgain ? await Promise.resolve().then(() => installation()).catch(() => "threw" as const) : undefined;
      return failureTrace(outcome, after);
    } catch {
      return { reason: "probe_error" };
    }
  }

  private answer(
    requestId: string,
    runtimeId: RuntimeAuthRuntime,
    result: RuntimeInstallResult,
    trace: { durationMs: number; outputLength?: number; failure?: InstallFailureTrace; errorClass?: string },
  ): void {
    this.deps.recordEvent("daemon.runtime.install", {
      runtime: runtimeId,
      target: this.target,
      outcome: result.kind,
      ...(result.kind === "installed" || result.kind === "already_installed" ? { version: result.version } : {}),
      ...(result.kind === "failed" ? { exit_code: result.exitCode ?? "none", ...trace.failure } : {}),
      ...(result.kind === "unsupported" ? { reason: result.reason } : {}),
      ...(result.kind === "error" ? { code: result.code, ...(trace.errorClass ? { error_class: trace.errorClass } : {}) } : {}),
      duration_ms: trace.durationMs,
      output_length: trace.outputLength,
    });
    this.deps.send({ type: "machine:runtime:install:result", requestId, result });
  }
}

/** OAR's probe of this runtime with Raft's own floors applied (withRaftRuntimeFloor), for the trace of a failed install. */
function installationWithRaftFloor(runtimeId: RuntimeAuthRuntime, runtime: Runtime): InstallationProbe | undefined {
  const probe = runtime.installation?.bind(runtime);
  return probe ? async (options) => withRaftRuntimeFloor(runtimeId, await probe(options)) : undefined;
}

/**
 * OAR's plan as the person reads it: each step's `display` (never its argv),
 * the vendor's page, and for `unsupported` the reason, OAR's plain-words
 * detail and the steps to run by hand where OAR gives them. Checked against
 * the shared schema: a plan it refuses (a step too long, a source that is not
 * https) is thrown, so the caller answers `error {internal}`.
 */
export function installPlanForServer(plan: InstallPlan): RuntimeInstallPlan {
  const mapped: RuntimeInstallPlan = plan.kind === "plan"
    ? { kind: "plan", steps: plan.steps.map((step) => step.display), source: plan.source }
    : {
      kind: "unsupported",
      reason: plan.reason,
      ...(plan.detail ? { detail: plan.detail } : {}),
      ...(plan.steps && plan.steps.length > 0 ? { steps: plan.steps.map((step) => step.display) } : {}),
      ...(plan.steps && plan.steps.length > 0 && plan.source ? { source: plan.source } : {}),
    };
  return runtimeInstallPlanSchema.parse(mapped);
}

/** The release version in what a CLI printed (`opencode v2.0.27` -> `2.0.27`); the text itself when it holds none. */
function releaseVersionOf(printed: string | undefined): string | undefined {
  return printed?.match(/\d+\.\d+\.\d+[0-9A-Za-z.+_-]*/)?.[0] ?? printed;
}

/** What the request says the server and page read on a `failed` result (`machine:runtime:install`'s fields). */
export interface InstallResultOptions {
  failureReason?: boolean;
  outputTail?: boolean;
}

/**
 * OAR's outcome without its installation (a command path), detail, steps or
 * probe code; a version that is not a plain release version is left out. A
 * `failed` one carries OAR's reason (bounded,
 * `runtimeInstallFailureReasonOf`) only when `options.failureReason` says the
 * server and page read it, and its output's redacted last lines
 * (`answeredOutputTail`) only when `options.outputTail` does; otherwise no
 * output at all.
 */
export function installResultForServer(outcome: InstallResult, options: InstallResultOptions = {}): RuntimeInstallResult {
  const mapped = ((): RuntimeInstallResult => {
    switch (outcome.kind) {
      case "installed":
      case "already_installed": {
        const version = runtimeUpgradeVersion(releaseVersionOf(outcome.installation.via === "executable" ? outcome.installation.version : undefined));
        return { kind: outcome.kind, ...(version ? { version } : {}) };
      }
      case "failed": {
        const tail = options.outputTail === true ? answeredOutputTail(outcome.output) : undefined;
        return {
          kind: "failed",
          exitCode: outcome.exitCode,
          ...(options.failureReason === true && typeof outcome.reason === "string" ? { reason: runtimeInstallFailureReasonOf(outcome.reason) } : {}),
          ...(tail ? { outputTail: tail } : {}),
        };
      }
      case "unsupported":
        return { kind: "unsupported", reason: outcome.reason };
    }
  })();
  return runtimeInstallResultSchema.parse(mapped);
}
