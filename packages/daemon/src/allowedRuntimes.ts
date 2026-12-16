import { RUNTIMES } from "@botiverse/raft-shared";

/**
 * Daemon-local runtime allowlist: `RAFT_DAEMON_ALLOWED_RUNTIMES=claude,antigravity,dsh`
 * limits the runtimes this Computer declares to the server and launches.
 * Comma-separated runtime ids (spaces trimmed, empties ignored, compared in
 * lower case). Unset, or nothing left after parsing: every runtime, as before.
 *
 * Used where only some runtimes are known to work on a build (a Computer
 * compiled with another toolchain). An unlisted runtime is not probed by
 * detection (so never in `ready.runtimes`), and a start of it is refused with
 * a sentence naming this variable. Ids that are no runtime are kept (they match
 * nothing) and reported once at start.
 */
export const ALLOWED_RUNTIMES_ENV = "RAFT_DAEMON_ALLOWED_RUNTIMES";

/** The allowlist in `raw`, or null for "every runtime" (unset, or no id in it). */
export function parseAllowedRuntimes(raw: string | undefined): ReadonlySet<string> | null {
  if (raw === undefined) return null;
  const ids = raw.split(",").map((id) => id.trim().toLowerCase()).filter((id) => id.length > 0);
  return ids.length > 0 ? new Set(ids) : null;
}

let cached: { allowed: ReadonlySet<string> | null } | null = null;

/** The allowlist, read from the environment once (the daemon's start, or a detection child's). */
export function allowedRuntimes(): ReadonlySet<string> | null {
  if (!cached) cached = { allowed: parseAllowedRuntimes(process.env[ALLOWED_RUNTIMES_ENV]) };
  return cached.allowed;
}

/** Tests only: read the environment again at the next call. */
export function resetAllowedRuntimesForTests(): void {
  cached = null;
}

export function isRuntimeAllowed(runtimeId: string): boolean {
  const allowed = allowedRuntimes();
  return allowed === null || allowed.has(runtimeId.toLowerCase());
}

/** The refusal sentence for a runtime the allowlist leaves out; null when it may run. */
export function runtimeNotAllowedReason(runtimeId: string): string | null {
  const allowed = allowedRuntimes();
  if (allowed === null || allowed.has(runtimeId.toLowerCase())) return null;
  return `Runtime "${runtimeId}" is not allowed on this Computer (${ALLOWED_RUNTIMES_ENV}=${[...allowed].join(",")}).`;
}

/**
 * At daemon start, when the allowlist is set: one `daemon.runtimes.allowlist`
 * event (`allowed`, and `unknown`: listed ids that are no runtime) and one log
 * line. Nothing when unset. Returns whether it reported.
 */
export function reportAllowedRuntimes(
  record: (name: string, attrs: Record<string, unknown>) => void,
  log: (line: string) => void,
): boolean {
  const allowed = allowedRuntimes();
  if (allowed === null) return false;
  const known = new Set(RUNTIMES.map((runtime) => runtime.id));
  const unknown = [...allowed].filter((id) => !known.has(id));
  record("daemon.runtimes.allowlist", { allowed: [...allowed].join(","), unknown: unknown.join(",") });
  log(`[Slock Daemon] ${ALLOWED_RUNTIMES_ENV}: only ${[...allowed].join(", ")} declared and launched here`
    + (unknown.length > 0 ? ` (not runtimes, ignored: ${unknown.join(", ")})` : ""));
  return true;
}
