// The users-first rule as checked on one recorded transaction (its statements
// and parameter values, in order): used by the real-PG guard
// (services/jointUsersFirstLockOrder.realPg.test.ts) and unit-tested on
// counterexamples (jointUsersFirstGuard.test.ts).

export type Statement = { text: string; values: readonly unknown[] };

/**
 * A write and its table anywhere in a statement: a leading INSERT/UPDATE/
 * DELETE, or one inside it (a data-modifying CTE, `WITH ... INSERT`, a
 * `SELECT ... FROM (... RETURNING)`). Not a row lock (FOR [NO KEY] UPDATE)
 * nor an upsert's DO UPDATE SET. The one parser the guard's write and lock
 * checks share (statementWrites, writtenTables, LOCK).
 */
const WRITE_SOURCE = String.raw`\b(insert\s+into|(?<!\b(?:for|key|do)\s+)update|delete\s+from)\s+(?:only\s+)?(?:"?\w+"?\.)?"?(\w+)"?`;
const WRITE_TABLE = new RegExp(WRITE_SOURCE, "gi");

export type TableWrite = { kind: "insert" | "update" | "delete"; table: string };
/** Every write a statement makes, in order. */
export function statementWrites(text: string): TableWrite[] {
  return [...text.matchAll(WRITE_TABLE)].map((match) => ({
    kind: match[1]!.toLowerCase().startsWith("insert") ? "insert" as const : match[1]!.toLowerCase().startsWith("update") ? "update" as const : "delete" as const,
    table: match[2]!.toLowerCase(),
  }));
}

/** A statement that takes a lock: a row lock, an advisory lock, a write (anywhere in it, a CTE's included). */
export const LOCK = new RegExp(String.raw`\bfor\s+(?:no\s+key\s+update|update|key\s+share|share)\b|pg_advisory_xact_lock|pg_try_advisory_xact_lock|${WRITE_SOURCE}|^\s*lock\s+table`, "i");
/** lockJointUsersFirst's lock statement. */
export const USERS_FIRST = /^\s*select\s+u\.id\s+from\s+users\s+u\s+where\s+u\.id\s+in\s*\([\s\S]*\)\s*order\s+by\s+u\.id\s+for\s+key\s+share\s+of\s+u\s*$/i;
/** Any statement locking users rows: the helper, raw FOR KEY SHARE / FOR UPDATE, lockReferencedRows, a drizzle .for() on users. */
export const USERS_ROW_LOCK = /\bfrom\s+"?users"?(?=[\s,;)]|$)[\s\S]*\bfor\s+(?:key\s+share|share|no\s+key\s+update|update)\b/i;
/** The channel conversion writer fence (withChannelWriterFence): the only lock allowed before the users rows. */
export const FENCE = /^\s*select\s+pg_advisory_xact_lock_shared\(\$1,\s*\$2\)\s*$/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The user ids a users-row lock statement names (its uuid parameters). */
export const lockedIds = (statement: Statement): string[] => statement.values.map(String).filter((value) => UUID.test(value));

const brief = (statement: Statement) => statement.text.replace(/\s+/g, " ").slice(0, 160);

/**
 * What breaks the rule in a recorded transaction that writes joint rows, or
 * null: its first lock (after the conversion fence at most, `fenceKeys`: the
 * fence's resource keys) is lockJointUsersFirst's, naming every one of
 * `users` (the people its writes name, whose FK checks are not statements);
 * and no later statement locks a users row outside that first set
 * (re-locking a held one is fine).
 */
export function usersFirstViolation(tx: readonly Statement[], users: readonly string[], fenceKeys: ReadonlySet<number>): string | null {
  const locks = tx.filter((statement) => LOCK.test(statement.text));
  let index = 0;
  while (locks[index] && FENCE.test(locks[index]!.text) && fenceKeys.has(Number(locks[index]!.values[1]))) index += 1;
  const first = locks[index];
  if (!first || !USERS_FIRST.test(first.text)) return `first lock is not the users rows: ${first ? brief(first) : "(none)"}`;
  const held = new Set(lockedIds(first));
  const missing = users.filter((id) => !held.has(id));
  if (missing.length) return `users lock misses ${missing.join(", ")}`;
  for (const statement of locks.slice(index + 1)) {
    if (!USERS_ROW_LOCK.test(statement.text)) continue;
    const added = lockedIds(statement).filter((id) => !held.has(id));
    // Taken after a server or channel row, it can wait behind a deletion holding it FOR UPDATE that waits on those.
    if (added.length) return `users row ${added.join(", ")} locked after the first lock: ${brief(statement)}`;
  }
  return null;
}

/**
 * The conversion transactions in guarded entry points that write only the
 * job's progress: exempt from the users-first rule by name, entry point,
 * exact write set and exact lock sequence. Any other transaction of those
 * entry points (a verify that moves late rows, the switch itself) differs in
 * one of them and is held to the rule. (The online_prepare_threads batch is
 * no longer one: it takes the creator's users row first,
 * lockConversionCreatorFirst.) The real-PG guard proves each takes
 * no users or servers row lock (jointUsersFirstLockOrder.realPg.test.ts,
 * "the exempted ... take no users or servers row lock").
 */
export const USERS_FIRST_PROGRESS_ONLY_TRANSACTIONS = {
  /** conversionOnlineSwitch: the gated switch's gate (setOnlineDrainGate). */
  onlineDrainGate: {
    entryPoint: "conversionOnlineSwitch",
    reason: "writes only the job's phase/progress (+ledger); takes no users/servers lock, so it cannot close the account-deletion cycle",
    writes: ["channel_conversion_jobs"],
    locks: [
      /^\s*select\s+pg_advisory_xact_lock\(\$1,\s*\$2\)\s*$/i,
      /^\s*select\b[\s\S]*\bfrom\s+"channel_conversion_jobs"\s+where\s+"channel_conversion_jobs"\."id"\s*=\s*\$1\s+limit\s+\$2\s+for\s+update\s*$/i,
      /^\s*update\s+"channel_conversion_jobs"\s+set\s+"progress"\s*=\s*\$1\s+where\s+"channel_conversion_jobs"\."id"\s*=\s*\$2\s*$/i,
    ],
  },
  /** conversionOnlineSwitch: a verify transaction of the gated switch that moved no late row (verifyOnlineDrainChunks). */
  onlineDrainVerify: {
    entryPoint: "conversionOnlineSwitch",
    reason: "writes only the job's phase/progress (+ledger); takes no users/servers lock, so it cannot close the account-deletion cycle",
    writes: ["channel_conversion_jobs"],
    locks: [
      FENCE,
      /^\s*select\b[\s\S]*\bfrom\s+"channel_conversion_jobs"[\s\S]*\bfor\s+update\s+skip\s+locked\s*$/i,
      /^\s*update\s+"channel_conversion_jobs"\s+set\s+"progress"\s*=\s*\$1\s+where\s+"channel_conversion_jobs"\."id"\s*=\s*\$2\s*$/i,
    ],
  },
} as const satisfies Record<string, { entryPoint: string; reason: string; writes: readonly string[]; locks: readonly RegExp[] }>;
export type UsersFirstProgressOnlyTransaction = keyof typeof USERS_FIRST_PROGRESS_ONLY_TRANSACTIONS;

/** The tables a recorded transaction inserts into, updates or deletes from, a CTE's writes (WITH ... INSERT) included. */
export const writtenTables = (tx: readonly Statement[]): string[] =>
  [...new Set(tx.flatMap((statement) => statementWrites(statement.text).map((write) => write.table)))].sort();

/**
 * Whether a statement writes one of `tables` (SQL name -> inserts only?),
 * anywhere in it: the guard's JOINT_WRITE.
 */
export function writesAnyOf(text: string, tables: ReadonlyMap<string, { insertsOnly: boolean }>): boolean {
  return statementWrites(text).some((write) => {
    const table = tables.get(write.table);
    return table !== undefined && (write.kind === "insert" || !table.insertsOnly);
  });
}

/**
 * The USERS_FIRST_PROGRESS_ONLY_TRANSACTIONS entry a recorded transaction of
 * `entryPoint` is, or null: the same entry point, exactly its write set, and
 * exactly its lock statements in order.
 */
export function progressOnlyTransaction(entryPoint: string, tx: readonly Statement[]): UsersFirstProgressOnlyTransaction | null {
  const locks = tx.filter((statement) => LOCK.test(statement.text));
  const written = writtenTables(tx).join(",");
  for (const [name, entry] of Object.entries(USERS_FIRST_PROGRESS_ONLY_TRANSACTIONS) as Array<[UsersFirstProgressOnlyTransaction, (typeof USERS_FIRST_PROGRESS_ONLY_TRANSACTIONS)[UsersFirstProgressOnlyTransaction]]>) {
    if (entry.entryPoint !== entryPoint || written !== [...entry.writes].sort().join(",")) continue;
    if (locks.length === entry.locks.length && entry.locks.every((pattern, index) => pattern.test(locks[index]!.text))) return name;
  }
  return null;
}
