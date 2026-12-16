import type { AvailableInstallation, InstallationSnapshot, Runtime, UpdateCheck, UpgradeResult, VersionUnsupportedInstallation } from "@botiverse/oar";
import {
  runtimeUpgradeFailureReasonOf,
  runtimeUpgradeResultSchema,
  runtimeUpgradeVersion,
  type RuntimeAuthRuntime,
  type RuntimeUpgradeResult,
} from "@botiverse/raft-shared";

type PostUpgradeCheck = "ok" | "fallback" | "broken";

/**
 * Runs a runtime's own updater when a person pressed Upgrade on the web
 * (`machine:runtime:upgrade`, DAEMON_CAPABILITY_RUNTIME_UPGRADE). Never on its
 * own: Raft does not upgrade runtimes automatically. OAR resolves the
 * installation and judges the outcome by the version the executable reports
 * afterwards; after a failed, timed-out, or throwing updater run, this host
 * re-probes `runtime.installation()` so a runtime left unable to run is
 * reported as `broken` (asking the person to reinstall) instead of a plain
 * failure, and rescans so the Computer page reflects disk state. Only the
 * outcome's kind, versions and (for `failed`) OAR's reason word are
 * answered; the updater's output (paths, tokens in a proxy URL) is never
 * sent, logged or traced, only its length.
 */
export interface RuntimeUpgradeHostDeps {
  /** OAR's runtime for this sign-in id (the same loader the sign-ins use). */
  loadRuntime(id: RuntimeAuthRuntime): Promise<Runtime>;
  send(message: { type: "machine:runtime:upgrade:result"; requestId: string; result: RuntimeUpgradeResult }): void;
  /** Re-detects the runtimes and reports them (as `machine:runtimes:rescan` does): versions, sign-in status, models. */
  rescan(): void;
  /**
   * The end of an Upgrade whose updater ran (`upgraded`, `unchanged`,
   * `failed`, `broken`): what the Computer kept of this runtime's update
   * check is stale (runtimeUpdateCheck.ts), so the next report checks fresh.
   */
  forgetUpdateCheck?(runtime: RuntimeAuthRuntime): void;
  /**
   * `current`: OAR's check just found nothing newer for this installation;
   * kept as this runtime's update check, so it is not asked again.
   */
  keepUpdateCheck?(runtime: RuntimeAuthRuntime, installation: AvailableInstallation | VersionUnsupportedInstallation, check: UpdateCheck): void;
  /**
   * Whether the server's `runtimeUpgradeResultSchema` reads `kind: "broken"`
   * (`SERVER_CAPABILITY_RUNTIME_UPGRADE_BROKEN_V1`). When false, `broken` is
   * downgraded to `failed` so an older server's strict schema does not reject
   * the answer as an internal error. Defaults to true when omitted.
   */
  serverReadsBroken?(): boolean;
  /**
   * Whether the server's `runtimeUpgradeResultSchema` reads `reason` on
   * `kind: "failed"` (`SERVER_CAPABILITY_RUNTIME_UPGRADE_FAILED_REASON_V1`).
   * When false, `reason` is left out of the answer (the trace still has it)
   * so an older server's strict schema does not reject it as an internal
   * error. Defaults to true when omitted.
   */
  serverReadsFailedReason?(): boolean;
  /** Platform-arch label for traces (`${process.platform}-${process.arch}` when omitted). */
  target?: string;
  recordEvent(name: string, attrs: Record<string, string | number | boolean | undefined>): void;
  now(): number;
  /**
   * Optional override for OAR's `upgrade` timeout (test seam). Omitted in
   * production so OAR keeps its native 20 s check bound and 10 min updater
   * bound (`RUNTIME_UPGRADE_TIMEOUT_MS`) separate, fitting inside the 13 min
   * server relay budget.
   */
  timeoutMs?: number;
}

/**
 * Runtimes whose sign-in is not an OAR CLI this daemon could update: Kimi
 * Code runs on the bundled SDK (it moves with the Computer). Pi runs on the
 * user-installed external `pi` CLI, which OAR 0.139+ updates.
 */
const NOT_A_CLI: ReadonlySet<RuntimeAuthRuntime> = new Set(["kimi"]);

/** Whether this runtime's own updater can run from the web: a CLI whose OAR runtime has `upgrade`. */
export function runtimeUpgradable(id: RuntimeAuthRuntime, runtime: Pick<Runtime, "installation" | "upgrade">): boolean {
  return !NOT_A_CLI.has(id) && Boolean(runtime.installation) && Boolean(runtime.upgrade);
}

/** Whether to load the runtime at all to ask `runtimeUpgradable` (Kimi Code never is). */
export function runtimeMayBeUpgradable(id: RuntimeAuthRuntime): boolean {
  return !NOT_A_CLI.has(id);
}

function installationStillRuns(snapshot: InstallationSnapshot): snapshot is AvailableInstallation | VersionUnsupportedInstallation {
  return snapshot.kind === "available"
    || (snapshot.kind === "unsupported" && snapshot.code === "version_unsupported");
}

async function checkStillRunnable(
  runtime: Pick<Runtime, "installation">,
  previous: AvailableInstallation | VersionUnsupportedInstallation,
): Promise<PostUpgradeCheck> {
  if (!runtime.installation) return "broken";
  let after: InstallationSnapshot;
  try {
    after = await runtime.installation();
  } catch {
    return "broken";
  }
  if (!installationStillRuns(after)) return "broken";
  if (previous.via === "executable" && after.via === "executable" && after.command !== previous.command) {
    return "fallback";
  }
  return "ok";
}

interface RunOutcome {
  result: RuntimeUpgradeResult;
  outputLength?: number;
  postCheck?: PostUpgradeCheck;
  brokenDowngraded?: boolean;
}

export class RuntimeUpgradeHost {
  /** One upgrade per runtime at a time: a second request answers `in_progress`. */
  private readonly running = new Set<RuntimeAuthRuntime>();

  constructor(private readonly deps: RuntimeUpgradeHostDeps) {}

  async upgrade(requestId: string, runtime: RuntimeAuthRuntime): Promise<void> {
    if (this.running.has(runtime)) {
      this.answer(requestId, runtime, { kind: "error", code: "in_progress" }, { durationMs: 0 });
      return;
    }
    this.running.add(runtime);
    const startedAt = this.deps.now();
    let result: RuntimeUpgradeResult;
    let outputLength: number | undefined;
    let postCheck: PostUpgradeCheck | undefined;
    let brokenDowngraded: boolean | undefined;
    try {
      const outcome = await this.run(runtime);
      result = outcome.result;
      outputLength = outcome.outputLength;
      postCheck = outcome.postCheck;
      brokenDowngraded = outcome.brokenDowngraded;
    } catch {
      result = { kind: "error", code: "internal" };
    } finally {
      this.running.delete(runtime);
    }
    // Answer first so the outcome reaches the web before rescan() updates the
    // Computer's runtime inventory (e.g. dropping a broken runtime).
    this.answer(requestId, runtime, result, {
      durationMs: this.deps.now() - startedAt,
      outputLength,
      postCheck,
      brokenDowngraded,
    });
    // An Upgrade whose updater ran (or may have, including a throw that left a
    // fallback binary active) leaves the kept update check stale; a `current`
    // one kept the check OAR returned with it (above).
    if (
      result.kind === "upgraded"
      || result.kind === "unchanged"
      || result.kind === "failed"
      || result.kind === "broken"
      || postCheck === "fallback"
    ) {
      this.deps.forgetUpdateCheck?.(runtime);
    }
    // An updater ran (or may have), or OAR just read the installed version
    // (`current`): the runtime's version, sign-in and models are read again,
    // and the status report that follows carries the update check. Rescanning
    // after `failed`, `broken`, and `fallback` too ensures a failed/timed-out
    // updater that broke or swapped the binary updates the Computer page immediately.
    if (
      result.kind === "upgraded"
      || result.kind === "unchanged"
      || result.kind === "current"
      || result.kind === "failed"
      || result.kind === "broken"
      || postCheck === "fallback"
    ) {
      this.deps.rescan();
    }
  }

  private serverReadsBroken(): boolean {
    return this.deps.serverReadsBroken ? this.deps.serverReadsBroken() : true;
  }

  /** The answer as this server reads it: `failed` without `reason` for one that does not read it. */
  private readable(result: RuntimeUpgradeResult): RuntimeUpgradeResult {
    if (result.kind !== "failed" || result.reason === undefined) return result;
    if (this.deps.serverReadsFailedReason ? this.deps.serverReadsFailedReason() : true) return result;
    return { kind: "failed", exitCode: result.exitCode };
  }

  private brokenResult(exitCode: number | null): { result: RuntimeUpgradeResult; brokenDowngraded?: boolean } {
    if (this.serverReadsBroken()) {
      return { result: runtimeUpgradeResultSchema.parse({ kind: "broken", exitCode }) };
    }
    return { result: runtimeUpgradeResultSchema.parse({ kind: "failed", exitCode }), brokenDowngraded: true };
  }

  private async run(runtimeId: RuntimeAuthRuntime): Promise<RunOutcome> {
    if (!runtimeMayBeUpgradable(runtimeId)) return { result: { kind: "unsupported", reason: "unsupported_installation" } };
    const runtime = await this.deps.loadRuntime(runtimeId);
    if (!runtimeUpgradable(runtimeId, runtime) || !runtime.installation || !runtime.upgrade) return { result: { kind: "unsupported", reason: "unsupported_installation" } };
    const installation = await runtime.installation();
    if (installation.kind === "not_found") return { result: { kind: "not_installed" } };
    // A CLI OAR finds too old (`version_unsupported`, OAR 0.112) is exactly the
    // one the web's "update it" notice offers this for; OAR's updater takes it
    // as it is. Any other unusable installation stays unsupported.
    if (!installationStillRuns(installation)) return { result: { kind: "unsupported", reason: "unsupported_installation" } };
    let outcome: UpgradeResult;
    try {
      outcome = await runtime.upgrade(
        installation,
        this.deps.timeoutMs !== undefined ? { timeoutMs: this.deps.timeoutMs } : undefined,
      );
    } catch {
      const postCheck = await checkStillRunnable(runtime, installation);
      if (postCheck === "broken") {
        return { ...this.brokenResult(null), postCheck };
      }
      return { result: { kind: "error", code: "internal" }, postCheck };
    }
    if (outcome.kind === "current") this.deps.keepUpdateCheck?.(runtimeId, installation, outcome.check);
    if (outcome.kind === "failed") {
      // OAR's runNativeUpgrade already clears its installation cache before
      // returning. Re-probe once more so a failed or timed-out updater that
      // left the binary unrunnable (e.g. missing or EACCES) is reported as
      // `broken` rather than a plain failure.
      const postCheck = await checkStillRunnable(runtime, installation);
      if (postCheck === "broken") {
        return { ...this.brokenResult(outcome.exitCode), outputLength: outcome.output.length, postCheck };
      }
      return { result: upgradeResultForServer(outcome), outputLength: outcome.output.length, postCheck };
    }
    return { result: upgradeResultForServer(outcome), ...("output" in outcome ? { outputLength: outcome.output.length } : {}) };
  }

  private answer(
    requestId: string,
    runtime: RuntimeAuthRuntime,
    result: RuntimeUpgradeResult,
    trace: { durationMs: number; outputLength?: number; postCheck?: PostUpgradeCheck; brokenDowngraded?: boolean },
  ): void {
    this.deps.recordEvent("daemon.runtime.upgrade", {
      runtime,
      target: this.deps.target ?? `${process.platform}-${process.arch}`,
      outcome: result.kind,
      ...(result.kind === "upgraded" ? { from_version: result.from, to_version: result.to } : {}),
      ...(result.kind === "current" || result.kind === "unchanged" ? { version: result.version } : {}),
      ...(result.kind === "failed" || result.kind === "broken" ? { exit_code: result.exitCode ?? "none" } : {}),
      ...(result.kind === "unsupported" || (result.kind === "failed" && result.reason) ? { reason: result.reason } : {}),
      ...(result.kind === "error" ? { code: result.code } : {}),
      ...(trace.postCheck ? { post_check: trace.postCheck } : {}),
      ...(trace.brokenDowngraded ? { broken_downgraded: true } : {}),
      duration_ms: trace.durationMs,
      output_length: trace.outputLength,
    });
    this.deps.send({ type: "machine:runtime:upgrade:result", requestId, result: this.readable(result) });
  }
}

/** OAR's outcome without its output, check or detail; a version that is not a plain release version is left out. */
export function upgradeResultForServer(outcome: UpgradeResult): RuntimeUpgradeResult {
  const version = runtimeUpgradeVersion;
  const mapped: RuntimeUpgradeResult = (() => {
    switch (outcome.kind) {
      case "upgraded": {
        const from = version(outcome.from);
        const to = version(outcome.to);
        return { kind: "upgraded", ...(from ? { from } : {}), ...(to ? { to } : {}) };
      }
      case "current": {
        const current = version(outcome.version);
        return { kind: "current", ...(current ? { version: current } : {}) };
      }
      case "unchanged": {
        const current = version(outcome.version);
        return { kind: "unchanged", ...(current ? { version: current } : {}) };
      }
      case "failed":
        // OAR 0.149's reason; absent (an older OAR, or none given) stays absent.
        return { kind: "failed", exitCode: outcome.exitCode, ...(typeof outcome.reason === "string" ? { reason: runtimeUpgradeFailureReasonOf(outcome.reason) } : {}) };
      case "unsupported":
        return { kind: "unsupported", reason: outcome.reason };
    }
  })();
  return runtimeUpgradeResultSchema.parse(mapped);
}
