import { currentTimeMs } from "@botiverse/raft-shared";
import type { TerminalHandshakeRejectionReason } from "./health";

/**
 * A runner stops for good on a terminal handshake rejection (exit 77, no
 * respawn; the person recovers with `detach` / `setup`). `computer_revoked`
 * is a deliberate security action: it stops on the first answer. The other
 * two (`server_not_found`, `computer_machine_unlinked`) say the server or this
 * machine's row is gone; a server bug that answered them wrongly would stop
 * every Computer at once, each needing a hand to recover. So those stop only
 * once the same answer has come back at least CONFIRM_COUNT times across at
 * least CONFIRM_WINDOW_MS, with no successful connection and no different
 * terminal answer in between (either starts over; other failures, such as a
 * 5xx or a network error, neither count nor reset). The count lives in this
 * runner's memory: a respawn starts over, which errs on the side of running.
 * Agents keep running while it waits (#triage:#602).
 */
export const TERMINAL_REJECTION_CONFIRM_COUNT = 3;
export const TERMINAL_REJECTION_CONFIRM_WINDOW_MS = 5 * 60_000;

export interface TerminalRejectionConfirmOptions {
  count?: number;
  windowMs?: number;
  nowMs?: () => number;
}

export interface TerminalRejectionConfirmer {
  /** Records one rejection; true once it is confirmed and the runner should stop. */
  observe: (reason: TerminalHandshakeRejectionReason) => boolean;
  /** A connection succeeded: the next rejection starts a new count. */
  reset: () => void;
}

export function createTerminalRejectionConfirmer(opts: TerminalRejectionConfirmOptions = {}): TerminalRejectionConfirmer {
  const count = opts.count ?? TERMINAL_REJECTION_CONFIRM_COUNT;
  const windowMs = opts.windowMs ?? TERMINAL_REJECTION_CONFIRM_WINDOW_MS;
  const nowMs = opts.nowMs ?? currentTimeMs;
  let current: { reason: TerminalHandshakeRejectionReason; firstAtMs: number; seen: number } | null = null;
  return {
    observe(reason) {
      if (reason === "computer_revoked") return true;
      const now = nowMs();
      if (!current || current.reason !== reason) current = { reason, firstAtMs: now, seen: 0 };
      current.seen += 1;
      return current.seen >= count && now - current.firstAtMs >= windowMs;
    },
    reset() {
      current = null;
    },
  };
}
