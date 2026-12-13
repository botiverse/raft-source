import { z } from "zod";
import { lazySchema } from "./lazySchema";

/**
 * #proj-raft-computer:#135 item 4: before a person moves an agent to another
 * Computer, the server asks that Computer whether the agent's runtime could
 * answer there (`machine:runtime:preflight`, DAEMON_CAPABILITY_RUNTIME_PREFLIGHT).
 *
 * The Computer answers from what it already knows plus one read-only sign-in
 * status query for the runtime (the same query the Computer card uses): no
 * runtime session, no model request, no usage read, nothing spent. The answer
 * is one of six kinds and, for a usage limit, when it ends. It never carries
 * an account, a credential, a path or a runtime's own words.
 *
 * The question is only about the Computer's own sign-in for the runtime (the
 * machine login, `sharedCredentialsAuthRuntime`): an agent on its own
 * credentials or provider is not asked about, and reads `unverified`.
 */

/** Whether the agent's runtime could answer on that Computer now. */
export const RUNTIME_PREFLIGHT_KINDS = [
  /** Signed in, and no sign-in failure or usage limit recorded on that login. */
  "usable",
  /** The runtime reads signed out there. */
  "needs_login",
  /** The provider rejected that login (or its plan / billing) and nothing has cleared it since. */
  "credential_invalid",
  /** The login's usage limit is reached; `untilMs` when it is expected to end, if known. */
  "usage_limit",
  /** The Computer could not tell (no answer, an old Computer, a status query that could not decide, or the agent's own credentials). */
  "unverified",
  /**
   * The runtime has no sign-in on the Computer to check (`runtimeAuthStatusOnly`:
   * DeepSeek Harness, Bottega), and no sign-in failure or usage limit is
   * recorded on it. Added 2026-12 (#wg-agent-migration:#41); a Computer
   * before it answers `unverified` for these runtimes.
   */
  "no_sign_in",
] as const;
export type RuntimePreflightKind = (typeof RUNTIME_PREFLIGHT_KINDS)[number];

export const runtimePreflightResultSchema = lazySchema("runtimePreflightResultSchema", () => z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("usable") }),
  z.strictObject({ kind: z.literal("needs_login") }),
  z.strictObject({ kind: z.literal("credential_invalid") }),
  z.strictObject({ kind: z.literal("usage_limit"), untilMs: z.number().int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal("unverified") }),
  z.strictObject({ kind: z.literal("no_sign_in") }),
]));
export type RuntimePreflightResult = z.infer<typeof runtimePreflightResultSchema>;

/** Whether a preflight answer stops a move a person can still choose (everything but `usable`, `unverified` and `no_sign_in`). */
export function runtimePreflightRefuses(result: RuntimePreflightResult): boolean {
  return result.kind === "needs_login" || result.kind === "credential_invalid" || result.kind === "usage_limit";
}

/**
 * How long the server waits for the answer before it counts as `unverified`.
 * The Computer's work is one bounded status query (RUNTIME_AUTH_STATUS_TIMEOUT_MS
 * on the daemon) and in-memory reads.
 */
export const RUNTIME_PREFLIGHT_RELAY_BUDGET_MS = 10_000;

/**
 * The daemon answers `machine:runtime:preflight` with
 * `machine:runtime:preflight:result`. A daemon without it drops the request:
 * the server does not send one and counts the answer as `unverified`.
 */
export const DAEMON_CAPABILITY_RUNTIME_PREFLIGHT = "machine:runtime-preflight";
