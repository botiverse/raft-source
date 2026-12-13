// Why a Computer's key was revoked (#603): the one mapping from how a revoke
// happened to what the Computer row records (`revoked_via`,
// `revoked_by_user_id`, `revoked_subject_user_id`). The revoke paths
// (computerKeyRevocation.ts, deviceSessionKeys.ts, serverSetupStateService.ts)
// and the backfill of rows revoked before #603
// (scripts/backfill-computer-revocation-cause.ts, from their
// `computer.key_revoked` audit rows) both describe the revoke as a
// ComputerRevocationFact and call computerRevocationCauseOf.

import type { ComputerRevokedVia } from "@botiverse/raft-shared";
import { sql, type SQL } from "drizzle-orm";
import { computers } from "../db/schema";

/** The trigger of a session revoke that the account's deletion asked for (ApproverSessionRevokeTrigger). */
const ACCOUNT_DELETION_TRIGGER = "account_deletion_requested";

/**
 * How a revoke happened, as its path (or its audit row) knows it. Strings are
 * the audit row's values (`via`, `departureReason`, `trigger`), so an older
 * row describes itself the same way.
 */
export type ComputerRevocationFact =
  /** Revoke Computer key on the web, by `userId`. */
  | { via: "web"; userId: string }
  | { via: "revoke_link" }
  | { via: "detach" }
  /** The attacher's membership ended (`departureReason` left / removed / account_deleted), removed by `actorUserId` (themselves when leaving; none: the system). */
  | { via: "member_removed"; actorUserId: string | null; departureReason: string | null }
  /** An owner or admin removed the attacher and confirmed their Computers go too. */
  | { via: "member_removed_by_admin"; actorUserId: string | null }
  /**
   * A security revoke of `sessionUserId`'s web session that holds the key
   * (attached or adopted it). With the account-deletion trigger, also a
   * Computer on that person's own machine revoked with their account's
   * deletion (accountDeletion/requests.ts).
   */
  | { via: "web_session_revoked"; trigger: string | null; sessionUserId: string | null }
  /** A security revoke of `sessionUserId`'s web session that approved the grant the key came from. */
  | { via: "approver_session_revoked"; trigger: string | null; sessionUserId: string | null }
  /** The device-login session (`sessionUserId`'s) that holds the key was revoked (deviceSessionKeys.ts). */
  | { via: "device_login_revoked"; sessionUserId: string | null }
  /** The owner (`actorUserId`) reset the server's setup (serverSetupStateService.ts). */
  | { via: "setup_reset"; actorUserId: string | null }
  /** The closed-server purge revoked a purged server's Computer key that has no machine (closedServerPurgeComputers.ts); the system, no person. */
  | { via: "server_purged" };

/** What the row records. `subject: "attacher"`: the Computer's attached_by_user_id (whose departure it was). */
export interface ComputerRevocationCause {
  via: ComputerRevokedVia;
  byUserId: string | null;
  subject: "attacher" | { userId: string | null };
}

function departureVia(departureReason: string | null): ComputerRevokedVia {
  return departureReason === "left" ? "member_left" : departureReason === "account_deleted" ? "account_deleted" : "member_removed";
}

export function computerRevocationCauseOf(fact: ComputerRevocationFact): ComputerRevocationCause {
  switch (fact.via) {
    case "web":
      return { via: "key_revoked_manually", byUserId: fact.userId, subject: { userId: null } };
    case "revoke_link":
      return { via: "revoke_link", byUserId: null, subject: { userId: null } };
    case "detach":
      return { via: "computer_detached", byUserId: null, subject: { userId: null } };
    case "member_removed":
      return { via: departureVia(fact.departureReason), byUserId: fact.actorUserId, subject: "attacher" };
    case "member_removed_by_admin":
      return { via: "member_removed", byUserId: fact.actorUserId, subject: "attacher" };
    case "web_session_revoked":
    case "device_login_revoked": {
      const deleted = fact.via === "web_session_revoked" && fact.trigger === ACCOUNT_DELETION_TRIGGER;
      return { via: deleted ? "account_deleted" : "session_revoked", byUserId: null, subject: { userId: fact.sessionUserId } };
    }
    case "approver_session_revoked":
      return {
        via: fact.trigger === ACCOUNT_DELETION_TRIGGER ? "account_deleted" : "approver_session_revoked",
        byUserId: null,
        subject: { userId: fact.sessionUserId },
      };
    case "setup_reset":
      return { via: "setup_reset", byUserId: fact.actorUserId, subject: { userId: null } };
    case "server_purged":
      return { via: "server_purged", byUserId: null, subject: { userId: null } };
  }
}

/**
 * The cause as `computers` columns, for the UPDATE that sets revoked_at
 * (`attacher` reads the row's own attached_by_user_id in that same write).
 */
export function computerRevocationColumns(cause: ComputerRevocationCause, operationId: string | null): {
  revokedVia: ComputerRevokedVia;
  revokedByUserId: string | null;
  revokedSubjectUserId: string | null | SQL;
  revokedOperationId: string | null;
} {
  return {
    revokedVia: cause.via,
    revokedByUserId: cause.byUserId,
    revokedSubjectUserId: cause.subject === "attacher" ? sql`${computers.attachedByUserId}` : cause.subject.userId,
    revokedOperationId: operationId,
  };
}
