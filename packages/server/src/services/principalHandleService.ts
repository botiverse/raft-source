import { handleConfusableKeys, isSingleScriptHandle, nameValidationSentence, validateAgentName, validateAgentNameReason } from "@botiverse/raft-shared";
import { and, eq, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";
import { agentHandleAliases, agents, serverMembers, users } from "../db/schema";
import { agentHandleHeldAsAlias } from "./agentHandleAliases";

export class PrincipalHandleConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrincipalHandleConflictError";
  }
}

function serverIdToLockKey(serverId: string): number {
  const hex = serverId.replace(/-/g, "").slice(0, 8);
  return parseInt(hex, 16) | 0;
}

export async function lockServerPrincipalHandles(db: DatabaseExecutor, serverId: string) {
  await db.execute(sql`SELECT pg_advisory_xact_lock(${serverIdToLockKey(serverId)}, 1)`);
}

export async function assertAgentHandleAvailableInServer(
  db: DatabaseExecutor,
  serverId: string,
  handle: string,
) {
  const [existingAgent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.serverId, serverId), eq(agents.name, handle), isNull(agents.deletedAt)));
  if (existingAgent) {
    throw new PrincipalHandleConflictError(`Agent name "${handle}" is already taken`);
  }
  // A live App bot's earlier handle still reaches it (agentHandleAliases.ts): no new agent takes it.
  if (await agentHandleHeldAsAlias(db, serverId, handle)) {
    throw new PrincipalHandleConflictError(`Agent name "${handle}" is already taken`);
  }
}

/**
 * Personal assistants' handles (`<owner>-assistant`, `-2`…, assistantService
 * assistantHandleCandidates) are reserved: no other agent may take one. Agent
 * handles are unique per server, so without this a create that hit another
 * person's assistant would answer "already taken" and reveal that they have
 * one, though nobody else may find it (agentFindableBy). The refusal depends
 * on the name alone, never on whether such an assistant exists.
 */
const ASSISTANT_HANDLE_RE = /-assistant(-[0-9]+)?$/i;

export const ASSISTANT_RESERVED_HANDLE_CODE = "agent_name_reserved_for_assistants";

export class AssistantReservedHandleError extends Error {
  readonly code = ASSISTANT_RESERVED_HANDLE_CODE;
  constructor(handle: string) {
    super(`Agent name @${handle} is reserved: names ending in "-assistant" belong to personal assistants. Choose another name.`);
    this.name = "AssistantReservedHandleError";
  }
}

export function isAssistantReservedAgentHandle(handle: string): boolean {
  const trimmed = handle.trim().replace(/^@/, "");
  if (ASSISTANT_HANDLE_RE.test(trimmed)) return true;
  // Nor one confusable with such a handle (`Ian-Assistant`, `ian-assistant-2` with
  // a Cyrillic а is mixed-script already): refused by its name alone, so the
  // confusable check below never has to answer for an assistant.
  const keys = handleConfusableKeys(trimmed);
  return ASSISTANT_HANDLE_RE.test(keys.a) || ASSISTANT_HANDLE_RE.test(keys.b);
}

/**
 * The handle check for a personal assistant's `<owner>-assistant` handle. The
 * one-script rule (validateHandleReason) applies to the owner's part, which
 * the person chose, not to the Latin suffix Raft adds: otherwise no person
 * with a Cyrillic, Greek or Arabic handle could have an assistant. No other
 * agent may take an `-assistant` handle, so the exception is Raft's own.
 */
export function assistantHandleError(handle: string): string | null {
  const reason = validateAgentNameReason(handle);
  const trimmed = handle.trim().replace(/^@/, "");
  if (
    reason?.code === "mixedScript"
    && isAssistantReservedAgentHandle(trimmed)
    && isSingleScriptHandle(trimmed.replace(ASSISTANT_HANDLE_RE, ""))
  ) {
    return null;
  }
  return validateAgentName(handle, "Agent name");
}

// ── Confusable handles (#wg-rbac:#137 rule 2) ──
//
// A NEW or CHANGED handle is refused when either of its confusable keys
// (shared handleSkeleton.ts) equals the same key of an existing handle in
// scope: any other person, for a person; a live agent on the same server, for
// an agent; and across the two, a person and an agent on a server they share.
// Existing rows are never rechecked or renamed. Rows that collided before the
// rule are `handle_keys_exempt`: their keys are stored and compared here, but
// not held in the unique indexes (idx_users_handle_key_*,
// idx_agents_server_handle_key_*), which settle races between two new handles.
// The refusal names no handle: the one it resembles may be an account the
// chooser cannot see.

export const HANDLE_CONFUSABLE_CODE = "handle_confusable";

export class HandleConfusableError extends Error {
  readonly code = HANDLE_CONFUSABLE_CODE;
  constructor(label: string) {
    super(nameValidationSentence({ code: "confusable" }, label));
    this.name = "HandleConfusableError";
  }
}

const CONFUSABLE_KEY_INDEXES = new Set([
  "idx_users_handle_key_a",
  "idx_users_handle_key_b",
  "idx_agents_server_handle_key_a",
  "idx_agents_server_handle_key_b",
]);

/** A unique violation on a confusable-key index: a concurrent write took a confusable handle first. */
export function isConfusableHandleKeyViolation(err: unknown): boolean {
  let current = err;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (candidate.code === "23505" && typeof candidate.constraint === "string") {
      return CONFUSABLE_KEY_INDEXES.has(candidate.constraint);
    }
    current = candidate.cause;
  }
  return false;
}

/** The columns to write with a handle. `exempt`: a handle Raft derives, not held in the unique indexes. */
export function handleKeyColumns(handle: string, opts: { exempt?: boolean } = {}) {
  const keys = handleConfusableKeys(handle);
  return { handleKeyA: keys.a, handleKeyB: keys.b, handleKeysExempt: opts.exempt ?? false };
}

function keysMatch(table: typeof users | typeof agents, handle: string): SQL {
  const keys = handleConfusableKeys(handle);
  return or(eq(table.handleKeyA, keys.a), eq(table.handleKeyB, keys.b))!;
}

/**
 * True when a person may not take `handle` because it is confusable with
 * another person's handle (anywhere) or with a live agent's on a server
 * `userId` is a member of. `userId`: the person choosing it (excluded).
 */
export async function isPersonHandleConfusable(
  db: DatabaseExecutor,
  handle: string,
  userId?: string,
): Promise<boolean> {
  const [person] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(keysMatch(users, handle), userId ? ne(users.id, userId) : undefined))
    .limit(1);
  if (person) return true;
  if (!userId) return false;
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(serverMembers, and(eq(serverMembers.serverId, agents.serverId), eq(serverMembers.userId, userId)))
    .where(and(keysMatch(agents, handle), isNull(agents.deletedAt)))
    .limit(1);
  if (agent) return true;
  // A live App bot's earlier handle on a server they share (agentHandleAliases.ts): it
  // still reaches the bot there, so a person taking it would make `dm:@` and @mentions ambiguous.
  const [aliased] = await db
    .select({ agentId: agentHandleAliases.agentId })
    .from(agentHandleAliases)
    .innerJoin(agents, and(eq(agents.id, agentHandleAliases.agentId), isNull(agents.deletedAt)))
    .innerJoin(serverMembers, and(eq(serverMembers.serverId, agentHandleAliases.serverId), eq(serverMembers.userId, userId)))
    .where(eq(agentHandleAliases.handle, handle))
    .limit(1);
  return !!aliased;
}

/**
 * True when an agent may not take `handle` on `serverId`: confusable with a
 * live agent's there (other than `exceptAgentId`) or a member's.
 */
export async function isAgentHandleConfusableInServer(
  db: DatabaseExecutor,
  serverId: string,
  handle: string,
  exceptAgentId?: string,
): Promise<boolean> {
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(
      eq(agents.serverId, serverId),
      isNull(agents.deletedAt),
      keysMatch(agents, handle),
      exceptAgentId ? ne(agents.id, exceptAgentId) : undefined,
    ))
    .limit(1);
  if (agent) return true;
  const [member] = await db
    .select({ id: users.id })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(eq(serverMembers.serverId, serverId), keysMatch(users, handle)))
    .limit(1);
  return !!member;
}

export function isPrincipalHandleConflictError(err: unknown) {
  return err instanceof PrincipalHandleConflictError;
}
