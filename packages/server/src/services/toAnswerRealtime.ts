// `to-answer:changed` (#triage:#654; shared toAnswer.ts, docs/contracts/to-answer.md):
// tells each person whose "To answer" list may hold a card that it was posted
// (refetch) or stopped waiting (the row says how, then leaves). The carrier's
// own message:new / message:updated does not reach everyone who lists the card:
// a thread's goes only to its followers. So this goes to the person's own room
// of the Server that shows the card (user:<id>:server:<id>), for every surface
// the card is on (a Joint Channel's projections), only where `to_answer_list`
// is on for that Server.
//
// Audience (audienceOf): the person asked by name, or for "anyone" the people
// who may operate cards there, narrowed to those who read the conversation. A
// card in a Joint Channel is answered only on its host Server (the card's own
// authority), so another Server's surface reaches nobody there. It carries no
// card content: an id, a state and who ended it; the list itself is read
// through GET /api/actions/to-answer and its checks.

import { and, eq, ne } from "drizzle-orm";
import {
  asServerId,
  TO_ANSWER_CHANGED_SOCKET_EVENT,
  type ToAnswerChangedEvent,
} from "@botiverse/raft-shared";
import type { Server as SocketServer } from "socket.io";
import { getDb } from "../db/index";
import { channelHumans, channels, serverMembers } from "../db/schema";
import { socketUserServerRoom } from "../socket/platformScope";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { servedActionCardMetadata } from "./actionCardExpiry";
import { isAgentLoungeChannel } from "./agentLoungeService";
import { filterUsersWithChannelAccess, getJointThreadProjectionByLocalThread } from "./channelService";
import { TO_ANSWER_ACTION_TYPES, toAnswerListEnabled } from "./toAnswerList";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The carrier as emitActionCardCarrierMessage read it. */
export interface ToAnswerCarrier {
  id: string;
  createdAt: Date | string;
  actionMetadata: unknown;
}

type Change =
  | { change: "opened" }
  | { change: "ended"; state: string; byUserId?: string; byName?: string };

/** What the carrier's event means for a list: a card posted open, or one that stopped waiting. Null: nothing for a list. */
export function toAnswerChangeOf(carrier: ToAnswerCarrier, event: "message:new" | "message:updated", now: number = Date.now()): { change: Change; addresseeUserId: string | null } | null {
  const stored = carrier.actionMetadata;
  if (!isRecord(stored) || stored.kind !== "action-card" || !isRecord(stored.action)) return null;
  const action = stored.action;
  if (!(TO_ANSWER_ACTION_TYPES as readonly string[]).includes(String(action.type))) return null;
  const addressee = isRecord(action.addressee) ? action.addressee : null;
  const addresseeUserId = addressee?.kind === "user" && typeof addressee.userId === "string" ? addressee.userId : null;
  if (!addresseeUserId && addressee?.kind !== "anyone") return null;
  // Both types are an agent's (requester_user_id is only a person's seat and upgrade cards).
  const served = servedActionCardMetadata(stored, { createdAt: new Date(carrier.createdAt), requesterUserId: null }, now) as Record<string, unknown>;
  const state = typeof served.state === "string" ? served.state : "";
  if (state === "prepared") {
    // A card that stays open (a refused request reopened, a reconfirm) changes nothing in a list.
    return event === "message:new" ? { change: { change: "opened" }, addresseeUserId } : null;
  }
  const byUserId = typeof served.executedByUserId === "string" ? served.executedByUserId : undefined;
  const byName = typeof served.executedByUserName === "string" && served.executedByUserName.trim() ? served.executedByUserName.trim() : undefined;
  return { change: { change: "ended", state, ...(byUserId ? { byUserId } : {}), ...(byName ? { byName } : {}) }, addresseeUserId };
}

/**
 * Who on `serverId` may list the card on `surfaceChannelId`: the person asked,
 * or for "anyone" the people who may operate cards there (its members, the
 * Server's owners and admins; in an agent's Lounge or a Joint Channel, whose
 * people are not channel_humans rows, every non-guest member), then only
 * those who read the conversation (a thread's or task's parent channel).
 */
async function audienceOf(serverId: string, surfaceChannelId: string, addresseeUserId: string | null): Promise<string[]> {
  const db = getDb();
  const [surface] = await db.select({ type: channels.type, parentChannelId: channels.parentChannelId })
    .from(channels).where(eq(channels.id, surfaceChannelId)).limit(1);
  if (!surface) return [];
  // A Joint thread's local face carries no parent ids: it hangs off this
  // Server's copy of the parent joint (its projection says which).
  const jointThread = surface.type === "thread" || surface.type === "task"
    ? await getJointThreadProjectionByLocalThread(surfaceChannelId, serverId, db)
    : null;
  const readChannelId = jointThread?.localParentChannelId ?? surface.parentChannelId ?? surfaceChannelId;
  let candidates: string[];
  if (addresseeUserId) {
    candidates = [addresseeUserId];
  } else {
    const [read] = await db.select({ type: channels.type }).from(channels).where(eq(channels.id, readChannelId)).limit(1);
    const everyone = read?.type === "joint" || await isAgentLoungeChannel(readChannelId);
    const members = await db.select({ userId: serverMembers.userId, role: serverMembers.role }).from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), ne(serverMembers.role, "guest")));
    const inChannel = everyone ? null : new Set((await db.select({ userId: channelHumans.userId }).from(channelHumans)
      .where(eq(channelHumans.channelId, readChannelId))).map((row) => row.userId));
    candidates = members
      .filter((member) => inChannel === null || inChannel.has(member.userId) || member.role === "owner" || member.role === "admin")
      .map((member) => member.userId);
  }
  if (candidates.length === 0) return [];
  return [...await filterUsersWithChannelAccess(readChannelId, candidates, asServerId(serverId))];
}

/**
 * Sends `to-answer:changed` for a card carrier's event on each of its
 * surfaces. Never throws: the carrier's own events have gone out already,
 * and a list that misses this catches up at its next read.
 */
export async function emitToAnswerChanged(
  io: SocketServer,
  carrier: ToAnswerCarrier,
  surfaces: ReadonlyArray<{ channelId: string; serverId: string }>,
  event: "message:new" | "message:updated",
): Promise<void> {
  try {
    const meaning = toAnswerChangeOf(carrier, event);
    if (!meaning) return;
    for (const surface of surfaces) {
      if (!await toAnswerListEnabled(surface.serverId)) continue;
      const payload: ToAnswerChangedEvent = { serverId: surface.serverId, messageId: carrier.id, ...meaning.change };
      for (const userId of await audienceOf(surface.serverId, surface.channelId, meaning.addresseeUserId)) {
        io.to(socketUserServerRoom(userId, surface.serverId)).emit(TO_ANSWER_CHANGED_SOCKET_EVENT, payload);
      }
    }
  } catch (err) {
    console.error("[ToAnswer] to-answer:changed failed; lists catch up at their next read", serializeErrorForLog(err));
  }
}
