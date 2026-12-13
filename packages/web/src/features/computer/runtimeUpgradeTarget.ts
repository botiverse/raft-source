import { createContext } from "react";
import type { RuntimeAuthClient } from "../../utils/runtimeAuthClient";

/**
 * Where an agent form's runtime runs (its server, Computer, Raft runtime id,
 * installed CLI version, and whether this viewer may manage the Computer), for
 * inline Upgrade hints on the model field (`runtime_outdated`, disabled models,
 * and OAR suggested-versions floor). Null: no Computer chosen.
 */
export interface RuntimeUpgradeTarget {
  serverId: string;
  machineId: string;
  runtimeId: string;
  /** Installed CLI version reported by the Computer for `runtimeId`, when known. */
  runtimeVersion?: string | null;
  /**
   * Raft Computer version reported by the target Computer (`computerVersion`,
   * falling back to `daemonVersion`), for feature-version floors in the model
   * picker (`#proj-runtime:#150`).
   */
  computerVersion?: string | null;
  /**
   * Whether this viewer may view/manage runtime auth & upgrades on this Computer
   * (`canViewMachineRuntimeAccountUsage`). When `false`, the form skips reading
   * `/runtime-auth` (which would 403) and tells the viewer the Computer's owner
   * can upgrade it. Undefined preserves test seams that drive `client` directly.
   */
  canManage?: boolean;
  /** Test seam; the app's runtime-auth client when absent. */
  client?: RuntimeAuthClient;
}

export const RuntimeUpgradeTargetContext = createContext<RuntimeUpgradeTarget | null>(null);
