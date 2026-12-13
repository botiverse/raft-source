import type { ServerRole } from "@botiverse/raft-shared";

/**
 * The IM providers Settings › IM bridges can list, in display order. Each one
 * has its own card and its own server flag; the page shows when any of them is
 * on for the current server: Slack (`slack_bridge_v0`) and Feishu
 * (`feishu_bridge_v0`).
 */
export const IM_BRIDGE_PROVIDERS = ["slack", "feishu"] as const;
export type IMBridgeProvider = (typeof IM_BRIDGE_PROVIDERS)[number];

export type IMBridgeProviderGate = { resolved: boolean; enabled: boolean };

export interface IMBridgesSurfaceGate {
  /** Settled: a provider is on, or every provider's flag has its answer. */
  resolved: boolean;
  /** At least one provider is on for this server. */
  enabled: boolean;
  /** The providers that are on, in display order. */
  providers: readonly IMBridgeProvider[];
}

/**
 * The page's gate from each provider's flag. A provider counts only when its
 * flag has resolved on (flags fail closed while loading). The page waits while
 * none is on and some flag is still loading, so a deep link does not fall back
 * to Account before a later flag answers.
 */
export function imBridgesSurfaceGate(gates: Readonly<Record<IMBridgeProvider, IMBridgeProviderGate>>): IMBridgesSurfaceGate {
  const providers = IM_BRIDGE_PROVIDERS.filter((provider) => gates[provider].resolved && gates[provider].enabled);
  const enabled = providers.length > 0;
  return {
    resolved: enabled || IM_BRIDGE_PROVIDERS.every((provider) => gates[provider].resolved),
    enabled,
    providers,
  };
}

/**
 * Feishu's gate: its flag, and never for a guest (the server refuses guests
 * the Feishu state, so neither the page nor its sidebar entry offers it). The
 * role not known yet waits, as a loading flag does.
 */
export function feishuBridgeGate(flag: IMBridgeProviderGate, role: ServerRole | null): IMBridgeProviderGate {
  if (role === null) return { resolved: false, enabled: false };
  if (role === "guest") return { resolved: true, enabled: false };
  return flag;
}
