import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { makeIsMember } from "./typeGuards";

/**
 * Paths the user picked to leave behind (a migration over the limit), carried
 * on the source lease (`machine:migration_transport:lease`, role "source"). The
 * source Computer appends them to the agent's `.raftbackupignore.user` before it
 * reads the ignore files and packs. Only a Computer that advertises
 * AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY is sent it.
 */
export type AgentMigrationUserIgnoreAdditions = {
  /** Workspace-relative paths or `**\/<name>` lines, as `.raftbackupignore.user` reads them. */
  paths: string[];
  /** Display name of the user who picked them; written into a comment line. */
  addedBy: string;
  /** When they were picked (ISO). */
  addedAt: string;
};

/**
 * What the Server stores for a migration whose starter chose paths to leave
 * out (agent_migrations.user_ignore_additions). Who chose them is the
 * migration's starter (`initiated_by_user_id`); the name is read when the
 * source lease is sent, so `addedBy` is never stored.
 */
export type AgentMigrationLeaveOutRecord = {
  paths: string[];
  /** When they were chosen (ISO). */
  addedAt: string;
};

export const MAX_AGENT_MIGRATION_USER_IGNORE_PATHS = 200;
export const MAX_AGENT_MIGRATION_USER_IGNORE_PATH_BYTES = 1024;
/** Rejected paths listed in a receipt; the rest are only counted. */
export const MAX_AGENT_MIGRATION_USER_IGNORE_RECEIPT_REJECTED = 20;

const utf8Encoder = new TextEncoder();

export const agentMigrationUserIgnoreAdditionsSchema = lazySchema("agentMigrationUserIgnoreAdditionsSchema", () => z.object({
  paths: z.array(
    z.string().refine(
      (value) => utf8Encoder.encode(value).length <= MAX_AGENT_MIGRATION_USER_IGNORE_PATH_BYTES,
      { message: `each path is at most ${MAX_AGENT_MIGRATION_USER_IGNORE_PATH_BYTES} bytes (UTF-8)` },
    ),
  ).max(MAX_AGENT_MIGRATION_USER_IGNORE_PATHS),
  addedBy: z.string(),
  addedAt: z.string(),
}));

export type AgentMigrationUserIgnoreAdditionsRead =
  | { kind: "absent" }
  | { kind: "present"; additions: AgentMigrationUserIgnoreAdditions }
  /** Present on a source lease but malformed: the migration fails (the user expects the write). */
  | { kind: "invalid" };

/**
 * Reads `userIgnoreAdditions` off a lease. The field is untrusted wire data
 * whatever its declared type. A target lease never carries it, so there it is
 * ignored rather than judged.
 */
export function readAgentMigrationUserIgnoreAdditions(lease: {
  role: "source" | "target";
  userIgnoreAdditions?: unknown;
}): AgentMigrationUserIgnoreAdditionsRead {
  if (lease.role !== "source" || lease.userIgnoreAdditions === undefined) return { kind: "absent" };
  const parsed = agentMigrationUserIgnoreAdditionsSchema.safeParse(lease.userIgnoreAdditions);
  return parsed.success ? { kind: "present", additions: parsed.data } : { kind: "invalid" };
}

/** The source could not write the user's ignore additions; the migration fails with this code. */
export const MIGRATION_USER_IGNORE_WRITE_FAILED = "MIGRATION_USER_IGNORE_WRITE_FAILED" as const;

export const AGENT_MIGRATION_USER_IGNORE_WRITE_FAILURE_REASONS = [
  /** `.raftbackupignore.user` is a symlink; it is never followed. */
  "symlink",
  /** Something other than a regular file (a directory, a socket) is at that path. */
  "not_regular_file",
  /** Reading the file or writing it back failed. */
  "write_failed",
  /** Every path was rejected: nothing was or already is in the file. */
  "all_rejected",
  /** The lease's `userIgnoreAdditions` is malformed. */
  "invalid",
] as const;
export type AgentMigrationUserIgnoreWriteFailureReason =
  (typeof AGENT_MIGRATION_USER_IGNORE_WRITE_FAILURE_REASONS)[number];
export const isAgentMigrationUserIgnoreWriteFailureReason = makeIsMember(AGENT_MIGRATION_USER_IGNORE_WRITE_FAILURE_REASONS);

export const AGENT_MIGRATION_USER_IGNORE_REJECT_REASONS = [
  /** Not a line `.raftbackupignore.user` would apply: unsafe, absolute, a pattern other than `**\/<name>`, a comment, several lines. */
  "invalid_line",
  /** A path that always moves (MEMORY.md, the ignore files, `.raft/activity` and its parents). */
  "forced_keep",
] as const;
export type AgentMigrationUserIgnoreRejectReason = (typeof AGENT_MIGRATION_USER_IGNORE_REJECT_REASONS)[number];

/** What the source did with the lease's `userIgnoreAdditions`. */
export type AgentMigrationUserIgnoreAdditionsReceipt = {
  /** Lines appended to `.raftbackupignore.user`. */
  written: number;
  /** Lines the file already had (a re-sent lease, a retried migration). */
  alreadyPresent: number;
  /** At most MAX_AGENT_MIGRATION_USER_IGNORE_RECEIPT_REJECTED; paths cut to MAX_AGENT_MIGRATION_USER_IGNORE_PATH_BYTES characters. */
  rejected: Array<{ path: string; reason: AgentMigrationUserIgnoreRejectReason }>;
};

const receiptCountSchema = lazySchema("agentMigrationUserIgnoreReceiptCountSchema", () => z.number().int().nonnegative().max(MAX_AGENT_MIGRATION_USER_IGNORE_PATHS));

export const agentMigrationUserIgnoreAdditionsReceiptSchema = lazySchema("agentMigrationUserIgnoreAdditionsReceiptSchema", () => z.object({
  written: receiptCountSchema,
  alreadyPresent: receiptCountSchema,
  rejected: z.array(z.object({
    path: z.string().max(MAX_AGENT_MIGRATION_USER_IGNORE_PATH_BYTES),
    reason: z.enum(AGENT_MIGRATION_USER_IGNORE_REJECT_REASONS),
  }).strict()).max(MAX_AGENT_MIGRATION_USER_IGNORE_RECEIPT_REJECTED),
}).strict());

/**
 * Why a path a person typed or picked to leave out of a migration is refused,
 * before the source ever sees it (the start route, the web dialog):
 * - `invalid`: not one plain workspace-relative path or `**\/<name>` line
 *   (empty, absolute, `..`, a pattern, a comment or negation, control characters, too long);
 * - `always_moved`: MEMORY.md, notes/ (or anything in it), the ignore files or
 *   `.raft/`, which a migration always brings. A `**\/<name>` line naming one
 *   of those is refused too: it would match the top-level one.
 * Null when it can be sent. The source applies its own reading on top
 * (writeAgentMigrationUserIgnoreAdditions) and reports what it rejected.
 */
export type AgentMigrationLeaveOutProblem = "invalid" | "always_moved";

const LEAVE_OUT_CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const LEAVE_OUT_PATTERN_CHAR = /[*?[\]{}\\]/;
const LEAVE_OUT_ANY_DEPTH_PREFIX = "**/";

/** The path as it is sent: trimmed, without a leading `./`, `//` collapsed. */
export function normalizeAgentMigrationLeaveOutPath(value: string): string {
  let path = value.trim().replace(/\/{2,}/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  return path;
}

function isAlwaysMovedLeaveOutSegment(first: string, isOnlySegment: boolean): boolean {
  const name = first.toLowerCase();
  if (name === "notes" || name === ".raft") return true;
  if (!isOnlySegment) return false;
  return name === "memory.md"
    || name.startsWith(".raftbackupignore")
    || name.startsWith(".raftmigrateignore");
}

export function agentMigrationLeaveOutProblem(value: string): AgentMigrationLeaveOutProblem | null {
  const path = normalizeAgentMigrationLeaveOutPath(value);
  if (!path || LEAVE_OUT_CONTROL_CHAR.test(path)) return "invalid";
  if (utf8Encoder.encode(path).length > MAX_AGENT_MIGRATION_USER_IGNORE_PATH_BYTES) return "invalid";
  if (path.startsWith("#") || path.startsWith("!") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "invalid";
  if (path.startsWith(LEAVE_OUT_ANY_DEPTH_PREFIX)) {
    const name = path.slice(LEAVE_OUT_ANY_DEPTH_PREFIX.length).replace(/\/$/, "");
    if (!name || name.includes("/") || name === "." || name === ".." || LEAVE_OUT_PATTERN_CHAR.test(name)) return "invalid";
    return isAlwaysMovedLeaveOutSegment(name, true) ? "always_moved" : null;
  }
  if (LEAVE_OUT_PATTERN_CHAR.test(path)) return "invalid";
  const segments = path.replace(/\/$/, "").split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return "invalid";
  return isAlwaysMovedLeaveOutSegment(segments[0]!, segments.length === 1) ? "always_moved" : null;
}

/** Leave-out paths on a start: refused at once (nothing is written) when any is. */
export type AgentMigrationLeaveOutRead =
  | { kind: "absent" }
  | { kind: "present"; paths: string[] }
  | { kind: "invalid"; path: string | null; problem: AgentMigrationLeaveOutProblem };

/**
 * Reads a start body's `leaveOut` (untrusted): absent when missing or empty,
 * else every path normalized and deduplicated, or the first refused one.
 */
export function readAgentMigrationLeaveOut(value: unknown): AgentMigrationLeaveOutRead {
  if (value === undefined || value === null) return { kind: "absent" };
  if (!Array.isArray(value) || value.length > MAX_AGENT_MIGRATION_USER_IGNORE_PATHS) {
    return { kind: "invalid", path: null, problem: "invalid" };
  }
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return { kind: "invalid", path: null, problem: "invalid" };
    const problem = agentMigrationLeaveOutProblem(item);
    if (problem) return { kind: "invalid", path: item.slice(0, MAX_AGENT_MIGRATION_USER_IGNORE_PATH_BYTES), problem };
    const path = normalizeAgentMigrationLeaveOutPath(item);
    if (!paths.includes(path)) paths.push(path);
  }
  return paths.length === 0 ? { kind: "absent" } : { kind: "present", paths };
}
