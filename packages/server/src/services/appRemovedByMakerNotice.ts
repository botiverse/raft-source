/**
 * An App's maker removed it from a Server that installed it through a share
 * link (removeOAuthClientShareInstall, #wg-apps-ux:#48). That Server's human
 * owners and admins (manageIntegrations, not retired) each get one
 * `system_notice`: a fixed template, the App's name and "removed by its
 * maker", never the maker's own words (Tenny bb40584a: otherwise it is a way
 * to message another Server's admins). It opens the Apps page there.
 *
 * Sent after the removal commits, best effort: a failure is logged and the
 * removal stands. One per installation and person (event key
 * `app_removed_by_maker:<installation id>`, unique per receiver in the outbox).
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { formatNotificationCopy } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { serverMembers, servers, users } from "../db/schema";
import { serverRolesWithCapability } from "../lib/actorPermissions";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { oneLine } from "./managedMcpSignInNotice";
import { enqueueNotificationRows, type NotificationEnqueueRow } from "./notifications/enqueue";
import type { NotificationNoticePayload } from "./notifications/envelope";

export function appRemovedByMakerEventKey(installationId: string): string {
  return `app_removed_by_maker:${installationId}`;
}

/** Tell the Server's owners and admins; answers how many notices were queued. Never throws. */
export async function notifyAppRemovedByMaker(input: {
  serverId: string;
  clientId: string;
  appName: string;
  installationId: string;
}): Promise<number> {
  try {
    const db = getDb();
    const [server] = await db.select({ id: servers.id }).from(servers)
      .where(and(eq(servers.id, input.serverId), isNull(servers.deletedAt)))
      .limit(1);
    if (!server) return 0;
    const managers = await db.select({ userId: serverMembers.userId })
      .from(serverMembers)
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .where(and(
        eq(serverMembers.serverId, input.serverId),
        inArray(serverMembers.role, serverRolesWithCapability("manageIntegrations")),
        isNull(users.retiredAt),
      ));
    if (managers.length === 0) return 0;
    const titleArgs = [oneLine(input.appName, 80)];
    const payload: NotificationNoticePayload = {
      title: formatNotificationCopy("push.title.app_removed_by_maker", titleArgs),
      titleKey: "push.title.app_removed_by_maker",
      titleArgs,
      body: formatNotificationCopy("push.body.app_removed_by_maker"),
      bodyKey: "push.body.app_removed_by_maker",
      bodyArgs: [],
      kind: "mention",
      event: "system_notice",
      route: { type: "app", serverId: input.serverId, appId: input.clientId },
    };
    const now = new Date();
    const rows: NotificationEnqueueRow[] = managers.map(({ userId }) => ({
      receiverId: userId,
      serverId: input.serverId,
      kind: null,
      sourceChannelId: null,
      messageId: null,
      messageSeq: null,
      activityAt: now,
      personalMention: true,
      eventKey: appRemovedByMakerEventKey(input.installationId),
      category: "system_notice",
      payload: payload as unknown as Record<string, unknown>,
    }));
    return (await enqueueNotificationRows(rows)).length;
  } catch (error) {
    console.error("[app-removed-by-maker-notice] failed:", { serverId: input.serverId, error: serializeErrorForLog(error) });
    return 0;
  }
}
