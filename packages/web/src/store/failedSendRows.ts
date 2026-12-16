import type { Message } from "./messageStore";

/**
 * On an optimistic row whose send failed (#customer-support:#276): the row
 * stays in the list marked "Not sent" with Retry / Delete
 * (features/composer/failedSendRetry.ts). `reason` is the server's own
 * sentence when it refused the send, else null; `unconfirmed`: a 503
 * primary_unavailable, the send may have landed.
 */
export interface FailedSendState {
  reason: string | null;
  unconfirmed?: boolean;
}

/** A row this page added itself (being sent, or "Not sent"): the server has no copy of it yet. */
export function isOptimisticRow(message: Message): boolean {
  return message.id.startsWith("optimistic-");
}

/** Optimistic rows of `rows` that one of `serverRows` stands for (same id or same randomId): it landed. */
function landedIn(serverRows: readonly Message[]): (message: Message) => boolean {
  const ids = new Set(serverRows.map((message) => message.id));
  const randomIds = new Set(serverRows.map((message) => message.randomId).filter(Boolean));
  return (message) => ids.has(message.id) || (!!message.randomId && randomIds.has(message.randomId));
}

/**
 * The store's rule for every path that replaces a channel's bucket with a page
 * from the server (the latest window, a jump's context window, a remembered
 * window, the window after a hidden target): the bucket's optimistic rows
 * outlive it, whether still being sent or "Not sent", as the server has none
 * of them. Dropping a row being sent would leave its failure nothing to mark,
 * and the message would vanish. One whose randomId is on the page did land
 * after all; it goes.
 */
export function keepOptimisticRows(page: Message[], previous: readonly Message[] | undefined, sort: (rows: Message[]) => Message[]): Message[] {
  const optimistic = (previous ?? []).filter(isOptimisticRow);
  if (optimistic.length === 0) return page;
  const landed = landedIn(page);
  const kept = optimistic.filter((message) => !landed(message));
  return kept.length === 0 ? page : sort([...page, ...kept]);
}

/**
 * Server rows read in bulk (sync:resume, a gap read) merged into a bucket:
 * new by id, once each, and they take the place of the optimistic row with
 * the same randomId (a send that timed out but landed; a late echo of a
 * deleted row only adds the message). `added`: the rows that were new.
 */
export function mergeServerRows(existing: Message[], incoming: Message[], sort: (rows: Message[]) => Message[]): { rows: Message[]; added: Message[] } {
  // Known ids include the ones earlier in this batch: a catch-up page can
  // carry the same message twice, and each copy must count once.
  const knownIds = new Set(existing.map((message) => message.id));
  const added = incoming.filter((message) => {
    if (knownIds.has(message.id)) return false;
    knownIds.add(message.id);
    return true;
  });
  if (added.length === 0) return { rows: existing, added };
  const landed = landedIn(added);
  const kept = existing.filter((message) => !isOptimisticRow(message) || !landed(message));
  return { rows: sort([...kept, ...added]), added };
}
