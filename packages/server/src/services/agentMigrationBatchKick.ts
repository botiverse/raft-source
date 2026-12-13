// The batch executor's wake-up on this replica (#wg-agent-migration:#31
// contract §5: event-driven, a 5 s poll behind it). A batch migration that
// ends (its terminal receipt is written) or a confirmation kicks it; other
// replicas' executors see the same change on their next poll. Standalone so
// the migration services can kick without importing the executor.
let listener: (() => void) | null = null;
const KICK_DELAY_MS = 250;

/** The executor registers its run; returns the unregister. */
export function onAgentMigrationBatchKick(run: () => void): () => void {
  listener = run;
  return () => {
    if (listener === run) listener = null;
  };
}

/** Run this replica's executor soon (after the caller's transaction commits); nothing when none runs here. */
export function kickAgentMigrationBatches(): void {
  const run = listener;
  // A short delay: a kick from inside a transaction (a receipt) lands after its commit.
  if (run) setTimeout(run, KICK_DELAY_MS).unref?.();
}
