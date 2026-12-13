import type { SlackBridgeRawHealth } from "./slackBridgeProvisioning";

// The Slack bridge's product health over its raw health (moved from the web settings page so the server's
// `GET /api/im-bridges` overview and the page project it the same way; #botiverse-raft-IM-bridge:#87).

export type SlackBridgeHealthState = "connected" | "degraded" | "unverified" | "disconnected";
export type SlackBridgeHealthReason =
  | "healthy"
  | "install_missing"
  | "oauth_pending"
  | "reauth_required"
  | "install_disconnected"
  | "install_revoked"
  | "install_quarantined"
  | "credential_missing"
  | "credential_persist_unknown"
  | "credential_revoked"
  | "binding_required"
  | "binding_paused"
  | "binding_revoked"
  | "binding_quarantined"
  | "audience_mismatch"
  | "audience_unavailable"
  | "connection_failed"
  | "scope_mismatch"
  | "verification_required"
  | "delivery_blocked"
  | "pair_waiting";
export type SlackBridgeHealthAction =
  | "none"
  | "connect"
  | "finish_oauth"
  | "reauthorize"
  | "reconnect"
  | "resolve_quarantine"
  | "verify_credential"
  | "configure_binding"
  | "resume_binding"
  | "repair_binding"
  | "repair_audience"
  | "retry_verification"
  | "retry_delivery";

export interface SlackBridgeHealthProjection {
  state: SlackBridgeHealthState;
  reason: SlackBridgeHealthReason;
  action: SlackBridgeHealthAction;
  lastVerifiedAt: string | null;
  failingSurface: SlackBridgeRawHealth["failingSurface"];
}

function projected(
  raw: SlackBridgeRawHealth,
  state: SlackBridgeHealthState,
  reason: SlackBridgeHealthReason,
  action: SlackBridgeHealthAction,
): SlackBridgeHealthProjection {
  return {
    state,
    reason,
    action,
    lastVerifiedAt: raw.lastVerifiedAt,
    failingSurface: raw.failingSurface,
  };
}

/**
 * Product health is deliberately a projection over the persistence states,
 * never a replacement for them. Keep each raw failure distinguishable so the
 * UI can offer the correct recovery action.
 */
export function projectSlackBridgeHealth(raw: SlackBridgeRawHealth): SlackBridgeHealthProjection {
  if (!raw.install) return projected(raw, "disconnected", "install_missing", "connect");

  switch (raw.install.state) {
    case "pending":
      return projected(raw, "unverified", "oauth_pending", "finish_oauth");
    case "reauth_required":
      return projected(raw, "degraded", "reauth_required", "reauthorize");
    case "disconnected":
      return projected(raw, "disconnected", "install_disconnected", "reconnect");
    case "revoked":
      return projected(raw, "disconnected", "install_revoked", "reconnect");
    case "quarantined":
      return projected(raw, "degraded", "install_quarantined", "resolve_quarantine");
    case "active":
      break;
  }

  if (!raw.credential) return projected(raw, "unverified", "credential_missing", "verify_credential");
  if (raw.credential.state === "revoked") {
    return projected(raw, "disconnected", "credential_revoked", "reauthorize");
  }
  if (raw.credential.state === "persist_unknown") {
    return projected(raw, "unverified", "credential_persist_unknown", "verify_credential");
  }

  if (raw.bindings.length === 0) return projected(raw, "unverified", "binding_required", "configure_binding");
  // Binding rows have no contractually stable order. Preserve the most
  // restrictive actionable state with an explicit, order-independent
  // precedence: operator quarantine, then revoked authority, then pause.
  if (raw.bindings.some((binding) => binding.state === "quarantined")) {
    return projected(raw, "degraded", "binding_quarantined", "resolve_quarantine");
  }
  if (raw.bindings.some((binding) => binding.state === "revoked")) {
    return projected(raw, "degraded", "binding_revoked", "repair_binding");
  }
  if (raw.bindings.some((binding) => binding.state === "paused")) {
    return projected(raw, "degraded", "binding_paused", "resume_binding");
  }

  const bindingIds = new Set(raw.bindings.map((binding) => binding.id));
  if (raw.audiences.some((audience) => bindingIds.has(audience.bindingId) && audience.status === "mismatch")) {
    return projected(raw, "degraded", "audience_mismatch", "repair_audience");
  }
  if (raw.bindings.some((binding) => {
    const audience = raw.audiences.find((candidate) => candidate.bindingId === binding.id);
    return !audience || audience.status === "unavailable";
  })) {
    return projected(raw, "unverified", "audience_unavailable", "retry_verification");
  }
  if (raw.outboundPairBlocks?.length) {
    return projected(raw, "degraded", "pair_waiting", "retry_verification");
  }
  if (raw.outboundDeliveries?.length) {
    return projected(raw, "degraded", "delivery_blocked", "retry_delivery");
  }
  if (raw.failingSurface === "delivery") {
    return projected(raw, "degraded", "delivery_blocked", "retry_verification");
  }
  if (raw.failingSurface === "connection") {
    return projected(raw, "degraded", "connection_failed", "reconnect");
  }
  if (raw.failingSurface === "scope") {
    return projected(raw, "degraded", "scope_mismatch", "reauthorize");
  }
  if (raw.failingSurface) {
    return projected(raw, "unverified", "verification_required", "retry_verification");
  }
  if (!raw.lastVerifiedAt) return projected(raw, "unverified", "verification_required", "retry_verification");

  return projected(raw, "connected", "healthy", "none");
}
