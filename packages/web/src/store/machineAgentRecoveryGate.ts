import { isPageHidden, onPageVisibilityChange } from "../utils/visiblePoll";

/** Focus/visibility recovery reloads of `/machines` and `/agents` run at most once per minute per server. */
export const RECOVERY_MACHINE_AGENT_MIN_INTERVAL_MS = 60_000;

/** Focus/visibility recovery reloads of `channels/unread` and `sidebar-order` run at most once per minute per server (#proj-frontend:#140). */
export const RECOVERY_CHAT_META_MIN_INTERVAL_MS = 60_000;

/** Coalesce bursty `machine:updated` broadcasts while visible into one `/machines` reload. */
export const MACHINE_UPDATED_DEBOUNCE_MS = 350;

export type RecoveryMachineAgentThrottle = {
  /** Reload machines + agents unless this server was already reloaded within `minIntervalMs` (bypassed when `force` is true, e.g. `online`). */
  request: (serverId: string | null | undefined, force?: boolean) => boolean;
  /** Record that machines + agents were already refreshed by another path (e.g. reconnect). */
  noteReloaded: (serverId: string | null | undefined) => void;
};

export function createRecoveryMachineAgentThrottle(
  reload: () => void,
  minIntervalMs = RECOVERY_MACHINE_AGENT_MIN_INTERVAL_MS,
  now: () => number = Date.now,
): RecoveryMachineAgentThrottle {
  let lastReloadAt = Number.NEGATIVE_INFINITY;
  let lastServerId: string | null = null;
  return {
    request(serverId, force = false): boolean {
      const normalized = serverId ?? null;
      const at = now();
      if (!force && normalized === lastServerId && at - lastReloadAt < minIntervalMs) {
        return false;
      }
      lastServerId = normalized;
      lastReloadAt = at;
      reload();
      return true;
    },
    noteReloaded(serverId): void {
      lastServerId = serverId ?? null;
      lastReloadAt = now();
    },
  };
}

export type MachineUpdatedDispatcher = {
  /** Schedule a debounced reload while visible, or defer to one reload when a hidden page becomes visible again. */
  trigger: () => void;
  /** Drop a hidden-owed reload already satisfied by another full `/machines` load (e.g. `recoverLiveSession`). */
  clearOwed: () => void;
  /** Cancel any pending debounce timer and visibility listener. */
  dispose: () => void;
};

export function createMachineUpdatedDispatcher(
  run: () => void,
  debounceMs = MACHINE_UPDATED_DEBOUNCE_MS,
): MachineUpdatedDispatcher {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let owed = false;
  let stopVisibility: (() => void) | null = null;

  const clearDebounce = () => {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = null;
  };

  const clearVisibility = () => {
    stopVisibility?.();
    stopVisibility = null;
  };

  const onVisibilityChange = () => {
    if (isPageHidden() || !owed) return;
    owed = false;
    clearVisibility();
    run();
  };

  return {
    trigger(): void {
      if (isPageHidden()) {
        clearDebounce();
        owed = true;
        stopVisibility ??= onPageVisibilityChange(onVisibilityChange);
        return;
      }
      clearDebounce();
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (isPageHidden()) {
          owed = true;
          stopVisibility ??= onPageVisibilityChange(onVisibilityChange);
          return;
        }
        run();
      }, debounceMs);
    },
    clearOwed(): void {
      owed = false;
      clearVisibility();
    },
    dispose(): void {
      owed = false;
      clearDebounce();
      clearVisibility();
    },
  };
}
