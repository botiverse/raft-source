// GET /api/sync/changes: incremental client sync (contract: packages/shared
// syncChanges.ts; read algorithm: services/syncChanges.ts). Humans only.
//
// Each upsert's row is rebuilt here, now, for this viewer, by the builder of
// its list endpoint, so a synced row is byte-for-byte the list row:
//   channel        GET /api/channels (listHumanChannelItems), then
//                  GET /api/channels/dm (listDMChannels) for DMs;
//   channel_member GET /api/channels/:id/members (buildChannelMembersView);
//   server_member  GET /api/servers/:id/members (listServerMemberDirectory);
//   agent          GET /api/agents (buildAgentListItems);
//   machine        GET /api/servers/:id/machines (buildMachineList), viewMachines only;
//   sidebar_order  GET /api/servers/:id/sidebar-order (loadSidebarOrderResponse);
//   server_order   GET /api/servers/order (getServerSwitcherOrder);
//   message        GET /api/messages/channel/:id's row for one message
//                  (readVisibleMessageRow: that list's access and read);
//   task           GET /api/tasks/channel/:id's row for one task, in the
//                  change's channel (listChannelTaskRows).
// Not in the list for this viewer (deleted, archived, no longer visible):
// the change goes out as a delete.
//
// `capabilities=inbox_row` (comma-separated list; unknown names ignored):
// also `inbox_row` changes, each the GET /api/channels/inbox?ids= row (readInboxRowsForSync), a message position
// in the cursor, and `inboxReset` (services/syncInboxRows.ts). Otherwise the
// response is exactly as without the parameter.
//
// `capabilities=inbox_row.v2` (#raft-architecture:#67 §0, §3; implies v1):
// every answer states what it served, `inboxRows: {version: 2, state}`:
// `off` (a guest, or no RisingWave: otherwise the non-capable response),
// `held` (the rows could not be read: `since` unchanged, no changes, retryAfterMs) or `ok`, which also carries
// `excludes` (SYNC_INBOX_ROWS_V2_EXCLUDES: no change names a joint or object
// row) and the viewer's `historyCutoff` (the client drops the rows whose
// latest activity time, `lastMessageAt` / `lastActivityAt`, is before it).
// A v2 pull also gets `not_listed` deletes (services/syncInboxRows.ts); v1
// never does.
// Every v2 answer (off, held and ok) also states `inboxRows.streamOnly`: the
// server's activity_stream_only_v0 for the viewer's server (#67 §6.0), the
// switch clients follow the stream-only rule by. v1 answers never carry it.
import { Router, type Router as RouterType } from "express";
import { inArray } from "drizzle-orm";
import {
  isSubConversationType,
  SYNC_CAPABILITY_INBOX_ROW,
  SYNC_CAPABILITY_INBOX_ROW_V2,
  SYNC_SNAPSHOT_NAMES,
  type SyncChange,
  type SyncChangesResponse,
  type SyncInboxRowsServed,
  type ServerRole,
  type SyncSnapshotName,
} from "@botiverse/raft-shared";
import { observeMetricSafely, syncChangesResetTotal, syncInboxResetTotal } from "../metrics";
import { getDb } from "../db/index";
import { channels } from "../db/schema";
import * as channelService from "../services/channelService";
import * as serverService from "../services/serverService";
import { listHumanChannelItems } from "../services/channelListItems";
import {
  parseSyncChangesCursor,
  readSyncChanges,
  SYNC_CHANGES_DEFAULT_LIMIT,
  SYNC_CHANGES_MAX_LIMIT,
  type PendingRowChange,
  type PendingSyncChange,
  type SyncViewer,
} from "../services/syncChanges";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import { actorRoleHasServerCapability, getActorServerRoleInServer } from "../lib/actorPermissions";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { addTraceEvent, createTraceDbQueryTracer, withTraceChildSpan } from "../tracing/semanticTrace";
import { ACTIVITY_STREAM_ONLY_FEATURE_FLAG_KEY, evaluateFeatureFlag, SYNC_CHANGES_API_FEATURE_FLAG_KEY, SYNC_INBOX_STAGING_HELD_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { SYNC_INBOX_ROWS_V2_EXCLUDES, withSyncInboxRows, type SyncInboxRowsResult } from "../services/syncInboxRows";
import { getHistoryCutoff, getServerPlan } from "../services/planService";
import { cachedServerFlagAnswers } from "../services/featureFlagReadCache";
import { sendJsonServerError } from "./errorResponse";
import { refuse } from "../lib/refusal";
import { buildChannelMembersView, readInboxRowsForSync } from "./channels";
import { buildAgentListItems } from "./agents";
import { buildMachineList, loadSidebarOrderResponse } from "./servers";
import { readVisibleMessageRow } from "./messages";
import { listChannelTaskRows, resolveReadableTaskSurface } from "./tasks";

export const syncRouter: RouterType = Router();

type Viewer = SyncViewer;

const LIMIT_RE = /^[0-9]{1,9}$/;

/** id -> row for the upserts of one entity; an id missing from the map is a delete. */
type RowsById = Map<string, object>;

async function buildChannelRows(viewer: Viewer, ids: string[]): Promise<RowsById> {
  const rows: RowsById = new Map();
  if (ids.length === 0) return rows;
  for (const item of await listHumanChannelItems(viewer.serverId, viewer.userId, { channelIds: ids })) rows.set(item.id, item);
  const notListed = ids.filter((id) => !rows.has(id));
  if (notListed.length === 0) return rows;
  for (const dm of await channelService.listDMChannels(viewer.serverId, viewer.userId, { channelIds: notListed })) rows.set(dm.id, dm);
  return rows;
}

/**
 * Of the channel ids no list carries, the threads and task conversations:
 * neither list ever holds them, so their changes are not channel list
 * changes (their state travels as `conversation`) and are left out.
 */
async function subConversationIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await getDb().select({ id: channels.id, type: channels.type }).from(channels).where(inArray(channels.id, ids));
  return new Set(rows.filter((row) => isSubConversationType(row.type)).map((row) => row.id));
}

/** Channels whose member rows are rebuilt at once (each reads its own roster). */
const MEMBER_CHANNEL_CONCURRENCY = 4;

/**
 * Member rows by change id (`<channelId>:<user|agent>:<id>`) of the channels
 * in `accessible`: one roster read per channel, narrowed to the changed
 * members, a few channels at a time.
 */
async function buildChannelMemberRows(viewer: Viewer, ids: string[], accessible: ReadonlySet<string>, agentOrchestrator: AgentOrchestrator): Promise<RowsById> {
  const rows: RowsById = new Map();
  const byChannel = new Map<string, { userIds: string[]; agentIds: string[] }>();
  for (const id of ids) {
    const [channelId, kind, memberId] = id.split(":");
    if (!channelId || !memberId || (kind !== "user" && kind !== "agent")) continue;
    const only = byChannel.get(channelId) ?? { userIds: [], agentIds: [] };
    (kind === "user" ? only.userIds : only.agentIds).push(memberId);
    byChannel.set(channelId, only);
  }
  await mapWithConcurrency([...byChannel].filter(([channelId]) => accessible.has(channelId)), MEMBER_CHANNEL_CONCURRENCY, async ([channelId, only]) => {
    const channel = await channelService.getChannel(channelId);
    if (!channel || channel.serverId !== viewer.serverId) return;
    const view = await buildChannelMembersView(channel, viewer, agentOrchestrator, only);
    for (const human of view.humans) rows.set(`${channelId}:user:${human.id}`, human);
    for (const agent of view.agents) rows.set(`${channelId}:agent:${agent.id}`, agent);
  });
  return rows;
}

async function buildServerMemberRows(viewer: Viewer, ids: string[]): Promise<RowsById> {
  const members = await channelService.withVisibleGuestChannels(
    viewer.serverId,
    viewer.userId,
    await serverService.listServerMemberDirectory(viewer.serverId, viewer.userId, { userIds: ids }),
  );
  return new Map(members.map((member) => [member.userId, member]));
}

async function buildAgentRows(viewer: Viewer, ids: string[], agentOrchestrator: AgentOrchestrator): Promise<RowsById> {
  const { agents } = await buildAgentListItems({ ...viewer, agentOrchestrator, agentIds: ids });
  return new Map(agents.map((agent) => [String(agent.id), agent]));
}

async function buildMachineRows(viewer: Viewer, ids: string[], deps: RowDeps): Promise<RowsById> {
  const { body } = await buildMachineList({ ...viewer, ...deps, machineIds: ids });
  return new Map(body.machines.map((machine) => [machine.id, machine]));
}

/** The sidebar_order row (id = this server) and the server_order row (id = the viewer). */
async function buildOrderRows(viewer: Viewer, entity: "sidebar_order" | "server_order", ids: string[]): Promise<RowsById> {
  const rows: RowsById = new Map();
  if (entity === "sidebar_order" && ids.includes(viewer.serverId)) {
    const order = await loadSidebarOrderResponse(viewer.serverId, viewer.userId);
    if (order) rows.set(viewer.serverId, order);
  }
  if (entity === "server_order" && ids.includes(viewer.userId)) {
    rows.set(viewer.userId, await serverService.getServerSwitcherOrder(viewer.userId));
  }
  return rows;
}

/** Messages rebuilt at once (each runs its own access check and read). */
const MESSAGE_ROW_CONCURRENCY = 4;

/**
 * Message rows (RFC 082 §4.4), each the viewer's message list row, through
 * that list's access: one the viewer cannot read (its conversation, the plan's
 * history window) is left out, so its change is dropped.
 */
async function buildMessageRows(viewer: Viewer, ids: string[]): Promise<RowsById> {
  const rows: RowsById = new Map();
  await mapWithConcurrency(ids, MESSAGE_ROW_CONCURRENCY, async (id) => {
    const row = await readVisibleMessageRow(id, viewer.userId, viewer.serverId);
    if (row) rows.set(id, row);
  });
  return rows;
}

/** Channels whose changed tasks are rebuilt at once (each reads its own list). */
const TASK_CHANNEL_CONCURRENCY = 4;

/** The key of a task row: a task is in one channel's list (`<channelId>:<taskId>`). */
const taskRowKey = (channelId: string, taskId: string) => `${channelId}:${taskId}`;

/**
 * Task rows (#wg-task-v2:7b87bf4a) by taskRowKey, each the task's row in
 * GET /api/tasks/channel/:id of the change's channel for this viewer: one
 * narrowed list read per channel. A channel the viewer cannot read, or a task
 * no longer in its list, is left out, so its change goes out as a delete.
 */
async function buildTaskRows(viewer: Viewer, changes: readonly PendingRowChange[]): Promise<RowsById> {
  const rows: RowsById = new Map();
  const byChannel = new Map<string, string[]>();
  for (const change of changes) {
    if (!change.channelId) continue;
    byChannel.set(change.channelId, [...(byChannel.get(change.channelId) ?? []), change.id]);
  }
  await mapWithConcurrency([...byChannel], TASK_CHANNEL_CONCURRENCY, async ([channelId, taskIds]) => {
    const surface = await resolveReadableTaskSurface(viewer, channelId);
    if (!surface) return;
    for (const task of await listChannelTaskRows(viewer, surface, { taskIds })) rows.set(taskRowKey(channelId, task.id), task);
  });
  return rows;
}

type RowDeps = { agentOrchestrator: AgentOrchestrator; app: { get(name: string): unknown } };

/**
 * What this viewer's list endpoints refuse them: those entities' changes are
 * not delivered at all (no upsert, no delete, so no id leaks), and those
 * snapshots leave every snapshot list. Guests have no server member list;
 * machines need `viewMachines`.
 */
type Refusals = { entities: ReadonlySet<PendingRowChange["entity"]>; snapshots: ReadonlySet<SyncSnapshotName> };

function viewerRefusals(role: ServerRole | null): Refusals {
  const entities = new Set<PendingRowChange["entity"]>();
  const snapshots = new Set<SyncSnapshotName>();
  if (role === "guest") { entities.add("server_member"); snapshots.add("server_members"); }
  if (!actorRoleHasServerCapability(role, "viewMachines")) { entities.add("machine"); snapshots.add("machines"); }
  return { entities, snapshots };
}

/**
 * Whether a hard delete (change_log op delete) of a server-wide entity may go
 * to this viewer: never one they could not have been shown. A guest sees only
 * the agents of their channels, so no agent deletes; in a server hiding its
 * human directory from them, only their own member row.
 */
function deliversServerWideDelete(change: PendingRowChange, viewer: Viewer, hideHumanDirectory: boolean): boolean {
  if (change.entity === "agent") return !viewer.isGuest;
  if (change.entity === "server_member") return !hideHumanDirectory || change.id === viewer.userId;
  return true;
}

function allowedSnapshots(names: readonly SyncSnapshotName[], refusals: Refusals): SyncSnapshotName[] {
  return names.filter((name) => !refusals.snapshots.has(name));
}

const NO_ROWS: RowsById = new Map();

async function buildChanges(viewer: Viewer, pending: readonly PendingSyncChange[], deps: RowDeps, refusals: Refusals): Promise<SyncChange[]> {
  const refused = refusals.entities;
  const upsertChanges = (entity: PendingRowChange["entity"]) => refused.has(entity) ? [] : pending
    .filter((change): change is PendingRowChange => change.entity === entity && change.op === "upsert");
  const upserts = (entity: PendingRowChange["entity"]) => upsertChanges(entity).map((change) => change.id);
  const build = (ids: string[], work: (ids: string[]) => Promise<RowsById>) => ids.length > 0 ? work(ids) : Promise.resolve(NO_ROWS);
  const channelIds = upserts("channel");
  // Member changes of a channel the viewer cannot access are dropped (one
  // batched check for every channel they name).
  const memberChannelIds = [...new Set(pending.filter((change) => change.entity === "channel_member").map((change) => change.id.split(":")[0]!))];
  const accessibleMemberChannels = memberChannelIds.length > 0
    ? await channelService.filterUserAccessibleChannelIds(memberChannelIds, viewer.userId, viewer.serverId)
    : new Set<string>();
  const taskUpserts = upsertChanges("task");
  const [channel, channelMember, serverMember, agent, machine, sidebarOrder, serverOrder, message, task] = await Promise.all([
    build(channelIds, (ids) => buildChannelRows(viewer, ids)),
    build(upserts("channel_member"), (ids) => buildChannelMemberRows(viewer, ids, accessibleMemberChannels, deps.agentOrchestrator)),
    build(upserts("server_member"), (ids) => buildServerMemberRows(viewer, ids)),
    build(upserts("agent"), (ids) => buildAgentRows(viewer, ids, deps.agentOrchestrator)),
    build(upserts("machine"), (ids) => buildMachineRows(viewer, ids, deps)),
    build(upserts("sidebar_order"), (ids) => buildOrderRows(viewer, "sidebar_order", ids)),
    build(upserts("server_order"), (ids) => buildOrderRows(viewer, "server_order", ids)),
    build(upserts("message"), (ids) => buildMessageRows(viewer, ids)),
    taskUpserts.length > 0 ? buildTaskRows(viewer, taskUpserts) : Promise.resolve(NO_ROWS),
  ]);
  const channelDeleteIds = pending
    .filter((change) => change.entity === "channel" && change.op === "delete")
    .map((change) => change.id);
  const [skippedChannels, hideHumanDirectory] = await Promise.all([
    subConversationIds([...channelIds.filter((id) => !channel.has(id)), ...channelDeleteIds]),
    pending.some((change) => change.entity === "server_member" && change.op === "delete")
      ? serverService.shouldHideHumanDirectoryFromRequester(viewer.serverId, viewer.userId)
      : Promise.resolve(false),
  ]);

  const rowsFor: Record<PendingRowChange["entity"], RowsById> = {
    channel,
    channel_member: channelMember,
    server_member: serverMember,
    agent,
    machine,
    sidebar_order: sidebarOrder,
    server_order: serverOrder,
    message,
    task,
  };

  const changes: SyncChange[] = [];
  for (const change of pending) {
    if (change.entity === "conversation") {
      changes.push(change);
      continue;
    }
    if (change.entity === "scope") {
      changes.push({ ...change, snapshots: allowedSnapshots(change.snapshots, refusals) });
      continue;
    }
    if (refused.has(change.entity)) continue;
    if (change.entity === "task") {
      if (change.op === "resnapshot") {
        changes.push(change);
        continue;
      }
      const channelId = change.channelId!;
      const row = change.op === "upsert" ? task.get(taskRowKey(channelId, change.id)) : undefined;
      if (row) changes.push({ seq: change.seq, entity: "task", id: change.id, op: "upsert", row });
      else changes.push({ seq: change.seq, entity: "task", id: change.id, op: "delete", channelId });
      continue;
    }
    if (change.entity === "channel" && skippedChannels.has(change.id)) continue;
    if (change.entity === "channel_member" && !accessibleMemberChannels.has(change.id.split(":")[0]!)) continue;
    if (change.op === "delete") {
      if (change.ifMissing === "drop" && !deliversServerWideDelete(change, viewer, hideHumanDirectory)) continue;
      changes.push({ seq: change.seq, entity: change.entity, id: change.id, op: "delete" });
      continue;
    }
    const row = rowsFor[change.entity].get(change.id);
    if (row) changes.push({ seq: change.seq, entity: change.entity, id: change.id, op: "upsert", row });
    else if (change.ifMissing === "delete") changes.push({ seq: change.seq, entity: change.entity, id: change.id, op: "delete" });
  }
  return changes;
}

/**
 * SYNC_CHANGES_API_FEATURE_FLAG_KEY: false only when the flag is killed or
 * turned off for this server. Absent, any other answer, or a failed read: served.
 */
async function syncChangesServed(serverId: string): Promise<boolean> {
  try {
    // The cache only asks for what it was given: this one server.
    const [served] = await cachedServerFlagAnswers([serverId], SYNC_CHANGES_API_FEATURE_FLAG_KEY, async () => {
      const evaluation = await evaluateFeatureFlag({ key: SYNC_CHANGES_API_FEATURE_FLAG_KEY, serverId });
      return [evaluation.reason !== "kill_switch" && evaluation.reason !== "flag_disabled"];
    });
    return served !== false;
  } catch {
    return true;
  }
}

/** ACTIVITY_STREAM_ONLY_FEATURE_FLAG_KEY for this server (#67 §6.0, `inboxRows.streamOnly`): on only when the flag says so; a failed read is off. */
async function activityStreamOnly(serverId: string): Promise<boolean> {
  try {
    const [on] = await cachedServerFlagAnswers([serverId], ACTIVITY_STREAM_ONLY_FEATURE_FLAG_KEY, async () => {
      const evaluation = await evaluateFeatureFlag({ key: ACTIVITY_STREAM_ONLY_FEATURE_FLAG_KEY, serverId });
      return [evaluation.enabled];
    });
    return on === true;
  } catch {
    return false;
  }
}

/**
 * SYNC_INBOX_STAGING_HELD_FEATURE_FLAG_KEY for this server, read only on a
 * staging deployment (any other: off, no read); a failed read is off.
 */
async function syncInboxStagingHeld(serverId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.DEPLOYMENT_ENV !== "staging") return false;
  try {
    const [held] = await cachedServerFlagAnswers([serverId], SYNC_INBOX_STAGING_HELD_FEATURE_FLAG_KEY, async () => {
      const evaluation = await evaluateFeatureFlag({ key: SYNC_INBOX_STAGING_HELD_FEATURE_FLAG_KEY, serverId });
      return [evaluation.enabled];
    });
    return held === true;
  } catch {
    return false;
  }
}

/** Known capabilities only (span attribute): sorted, comma-joined; `other` for any unknown name; `none` for none. */
const KNOWN_SYNC_CAPABILITIES: ReadonlySet<string> = new Set([SYNC_CAPABILITY_INBOX_ROW, SYNC_CAPABILITY_INBOX_ROW_V2]);
function capabilitiesAttr(names: ReadonlySet<string>): string {
  const known = [...names].filter((name) => KNOWN_SYNC_CAPABILITIES.has(name)).sort();
  if ([...names].some((name) => !KNOWN_SYNC_CAPABILITIES.has(name))) known.push("other");
  return known.length > 0 ? known.join(",") : "none";
}

/** The `capabilities` query parameter: a comma-separated list (or repeated); unknown names are ignored. */
function parseCapabilities(raw: unknown): Set<string> {
  const values = Array.isArray(raw) ? raw : [raw];
  const names = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const part of value.split(",")) if (part.trim()) names.add(part.trim());
  }
  return names;
}

/**
 * inbox_row.v2's statement of what an answer served (`ok` also names the rows it says nothing about), with the
 * viewer's stream-only flag on every one, off and held included (#67 §6.0: the clients' kill switch).
 */
function inboxRowsServed(state: SyncInboxRowsServed["state"], streamOnly: boolean): SyncInboxRowsServed {
  return state === "ok" ? { version: 2, state, excludes: [...SYNC_INBOX_ROWS_V2_EXCLUDES], streamOnly } : { version: 2, state, streamOnly };
}

// GET /api/sync/changes?since=<cursor>&limit=<n>[&capabilities=inbox_row[.v2]]
// No `since`: the current cursor and no changes (snapshot, then pull from it).
syncRouter.get("/changes", async (req, res) => {
  try {
    if (!await syncChangesServed(req.serverId!)) {
      addTraceEvent("sync.changes.rejected", { reason: "switched_off" });
      refuse(res, 404, { code: "sync_changes_off", error: "Incremental sync is off on this server; reload the lists instead." });
      return;
    }
    const rawSince = req.query.since;
    const since = rawSince === undefined ? null : parseSyncChangesCursor(rawSince);
    if (rawSince !== undefined && !since) {
      addTraceEvent("sync.changes.rejected", { reason: "invalid_cursor" });
      refuse(res, 400, { code: "invalid_cursor", error: "since must be a cursor this endpoint returned" });
      return;
    }
    const rawLimit = req.query.limit;
    if (rawLimit !== undefined && (typeof rawLimit !== "string" || !LIMIT_RE.test(rawLimit))) {
      refuse(res, 400, { code: "invalid_limit", error: "limit must be a positive integer" });
      return;
    }
    const limit = rawLimit === undefined
      ? SYNC_CHANGES_DEFAULT_LIMIT
      : Math.min(Math.max(Number(rawLimit), 1), SYNC_CHANGES_MAX_LIMIT);
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    const capabilities = parseCapabilities(req.query.capabilities);
    /** The inbox_row version this pull served (null: none), for the inboxReset count. */
    let servedVersion: 1 | 2 | null = null;
    const askedV2 = capabilities.has(SYNC_CAPABILITY_INBOX_ROW_V2);
    const askedInboxRows = askedV2 || capabilities.has(SYNC_CAPABILITY_INBOX_ROW);
    // Read only for a v2 request: a v1 answer is exactly as before.
    const streamOnly = askedV2 && await activityStreamOnly(req.serverId!);

    const body = await withTraceChildSpan(
      "server.sync.changes.read",
      { surface: "server", kind: "internal", attrs: { since_present: Boolean(since), limit, sync_capabilities: capabilitiesAttr(capabilities) } },
      async (): Promise<SyncChangesResponse & { stats: Awaited<ReturnType<typeof readSyncChanges>>["stats"] & { inboxRows?: SyncInboxRowsResult["stats"] } }> => {
        // Inside the span: its time and failures are the read's.
        const role = await getActorServerRoleInServer(req.serverId!, "user", req.userId!);
        const viewer: Viewer = { userId: req.userId!, serverId: req.serverId!, isGuest: role === "guest" };
        const refusals = viewerRefusals(role);
        const traceQuery = createTraceDbQueryTracer("sync.changes.read");
        // A guest's Activity is read from Postgres, and without RisingWave there is no read model to wait for:
        // the capability is ignored there (the response is the non-capable one).
        const inboxRows = askedInboxRows && !viewer.isGuest && channelService.activityReadServedByRisingWave();
        const v2 = inboxRows && askedV2;
        // Only a capable read reads the inbox_row log rows (otherwise they are left out in SQL).
        const read = await readSyncChanges({ viewer, since, limit, traceQuery, inboxRows, subConversations: v2 });
        const changes = read.changes.length > 0 ? await buildChanges(viewer, read.changes, { agentOrchestrator, app: req.app }, refusals) : [];
        const reset = read.reset ? { reason: read.reset, snapshots: allowedSnapshots(SYNC_SNAPSHOT_NAMES, refusals) } : null;
        if (!inboxRows) {
          // v2 asked, not served here: say so on every answer (the flag can turn on later).
          return { cursor: read.cursor, hasMore: read.hasMore, changes, reset, ...(askedV2 ? { inboxRows: inboxRowsServed("off", streamOnly) } : {}), stats: read.stats };
        }
        const reader = { userId: viewer.userId, serverId: viewer.serverId, sessionFamilyId: req.sessionFamilyId ?? null };
        const stagingHeld = await syncInboxStagingHeld(viewer.serverId);
        // The plan once per pull: the row reads, the message arm and v2's historyCutoff all use it.
        const historyCutoff = getHistoryCutoff(await getServerPlan(viewer.serverId)) ?? null;
        servedVersion = v2 ? 2 : 1;
        const inbox = await withSyncInboxRows({
          viewer, since, read, changes, readRows: (ids, options) => readInboxRowsForSync(reader, ids, { ...options, historyCutoff }), traceQuery, stagingHeld, version: servedVersion, historyCutoff,
        });
        // Held: the rows could not be read and the cursor is `since` unchanged (past the hold it is an inboxReset instead).
        const held = inbox.stats.failed && inbox.inboxReset === null;
        return {
          cursor: inbox.cursor,
          hasMore: inbox.hasMore,
          changes: inbox.changes,
          reset,
          ...(v2 ? { inboxRows: inboxRowsServed(held ? "held" : "ok", streamOnly) } : {}),
          ...(v2 && !held ? { historyCutoff: historyCutoff ? historyCutoff.toISOString() : null } : {}),
          inboxReset: inbox.inboxReset,
          ...(inbox.retryAfterMs === null ? {} : { retryAfterMs: inbox.retryAfterMs }),
          stats: { ...read.stats, inboxRows: inbox.stats },
        };
      },
      {
        onSuccess: (result) => ({
          // #raft-architecture:#67: whether a pull carried Activity rows, and what it served for them.
          sync_inbox_rows: result.changes.filter((change) => change.entity === "inbox_row").length,
          ...(askedInboxRows ? { inbox_rows_state: !result.stats.inboxRows ? "off" : result.stats.inboxRows.failed ? "held" : "ok" } : {}),
          ...(askedV2 ? { inbox_rows_version: 2, inbox_rows_stream_only: streamOnly } : {}),
          rows_scanned: result.stats.rowsScanned,
          late_rows: result.stats.lateRows,
          skipped_rows: result.stats.skippedRows,
          changes_count: result.changes.length,
          has_more: result.hasMore,
          ...(result.reset ? { reset_reason: result.reset.reason } : {}),
          ...(result.inboxReset ? { inbox_reset_reason: result.inboxReset.reason } : {}),
          ...(result.stats.inboxRows ? {
            inbox_message_rows: result.stats.inboxRows.messageRows,
            inbox_log_rows: result.stats.inboxRows.logRows,
            inbox_held_rows: result.stats.inboxRows.held,
            inbox_gated_rows: result.stats.inboxRows.gated,
            inbox_rows_failed: result.stats.inboxRows.failed,
          } : {}),
          ...(result.stats.horizonLag === null ? {} : { horizon_lag: result.stats.horizonLag }),
        }),
      },
    );
    const { stats: _stats, ...response } = body;
    if (response.reset) {
      const reason = response.reset.reason;
      observeMetricSafely(() => syncChangesResetTotal.inc({ reason }));
    }
    if (response.inboxReset && servedVersion !== null) {
      const labels = { reason: response.inboxReset.reason, version: String(servedVersion) };
      observeMetricSafely(() => syncInboxResetTotal.inc(labels));
    }
    res.json(response satisfies SyncChangesResponse);
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to read sync changes",
      logPrefix: "Failed to read sync changes:",
      err,
    });
  }
});
