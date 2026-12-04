/**
 * Activity's HTTP writes that need no store state: an object row's Done /
 * read / undo, a Done on another server's row, and how a Done write's
 * refusal reads. Moved out of inboxStore.ts (module-shape ratchet).
 */
import { isAxiosError } from "axios";
import { objectActivityWebPaths } from "@botiverse/raft-shared";
import type { ObjectActivityDoneInput, ObjectActivityInput, ObjectActivityReadInput } from "@botiverse/raft-shared";
import api from "../api/client";
import { ownActivityRequestHeader } from "./ownActivityRequests";
import type { InboxItem, ObjectActivityItem } from "./inboxStore";

/** `objectActivityWebPaths` are absolute (`/api/…`); the client's base already ends in `/api`. */
function objectActivityRoute(action: keyof typeof objectActivityWebPaths): string {
  return objectActivityWebPaths[action]().replace(/^\/api(?=\/)/, "");
}

/** Done or read (through the row's newest event: what it showed), or undo Done, for an object row; on `serverId` when given. */
export async function postObjectActivity(action: keyof typeof objectActivityWebPaths, item: ObjectActivityItem, serverId?: string | null): Promise<void> {
  const body: ObjectActivityInput | ObjectActivityDoneInput | ObjectActivityReadInput = action === "undone"
    ? { kind: item.objectKind, objectId: item.objectId }
    : { kind: item.objectKind, objectId: item.objectId, throughSeq: item.doneFrontierSeq };
  await api.post(objectActivityRoute(action), body, { headers: { ...ownActivityRequestHeader(), ...(serverId ? { "X-Server-Id": serverId } : {}) } }); // #645: its activity:changed echo reads nothing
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
    await postObjectActivity("done", item, serverId).catch((err: unknown) => {
      console.error("Failed to mark an object's Activity row as done on its server:", err);
    });
    return;
  }
  const isLegacyServerRow = item.doneFrontierSeq === undefined;
  const throughActivitySeq = item.doneFrontierSeq;
  if (!isLegacyServerRow && (typeof throughActivitySeq !== "string" || !/^[1-9][0-9]*$/.test(throughActivitySeq))) return;
  const config = { headers: { "X-Server-Id": serverId } };
  try {
    if (item.kind === "thread") {
      await api.post("/channels/threads/done", isLegacyServerRow
        ? { threadChannelId: item.threadChannelId }
        : { threadChannelId: item.threadChannelId, throughActivitySeq, frontierSpace: "storage" as const }, config);
    } else {
      await api.post("/channels/inbox/done", isLegacyServerRow
        ? { channelId: item.channelId }
        : { channelId: item.channelId, throughActivitySeq, frontierSpace: "storage" as const }, config);
    }
  } catch (err) {
    console.error("Failed to mark inbox item as done on its server:", err);
  }
}
