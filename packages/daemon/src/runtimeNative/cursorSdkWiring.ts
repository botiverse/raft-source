// #116: how the daemon (core.ts) reacts to the single-file Computer's Cursor
// SDK install (cursorSdk.ts): a readiness change re-emits `ready` (Cursor's
// claims in `ready.runtimeCapabilities` follow it), and an install that
// settles (ready, or failed) wakes the agents the OAR host told to wait for
// it, so none is left with "continues by itself" and nothing happening.
import { cursorSdkPinnedVersion, cursorSdkStatus, type CursorSdkConfig, type CursorSdkResolution } from "./cursorSdk";

/** The OAR host's side (OarAgentHost). */
export interface CursorSdkWaitingAgents {
  cursorSdkReady(version: string): void;
  cursorSdkInstallFailed(version: string): void;
}

export interface CursorSdkDaemonHookDeps {
  /** Read at each call (core sets it after configuring the installer). */
  oarHostEnabled: () => boolean;
  emitReady: () => void;
  /** Null until the OAR host exists (or with it disabled). */
  agents: () => CursorSdkWaitingAgents | null;
  status?: () => CursorSdkResolution;
  pinnedVersion?: () => string | null;
}

export function cursorSdkDaemonHooks(deps: CursorSdkDaemonHookDeps): Required<Pick<CursorSdkConfig, "onReadyChange" | "onInstallFailed">> {
  return {
    onReadyChange: (ready) => {
      if (!deps.oarHostEnabled()) return;
      deps.emitReady();
      const status = (deps.status ?? cursorSdkStatus)();
      if (ready && status.kind === "available") deps.agents()?.cursorSdkReady(status.version);
    },
    onInstallFailed: () => {
      if (!deps.oarHostEnabled()) return;
      const version = (deps.pinnedVersion ?? cursorSdkPinnedVersion)();
      if (version) deps.agents()?.cursorSdkInstallFailed(version);
    },
  };
}
