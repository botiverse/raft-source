import type { ManagedMcpAgentConnectionView, ManagedMcpAuthMode, McpAppStatusReason } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages/en";

/**
 * Why an MCP App can't be used now (the server's `McpAppStatusReason`: the list item's `status.reason`, the App
 * view's `server.health.reason`), as every screen says it: the Apps list's card, the App's details and an Agent's
 * Apps tab (#wg-apps-ux:#51). The one table of what each reason says and what a person can do about it; nothing
 * else maps a reason to words or a button.
 */

/**
 * A step the list's card offers for a reason: an App manager's only. A member acts from the App's details (their own
 * account under Accounts, McpAppMemberAccounts), where the App says whether members may connect their own.
 */
export type McpAppReasonStep = "signInAgain" | "signIn" | "addKey";

export interface McpAppReasonCopy {
  /** Its words: the card's status line (in place of the source line), the details' status, an Agent's Apps tab. */
  status: MessageId;
  /** An App manager's step on the card (signs the team account in again, or adds it); null: none on the card. */
  managerStep: McpAppReasonStep | null;
  /** It is about the App's account (sign in, add a key), not its server: the details say so instead of "can't reach". */
  needsAccount: boolean;
  /** The card marks the logo (orange with a step, grey without). Turned off has no mark. */
  mark: boolean;
  /**
   * The list's card shows it at all. Off: the card reads as a usable App (its source line), while the details and an
   * Agent's Apps tab still say it. Whether a never-signed-in App shows "Not signed in" on its card is open with
   * cindyz (#wg-apps-ux:#51): `needs_sign_in`'s switch.
   */
  onCard: boolean;
  /**
   * Who fixes it, after the status on the card of a viewer with no step (a member: "Not signed in · Waiting for an
   * admin to sign in"; #wg-apps-ux:#58 mcp-13); null: the status alone.
   */
  waiting: MessageId | null;
}

export const MCP_APP_REASON_COPY: Readonly<Record<McpAppStatusReason, McpAppReasonCopy>> = {
  sign_in_expired: { status: "apps.status.signInExpired", managerStep: "signInAgain", needsAccount: true, mark: true, onCard: true, waiting: "apps.status.waitingSignInAgain" },
  needs_sign_in: { status: "apps.status.needsSignIn", managerStep: "signIn", needsAccount: true, mark: true, onCard: true, waiting: "apps.status.waitingSignIn" },
  needs_api_key: { status: "apps.status.needsApiKey", managerStep: "addKey", needsAccount: true, mark: true, onCard: true, waiting: "apps.status.waitingKey" },
  // The details have Check again; the card has no step.
  unreachable: { status: "apps.status.unreachable", managerStep: null, needsAccount: false, mark: true, onCard: true, waiting: null },
  disabled: { status: "apps.status.disabled", managerStep: null, needsAccount: false, mark: false, onCard: true, waiting: null },
};

export const MCP_APP_REASON_STEP_LABEL: Readonly<Record<McpAppReasonStep, MessageId>> = {
  signInAgain: "apps.status.stepSignInAgain",
  signIn: "apps.status.stepSignIn",
  addKey: "apps.status.stepAddKey",
};

/** Strongest first: the order a card's tie-break and a test walk them in. */
export const MCP_APP_STATUS_REASONS: readonly McpAppStatusReason[] = ["unreachable", "sign_in_expired", "needs_sign_in", "needs_api_key", "disabled"];

/**
 * The reason as sent, if this web knows it: null (usable, or not checked yet), absent (an older server) and a reason
 * a newer server adds all read as null, so nothing breaks on a word it has no copy for.
 */
export function mcpAppStatusReason(value: unknown): McpAppStatusReason | null {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(MCP_APP_REASON_COPY, value) ? value as McpAppStatusReason : null;
}

/** The reason's row, or null for none. Parse what the server sent with mcpAppStatusReason first. */
export function mcpAppReasonCopy(reason: McpAppStatusReason | null): McpAppReasonCopy | null {
  return reason === null ? null : MCP_APP_REASON_COPY[reason];
}

/**
 * The step this viewer can take for the reason from the list's card, or null (text only): an App manager signs the team
 * account in again or adds it; anyone else acts from the App's details.
 */
export function mcpAppReasonStep(reason: McpAppStatusReason | null, viewer: { canManage: boolean }): McpAppReasonStep | null {
  const copy = mcpAppReasonCopy(reason);
  return copy && viewer.canManage ? copy.managerStep : null;
}

/**
 * An Agent's MCP App state (its catalogue's `agentConnection.status`) as the same reason, for its Apps tab's badge:
 * a refused sign-in is `sign_in_expired`, a missing one `needs_sign_in`, or `needs_api_key` for an API-key App.
 * Ready, and a row state that isn't about the account (the Agent's own choice, a missing pin), is null.
 */
export function mcpAgentConnectionReason(status: ManagedMcpAgentConnectionView["status"] | (string & {}), authMode: ManagedMcpAuthMode): McpAppStatusReason | null {
  switch (status) {
    case "authorization_expired": return "sign_in_expired";
    case "login_required": return authMode === "headers" ? "needs_api_key" : "needs_sign_in";
    case "disabled": return "disabled";
    default: return null;
  }
}
