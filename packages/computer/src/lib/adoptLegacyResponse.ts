import { isRouteMissing } from "@botiverse/raft-shared";

export type AdoptLegacyAccessResult =
  | { status: "legacy_machine_not_found" }
  | { status: "not_authorized" }
  | { status: "requires_admin" }
  | { status: "disabled" }
  | { status: "unexpected_response"; httpStatus: number; code?: string };

export const LEGACY_MACHINE_NOT_FOUND_MESSAGE =
  "The selected legacy machine row no longer exists on this server or belongs to another server. Open this server's Computers page and copy its current Migrate command before retrying. Do not use attach or fresh setup to replace this identity. No local Computer state was written.";

/**
 * refusal-ok: requires_admin / not_authorized / legacy_machine_not_found only
 * pick the local message and its step (ask an admin, copy the current Migrate
 * command); the Server's sentences have no step yet.
 */
export function classifyAdoptLegacyAccessResponse(
  httpStatus: number,
  code: string | undefined,
): AdoptLegacyAccessResult | null {
  if (httpStatus === 403) {
    if (code === "requires_admin") return { status: "requires_admin" };
    if (code === "not_authorized") return { status: "not_authorized" };
    return {
      status: "unexpected_response",
      httpStatus,
      ...(code ? { code } : {}),
    };
  }
  if (httpStatus === 404) {
    if (code === "legacy_machine_not_found")
      return { status: "legacy_machine_not_found" };
    // Adoption off (computer_adopt_disabled), or a Server older than the route
    // (no code, or unsupported_capability, which Raft's catch-all sends,
    // so a switched-off route that falls through to it reads as off). A Server
    // whose catch-all still answers `not_found` stays unexpected (as before).
    if (isRouteMissing(httpStatus, code) || code === "computer_adopt_disabled")
      return { status: "disabled" };
    return { status: "unexpected_response", httpStatus, code };
  }
  return null;
}

/**
 * 409 `legacy_machine_key_migrated`: the machine was already moved over to a
 * Computer. Newer servers say why (`reason`) and, to a member's selection,
 * the detail; older ones send neither.
 */
export interface LegacyMachineMigrated {
  status: "legacy_machine_key_migrated";
  reason?: "computer_revoked" | "attached_by_other";
  detail?: LegacyMachineMigratedDetail;
}

export interface LegacyMachineMigratedDetail {
  serverName?: string;
  computerName?: string;
  /** ISO time the revoked Computer's key was revoked. */
  revokedAt?: string;
  attachedByName?: string;
  /** How it was revoked: `member_removed`, `web`, `detach`, ... */
  revokedVia?: string;
  /** For `member_removed`: `left`, `removed`, `account_deleted`. */
  departureReason?: string;
  agentCount?: number;
  /** The approving person is an owner or admin: their setup approval reconnects it. */
  canReattach: boolean;
}

export function parseLegacyMachineMigrated(body: Record<string, unknown> | null): LegacyMachineMigrated {
  const reason = body?.reason === "computer_revoked" || body?.reason === "attached_by_other" ? body.reason : undefined;
  const raw = reason && body?.detail && typeof body.detail === "object" ? body.detail as Record<string, unknown> : null;
  // Server-set text bound for the terminal: no control characters reach it (as status.ts terminalSafe).
  const text = (key: string) =>
    raw && typeof raw[key] === "string" && raw[key] ? { [key]: (raw[key] as string).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ") } : {};
  const detail: LegacyMachineMigratedDetail | undefined = raw
    ? {
      ...text("serverName"),
      ...text("computerName"),
      ...text("revokedAt"),
      ...text("attachedByName"),
      ...text("revokedVia"),
      ...text("departureReason"),
      ...(typeof raw.agentCount === "number" && Number.isInteger(raw.agentCount) && raw.agentCount >= 0 ? { agentCount: raw.agentCount } : {}),
      canReattach: raw.canReattach === true,
    }
    : undefined;
  return { status: "legacy_machine_key_migrated", ...(reason ? { reason } : {}), ...(detail ? { detail } : {}) };
}

/** Whoever reads this message must not be pointed at attach: it makes a new machine, the agents stay on the old one. */
const ATTACH_WARNING = "Don't run attach: it creates a new machine, and the agents on this one don't follow.";

/**
 * What `setup` says when the server refuses to move this machine over because
 * it already was (409 `legacy_machine_key_migrated`). Chosen from the server's
 * `reason` and, when sent, its detail; an older server sends neither and gets
 * a neutral sentence. Never names attach as a next step (output.ts would make
 * it the "Next:" command): reconnecting goes through an owner's or admin's
 * approval of setup, which keeps the machine and its agents.
 */
export function legacyMachineMigratedMessage(refusal: LegacyMachineMigrated, serverDisplay: string): string {
  const setup = `\`raft-computer setup ${serverDisplay}\``;
  const detail = refusal.detail;
  if (refusal.reason === "computer_revoked") {
    const reconnect = detail?.canReattach
      ? `You're an owner or admin of ${serverDisplay}: run ${setup} again and approve the setup login yourself to reconnect it.`
      : `Ask an owner or admin of ${serverDisplay} to approve the setup login: run ${setup} again and have them approve its code.`;
    if (!detail) return `This machine's Computer on ${serverDisplay} was disconnected (its key was revoked). ${ATTACH_WARNING} ${reconnect}`;
    const name = detail.computerName ? ` "${detail.computerName}"` : "";
    const when = detail.revokedAt ? ` on ${detail.revokedAt.slice(0, 10)}` : "";
    const agents = detail.agentCount === undefined ? "" : detail.agentCount === 1 ? " 1 agent is still on it." : ` ${detail.agentCount} agents are still on it.`;
    return `This machine's Computer${name} on ${serverDisplay} was disconnected${when}${revokeCause(detail)}.${agents} ${ATTACH_WARNING} ${reconnect}`;
  }
  if (refusal.reason === "attached_by_other") {
    const who = detail?.attachedByName;
    const name = detail?.computerName ? ` "${detail.computerName}"` : "";
    return `This machine already runs as Computer${name} on ${serverDisplay}, attached by ${who ?? "someone else"}; setup does not take over a Computer someone else attached. ${ATTACH_WARNING} Ask ${who ?? "the person who attached it"} or an owner or admin of ${serverDisplay}. \`raft-computer status\` shows whether this machine is connected now.`;
  }
  return `The server says this machine was already moved over to a Computer on ${serverDisplay}, so setup cannot move it again. ${ATTACH_WARNING} \`raft-computer status\` shows whether this machine is connected now; if it is not, ask an owner or admin of ${serverDisplay} to approve ${setup} to reconnect it.`;
}

function revokeCause(detail: LegacyMachineMigratedDetail): string {
  const who = detail.attachedByName ?? "the person who attached it";
  switch (detail.revokedVia) {
    case "member_removed":
      if (detail.departureReason === "removed") return ` because ${who} was removed from the server`;
      if (detail.departureReason === "account_deleted") return ` because ${who} deleted their account`;
      return ` because ${who} left the server`;
    case "member_removed_by_admin":
      return ` because an owner or admin removed ${who} from the server`;
    case "web":
      return " when its key was revoked from the web";
    case "revoke_link":
      return " when its key was revoked from the emailed revoke link";
    case "detach":
      return " when it was detached";
    case "approver_session_revoked":
    case "web_session_revoked":
      return " when the sign-in that attached it was revoked";
    default:
      return "";
  }
}
