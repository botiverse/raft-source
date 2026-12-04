// What a person's own security action is about to disconnect, read before they
// confirm it (server services/securityRevokePreview.ts; routes GET
// /api/me/sessions/disconnect-preview and POST
// /api/auth/reset-password/disconnect-preview). Only what the person's own
// sign-ins approved or issued: never another person's.

import type { ServerId } from "./brandedIds";

/** The actions previewed: a sign-in (or every other one) signed out as lost, a password change, a password reset by email link. */
export const SECURITY_REVOKE_PREVIEW_ACTIONS = ["lost_device_one", "lost_device_others", "password_change", "password_reset"] as const;
export type SecurityRevokePreviewAction = (typeof SECURITY_REVOKE_PREVIEW_ACTIONS)[number];

/** One Computer (or legacy machine) that would go offline. */
export interface SecurityRevokePreviewComputer {
  /** A Computer (`computers` row) or a legacy `sk_machine_*` machine (`daemons` row, reconnected by rotating its key). */
  kind: "computer" | "legacy_machine";
  /** The Computer's id, or the legacy machine's. */
  id: string;
  name: string;
  serverId: ServerId;
  serverName: string;
  /** Agents on it (not deleted): they stop with it. */
  agentCount: number;
}

export interface SecurityRevokePreview {
  /** By server name, then name. */
  computers: SecurityRevokePreviewComputer[];
  /** Agent keys that would stop working, beyond the Computers' own (a raft CLI login, a key minted in the browser). */
  agentKeys: number;
}

/**
 * The reset link's preview for a person with two-step verification on
 * (POST /api/auth/reset-password/disconnect-preview): totals only, no names,
 * ids or server names. A mailbox alone can't sign in to such an account, so
 * it reads nothing named from it (Tenny, #triage:#605 msg d6301b76).
 */
export interface SecurityRevokePreviewTotals {
  withheld: "second_factor";
  computers: number;
  /** Agents on those Computers. */
  agents: number;
  agentKeys: number;
}

/** The totals of a named preview. */
export function securityRevokePreviewTotals(preview: SecurityRevokePreview): SecurityRevokePreviewTotals {
  return {
    withheld: "second_factor",
    computers: preview.computers.length,
    agents: preview.computers.reduce((sum, computer) => sum + computer.agentCount, 0),
    agentKeys: preview.agentKeys,
  };
}

/** True when the action would disconnect nothing: the confirm says nothing extra. */
export function isEmptySecurityRevokePreview(preview: SecurityRevokePreview): boolean {
  return preview.computers.length === 0 && preview.agentKeys === 0;
}
