import type { AvailableInstallation, ListModelsOptions, ListModelsResult, ModelEntry, ModelLister } from "@botiverse/oar";

import {
  clearClockTimeout,
  setClockTimeout,
  sanitizeRuntimeEffortUnavailableReason,
  sanitizeRuntimeModelUnavailable,
  sanitizeRuntimeReasoningEffortDetails,
  type RuntimeModelInfo,
  type RuntimeModelSourceOutcome,
  type RuntimeModelUnavailable,
} from "@botiverse/raft-shared";

import { scrubRuntimeErrorDiagnosticText } from "../runtimeErrorDiagnostics";

/**
 * Reads a runtime's usable-now model list through OAR's `listModels` and
 * projects it onto the closed `RuntimeModelSourceOutcome` the server already
 * understands. The wire stays unchanged: OAR results map only onto existing
 * outcome kinds and error codes, never a new status (installed mobile apps
 * decode the status strictly).
 *
 *  - `ok` with models            → `live` (disabled entries ride along as
 *                                   `unavailable`, never in `models`)
 *  - `ok` with no models         → `no_models`
 *  - `unauthenticated`           → retryable `runtime_not_authenticated`
 *  - `unsupported` with code
 *    `version_unsupported`       → retryable `protocol_unsupported` (the CLI
 *                                   is too old; the form says to update it)
 *  - other `unsupported`         → `onUnsupported` (the caller decides: for
 *                                   some runtimes OAR uses it for a transient
 *                                   state, not a structural absence)
 *  - our deadline fires first    → retryable `detect_timeout`
 *  - the lister throws           → retryable error with no code
 */
export interface OarModelSourceInput {
  readonly lister: ModelLister;
  readonly installation: AvailableInstallation;
  /** Our own deadline; a lister still running when it fires reports `detect_timeout`. */
  readonly deadlineMs: number;
  /** Passed to the lister. Keep it above `deadlineMs` so our deadline, not OAR's kill, decides. */
  readonly listerTimeoutMs?: number;
  /** Optional environment overlay forwarded to OAR's `listModels` (e.g. OpenCode 2.x plugin isolation). */
  readonly env?: ListModelsOptions["env"];
  /**
   * The label the form shows. Callers decide whether OAR's `displayName` is
   * enough: for provider-routed runtimes it omits the provider, so two
   * providers' copies of one model would read the same.
   */
  readonly label: (entry: ModelEntry) => string;
  /** Keep OAR's effort menu only when the runtime's launch path applies the chosen effort. */
  readonly keepReasoningEfforts: boolean;
  /**
   * With `keepReasoningEfforts`: report an entry's explicit empty
   * `effortLevels` as `supportedReasoningEfforts: []` (the model takes no
   * effort) instead of omitting it (not reported). Only for a lister that
   * marks "no effort" that way itself (Antigravity); OAR's own `[]` is not
   * read as "none" for the others.
   */
  readonly keepEmptyEffortLevels?: boolean;
  /**
   * Report the entry OAR marks `default` (the model a session uses with no
   * `model` set) as the set's `default`, so the form preselects it. Opt-in:
   * the other callers' forms keep their first-listed preselection.
   */
  readonly reportDefault?: boolean;
  readonly onUnsupported: (reason: string) => RuntimeModelSourceOutcome;
}

const DEADLINE = Symbol("deadline");

/**
 * The listing each lister is running right now, keyed by `(lister, env)`. Our
 * deadline only stops waiting; the listing (and its process) runs on to the
 * lister's own timeout. A request in that window with the same env overlay
 * joins the running listing instead of starting a second one, while a request
 * carrying a different env overlay (e.g. updated local provider config) starts
 * its own listing rather than reusing stale config.
 *
 * Keyed by lister function + canonical env, not by installation: correct while
 * each lister serves a single installation (OpenCode's `opencode`, Claude's
 * host `claude`). A lister serving several installations needs an
 * installation-scoped key, or one installation's request would join another's
 * listing.
 */
const runningListings = new WeakMap<ModelLister, Map<string, Promise<ListModelsResult>>>();

function canonicalEnvKey(env: ListModelsOptions["env"] | undefined): string {
  if (!env) return "__default__";
  const entries = Object.entries(env)
    .filter((entry): entry is [string, string | null] => typeof entry[1] === "string" || entry[1] === null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

function joinOrStartListing(input: OarModelSourceInput): Promise<ListModelsResult> {
  const envKey = canonicalEnvKey(input.env);
  let byEnv = runningListings.get(input.lister);
  const running = byEnv?.get(envKey);
  if (running) return running;
  const started = input.lister(input.installation, {
    timeoutMs: input.listerTimeoutMs ?? input.deadlineMs + 5_000,
    ...(input.env ? { env: input.env } : {}),
  });
  if (!byEnv) {
    byEnv = new Map();
    runningListings.set(input.lister, byEnv);
  }
  const mapRef = byEnv;
  mapRef.set(envKey, started);
  const clear = () => {
    if (mapRef.get(envKey) === started) {
      mapRef.delete(envKey);
      if (mapRef.size === 0 && runningListings.get(input.lister) === mapRef) {
        runningListings.delete(input.lister);
      }
    }
  };
  started.then(clear, clear);
  return started;
}

export async function detectModelSourceViaOar(input: OarModelSourceInput): Promise<RuntimeModelSourceOutcome> {
  let timer: unknown;
  const deadline = new Promise<typeof DEADLINE>((resolve) => {
    timer = setClockTimeout(() => resolve(DEADLINE), input.deadlineMs);
  });
  let result: ListModelsResult | typeof DEADLINE;
  try {
    result = await Promise.race([
      joinOrStartListing(input),
      deadline,
    ]);
  } catch {
    return { kind: "error", retryable: true };
  } finally {
    clearClockTimeout(timer);
  }
  if (result === DEADLINE) {
    return { kind: "error", retryable: true, code: "detect_timeout" };
  }
  switch (result.kind) {
    case "ok": {
      const models = projectOarModelEntries(result.models, input);
      const unavailable = projectOarUnavailableEntries(result.models, input, models);
      const defaultId = input.reportDefault ? result.models.find((entry) => entry.default)?.id : undefined;
      const reportedDefault = defaultId && models.some((model) => model.id === defaultId) ? defaultId : undefined;
      return models.length > 0
        ? { kind: "live", value: { models, ...(reportedDefault ? { default: reportedDefault } : {}), ...(unavailable ? { unavailable } : {}) } }
        : { kind: "no_models" };
    }
    case "unauthenticated":
      return { kind: "error", retryable: true, code: "runtime_not_authenticated" };
    case "unsupported":
      return result.code === "version_unsupported"
        ? { kind: "error", retryable: true, code: "protocol_unsupported" }
        : input.onUnsupported(result.reason);
  }
}

export function projectOarModelEntries(
  entries: readonly ModelEntry[],
  options: Pick<OarModelSourceInput, "label" | "keepReasoningEfforts" | "keepEmptyEffortLevels">,
): RuntimeModelInfo[] {
  const models: RuntimeModelInfo[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    // A listed-but-refused model is not launchable; offering it would fail at start.
    if (entry.disabled || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const listed = options.keepReasoningEfforts ? entry.effortLevels : undefined;
    const efforts = listed?.length ? [...listed] : listed && options.keepEmptyEffortLevels ? [] : undefined;
    // OAR >= 0.111: the listing could not read this model's menu (not "none").
    // Runtime-supplied text that everyone who opens the form sees: scrubbed
    // (paths, tokens, emails) like a start failure, then bounded.
    const effortUnavailableReason = options.keepReasoningEfforts && !efforts && typeof entry.effortUnavailableReason === "string"
      ? sanitizeRuntimeEffortUnavailableReason(scrubRuntimeErrorDiagnosticText(entry.effortUnavailableReason))
      : undefined;
    // OAR >= 0.150: the runtime's own name and description per level, for
    // the kept levels only; runtime text everyone sees, scrubbed and bounded
    // like the reason above.
    const effortDetails = efforts?.length && Array.isArray(entry.effortDetails)
      ? sanitizeRuntimeReasoningEffortDetails(entry.effortDetails.map((detail: NonNullable<ModelEntry["effortDetails"]>[number] | null) => (detail && typeof detail === "object" ? {
          id: detail.id,
          label: typeof detail.displayName === "string" ? scrubRuntimeErrorDiagnosticText(detail.displayName) : undefined,
          description: typeof detail.description === "string" ? scrubRuntimeErrorDiagnosticText(detail.description) : undefined,
        } : null)), efforts)
      : undefined;
    models.push({
      id: entry.id,
      label: options.label(entry),
      ...(efforts ? { supportedReasoningEfforts: efforts } : {}),
      ...(effortDetails ? { reasoningEffortDetails: effortDetails } : {}),
      ...(effortUnavailableReason ? { reasoningEffortUnavailableReason: effortUnavailableReason } : {}),
      ...(efforts && entry.defaultEffort && efforts.includes(entry.defaultEffort)
        ? { defaultReasoningEffort: entry.defaultEffort }
        : {}),
      ...(entry.serviceTiers?.length ? { serviceTiers: [...entry.serviceTiers] } : {}),
      ...(entry.defaultServiceTier ? { defaultServiceTier: entry.defaultServiceTier } : {}),
      verified: "launchable",
    });
  }
  return models;
}

/**
 * The entries the runtime listed but disabled (`disabled.reason`, e.g. Claude
 * Code's "upgrade" or plan notes), as a separate list so the picker can say why
 * without offering them. Kept out of `models` for older clients, which offer
 * every entry there. An id also listed as usable is not repeated.
 */
export function projectOarUnavailableEntries(
  entries: readonly ModelEntry[],
  options: Pick<OarModelSourceInput, "label">,
  usable: readonly RuntimeModelInfo[],
): RuntimeModelUnavailable[] | undefined {
  const usableIds = new Set(usable.map((model) => model.id));
  return sanitizeRuntimeModelUnavailable(entries
    .filter((entry) => entry.disabled && !usableIds.has(entry.id))
    .map((entry) => ({ id: entry.id, label: options.label(entry), reason: entry.disabled!.reason })));
}
