/**
 * Why a Computer's key was revoked (#603), as the Computer page and the agent
 * page say it. The server records it on the `computers` row in the same write
 * that sets `revoked_at` (services/computerRevocationCause.ts maps every
 * revoke path to it) and sends it on GET /api/servers/:id/machines
 * (`revocation`) for a machine whose Computers are all revoked.
 *
 * - `member_left`: the person who attached it left the server.
 * - `member_removed`: an owner or admin (or the system) removed the person who
 *   attached it from the server.
 * - `account_deleted`: the person who attached it, or whose machine it runs
 *   on, asked to delete their account.
 * - `key_revoked_manually`: someone revoked its key on the web ("Revoke
 *   Computer key").
 * - `revoke_link`: the one-time link mailed when it was attached was used.
 * - `computer_detached`: the Computer revoked its own key
 *   (`raft-computer detach`, or Disconnect in Raft Desktop).
 * - `session_revoked`: the sign-in that attached (or adopted) it was signed
 *   out: its revoke link, a password change or reset, a lost-device sign-out.
 * - `approver_session_revoked`: the sign-in that approved its attach was
 *   revoked for security.
 * - `setup_reset`: the server's owner reset its setup.
 * - `server_purged`: its server was closed and purged (the closed-server
 *   purge revokes a purged server's Computer keys that have no machine; one
 *   with a machine goes with it). Nobody can open a purged server, so no page
 *   shows it; a client that does not know it says the key was revoked.
 *
 * Additive: a client that does not know a value says the key was revoked,
 * without a reason.
 */
export const COMPUTER_REVOKED_VIAS = [
  "member_left",
  "member_removed",
  "account_deleted",
  "key_revoked_manually",
  "revoke_link",
  "computer_detached",
  "session_revoked",
  "approver_session_revoked",
  "setup_reset",
  "server_purged",
] as const;

export type ComputerRevokedVia = (typeof COMPUTER_REVOKED_VIAS)[number];

export function isComputerRevokedVia(value: unknown): value is ComputerRevokedVia {
  return typeof value === "string" && (COMPUTER_REVOKED_VIAS as readonly string[]).includes(value);
}

/** Why the membership a revoke went with ended (`member_left`, `member_removed`, `account_deleted`). */
export type ComputerRevocationDepartureReason = "left" | "removed" | "account_deleted";

/** The departure a membership via stands for; null for every other via. */
export function computerRevocationDepartureReason(via: ComputerRevokedVia | null): ComputerRevocationDepartureReason | null {
  switch (via) {
    case "member_left": return "left";
    case "member_removed": return "removed";
    case "account_deleted": return "account_deleted";
    default: return null;
  }
}

/**
 * The latest revoke of a machine whose Computers are all revoked.
 *
 * Names are display names, sent only where the copy for `via` uses them
 * (`subjectUserName` for member_left, member_removed and account_deleted;
 * `byUserName` for key_revoked_manually, and for member_removed only beside
 * the subject's), and only those this viewer may see: an owner or admin sees a
 * person who is or was a member of this server, anyone else only a person who
 * still is (as the page's Attached by). Null otherwise.
 */
export interface ComputerRevocation {
  /** When the key was revoked (ISO). */
  at: string;
  /** Why; null for a revoke from before #603 that the backfill could not map. */
  via: ComputerRevokedVia | null;
  /** Who did it (removed the attacher, or revoked the key). */
  byUserName: string | null;
  /** Whose departure caused it. */
  subjectUserName: string | null;
  departureReason: ComputerRevocationDepartureReason | null;
}
