/**
 * #22 (docs/contracts/worker-holdings.md): a Worker's holdings as a viewer of
 * the Workers panel reads them. A Worker may hold several conversations, or
 * none; a viewer sees only the ones they read, and never another one's name.
 *
 * - A live row with a full holding is shown, as before, to whoever reads its
 *   first one (`object`): its task title is that one's. Its progress line is
 *   the Worker's own words, which may be about anything it has held (below).
 * - A row with no full holding (no `object`: a Worker that holds nothing, or
 *   only post-only conversations, which stay the parent's) has no
 *   conversation whose access could cover it. It is the parent's: shown to
 *   whoever passes the panel's gate (the agent's private-surface readers:
 *   `editAgents` (server owners and admins), its human creator, or only the
 *   owner of a personal assistant), and to no one else.
 * - Its `conversations` keep only the ones the viewer reads.
 * - Its waiting messages (`waitingFrom`) only of conversations the viewer reads.
 * - Free text the Worker wrote (its `progress` line) only for a viewer who
 *   reads every full conversation its launch has held, at any time (Tenny,
 *   d8a7b2b0): its row's holdings and its events' (`readsEveryHeld`). A
 *   launch with one conversation shows it to its row's viewers, as before; one
 *   that has held none to the panel's gate, as its row.
 */
import type { WorkerHolding, WorkersSnapshotWire, WorkersSnapshotWireRow } from "@botiverse/raft-shared";
import { heldUnion, readsEveryHeld, type LaunchHeldConversation } from "./workerEventsService";

export { readsEveryHeld };

/** A row's holdings: its list when its daemon sends one, else its one conversation. */
export function workerRowHoldings(row: WorkersSnapshotWireRow): WorkerHolding[] {
  if (row.conversations) return [...row.conversations];
  return row.object !== undefined && row.objectKind !== undefined ? [{ mode: "full", object: row.object, objectKind: row.objectKind }] : [];
}

/** How a holding resolves to a channel: a post-only one is any conversation, resolved by name as a channel or thread. */
export function holdingObjectKind(holding: WorkerHolding): "task" | "thread" {
  return holding.mode === "full" ? holding.objectKind : "thread";
}

/** Every object the rows name (their first conversation, then their holdings), once each, in order. */
export function workerRowsObjects(rows: readonly WorkersSnapshotWireRow[]): Array<{ object: string; objectKind: "task" | "thread" }> {
  const out = new Map<string, { object: string; objectKind: "task" | "thread" }>();
  for (const row of rows) {
    if (row.object !== undefined && row.objectKind !== undefined && !out.has(row.object)) out.set(row.object, { object: row.object, objectKind: row.objectKind });
    for (const holding of row.conversations ?? []) if (!out.has(holding.object)) out.set(holding.object, { object: holding.object, objectKind: holdingObjectKind(holding) });
  }
  return [...out.values()];
}

/**
 * The row as this viewer reads it, or null when they don't read its first
 * conversation. The caller has passed the panel's gate, which is the whole
 * check for a row with no full holding (no `object`).
 */
export function workerRowForViewer<Row extends WorkersSnapshotWireRow>(row: Row, reads: (object: string) => boolean): Row | null {
  if (row.object !== undefined && !reads(row.object)) return null;
  if (!row.conversations) return row;
  return { ...row, conversations: row.conversations.filter((holding) => reads(holding.object)) };
}

/** The waiting messages of conversations this viewer reads. */
export function workerWaitingForViewer(waiting: WorkersSnapshotWire["waiting"], reads: (object: string) => boolean): WorkersSnapshotWire["waiting"] {
  return waiting?.filter((entry) => reads(entry.object));
}

/** The row without the Worker's own words (its `progress` line): for a viewer who doesn't read all it has held. */
export function workerRowWithoutWorkerText<Row extends WorkersSnapshotWireRow>(row: Row): Row {
  if (row.progress === undefined) return row;
  const { progress: _progress, ...rest } = row;
  return rest as Row;
}

/** A launch's union for its row: the row's holdings (its record) and what its events say it held, all by object (resolved now, as the row's own). */
function rowHeld(row: WorkersSnapshotWireRow, held: ReadonlyMap<string, readonly LaunchHeldConversation[]>): LaunchHeldConversation[] {
  const fromEvents = (row.launchId ? held.get(row.launchId) ?? [] : []).map(({ object, objectKind }) => ({ object, objectKind }));
  return heldUnion(workerRowHoldings(row), fromEvents);
}

/** Every object the rows' launches have held by their events, beyond what `workerRowsObjects` names: to resolve for the viewer too. */
export function workerRowsHeldObjects(rows: readonly WorkersSnapshotWireRow[], held: ReadonlyMap<string, readonly LaunchHeldConversation[]>): Array<{ object: string; objectKind: "task" | "thread" }> {
  const named = new Set(workerRowsObjects(rows).map(({ object }) => object));
  const out = new Map<string, { object: string; objectKind: "task" | "thread" }>();
  for (const row of rows) for (const each of rowHeld(row, held)) if (!named.has(each.object) && !out.has(each.object)) out.set(each.object, { object: each.object, objectKind: each.objectKind });
  return [...out.values()];
}

/**
 * The panel's rows as this viewer reads them (`reads`: the objects they
 * read, every object of `workerRowsObjects` and `workerRowsHeldObjects`
 * checked): `workerRowForViewer`, then without the Worker's own words unless
 * they read every full conversation its launch has held (`held`: per launch,
 * from its events).
 */
export function workerRowsForViewer<Row extends WorkersSnapshotWireRow>(rows: readonly Row[], held: ReadonlyMap<string, readonly LaunchHeldConversation[]>, reads: (object: string) => boolean): Row[] {
  return rows.flatMap((each) => {
    const row = workerRowForViewer(each, reads);
    if (!row) return [];
    return [readsEveryHeld(rowHeld(each, held), () => false, reads) ? row : workerRowWithoutWorkerText(row)];
  });
}
