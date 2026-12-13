import { and, asc, eq, inArray, ne } from "drizzle-orm";

import type { DatabaseExecutor, DatabaseTransaction } from "../db/index";
import { channels, externalChannelBindings } from "../db/schema";

// One Raft channel, one IM (Feishu bridge design v5, 1.1 step 4): a channel
// bound to one provider's registration (active, paused or quarantined; only
// revoked frees it) cannot be paired by another. The bindings' unique index
// covers one registration only, so every writer that creates or revives a
// binding checks here, in its own transaction, after locking the local
// channel rows in ascending id order:
// - a Feishu pair takes FOR NO KEY UPDATE (one pair at a time per channel);
// - a Slack save takes FOR SHARE (Slack saves do not block each other; their
//   own conversation locks order them).
// The two lock modes conflict, so whichever commits second sees the first's
// binding. Neither blocks message inserts (FOR KEY SHARE). The #17722
// outbound selection, which delivers nothing for a channel with two
// providers, stays the last line.

/** Lock these channels of the server (ascending id); the ids found. */
export async function lockBridgeChannels(
  tx: DatabaseExecutor,
  input: { serverId: string; channelIds: readonly string[]; mode: "pair" | "slack_save" },
): Promise<Set<string>> {
  const ids = [...new Set(input.channelIds)].sort();
  if (ids.length === 0) return new Set();
  const query = tx.select({ id: channels.id }).from(channels)
    .where(and(eq(channels.serverId, input.serverId), inArray(channels.id, ids)))
    .orderBy(asc(channels.id));
  const rows = input.mode === "pair" ? await query.for("no key update") : await query.for("share");
  return new Set(rows.map((row) => row.id));
}

/** The channels (of these) that a live binding of another registration holds. */
export async function channelsBridgedElsewhere(
  tx: DatabaseExecutor,
  input: { serverId: string; channelIds: readonly string[]; registrationId: string },
): Promise<Set<string>> {
  const ids = [...new Set(input.channelIds)];
  if (ids.length === 0) return new Set();
  const rows = await tx.select({ channelId: externalChannelBindings.channelId }).from(externalChannelBindings).where(and(
    eq(externalChannelBindings.serverId, input.serverId),
    inArray(externalChannelBindings.channelId, ids),
    ne(externalChannelBindings.registrationId, input.registrationId),
    inArray(externalChannelBindings.state, ["active", "paused", "quarantined"]),
  ));
  return new Set(rows.map((row) => row.channelId));
}

/**
 * One provider's binding write (a pair saved or a pair removed), prepared outside any transaction: its reads, the
 * provider's own remote ones included, are done, and `write` only writes the database. A channel's link is replaced
 * in one transaction this way, within a provider or across two (#botiverse-raft-IM-bridge:#87 option A); a
 * provider's own pair or removal runs the same `write` in a transaction of its own.
 *
 * The transaction that runs it takes, in this order: every write's `advisoryLocks` at once, sorted (Slack's
 * conversation locks, slackBridgeRowLocks.ts rule 0); the requesting manager's membership row; the channel rows
 * (`lockBridgeChannels`); each write's `lock`, its connection's rows before any binding row (Slack: its install
 * FOR UPDATE, rule 1; Feishu: its registration, then its install, FOR SHARE, as its pair and enable take them and
 * before its disconnect's FOR UPDATE on them can wait for a binding); then the writes. `write` may take those locks
 * again (they are the transaction's own by then). Two writes' `lock`s are taken in one fixed order, by provider,
 * whichever is removed and whichever paired.
 */
export interface PreparedBindingWrite<T> {
  readonly advisoryLocks: readonly bigint[];
  lock(tx: DatabaseTransaction): Promise<void>;
  write(tx: DatabaseTransaction): Promise<T>;
}
