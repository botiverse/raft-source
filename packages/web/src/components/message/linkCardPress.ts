import { clearClockTimeout, setClockTimeout } from "@botiverse/raft-shared";
import type { AppLinkResult } from "./useAppLinkPreviews";

// A button press's two page-facing helpers (linkCardExecute.tsx): the
// page-leaving listener of an undo window, and the press's own bounded re-read.

/**
 * What reading one link again gave: its fresh result (null: the author's link
 * now), or nothing usable. `unshown`: the message has no answer on screen yet,
 * so nothing was asked (its first read comes once it is in view).
 */
export type LinkCardReread = { kind: "read"; result: AppLinkResult | null } | { kind: "superseded" } | { kind: "failed" } | { kind: "unshown" };

/**
 * A press's re-read of an old handle ends within this, all of it: its turn in
 * the view, the page's reads held (a 429's up to 60 s), and the read's own
 * LINK_CARD_READ_TIMEOUT_MS (20 s). Then the press ends and says the card
 * couldn't be read, rather than show Working… on and on.
 */
export const LINK_CARD_PRESS_READ_MS = 30_000;

/**
 * A press's re-read: with the press's own signal, so the message unmounting
 * (the person left the channel) doesn't cancel it, and failed once
 * LINK_CARD_PRESS_READ_MS passes, whatever it still waits for (cancelled
 * then, so it isn't sent later).
 */
export async function pressReread(view: { reread(url: string, signal?: AbortSignal): Promise<LinkCardReread> }, url: string): Promise<LinkCardReread> {
  const controller = new AbortController();
  let timer: unknown = null;
  const timedOut = new Promise<LinkCardReread>((resolve) => {
    timer = setClockTimeout(() => {
      controller.abort();
      resolve({ kind: "failed" });
    }, LINK_CARD_PRESS_READ_MS);
  });
  try {
    return await Promise.race([view.reread(url, controller.signal).catch((): LinkCardReread => ({ kind: "failed" })), timedOut]);
  } finally {
    clearClockTimeout(timer);
  }
}

/**
 * Calls `leave` as the page goes away (`pagehide`) or is hidden (mobile Safari
 * may never fire pagehide), as questionSubmitUndo.ts does. Returns the stop;
 * outside a browser there is nothing to listen to.
 */
export function onPageLeaving(leave: () => void): () => void {
  const page = globalThis.window;
  const doc = globalThis.document;
  if (typeof page?.addEventListener !== "function" || typeof doc?.addEventListener !== "function") return () => {};
  const onHidden = () => {
    if (doc.visibilityState === "hidden") leave();
  };
  page.addEventListener("pagehide", leave);
  doc.addEventListener("visibilitychange", onHidden);
  return () => {
    page.removeEventListener("pagehide", leave);
    doc.removeEventListener("visibilitychange", onHidden);
  };
}
