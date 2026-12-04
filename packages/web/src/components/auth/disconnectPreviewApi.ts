/**
 * What a person's own security action would disconnect, read before they
 * confirm it (server services/securityRevokePreview.ts):
 *
 *   GET  /me/sessions/disconnect-preview?action=lost_device_one&familyId=… | lost_device_others | password_change
 *   POST /auth/reset-password/disconnect-preview { token }   (the reset link's page, signed out)
 *
 * Both answer SecurityRevokePreview; the reset link's answers totals only
 * (SecurityRevokePreviewTotals) for a person with two-step verification on,
 * whose link alone never signs in. A failed read is null: the caller keeps
 * its general warning, never a list it can't vouch for.
 */
import { asServerId } from "@botiverse/raft-shared";
import type { SecurityRevokePreview, SecurityRevokePreviewComputer, SecurityRevokePreviewTotals } from "@botiverse/raft-shared";
import api from "../../api/client";

export type SignedInDisconnectAction =
  | { action: "lost_device_one"; familyId: string }
  | { action: "lost_device_others" }
  | { action: "password_change" };

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** The answer's body; rows without an id, name or server are left out. */
export function parseDisconnectPreview(body: unknown): SecurityRevokePreview {
  const data = (body && typeof body === "object" ? body : {}) as { computers?: unknown; agentKeys?: unknown };
  const computers: SecurityRevokePreviewComputer[] = [];
  for (const raw of Array.isArray(data.computers) ? data.computers : []) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.name !== "string" || typeof row.serverId !== "string" || typeof row.serverName !== "string") continue;
    computers.push({ kind: row.kind === "legacy_machine" ? "legacy_machine" : "computer", id: row.id, name: row.name, serverId: asServerId(row.serverId), serverName: row.serverName, agentCount: countOf(row.agentCount) });
  }
  return { computers, agentKeys: countOf(data.agentKeys) };
}

export async function fetchSignedInDisconnectPreview(target: SignedInDisconnectAction): Promise<SecurityRevokePreview | null> {
  try {
    const { data } = await api.get("/me/sessions/disconnect-preview", { params: target });
    return parseDisconnectPreview(data);
  } catch {
    return null;
  }
}

/** The reset link's answer: totals when the server withheld the names, else the named preview. */
export function parseResetDisconnectPreview(body: unknown): SecurityRevokePreview | SecurityRevokePreviewTotals {
  const data = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (data.withheld !== "second_factor") return parseDisconnectPreview(body);
  return { withheld: "second_factor", computers: countOf(data.computers), agents: countOf(data.agents), agentKeys: countOf(data.agentKeys) };
}

export async function fetchResetDisconnectPreview(token: string): Promise<SecurityRevokePreview | SecurityRevokePreviewTotals | null> {
  try {
    const { data } = await api.post("/auth/reset-password/disconnect-preview", { token });
    return parseResetDisconnectPreview(data);
  } catch {
    return null;
  }
}
