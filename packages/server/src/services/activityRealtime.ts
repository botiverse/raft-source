/**
 * The `activity:changed` frame (shared ActivityChangedEvent): tells people
 * their Activity changed, so their clients refetch it. Sent to each person's
 * own room (`user:<id>`), after the change has committed; it carries no
 * content. Generic: object events name no app here.
 *
 * - announceObjectEvents (platform/activity): after the transaction that
 *   recorded object events commits, the people among their recipients. Reads
 *   the recipients back, so an event whose transaction rolled back announces
 *   nothing. A joint channel's object is announced for each of the person's
 *   servers in that joint too, where their row is listed (#68).
 * - announceActivityChanged: a person's own Done, undo or read of an object
 *   row, for their other tabs and devices; and the people whose rows went
 *   with a deleted object (platform/activity forgetObjectActivity).
 *   #triage:#645: each frame says why (`cause`), the object row of a person's
 *   own write (`object`), and the write's X-Raft-Client-Request-Id
 *   (`requestId`), so the tab that wrote it can skip its own echo.
 * - announceActivityDone: `activity_done:updated` (shared
 *   ActivityDoneUpdatedEvent, #triage:#632): a person's own Done or undo of
 *   one row (channel, DM, thread, task or object), naming the row and the
 *   Done position, so their other devices drop or re-read that row alone.
 *
 * The socket server is set once by server.ts (as billingService's), and by
 * the test app; with none set (a job runner, a unit test) nothing is sent.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { ACTIVITY_CHANGED_EVENT, ACTIVITY_DONE_UPDATED_EVENT, type ActivityChangedEvent, type ActivityDoneUpdatedEvent } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { objectEventRecipients, objectEvents, serverMembers } from "../db/schema";
import { requestBadgeSnapshot, requestBadgeSnapshots } from "./notifications/badgeEvents";
import { isReceiverStatePushEnabled } from "./receiverStatePushService";
import { jointHomeProjections, jointHomeRecords, uuidArray } from "./visibilityService";

type ActivityEmitter = Pick<SocketServer, "to">;

let emitter: ActivityEmitter | null = null;

/** Set by server.ts once Socket.io is up (and by the test app); null stops sending. */
export function setActivityRealtimeIO(io: ActivityEmitter | null): void {
  emitter = io;
}

/** What an `activity:changed` may say about its change (#triage:#645, all optional: shared ActivityChangedEvent). */
export type ActivityChangedDetail = Pick<ActivityChangedEvent, "cause" | "object" | "requestId">;

/** `activity:changed` to each of these people for `serverId`, with what is known of the change. */
export function announceActivityChanged(serverId: string, userIds: Iterable<string>, detail: ActivityChangedDetail = {}): void {
  if (!emitter) return;
  const payload: ActivityChangedEvent = {
    serverId,
    source: "object",
    ...(detail.cause ? { cause: detail.cause } : {}),
    ...(detail.object ? { object: detail.object } : {}),
    ...(detail.requestId ? { requestId: detail.requestId } : {}),
  };
  const people = new Set(userIds);
  for (const userId of people) emitter.to(`user:${userId}`).emit(ACTIVITY_CHANGED_EVENT, payload);
  // Object Activity is in the badge (badge contract §1): a new full snapshot each.
  requestBadgeSnapshots(people, "object_activity", emitter);
}

/**
 * `activity_done:updated` to the person's own room, after their Done or undo
 * committed. `io`: the request's socket server (routes/channels.ts, as
 * `read_state:updated`); omitted, the one set here. Behind the same
 * receiver-state switch as `read_state:updated` (SLOCK_RECEIVER_STATE_PUSH_ENABLED,
 * on by default). Never throws: the event is a hint, the sync pull catches up.
 */
export function announceActivityDone(userId: string, event: ActivityDoneUpdatedEvent, io?: ActivityEmitter | null): void {
  // Not behind the receiver-state switch: the badge snapshot is a notification surface.
  requestBadgeSnapshot(userId, "done", io ?? emitter);
  if (!isReceiverStatePushEnabled()) return;
  const target = io ?? emitter;
  if (!target) return;
  try {
    target.to(`user:${userId}`).emit(ACTIVITY_DONE_UPDATED_EVENT, event);
  } catch (error) {
    console.error("[activity] announcing Done failed", error instanceof Error ? error.message : error);
  }
}

/**
 * Of these recipients of events on objects homed in a joint channel, each
 * other server in that joint (an active projection) the person is a member
 * of: their row of the object is listed there too (services/objectActivity
 * jointRowsSeen, which decides whether it shows; the ping only asks the
 * client to read Activity again). Three queries when any is homed in a joint.
 */
async function jointServersHearing(rows: ReadonlyArray<{ serverId: string; userId: string; homeKind: string | null; homeChannelId: string | null }>): Promise<Array<{ serverId: string; userId: string }>> {
  const homeIds = [...new Set(rows.flatMap((row) => (row.homeKind === "conversation" && row.homeChannelId ? [row.homeChannelId] : [])))];
  if (homeIds.length === 0) return [];
  const canonicalOf = new Map((await jointHomeRecords("any", { localChannelIds: homeIds })).map((record) => [record.localChannelId, record.canonicalChannelId]));
  const canonical = (id: string) => canonicalOf.get(id) ?? id;
  const serversOf = new Map<string, string[]>();
  for (const projection of await jointHomeProjections("any", { canonicalChannelIds: [...new Set(homeIds.map(canonical))] })) {
    serversOf.set(projection.canonicalChannelId, [...(serversOf.get(projection.canonicalChannelId) ?? []), projection.serverId]);
  }
  if (serversOf.size === 0) return [];
  const userIds = [...new Set(rows.map((row) => row.userId))];
  const servers = [...new Set([...serversOf.values()].flat())];
  const members = await getDb().select({ userId: serverMembers.userId, serverId: serverMembers.serverId }).from(serverMembers)
    .where(and(sql`${serverMembers.userId} = ANY(${uuidArray(userIds)})`, sql`${serverMembers.serverId} = ANY(${uuidArray(servers)})`));
  const memberOf = new Set(members.map((row) => `${row.userId}:${row.serverId}`));
  return rows.flatMap((row) => (row.homeKind === "conversation" && row.homeChannelId
    ? (serversOf.get(canonical(row.homeChannelId)) ?? [])
      .filter((serverId) => serverId !== row.serverId && memberOf.has(`${row.userId}:${serverId}`))
      .map((serverId) => ({ serverId, userId: row.userId }))
    : []));
}

/**
 * After the commit that took these rows away (platform/activity
 * forgetObjectActivity): `activity:changed` to each person for the object's
 * server at once, and, for an object homed in a joint, for their other
 * servers in it after (jointServersHearing; never throws).
 */
export function announceForgottenRows(rows: ReadonlyArray<{ userId: string; serverId: string; homeKind: string | null; homeChannelId: string | null }>): void {
  if (!emitter || rows.length === 0) return;
  for (const serverId of new Set(rows.map((row) => row.serverId))) {
    announceActivityChanged(serverId, rows.filter((row) => row.serverId === serverId).map((row) => row.userId), { cause: "forgotten" });
  }
  void jointServersHearing(rows).then((more) => {
    for (const serverId of new Set(more.map((row) => row.serverId))) {
      announceActivityChanged(serverId, more.filter((row) => row.serverId === serverId).map((row) => row.userId), { cause: "forgotten" });
    }
  }).catch((error: unknown) => {
    console.error("[activity] announcing forgotten rows failed", error instanceof Error ? error.message : error);
  });
}

/**
 * After the commit of the transaction that recorded these object events
 * (recordObjectEvent's ids): `activity:changed` to the people among their
 * recipients, once per person and server. One query; never throws (the frame
 * is a hint: a client that misses it refetches on its next load).
 */
export async function announceObjectEvents(eventIds: readonly string[]): Promise<void> {
  if (!emitter || eventIds.length === 0) return;
  try {
    const rows = await getDb()
      .select({ serverId: objectEvents.serverId, userId: objectEventRecipients.recipientId, homeKind: objectEvents.homeKind, homeChannelId: objectEvents.homeChannelId })
      .from(objectEventRecipients)
      .innerJoin(objectEvents, eq(objectEvents.id, objectEventRecipients.eventId))
      .where(and(inArray(objectEventRecipients.eventId, [...new Set(eventIds)]), eq(objectEventRecipients.recipientType, "user")));
    const byServer = new Map<string, string[]>();
    const add = (serverId: string, userId: string) => byServer.set(serverId, [...(byServer.get(serverId) ?? []), userId]);
    for (const row of rows) add(row.serverId, row.userId);
    for (const { serverId, userId } of await jointServersHearing(rows)) add(serverId, userId);
    for (const [serverId, userIds] of byServer) announceActivityChanged(serverId, userIds, { cause: "event" });
  } catch (error) {
    console.error("[activity] announcing object events failed", error instanceof Error ? error.message : error);
  }
}
