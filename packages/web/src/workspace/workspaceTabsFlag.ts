import {
  readServerFeatureFlag,
  readServerFeatureFlagState,
  useServerFeatureFlag,
  WORKSPACE_TABS_FLAG_KEY,
} from "../store/serverFeatureFlags";
import type { ServerFeatureFlagState } from "../store/serverFeatureFlags";
import { useServerStore } from "../store/serverStore";

/**
 * Whether the workspace tabs shell (`workspace_tabs_v0`) is on for the active
 * server; off while the flags load or can't be read.
 *
 * ONLY these entries read the flag, all through this file: the shell's
 * (WorkspaceShellEntry, through useWorkspaceTabsOn), the person's places on
 * the rail and the Apps page (railPlaces.ts useRailPlacesOn, through
 * useWorkspaceTabsOn; `rail_places_v0` folded in, #proj-workspace:#500) and
 * an App's page in the main area (readRailAppsInMainFlagState /
 * useRailAppsInMainFlagState). openObject reads no flag: it follows the router the
 * shell registers, so this read has no app caller today; tests use it to read
 * the flag as the store has it now. Every module and call site goes through
 * `openObject`, which decides where an object opens; a caller that branched on the flag itself
 * would make two ways to open the same object. Do not read
 * WORKSPACE_TABS_FLAG_KEY anywhere else either.
 */
export function isWorkspaceTabsOn(): boolean {
  return readServerFeatureFlag(useServerStore.getState().current?.id, WORKSPACE_TABS_FLAG_KEY);
}

/**
 * isWorkspaceTabsOn as a hook, re-rendering as the flag answers: whether
 * WorkspaceShellEntry renders the shell, and whether the rail draws the
 * person's places (components/layout/railPlaces.ts useRailPlacesOn, which
 * passes `prefetch: false` from the rail). Off while the flags load.
 */
export function useWorkspaceTabsOn({ prefetch = true }: { prefetch?: boolean } = {}): boolean {
  return useServerFeatureFlag(WORKSPACE_TABS_FLAG_KEY, { prefetch }).enabled;
}

/**
 * The other entry the flag gates: an App's page in the main area (`/app/<clientId>`, from the rail or an App's link
 * with no conversation to open beside), Raft Desktop only. Its transition (design 第九版 / artifact v15, 开关; with
 * AppFather's web correction, #proj-workspace:4a79be72: the web never opens an App in the main area): as
 * `workspace_tabs_v0` reads (on, loading, off or undetermined). `rail_places_v0` gated it too until it folded into
 * `workspace_tabs_v0` (#proj-workspace:#500). The callers check the shell (railAppsOpenInMain) themselves.
 */
export function readRailAppsInMainFlagState(serverId: string | null | undefined): ServerFeatureFlagState {
  return readServerFeatureFlagState(serverId, WORKSPACE_TABS_FLAG_KEY);
}

/** readRailAppsInMainFlagState for the current server, re-rendering as the flag answers. */
export function useRailAppsInMainFlagState(): ServerFeatureFlagState {
  return useServerFeatureFlag(WORKSPACE_TABS_FLAG_KEY).state;
}
