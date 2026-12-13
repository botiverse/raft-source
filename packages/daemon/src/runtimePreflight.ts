import {
  runtimeAuthRuntimeFor,
  runtimeAuthStatusOnly,
  type RuntimeAuthRuntime,
  type RuntimeAuthStatus,
  type RuntimePreflightResult,
} from "@botiverse/raft-shared";
import { providerLimitPoolForConfig, sharedProviderLimitCredentialKey, type ProviderLimitLedger } from "./providerLimitLedger";

/**
 * #proj-raft-computer:#135 item 4: answers the server's migration preflight
 * (`machine:runtime:preflight`, DAEMON_CAPABILITY_RUNTIME_PREFLIGHT): could an
 * agent on this runtime and model, signed in with this Computer's own login
 * for the runtime (`shared:<runtime>`), answer here now?
 *
 * Read only, and never a probe of the account:
 * - one sign-in status query for the runtime (the read the Computer card
 *   makes; no runtime session, no model request, no usage read), shared by
 *   requests for the same runtime that arrive while it runs;
 * - the provider-limit ledger's records on the machine login (in memory).
 *
 * The answer is one of six kinds and a usage limit's end: never an account,
 * a credential, a reason text or a path. Order: signed out first (the
 * actionable fix), then a recorded rejection, then a usage limit, then
 * signed in; a runtime with no sign-in on the Computer (`runtimeAuthStatusOnly`:
 * DeepSeek Harness, Bottega) that can run here (status `unknown`) is
 * `no_sign_in`; anything else the query could not decide is `unverified`.
 */
export type RuntimePreflightHostMessage = { type: "machine:runtime:preflight:result"; requestId: string; result: RuntimePreflightResult };

export interface RuntimePreflightHostDeps {
  /** The runtime's sign-in status, freshly queried, without reporting it (RuntimeAuthHost.readStatus). */
  readStatus(runtime: RuntimeAuthRuntime, raftRuntime?: string): Promise<RuntimeAuthStatus>;
  /** The provider-limit ledger both hosts share; absent when this daemon keeps none. */
  ledger(): ProviderLimitLedger | undefined;
  send(message: RuntimePreflightHostMessage): void;
  recordEvent(name: string, attrs: Record<string, string | number | boolean | undefined>): void;
  now(): number;
}

export class RuntimePreflightHost {
  /** One status query per (authRuntime, mode) at a time: requests during it share its answer. */
  private readonly reading = new Map<string, Promise<RuntimeAuthStatus>>();

  constructor(private readonly deps: RuntimePreflightHostDeps) {}

  async answer(requestId: string, runtime: string, model: string | undefined): Promise<void> {
    const startedAt = this.deps.now();
    let result: RuntimePreflightResult;
    const authRuntime = runtimeAuthRuntimeFor(runtime);
    try {
      result = authRuntime ? await this.check(authRuntime, runtime, model) : { kind: "unverified" };
    } catch {
      result = { kind: "unverified" };
    }
    this.deps.recordEvent("daemon.runtime.preflight", {
      runtime,
      outcome: result.kind,
      duration_ms: this.deps.now() - startedAt,
    });
    this.deps.send({ type: "machine:runtime:preflight:result", requestId, result });
  }

  private async check(authRuntime: RuntimeAuthRuntime, runtime: string, model: string | undefined): Promise<RuntimePreflightResult> {
    const status = await this.statusOf(authRuntime, runtime === "pi-sdk" ? "pi-sdk" : undefined);
    if (status.kind === "logged_out") return { kind: "needs_login" };
    const ledger = this.deps.ledger();
    if (ledger) {
      const key = sharedProviderLimitCredentialKey(authRuntime);
      if (ledger.invalidFor(key, model)) return { kind: "credential_invalid" };
      const now = this.deps.now();
      const limit = ledger.get(key, now, providerLimitPoolForConfig({ runtime, model: model ?? null }));
      // A short transient rate limit is a wait, not a reason to stay: only a usage limit counts.
      if (limit && limit.providerLimitKind === "quota_exhausted" && limit.untilMs > now) {
        return { kind: "usage_limit", untilMs: Math.floor(limit.untilMs) };
      }
    }
    if (status.kind === "logged_in") return { kind: "usable" };
    // Its status is never signed in or out: `unknown` is one it can run, with no sign-in to verify
    // (`unavailable`, not installed or too old, stays `unverified`).
    return runtimeAuthStatusOnly(authRuntime) && status.kind === "unknown" ? { kind: "no_sign_in" } : { kind: "unverified" };
  }

  /**
   * Worker v1 step 2: the runtime's sign-in status for a Worker start on it
   * and `raft worker runtimes` (workerHost.ts), through the same one-read-per-
   * runtime-at-a-time query as the preflight, so a burst of starts and
   * listings makes one read. The ledger checks the preflight makes next (a
   * recorded rejection, a usage limit) the Worker host makes on the Worker's
   * own key (OarAgentHost.workerCredentialInvalid, workerQuotaUsedUp).
   */
  signInStatus(authRuntime: RuntimeAuthRuntime): Promise<RuntimeAuthStatus> {
    return this.statusOf(authRuntime);
  }

  private statusOf(authRuntime: RuntimeAuthRuntime, raftRuntime?: string): Promise<RuntimeAuthStatus> {
    const key = raftRuntime ? `${authRuntime}:${raftRuntime}` : authRuntime;
    const running = this.reading.get(key);
    if (running) return running;
    const read = this.deps.readStatus(authRuntime, raftRuntime).finally(() => {
      this.reading.delete(key);
    });
    this.reading.set(key, read);
    return read;
  }
}
