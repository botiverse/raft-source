/**
 * What ending one person's membership of a server involves, as
 * GET /api/servers/:id/members/:memberId/removal-impact answers it for the
 * remove-member and leave dialogs. While the person is the Attached by
 * (授权人) of a live Computer on that server, leaving and being removed are
 * refused (409 `member_has_computer`, the same `attachedComputers` list) until
 * each one is handed over or deleted; an owner or admin may delete them with
 * the removal in one request. Legacy machines the person registered are not
 * blocking: the removal revokes their keys, and the agents on them stay bound
 * but go offline.
 */
export interface MemberRemovalImpact {
  /** Live Computers the person attached to this server, and legacy machines they registered here. */
  computers: number;
  /** Live agents bound to those Computers' machines. */
  agents: number;
  /**
   * Of those, the ones that are not the person's own: neither created by
   * them nor their personal assistant. An agent another agent created counts
   * here too.
   */
  othersAgents: number;
  /** Up to MEMBER_REMOVAL_IMPACT_MAX_COMPUTER_NAMES of those Computers' names, by name. */
  computerNames: string[];
  /** Leaving or removing is refused now: `attachedComputers` is not empty. */
  blocking: boolean;
  /** Every live Computer the person is the Attached by of here, by name (not the legacy machines). */
  attachedComputers: MemberAttachedComputer[];
  /**
   * Live Computers here the person handed over to someone else (a consumed
   * handover from them; they are no longer its Attached by). Their Claude /
   * Codex sign-ins on those machines stay in use until they sign out there:
   * the leave dialog says so. Not blocking. Absent from older servers.
   */
  handedOverComputers?: MemberHandedOverComputer[];
}

/** A live Computer the person handed over (MemberRemovalImpact.handedOverComputers). */
export interface MemberHandedOverComputer {
  id: string;
  machineId: string | null;
  name: string;
}

/**
 * A live Computer the departing person is the Attached by of, as the 409
 * `member_has_computer` refusal and the removal impact list it.
 */
export interface MemberAttachedComputer {
  /** The `computers` row: what an owner or admin names in `computerIds` to delete it with the removal. */
  id: string;
  /** Its machine, for the Computer page link; null when it has none. */
  machineId: string | null;
  name: string;
  /** Live agents bound to its machine. */
  agentCount: number;
  /** Of those, the ones that are not the person's own (as `othersAgents`). */
  othersAgentCount: number;
}

export const MEMBER_REMOVAL_IMPACT_MAX_COMPUTER_NAMES = 3;
