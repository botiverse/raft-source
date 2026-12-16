/**
 * Activity's HTTP writes that need no store state: an object row's Done /
 * read / undo, a Done on another server's row, how a Done write's refusal
 * reads, and the queue every Done write goes through. Moved out of
 * inboxStore.ts (module-shape ratchet).
 */
import { isAxiosError } from "axios";
import { objectActivityWebPaths } from "@botiverse/raft-shared";
import type { ObjectActivityDoneInput, ObjectActivityInput, ObjectActivityReadInput } from "@botiverse/raft-shared";
import api from "../api/client";
import { accessTokenSubject } from "../utils/hostAccessTokenSync";
import { ownActivityRequestHeader } from "./ownActivityRequests";
import { getCurrentPrincipalId } from "./principalRuntime";
import { useServerStore } from "./serverStore";
import type { InboxItem, ObjectActivityItem } from "./inboxStore";

// #triage:#823: Done is one write per row, and a person can press it row
// after row (~290 rows in ~135 s on 12-11). Each write went out at once, so
// when the database slowed (~11 s a write) 115 were in flight and the
// production database stalled for everyone. Every Done write of this tab
// (a conversation's, an object's and its undo, one on another server's row)
// now goes through its server's queue: at most ACTIVITY_DONE_WRITES_IN_FLIGHT
// at once, sent in the order pressed. The rows still leave the list at once;
// a row whose write waits here is held with no deadline until it is sent
// (inboxStore armInboxLocalDoneHold), so a long queue does not show it again.

/** Done writes in flight per server. */
export const ACTIVITY_DONE_WRITES_IN_FLIGHT = 3;

/** A Done hold's deadline while its write waits in the queue: none yet (its cap runs from the send). */
export const AWAITING_SEND = Number.POSITIVE_INFINITY;

const doneWriteQueues = new Map<string, { inFlight: number; waiting: (() => void)[] }>();

/**
 * Who a write is sent as: the stored token's subject (what the request
 * interceptor sends; another tab's sign-in changes it at once) and the
 * signed-in principal. A queued write whose person has changed by its turn
 * (an account switch in this tab or another) is not sent: it would mark
 * Done for someone who never pressed it.
 */
const writerIdentity = (): string => {
  const storedToken = typeof localStorage === "undefined" ? null : localStorage.getItem("slock_access_token");
  return `${accessTokenSubject(storedToken) ?? ""}|${getCurrentPrincipalId() ?? ""}`;
};

/**
 * Sends `send` (one Done write) through `serverId`'s queue: now while fewer
 * than ACTIVITY_DONE_WRITES_IN_FLIGHT of that server's are in flight, else
 * after the ones queued before it. Settles as the write does; rejects
 * unsent when the signed-in person changed while it waited. The write must
 * name its server itself (`serverHeader`): it may be sent after a switch.
 */
export function queueActivityDoneWrite(serverId: string | null, send: () => Promise<unknown>): Promise<void> {
  const key = serverId ?? "";
  let queue = doneWriteQueues.get(key);
  if (!queue) doneWriteQueues.set(key, queue = { inFlight: 0, waiting: [] });
  const writes = queue;
  const writer = writerIdentity();
  return new Promise<void>((resolve, reject) => {
    writes.waiting.push(() => {
      if (writerIdentity() !== writer) {
        reject(new Error("Done write not sent: signed in as someone else since it was pressed"));
        return;
      }
      writes.inFlight += 1;
      let sent: Promise<unknown>;
      try {
        sent = send();
      } catch (err) {
        sent = Promise.reject(err);
      }
      void sent.then(() => resolve(), reject).finally(() => {
        writes.inFlight -= 1;
        sendNextDoneWrites(key, writes);
      });
    });
    sendNextDoneWrites(key, writes);
  });
}

function sendNextDoneWrites(key: string, writes: { inFlight: number; waiting: (() => void)[] }): void {
  while (writes.inFlight < ACTIVITY_DONE_WRITES_IN_FLIGHT && writes.waiting.length > 0) writes.waiting.shift()!();
  if (writes.inFlight === 0 && doneWriteQueues.get(key) === writes) doneWriteQueues.delete(key);
}

/** The header that sends a request to `serverId` (null: the current server, read when it is sent). */
export function serverHeader(serverId: string | null): Record<string, string> {
  return serverId ? { "X-Server-Id": serverId } : {};
}

const currentServerId = (): string | null => useServerStore.getState().current?.id ?? null;

/** `objectActivityWebPaths` are absolute (`/api/…`); the client's base already ends in `/api`. */
function objectActivityRoute(action: keyof typeof objectActivityWebPaths): string {
  return objectActivityWebPaths[action]().replace(/^\/api(?=\/)/, "");
}

/**
 * Done or read (through the row's newest event: what it showed), or undo
 * Done, for an object row; on `serverId` when given, else the current
 * server. Done and undo go through the server's Done queue (an undo after
 * its Done), `onSend` running as the write is sent; a read goes at once.
 */
export async function postObjectActivity(
  action: keyof typeof objectActivityWebPaths,
  item: ObjectActivityItem,
  { serverId = currentServerId(), onSend }: { serverId?: string | null; onSend?: () => void } = {},
): Promise<void> {
  const body: ObjectActivityInput | ObjectActivityDoneInput | ObjectActivityReadInput = action === "undone"
    ? { kind: item.objectKind, objectId: item.objectId }
    : { kind: item.objectKind, objectId: item.objectId, throughSeq: item.doneFrontierSeq };
  const send = () => {
    onSend?.();
    return api.post(objectActivityRoute(action), body, { headers: { ...ownActivityRequestHeader(), ...serverHeader(serverId) } }); // #645: its activity:changed echo reads nothing
  };
  if (action === "read") await send();
  else await queueActivityDoneWrite(serverId, send);
}

/**
 * `POST /channels/inbox/done` answering 404: the chat does not exist for
 * this person any more (deleted, or no longer theirs to see). Retrying, or
 * showing the row again, cannot help.
 */
export function isChatGoneRefusal(err: unknown): boolean {
  return isAxiosError(err) && err.response?.status === 404;
}

/**
 * Writes Done for `item`, a row as it was accepted on `serverId`, to that
 * server alone (`markDone` after a server switch). The same frontier rules
 * as `markDone`: an older server's row (no `doneFrontierSeq`) sends no
 * sequence, an unusable one sends nothing. A failure is only logged: there
 * is no list of that server's here to put the row back in.
 */
export async function markDoneOnServer(item: InboxItem, serverId: string): Promise<void> {
  if (item.kind === "mention_action") return;
  if (item.kind === "object") {
    await postObjectActivity("done", item, { serverId }).catch((err: unknown) => {
      console.error("Failed to mark an object's Activity row as done on its server:", err);
    });
    return;
  }
  const isLegacyServerRow = item.doneFrontierSeq === undefined;
  const throughActivitySeq = item.doneFrontierSeq;
  if (!isLegacyServerRow && (typeof throughActivitySeq !== "string" || !/^[1-9][0-9]*$/.test(throughActivitySeq))) return;
  const config = { headers: serverHeader(serverId) };
  try {
    await queueActivityDoneWrite(serverId, () => (item.kind === "thread"
      ? api.post("/channels/threads/done", isLegacyServerRow
        ? { threadChannelId: item.threadChannelId }
        : { threadChannelId: item.threadChannelId, throughActivitySeq, frontierSpace: "storage" as const }, config)
      : api.post("/channels/inbox/done", isLegacyServerRow
        ? { channelId: item.channelId }
        : { channelId: item.channelId, throughActivitySeq, frontierSpace: "storage" as const }, config)));
  } catch (err) {
    console.error("Failed to mark inbox item as done on its server:", err);
  }
}
