import type { ComputerRevocation } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";

// What the Computer page and the agent page say about a revoked Computer
// (#603): when, and why, with the names the server sent this viewer
// (`machine.revocation`; it leaves out the ones the viewer may not see).

/** "Removed from server on Nov 20, 2026". */
export function computerRevokedTitle(intl: Pick<IntlShape, "formatMessage" | "formatDate">, revocation: ComputerRevocation): string {
  const date = intl.formatDate(revocation.at, { year: "numeric", month: "short", day: "numeric" });
  return intl.formatMessage({ id: "machine.revoked.title" }, { date });
}

/** Why its key was revoked, one sentence. An unknown or unrecorded cause says only that it was. */
export function computerRevokedCause(formatMessage: IntlShape["formatMessage"], revocation: ComputerRevocation): string {
  const name = revocation.subjectUserName;
  const by = revocation.byUserName;
  switch (revocation.via) {
    case "member_left":
      return name
        ? formatMessage({ id: "machine.revoked.cause.memberLeft" }, { name })
        : formatMessage({ id: "machine.revoked.cause.memberLeftUnnamed" });
    case "member_removed":
      if (name && by) return formatMessage({ id: "machine.revoked.cause.memberRemovedBy" }, { name, by });
      return name
        ? formatMessage({ id: "machine.revoked.cause.memberRemoved" }, { name })
        : formatMessage({ id: "machine.revoked.cause.memberRemovedUnnamed" });
    case "account_deleted":
      return name
        ? formatMessage({ id: "machine.revoked.cause.accountDeleted" }, { name })
        : formatMessage({ id: "machine.revoked.cause.accountDeletedUnnamed" });
    case "key_revoked_manually":
      return by
        ? formatMessage({ id: "machine.revoked.cause.revokedBy" }, { by })
        : formatMessage({ id: "machine.revoked.cause.revokedManually" });
    case "revoke_link":
      return formatMessage({ id: "machine.revoked.cause.revokeLink" });
    case "computer_detached":
      return formatMessage({ id: "machine.revoked.cause.detached" });
    case "session_revoked":
      return formatMessage({ id: "machine.revoked.cause.sessionRevoked" });
    case "approver_session_revoked":
      return formatMessage({ id: "machine.revoked.cause.approverSessionRevoked" });
    case "setup_reset":
      return formatMessage({ id: "machine.revoked.cause.setupReset" });
    default:
      return formatMessage({ id: "machine.revoked.cause.unknown" });
  }
}
