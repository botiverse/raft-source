// Add Computer on Raft Desktop: the one setup of this computer in flight
// (AddThisComputerDialog shows it). It starts from a click (Add to this
// server: useAddThisComputer; This computer in Add Computer's choice), never
// from an effect, and again from Try Again; it
// follows Add This Mac's steps (`onEnableProgress`) while it runs, and
// outlives the dialog ("Continue in Background").
import { create } from "zustand";
import type { DesktopComputerEnableProgress } from "@botiverse/raft-shared";
import type { LocalComputerHost } from "./useLocalComputerHost";
import {
  applyEnableProgress,
  completeEnableProgress,
  ENABLE_PROGRESS_START,
  failEnableProgress,
} from "./addThisDeviceChoice";
import type { EnableProgress } from "./addThisDeviceChoice";
import { belowMinimumVersion } from "./thisDeviceLogic";

export type AddThisComputerThen = "this-device" | "create-agent";

/** other-account: nothing was run, this machine is attached to that server under another Raft account. */
export type ThisDeviceSetupPhase = "idle" | "working" | "failed" | "ready" | "other-account";

export interface ThisDeviceSetupState {
  phase: ThisDeviceSetupPhase;
  /** The server it is being added to: a setup belongs to its server. */
  serverSlug: string | null;
  /** Where Done goes: back to Create Agent when that is where it started (J3). */
  then: AddThisComputerThen;
  progress: EnableProgress;
  error: unknown;
  /**
   * This setup disconnected another Raft account's attachment first: what
   * follows is this account's, so its wait is "listing" even while the
   * status or the machine list still reads the old attachment (a second
   * Disconnect there would remove this account's new one).
   */
  disconnectedOtherAccount: boolean;
}

const IDLE: ThisDeviceSetupState = { phase: "idle", serverSlug: null, then: "this-device", progress: ENABLE_PROGRESS_START, error: null, disconnectedOtherAccount: false };

/** The setup for `serverSlug`'s current view: another server's setup is not this one's. */
export function setupForServer(state: ThisDeviceSetupState, serverSlug: string | null): ThisDeviceSetupState {
  return state.phase !== "idle" && state.serverSlug !== serverSlug ? IDLE : state;
}

export const useAddThisComputerStore = create<ThisDeviceSetupState>(() => IDLE);

let runId = 0;

/**
 * The steps this computer has already done, checked from the start: Raft
 * Computer installed (and new enough) skips Install, shown done with its
 * version.
 */
export function alreadyDone(host: Pick<LocalComputerHost, "self">): EnableProgress {
  const state = host.self.host;
  const installed = state?.installed === true && !belowMinimumVersion(state);
  return {
    ...ENABLE_PROGRESS_START,
    install: installed
      ? { state: "done", skipped: true, ...(state?.version ? { version: state.version } : {}) }
      : { state: "wait" },
  };
}

/**
 * Connect this computer to `serverSlug` (Add Computer's one click; Try Again).
 * `disconnectOtherAccount`: the person chose to disconnect the attachment
 * another Raft account made to that server first ("other-account": its key
 * there is revoked, the B4 detach), then add it for this account. Never
 * without that choice: Raft Computer does not replace an attachment, and
 * neither does this.
 */
export function startAddThisComputer(host: LocalComputerHost, serverSlug: string, then?: AddThisComputerThen, options?: { disconnectOtherAccount?: boolean }): void {
  const id = ++runId;
  const set = (update: (state: ThisDeviceSetupState) => Partial<ThisDeviceSetupState>) => {
    if (id === runId) useAddThisComputerStore.setState(update);
  };
  const nextThen = (state: ThisDeviceSetupState) => then ?? (state.serverSlug === serverSlug ? state.then : "this-device");
  // Already attached to this server under another Raft account: nothing to
  // run. Its attach would only resume that account's attachment (Raft Computer
  // never replaces one) and the server would never list it as this account's;
  // the view says so instead (thisDeviceSetupView: "other-account").
  const disconnectServerId = options?.disconnectOtherAccount && host.self.state.flags.otherAccountHere
    ? host.self.servers.find((row) => row.serverSlug === serverSlug)?.serverId ?? null
    : null;
  const { detach } = host;
  const disconnect = disconnectServerId !== null && detach !== null ? () => detach(disconnectServerId) : null;
  if (host.self.state.flags.otherAccountHere && disconnect === null) {
    useAddThisComputerStore.setState((state) => ({ phase: "other-account", serverSlug, then: nextThen(state), progress: alreadyDone(host), error: null, disconnectedOtherAccount: false }));
    return;
  }
  useAddThisComputerStore.setState((state) => ({ phase: "working", serverSlug, then: nextThen(state), progress: alreadyDone(host), error: null, disconnectedOtherAccount: disconnect !== null }));
  const { bridge } = host;
  const unsubscribe = typeof bridge.onEnableProgress === "function"
    ? bridge.onEnableProgress((event: DesktopComputerEnableProgress) => set((state) => ({ progress: applyEnableProgress(state.progress, event) })))
    : null;
  const added = disconnect
    ? disconnect().then(() => host.attach(serverSlug))
    : host.attach(serverSlug);
  void added.then(() => {
    // Attached and started: the server listing it (online) is the web's own wait.
    set((state) => ({ phase: "ready", progress: { ...completeEnableProgress(state.progress), online: { state: "wait" } } }));
  }, (e: unknown) => {
    set((state) => ({ phase: "failed", error: e ?? new Error("unknown"), progress: failEnableProgress(state.progress) }));
  }).finally(() => unsubscribe?.());
}

/** How long Add's last step may wait for the server to list this machine before it says what to check. */
export const LISTING_STALL_MS = 60_000;

/**
 * What Add Computer shows, from the setup and This device's derived flags:
 * the attach can finish before the server lists this machine, and until it
 * does the setup is not done ("listing": waiting for the server to list it,
 * the last step). Ready only once it is listed. "other-account": this machine
 * is attached to the server under another Raft account, so the server lists
 * it as that account's and never as this one's: say so, not wait (#214).
 * Not after this setup disconnected that attachment (`disconnectedOtherAccount`):
 * the status and the list may still read it for a moment. A setup that found
 * it there and ran nothing (phase other-account) reads as failed once it is
 * gone (removed on the web, or by the other account): Try again adds it.
 */
export type ThisDeviceSetupView = "idle" | "working" | "failed" | "listing" | "other-account" | "ready";

export function thisDeviceSetupView(
  phase: ThisDeviceSetupPhase,
  self: { machineId: string | null; state: { flags: { awaitingListing: boolean; otherAccountHere: boolean } } },
  disconnectedOtherAccount = false,
): ThisDeviceSetupView {
  if (phase === "other-account") return self.state.flags.otherAccountHere ? "other-account" : "failed";
  if (phase !== "ready") return phase;
  if (self.machineId !== null && !self.state.flags.awaitingListing) return "ready";
  return self.state.flags.otherAccountHere && !disconnectedOtherAccount ? "other-account" : "listing";
}

/** The dialog closed on a finished or failed setup: the next Add Computer starts clean. */
export function resetAddThisComputer(): void {
  if (useAddThisComputerStore.getState().phase !== "working") useAddThisComputerStore.setState(IDLE);
}
