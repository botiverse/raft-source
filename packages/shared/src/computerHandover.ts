/**
 * Hand over a Computer (#599 PR B; 更换授权人): the Computer's Attached by
 * (授权人), or someone who may revoke its key, designates another person of
 * the server, who takes it over by signing in on that machine. The server
 * rules are packages/server/src/services/computerHandoverService.ts; this is
 * the Computer page's read of them
 * (GET /api/servers/:id/machines/:machineId/handover).
 */

/**
 * The lowest Computer version a handover is offered to and accepted for:
 * 1.25.16. `raft-computer handover accept` first shipped in 1.25.15, but that
 * build never printed the approval code (#16619), so a handover to a 1.25.15
 * machine could not be completed. Its prereleases (1.25.16-staging.N,
 * 1.25.16-rc.N) count too: see COMPUTER_HANDOVER_MIN_COMPUTER_VERSION_COMPARED. 1.25.16 also has
 * `runner-credential-renew:v1` (since 1.25.5), so its runner credentials
 * outlive the 5-minute grace by renewing with the new key. Below it (or
 * unknown) the Computer page says to upgrade first, and designate and accept
 * refuse.
 */
export const COMPUTER_HANDOVER_MIN_COMPUTER_VERSION = "1.25.16";

/**
 * The floor as compared: the lowest prerelease of the minimum, so staging
 * and rc builds of that version pass (semver puts 1.25.16-x below 1.25.16).
 */
export const COMPUTER_HANDOVER_MIN_COMPUTER_VERSION_COMPARED = `${COMPUTER_HANDOVER_MIN_COMPUTER_VERSION}-0`;

/** A person in a handover, as the Computer page names them. */
export interface ComputerHandoverPerson {
  id: string;
  name: string;
  displayName: string | null;
}

/** The pending (live: open and unexpired) handover of a Computer. */
export interface ComputerHandoverView {
  id: string;
  /** The designee: who takes the Computer over by signing in on it. */
  to: ComputerHandoverPerson;
  /** The Attached by when it was designated. */
  fromUserId: string;
  /** Who designated it. */
  createdBy: string;
  createdAt: string;
  expiresAt: string;
}

/** What the Computer page shows and offers about handing the Computer over. */
export interface ComputerHandoverState {
  handover: ComputerHandoverView | null;
  /** The viewer may designate (the Attached by, or a role that may revoke its key). */
  canDesignate: boolean;
  /** The viewer may cancel the pending one (also its designator, and the designee to decline). */
  canCancel: boolean;
  /** The Computer reports a version below COMPUTER_HANDOVER_MIN_COMPUTER_VERSION, or none. */
  upgradeRequired: boolean;
  minimumComputerVersion: string;
}
