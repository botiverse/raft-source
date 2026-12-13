/**
 * Socket "changed" pings for lists the web otherwise polls. Each carries only
 * `{ serverId }`: the list of that server changed, read it again if you read
 * it at all (the GET keeps its own authorization). Sent after the change has
 * committed. Additive: a client that doesn't know an event ignores it.
 *
 * - `permission-updates:changed`, to the server's room (`server:<id>`): the
 *   App permission updates waiting there (GET /integrations/permission-updates,
 *   read by App managers) may have changed.
 * - `joint-invites:changed`, to the invitee's sockets on the invited server
 *   (`user:<id>:server:<id>`): their pending joint channel invites there
 *   (GET /channels/joint-invites) may have changed.
 * - `seat-join-blocks:changed`, to the server's room: who a full link turned
 *   away (GET /servers/:id/seat-join-blocks) may have changed.
 * - `rail_places:apps_changed`, to the server's room: the Apps a member may
 *   put in their places there (an App installed, paused, resumed, removed or
 *   deleted, its homepage, name or icon changed) may have changed, so their
 *   places as read (GET /servers/:id/sidebar-order: `placeableApps`, and the
 *   Apps in `places`, `desktopPlaces` and `mobilePlaces`) may have too. No App
 *   is named: everyone in the room, guests included, learns only that.
 */
export const PERMISSION_UPDATES_CHANGED_EVENT = "permission-updates:changed" as const;
export const JOINT_INVITES_CHANGED_EVENT = "joint-invites:changed" as const;
export const SEAT_JOIN_BLOCKS_CHANGED_EVENT = "seat-join-blocks:changed" as const;
export const RAIL_PLACE_APPS_CHANGED_EVENT = "rail_places:apps_changed" as const;

export const LIST_CHANGED_EVENTS = [
  PERMISSION_UPDATES_CHANGED_EVENT,
  JOINT_INVITES_CHANGED_EVENT,
  SEAT_JOIN_BLOCKS_CHANGED_EVENT,
  RAIL_PLACE_APPS_CHANGED_EVENT,
] as const;

export type ListChangedEventName = typeof LIST_CHANGED_EVENTS[number];

/** The whole payload of every list-changed event: no list data. */
export interface ListChangedEvent {
  serverId: string;
}
