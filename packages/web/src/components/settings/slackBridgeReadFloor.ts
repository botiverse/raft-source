import type { SlackBridgeProvisioningProvider, SlackBridgeProvisioningView } from "./slackBridgeProvisioning";

// #587 sites 10 and 11: each read of the Slack bridge's view makes the server
// call Slack (auth.test, a paged conversations.list, the members of each
// private channel) on the bot's shared quota, about 20 calls a minute. Once
// it is rate limited the page shows an empty channel list or "unverified",
// which is worse than not looking. So nothing polls: a tab looks by itself
// only when the person comes back to it, at most once a minute, and a press
// of Check again waits out the same minute. The floor is per tab (module
// state), shared by every place in the tab that reads the view.
export const SLACK_BRIDGE_READ_FLOOR_MS = 60_000;
// A read that hangs must not hold the check forever (it counts as failed).
export const SLACK_BRIDGE_CHECK_TIMEOUT_MS = 30_000;

let lastReadAt: number | null = null;

/** How long until this tab may read the Slack bridge again (0: now). */
export function slackBridgeReadWaitMs(now = Date.now()): number {
  return lastReadAt === null ? 0 : Math.max(0, lastReadAt + SLACK_BRIDGE_READ_FLOOR_MS - now);
}

/** Starts this tab's floor: for any request that makes the server call Slack. */
export function noteSlackBridgeRead(now = Date.now()): void {
  lastReadAt = now;
}

/** Reads the Slack bridge's view and starts this tab's floor. */
export function readSlackBridge(provider: SlackBridgeProvisioningProvider): Promise<SlackBridgeProvisioningView> {
  noteSlackBridgeRead();
  return provider.load();
}

/** Resolves after `ms` (0: at once); used to wait out the floor. */
export function waitSlackBridgeFloor(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/** Settles `read` within the check timeout so a hung request can't hold the next check. */
export function withSlackBridgeCheckTimeout<T>(read: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = setTimeout(() => reject(new Error("slack_bridge_check_timeout")), SLACK_BRIDGE_CHECK_TIMEOUT_MS);
    read.then(
      (value) => { clearTimeout(id); resolve(value); },
      (cause: unknown) => { clearTimeout(id); reject(cause instanceof Error ? cause : new Error(String(cause))); },
    );
  });
}

export function resetSlackBridgeReadFloorForTests(): void {
  lastReadAt = null;
}
