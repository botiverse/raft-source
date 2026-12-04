/**
 * #triage:#645: this tab's own Activity writes, by request id.
 *
 * The server sends `activity:changed` to the person's own room after their
 * own Done, undo or read of an object row, and after a Mark all read that
 * marked object rows (server routes/objects.ts, routes/channels.ts). It goes
 * to their other tabs and devices, and to the tab that wrote it, which
 * already shows the write and re-read the whole list for nothing (trigger
 * `activity_changed`). Each such write now sends a fresh
 * `X-Raft-Client-Request-Id` (shared ACTIVITY_CLIENT_REQUEST_ID_HEADER),
 * which the frame carries back as `requestId`. A frame whose `requestId` is
 * one this tab sent is its own echo: it reads nothing. Every other frame
 * (none, another tab's or device's id, an older server's frame with none)
 * reads as before. The match is exact: no frame is guessed to be ours.
 */
import { ACTIVITY_CLIENT_REQUEST_ID_HEADER, currentTimeMs } from "@botiverse/raft-shared";

/** How long a sent id is kept for its echo (the server announces before it answers). */
const OWN_REQUEST_KEPT_MS = 60_000;

const sent = new Map<string, number>();

/** The header for one Activity write of this tab; its id is noted as this tab's. */
export function ownActivityRequestHeader(): Record<string, string> {
  const now = currentTimeMs();
  for (const [id, at] of sent) if (now > at + OWN_REQUEST_KEPT_MS) sent.delete(id);
  const id = crypto.randomUUID(); // 36 characters of hex and -: within the server's 1-64 [A-Za-z0-9_-]
  sent.set(id, now);
  return { [ACTIVITY_CLIENT_REQUEST_ID_HEADER]: id };
}

/** An `activity:changed` `requestId`: true once when it is one this tab sent (its own echo). */
export function takeOwnActivityRequest(requestId: unknown): boolean {
  if (typeof requestId !== "string") return false;
  return sent.delete(requestId);
}

/** Test seam. */
export function resetOwnActivityRequestsForTests(): void {
  sent.clear();
}
