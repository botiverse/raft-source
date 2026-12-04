/**
 * When the socket bridge sends `sync:resume`, and its `cause`.
 *
 * `rooms:joined` sends it. If the page has nothing to resume from yet
 * (lastSeq 0: the socket joined before the first history read landed), the
 * resume is owed to this connection: the page's first latest page, once it
 * starts the store's sync position (pageSyncStart.ts), sends it then, so a
 * message that committed between that read and the join is not left to the
 * next reconnect (#triage:#553). A new connection forgets what the old one
 * was owed: its own `rooms:joined` resumes.
 *
 * `cause` (telemetry, server trace `server.socket.sync_resume`): "load" for
 * the first resume since the sync start was reset (page load, server switch,
 * re-sign-in: every server reset clears lastSeq and the horizon, and the next
 * first page adopts a fresh start), "reconnect" for every later one.
 */
import { registerServerReset } from "./serverResetRegistry";
import { syncResumePayload } from "./syncResumeHeldIds";

type SyncPosition = Parameters<typeof syncResumePayload>[0];
type SyncResume = NonNullable<ReturnType<typeof syncResumePayload>>;
/** Emits the resume on the live connection; false when it is not connected (nothing sent). */
type SendResume = (resume: SyncResume) => boolean;

let resumedSinceStart = false;
let owed: SendResume | null = null;

registerServerReset(() => {
  resumedSinceStart = false;
  owed = null;
});

function send(position: SyncPosition, emit: SendResume): boolean {
  const resume = syncResumePayload(position, resumedSinceStart ? "reconnect" : "load");
  if (!resume || !emit(resume)) return false;
  resumedSinceStart = true;
  return true;
}

/** `rooms:joined`: resume now, or owe it to the page's start position. */
export function resumeOnRoomsJoined(position: SyncPosition, emit: SendResume): void {
  owed = send(position, emit) ? null : emit;
}

/** A (re)connect: until its `rooms:joined`, nothing is owed. */
export function forgetOwedSyncResume(): void {
  owed = null;
}

/** The first page started the sync position: the resume a join owed is sent now, once. */
export function sendOwedSyncResume(position: SyncPosition): void {
  if (owed && send(position, owed)) owed = null;
}
