/**
 * #raft-architecture:#82 (Tenny 5b99c150, the App's rule): a row check on an
 * answer older than the row shown is judged only up to the answer
 * (`_up_to_answer`, `answer_behind=1`; checkRowAnswerDrift), always sent and
 * never a conflict. The rows (inbox keys) such a check left pending are kept
 * here; the next full judgment of the row (a list or row check, match or
 * drift) closes it and is always sent with `;after_up_to_answer=1`. An expiry,
 * `served_ahead`, `not_judged`, `absent`, `appeared` or another partial check
 * does not.
 */
import { registerServerReset } from "./serverResetRegistry";

const UP_TO_ANSWER_CAP = 200;
const pendingRows = new Set<string>();
registerServerReset(() => { pendingRows.clear(); });

/** A check verified only up to an older answer: the row waits for its full judgment. */
export function notePartialCheck(entityId: string): void {
  pendingRows.delete(entityId);
  pendingRows.add(entityId);
  while (pendingRows.size > UP_TO_ANSWER_CAP) pendingRows.delete(pendingRows.keys().next().value!);
}

/** A full judgment of the row: true (and closed) when a partial check was pending. */
export function closesPartialCheck(entityId: string): boolean {
  return pendingRows.delete(entityId);
}

export function resetUpToAnswerForTests(): void {
  pendingRows.clear();
}
