/**
 * App permission update notices (#proj-apps:#99): an installed App waits for
 * Approve update on a Server, and that Server's human owners and admins (the
 * people who can approve it) get one `system_notice` per waiting update,
 * opening the App's detail on the Apps page, where Approve update is.
 *
 * - What waits: exactly the rows appPermissionUpdateInstallRows marks
 *   `approvalRequired` (the notice count, the Settings Review button and the
 *   installation detail read the same rows): login scopes or data groups the
 *   installation has not approved, or a changed card-button endpoint
 *   (`endpoint_changed`). Prompt text awaiting confirmation is not a
 *   permission update there, so not here either.
 * - When: after every permission-updates:changed this server sends for a
 *   Server (listChangedRealtime's committed hook), so every write that can
 *   change those rows triggers it: listChangedWriters.contract.test.ts holds
 *   each one to announcing, and the marketplace review outbox announces a
 *   review decision. A pass reads the Server's rows as they are then (after
 *   the commit), so an update approved or withdrawn meanwhile is not told.
 * - How often: the event key is `app_permission_update:<installation>:<hash>`,
 *   the hash over what is new (unapproved scopes and groups, and the changed
 *   endpoint), and the outbox's `(receiver_id, event_key)` is unique, so the
 *   same waiting update is told at most once per person while that outbox
 *   row is kept (terminal rows are pruned after 14 days); after that, a later
 *   pass tells it once more, as a reminder. A different waiting update is
 *   told again, but at most one notice per installation and person in 24
 *   hours (Tenny on #proj-apps:#99): an unpublished shared App changes its
 *   groups or card-button endpoint without marketplace review, and each
 *   change would otherwise reach every owner and admin of every Server it is
 *   on. A notice the cap holds back is not lost: the Server's first pass
 *   after the window (its next permission-updates:changed) tells what waits
 *   then.
 * - Who: the Server's human members whose role has `manageIntegrations`
 *   (owner, admin), not retired. Agents cannot approve an update; guests and
 *   members cannot either.
 *
 * Best effort and off the writer's path: a pass is queued (one per Server at
 * a time, a few Servers at once) and never throws; a failure is logged and
 * counted (slock_app_permission_update_notice_passes_total), and the write it
 * followed stands. The next change on that Server tells what still waits.
 */
import { createHash } from "node:crypto";
import { and, eq, gte, inArray, isNull, like, sql } from "drizzle-orm";
import { formatNotificationCopy, type NotificationCopyKey } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { notificationOutbox, oauthClients, serverMembers, servers, users } from "../db/schema";
import { serverRolesWithCapability } from "../lib/actorPermissions";
import { appPermissionUpdateNoticePassesTotal, appPermissionUpdateNoticesCappedTotal } from "../metrics";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { appPermissionUpdateInstallRows, type AppPermissionUpdateInstallRow } from "./appNotificationManagementService";
import { oneLine } from "./managedMcpSignInNotice";
import { enqueueNotificationRows, type NotificationEnqueueRow } from "./notifications/enqueue";
import type { NotificationNoticePayload } from "./notifications/envelope";

/** What an installation's waiting update adds, as its notice names it. */
export type AppPermissionUpdateChange = {
  newScopes: string[];
  newGroups: string[];
  /** The card-button endpoint in force, when it changed from the one this installation allowed. */
  changedActionEndpoint: string | null;
};

export function appPermissionUpdateChange(row: AppPermissionUpdateInstallRow): AppPermissionUpdateChange {
  return {
    newScopes: row.requested.scopes.filter((scope) => !row.approved.scopes.includes(scope)).sort(),
    newGroups: row.requested.groups.filter((group) => !row.approved.groups.includes(group)).sort(),
    changedActionEndpoint: row.actionEndpoint.state === "endpoint_changed" ? row.actionEndpoint.current : null,
  };
}

const EVENT_KEY_PREFIX = "app_permission_update:";

/** The once-per-update key: the installation and a hash of what is new. */
export function appPermissionUpdateEventKey(installationId: string, change: AppPermissionUpdateChange): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([change.newScopes, change.newGroups, change.changedActionEndpoint]))
    .digest("hex")
    .slice(0, 24);
  return `${EVENT_KEY_PREFIX}${installationId}:${hash}`;
}

/** At most one notice per installation and person in this window. */
export const APP_PERMISSION_UPDATE_NOTICE_CAP_HOURS = 24;

/**
 * The (installation, person) pairs already told within the cap window, with
 * the keys they were told: `<installationId>\0<receiverId>` -> event keys.
 * Read from the outbox (its rows are kept 14 days, past the window), by the
 * receiver (idx_notification_outbox_receiver_event leads with it) and the
 * database clock, the one that stamped `created_at`.
 */
async function recentlyTold(receiverIds: readonly string[], installationIds: ReadonlySet<string>): Promise<Map<string, Set<string>>> {
  const rows = await getDb().select({ receiverId: notificationOutbox.receiverId, eventKey: notificationOutbox.eventKey })
    .from(notificationOutbox)
    .where(and(
      inArray(notificationOutbox.receiverId, [...receiverIds]),
      like(notificationOutbox.eventKey, `${EVENT_KEY_PREFIX}%`),
      gte(notificationOutbox.createdAt, sql`now() - make_interval(hours => ${APP_PERMISSION_UPDATE_NOTICE_CAP_HOURS})`),
    ));
  const told = new Map<string, Set<string>>();
  for (const row of rows) {
    const installationId = row.eventKey?.slice(EVENT_KEY_PREFIX.length).split(":")[0];
    if (!installationId || !installationIds.has(installationId)) continue;
    const pair = `${installationId}\0${row.receiverId}`;
    const keys = told.get(pair) ?? new Set<string>();
    keys.add(row.eventKey!);
    told.set(pair, keys);
  }
  return told;
}

/** The body's key: what kinds of thing are new. Null when nothing is (not a waiting update). */
export function appPermissionUpdateBodyKey(change: AppPermissionUpdateChange): NotificationCopyKey | null {
  const signIn = change.newScopes.length > 0;
  const data = change.newGroups.length > 0;
  if (change.changedActionEndpoint !== null) {
    return signIn || data ? "push.body.app_permission_update.permissions_card_button" : "push.body.app_permission_update.card_button";
  }
  if (signIn && data) return "push.body.app_permission_update.sign_in_data";
  if (signIn) return "push.body.app_permission_update.sign_in";
  if (data) return "push.body.app_permission_update.data";
  return null;
}

/** The Server's live human owners and admins: who can approve an App update there. */
async function serverIntegrationManagers(serverId: string): Promise<string[]> {
  const rows = await getDb()
    .select({ userId: serverMembers.userId })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(
      eq(serverMembers.serverId, serverId),
      inArray(serverMembers.role, serverRolesWithCapability("manageIntegrations")),
      isNull(users.retiredAt),
    ));
  return rows.map((row) => row.userId);
}

export type AppPermissionUpdateNoticeOutcome = "none" | "sent" | "duplicate" | "capped" | "failed";

/**
 * One pass for a Server: a notice per waiting update to each of its owners
 * and admins who has not had it. Never throws.
 */
export async function notifyAppPermissionUpdates(serverId: string): Promise<AppPermissionUpdateNoticeOutcome> {
  const done = (outcome: AppPermissionUpdateNoticeOutcome) => {
    appPermissionUpdateNoticePassesTotal.inc({ outcome });
    return outcome;
  };
  try {
    const waiting = (await appPermissionUpdateInstallRows(serverId)).filter((row) => row.approvalRequired);
    if (waiting.length === 0) return done("none");
    const [server] = await getDb().select({ name: servers.name }).from(servers)
      .where(and(eq(servers.id, serverId), isNull(servers.deletedAt)))
      .limit(1);
    if (!server) return done("none");
    const [managers, apps] = await Promise.all([
      serverIntegrationManagers(serverId),
      getDb().select({ id: oauthClients.id, name: oauthClients.name }).from(oauthClients)
        .where(inArray(oauthClients.id, waiting.map((row) => row.clientId))),
    ]);
    if (managers.length === 0) return done("none");
    const appName = new Map(apps.map((app) => [app.id, oneLine(app.name, 80)]));
    // Passes for one Server never overlap (the queue below), and an
    // installation is on one Server, so nothing in this process inserts for
    // these pairs between this read and the insert.
    const told = await recentlyTold(managers, new Set(waiting.map((row) => row.installationId)));
    let capped = 0;
    const serverName = oneLine(server.name, 80);
    const now = new Date();
    const rows: NotificationEnqueueRow[] = [];
    for (const row of waiting) {
      const change = appPermissionUpdateChange(row);
      const bodyKey = appPermissionUpdateBodyKey(change);
      const name = appName.get(row.clientId);
      if (!bodyKey || !name) continue;
      const titleArgs = [name, serverName];
      const payload: NotificationNoticePayload = {
        title: formatNotificationCopy("push.title.app_permission_update", titleArgs),
        titleKey: "push.title.app_permission_update",
        titleArgs,
        body: formatNotificationCopy(bodyKey),
        bodyKey,
        bodyArgs: [],
        kind: "mention",
        event: "system_notice",
        route: { type: "app", serverId, appId: row.clientId },
      };
      const eventKey = appPermissionUpdateEventKey(row.installationId, change);
      for (const receiverId of managers) {
        const recent = told.get(`${row.installationId}\0${receiverId}`);
        // Told something else about this installation within the window: held
        // back until a pass after it. (The same key again conflicts below.)
        if (recent && !recent.has(eventKey)) {
          capped += 1;
          continue;
        }
        rows.push({
          receiverId,
          serverId,
          kind: null,
          sourceChannelId: null,
          messageId: null,
          messageSeq: null,
          activityAt: now,
          personalMention: true,
          // (receiver_id, event_key) is unique: a later pass over the same update inserts nothing.
          eventKey,
          category: "system_notice",
          payload: payload as unknown as Record<string, unknown>,
        });
      }
    }
    if (capped > 0) appPermissionUpdateNoticesCappedTotal.inc(capped);
    if (rows.length === 0) return done(capped > 0 ? "capped" : "none");
    const inserted = await enqueueNotificationRows(rows);
    return done(inserted.length > 0 ? "sent" : capped > 0 ? "capped" : "duplicate");
  } catch (error) {
    console.error("[app-permission-update-notices] pass failed:", { serverId, error: serializeErrorForLog(error) });
    return done("failed");
  }
}

/** Servers at once; a Server is never in two passes at once. */
const MAX_CONCURRENT_PASSES = 4;
const queued = new Set<string>();
const running = new Set<string>();
let idleWaiters: Array<() => void> = [];

function pump(): void {
  for (const serverId of queued) {
    if (running.size >= MAX_CONCURRENT_PASSES) break;
    // Queued again while its pass runs: it goes once that pass ends, so the change is still read.
    if (running.has(serverId)) continue;
    queued.delete(serverId);
    running.add(serverId);
    void notifyAppPermissionUpdates(serverId).finally(() => {
      running.delete(serverId);
      pump();
      if (queued.size === 0 && running.size === 0) {
        const waiters = idleWaiters;
        idleWaiters = [];
        for (const resolve of waiters) resolve();
      }
    });
  }
}

/**
 * listChangedRealtime's permission-updates:changed committed hook (server.ts):
 * queue a pass for the Server. Returns at once.
 */
export function scheduleAppPermissionUpdateNotices(serverId: string): void {
  queued.add(serverId);
  pump();
}

/** Resolves once no pass is queued or running (tests). */
export function appPermissionUpdateNoticesIdle(): Promise<void> {
  if (queued.size === 0 && running.size === 0) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.push(resolve));
}
