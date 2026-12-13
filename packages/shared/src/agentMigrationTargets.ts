import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { runtimeAccountUsageAccountSchema } from "./runtimeAccountUsage";
import type { AgentMigrationUserErrorCode } from "./agentMigrationErrors";

/**
 * #wg-agent-migration:#36: which Computers one agent can move to now, and why
 * not (GET /api/agents/:agentId/migration-targets), for the migrate dialog's
 * target picker. The server answers with the same target checks, in the same
 * order, as a start (POST /api/agents/:id/migrate), so `reasons[0]` is the
 * refusal a start to that Computer answers first.
 *
 * Not covered: the Built-in model catalog check a start makes on the target
 * (`builtin_catalog_unavailable`, `builtin_model_unsupported_by_target`; it
 * needs the target's live connection), and the agent-wide refusals that do
 * not depend on the target (source offline, a move already running). A
 * target shown `ok` can still be refused for those when the move starts.
 */

/**
 * The codes a target can carry, in check order, each verbatim the start's (or
 * its target preflight's) refusal code, plus TARGET_NEEDS_OWNER_ACTION:
 * - TARGET_COMPUTER_OFFLINE: not online, or its last heartbeat is too old.
 * - MIGRATION_RESUMABLE_CAPABILITY_REQUIRED: the Computer reports no
 *   migration transport (Raft Computer too old to take part in a move).
 * - COMPUTER_CAPABILITY_INSUFFICIENT with `detail: "computer_too_old"`: too
 *   old for the agent's Codex access choice.
 * - TARGET_RUNTIME_DETECTION_PENDING: still detecting the agent's runtime there.
 * - COMPUTER_CAPABILITY_INSUFFICIENT with `detail: "runtime_missing"`: the
 *   agent's runtime is not available there.
 * - MIGRATION_TARGET_DISK_FULL: free disk under the workspace plus headroom
 *   (only when a start would refuse; low disk alone is not a reason).
 * - TARGET_RUNTIME_NOT_READY: the runtime there is signed out, its sign-in was
 *   rejected, or it is at its usage limit (`detail`). Never blocking, whatever
 *   the detail: the start's "Move anyway" (`preflightOverride: true`) skips
 *   every refusing preflight answer, so the person may still move.
 * - TARGET_NEEDS_OWNER_ACTION: TARGET_RUNTIME_NOT_READY for a viewer who may
 *   not see that Computer's runtime accounts (docs/contracts/runtime-auth.md
 *   §3: its attacher, or a role with `editMachines`): no `detail`, never
 *   blocking.
 */
export const AGENT_MIGRATION_TARGET_REASON_CODES = [
  "TARGET_COMPUTER_OFFLINE",
  "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED",
  "COMPUTER_CAPABILITY_INSUFFICIENT",
  "TARGET_RUNTIME_DETECTION_PENDING",
  "MIGRATION_TARGET_DISK_FULL",
  "TARGET_RUNTIME_NOT_READY",
  "TARGET_NEEDS_OWNER_ACTION",
] as const;
export type AgentMigrationTargetReasonCode = (typeof AGENT_MIGRATION_TARGET_REASON_CODES)[number];
/** Every code but the generic one is a start/preflight refusal code verbatim (checked at compile time). */
const reasonCodesAreStartCodes: readonly AgentMigrationUserErrorCode[] = AGENT_MIGRATION_TARGET_REASON_CODES
  .filter((code): code is Exclude<AgentMigrationTargetReasonCode, "TARGET_NEEDS_OWNER_ACTION"> => code !== "TARGET_NEEDS_OWNER_ACTION");
void reasonCodesAreStartCodes;

/**
 * Who can fix a reason, as a person:
 * - `self`: the viewer.
 * - `machineOwner`: the Computer's owner, or, on a Public Computer (no
 *   owner), the person its live Computer is attached by (its controller).
 *   For TARGET_RUNTIME_NOT_READY / TARGET_NEEDS_OWNER_ACTION always the
 *   controller: signing a runtime in is the controller's, not the owner's.
 * - `admin`: no such person can; a server owner or admin must (`userId`,
 *   `name`: the server's owner).
 * `name` is the person's handle in this server.
 */
export const agentMigrationTargetReasonOwnerSchema = lazySchema("agentMigrationTargetReasonOwnerSchema", () => z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("self") }),
  z.object({ kind: z.literal("machineOwner"), userId: z.string(), name: z.string() }),
  z.object({ kind: z.literal("admin"), userId: z.string(), name: z.string() }),
]));
export type AgentMigrationTargetReasonOwner = z.infer<typeof agentMigrationTargetReasonOwnerSchema>;

/** COMPUTER_CAPABILITY_INSUFFICIENT's two cases. */
export const AGENT_MIGRATION_TARGET_CAPABILITY_DETAILS = ["runtime_missing", "computer_too_old"] as const;
/** TARGET_RUNTIME_NOT_READY's cases (the preflight's needs_login / credential_invalid / usage_limit). */
export const AGENT_MIGRATION_TARGET_NOT_READY_DETAILS = ["signed_out", "rejected", "usage_limit"] as const;

/**
 * One reason. `blocking`: true for every reason a start refuses outright;
 * always false for TARGET_RUNTIME_NOT_READY (every detail) and
 * TARGET_NEEDS_OWNER_ACTION, which the person may move anyway past.
 */
export const agentMigrationTargetReasonSchema = lazySchema("agentMigrationTargetReasonSchema", () => z.discriminatedUnion("code", [
  z.object({
    code: z.enum(["TARGET_COMPUTER_OFFLINE", "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED", "TARGET_RUNTIME_DETECTION_PENDING", "MIGRATION_TARGET_DISK_FULL"]),
    blocking: z.literal(true),
    owner: agentMigrationTargetReasonOwnerSchema,
  }),
  z.object({
    code: z.literal("COMPUTER_CAPABILITY_INSUFFICIENT"),
    detail: z.enum(AGENT_MIGRATION_TARGET_CAPABILITY_DETAILS),
    blocking: z.literal(true),
    owner: agentMigrationTargetReasonOwnerSchema,
  }),
  z.object({
    code: z.literal("TARGET_RUNTIME_NOT_READY"),
    detail: z.enum(AGENT_MIGRATION_TARGET_NOT_READY_DETAILS),
    /** ISO time the usage limit resets; only with `detail: "usage_limit"`, when the Computer told it. */
    resetAt: z.string().optional(),
    blocking: z.literal(false),
    owner: agentMigrationTargetReasonOwnerSchema,
  }),
  z.object({
    code: z.literal("TARGET_NEEDS_OWNER_ACTION"),
    blocking: z.literal(false),
    owner: agentMigrationTargetReasonOwnerSchema,
  }),
]));
export type AgentMigrationTargetReason = z.infer<typeof agentMigrationTargetReasonSchema>;

/**
 * `reasons`: every blocking reason in the start's check order (offline →
 * Computer too old → runtime detection / runtime missing → disk full), then
 * the non-blocking ones (not signed in). So `reasons[0]` is blocking whenever
 * any reason is, and is the refusal a start to this Computer answers first.
 * `ok`: no blocking reason (a Computer with only non-blocking reasons is ok).
 */
export const agentMigrationTargetEligibilitySchema = lazySchema("agentMigrationTargetEligibilitySchema", () => z.object({
  ok: z.boolean(),
  reasons: z.array(agentMigrationTargetReasonSchema),
}));
export type AgentMigrationTargetEligibility = z.infer<typeof agentMigrationTargetEligibilitySchema>;

/**
 * #wg-agent-migration:#46: what is left of the agent's runtime account on a
 * target, as the Server reads it from the Computer's cached usage report
 * (agentRuntimeUsageAccount): the account with only the windows this agent
 * counts against, in the Computer's order and names. Clients show the
 * windows as given and pick none by name. `stale`: the report is past its
 * `staleAfter`. Only for a viewer who may see that Computer's runtime
 * accounts; absent otherwise, for a runtime that reports no usage, or when
 * there is no report.
 *
 * A client that cannot read a target's `usage` treats it as absent and keeps
 * the rest of the answer: the account's shape gains fields and enum values,
 * and unlike the usage endpoint this answer is not trimmed to the client's
 * declared capabilities.
 */
export const agentMigrationTargetUsageSchema = lazySchema("agentMigrationTargetUsageSchema", () => z.object({
  collectedAt: z.string(),
  stale: z.boolean(),
  account: runtimeAccountUsageAccountSchema,
}));
export type AgentMigrationTargetUsage = z.infer<typeof agentMigrationTargetUsageSchema>;

export const agentMigrationTargetSchema = lazySchema("agentMigrationTargetSchema", () => z.object({
  machineId: z.string(),
  eligibility: agentMigrationTargetEligibilitySchema,
  usage: agentMigrationTargetUsageSchema.optional(),
}));
export type AgentMigrationTarget = z.infer<typeof agentMigrationTargetSchema>;

/**
 * Every Computer in the server the viewer may see (none without
 * `viewMachines`), except the agent's own (source) Computer and machines that
 * are not Computers (raw daemons).
 */
export const agentMigrationTargetsResponseSchema = lazySchema("agentMigrationTargetsResponseSchema", () => z.object({
  targets: z.array(agentMigrationTargetSchema),
}));
export type AgentMigrationTargetsResponse = z.infer<typeof agentMigrationTargetsResponseSchema>;
