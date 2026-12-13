import { FEISHU_BRIDGE_FEATURE_FLAG_KEY, SLACK_BRIDGE_FEATURE_FLAG_KEYS } from "@botiverse/raft-shared";

import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { feishuBridgeGate, imBridgesSurfaceGate } from "./imBridgeProviders";
import type { IMBridgesSurfaceGate } from "./imBridgeProviders";

// The hook apart from imBridgeProviders.ts, so the gate's pure rules load without the stores.

/** The IM bridges page's gate for the current server: one flag read per provider. */
export function useIMBridgesSurfaceGate(): IMBridgesSurfaceGate {
  const slack = useServerFeatureFlag(SLACK_BRIDGE_FEATURE_FLAG_KEYS.master);
  const feishuFlag = useServerFeatureFlag(FEISHU_BRIDGE_FEATURE_FLAG_KEY);
  const { role } = useServerPermissions();
  return imBridgesSurfaceGate({ slack, feishu: feishuBridgeGate(feishuFlag, role) });
}
