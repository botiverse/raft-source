// Agent followers of an Artifact (#proj-workspace:#515): list live following
// agents, remove an agent's follow (sticky unfollow + withdraw unread follower
// notices + undo token), and restore a human removal by undo token.
//
// Authority rules (aligned with Thread follower management + Warden RBAC):
// - Read: anyone inside the Artifact's server or joint channel (`!readsAsOutsider`)
//   sees live following agents that can currently see the Artifact. Guests follow
//   the same rule as threads. Outsiders on another server's public Artifact see none.
// - Write (remove / restore, human routes only, requires `takesPartIn`):
//   1. Managers: for a conversation-homed Artifact, reuses the exact thread
//      channel-authority rule (`conversationAgentFollowerManagement`: channel admin
//      or server owner/admin, with `jointRemovesAnyMember` for joint channels).
//      For server-wide/public/orphan Artifacts, server owner/admin of `item.serverId`.
//   2. Human author: `item.createdByType === "user" && item.createdById === reader.userId`,
//      for agents of `reader.serverId` only.
//   3. Agent's own person: `agentAppAccessActingAs(callerRole, reader.userId, agent) === "creator"`
//      for that agent in `reader.serverId`, reading `callerRole` fresh on every call.
// - Non-following / non-live / non-seeing agent ids return 404 FOLLOWER_NOT_FOUND
//   before any cross-server permission check so cross-server agent ids cannot be
//   enumerated. Restore re-checks authority fresh at restore time.
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  currentDate,
  type ArtifactAgentFollower,
  type ArtifactWebAgentFollowerRemoved,
  type ArtifactWebAgentFollowerRestored,
  type ArtifactWebAgentFollowers,
} from "@botiverse/raft-shared";
import {
  agentAppAccessActingAs,
  managedAgentFollowerProfiles,
  userServerRole,
  type ManagedAgentFollowerProfile,
} from "../../platform/actors";
import { conversationAgentFollowerManagement } from "../../platform/conversations";
import { getDb } from "../../platform/db";
import {
  json,
  readsAsOutsider,
  takePartForbiddenError,
  takesPartIn,
  type ArtifactApiJson,
  type ArtifactNoticeOutbox,
} from "./apiCommon";
import { announceArtifactChanged } from "./live";
import { agentsWhoSee, ARTIFACT_FOLLOWER_NOTICE_KEY, dropPendingNotice } from "./notices";
import { artifactAudit, artifactItems, artifactSubscriptions, type ArtifactItemRow } from "./schema";
import {
  answerWeb,
  readableItemFor,
  readerViewActor,
  refuse,
  visibleItemFor,
  webBadBody,
  webFail,
  webNotVisible,
  type ArtifactWebApiError,
  type ArtifactWebReader,
} from "./webCommon";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUDIT_ACTION_REMOVED = "agent_follower_removed";
const AUDIT_ACTION_RESTORED = "agent_follower_restored";

const FOLLOWER_NOT_FOUND = {
  code: "FOLLOWER_NOT_FOUND" as const,
  error: "That agent isn't following this artifact.",
};

interface ArtifactFollowerManagement {
  managesOwnServer: boolean;
  managesAnyServer: boolean;
  isHumanAuthor: boolean;
  canRemoveAgent: (agent: ManagedAgentFollowerProfile) => boolean;
}

/**
 * Resolve fresh authority for managing agent followers on `item` for `reader`.
 * Reads server role and channel authority live on every call so demotions take
 * effect immediately (including between remove and undo/restore).
 */
async function resolveArtifactFollowerManagement(
  reader: ArtifactWebReader,
  item: ArtifactItemRow,
): Promise<ArtifactFollowerManagement> {
  const callerRole = await userServerRole(reader.serverId, reader.userId);
  if (!callerRole) {
    return { managesOwnServer: false, managesAnyServer: false, isHumanAuthor: false, canRemoveAgent: () => false };
  }

  let managesOwnServer = false;
  let managesAnyServer = false;
  if (item.homeKind === "conversation" && item.homeChannelId !== null) {
    const channelAuth = await conversationAgentFollowerManagement(reader, item.homeChannelId);
    managesOwnServer = channelAuth.managesOwnServer;
    managesAnyServer = channelAuth.managesAnyServer;
  } else if (reader.serverId === item.serverId && (callerRole === "owner" || callerRole === "admin")) {
    managesOwnServer = true;
  }

  const isHumanAuthor = item.createdByType === "user" && item.createdById === reader.userId;

  const canRemoveAgent = (agent: ManagedAgentFollowerProfile): boolean => {
    if (agent.serverId === reader.serverId) {
      return managesOwnServer
        || isHumanAuthor
        || agentAppAccessActingAs(callerRole, reader.userId, agent) === "creator";
    }
    return managesAnyServer;
  };

  return { managesOwnServer, managesAnyServer, isHumanAuthor, canRemoveAgent };
}

/** Parse `{ undoToken: <non-empty string> }` for restore, else null. */
function parseRestoreInput(body: unknown): { undoToken: string } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { undoToken, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof undoToken !== "string" || undoToken.trim() === "") return null;
  return { undoToken };
}

/**
 * Look up a live agent that has a subscription row on `item` and can currently see it.
 * Returns null (→ 404 FOLLOWER_NOT_FOUND) before any permission/cross-server check.
 */
async function resolveTargetFollower(
  item: ArtifactItemRow,
  agentId: string,
  requireActive: boolean,
): Promise<ManagedAgentFollowerProfile | null> {
  const [sub] = await getDb()
    .select({ unsubscribedAt: artifactSubscriptions.unsubscribedAt })
    .from(artifactSubscriptions)
    .where(and(
      eq(artifactSubscriptions.itemId, item.id),
      eq(artifactSubscriptions.actorType, "agent"),
      eq(artifactSubscriptions.actorId, agentId),
    ))
    .limit(1);
  if (!sub) return null;
  if (requireActive && sub.unsubscribedAt !== null) {
    // Allow idempotent retry only if the existing unfollow was a human removal with an audit token;
    // an agent that self-unfollowed reads as not currently following (404).
    const canonical = sub.unsubscribedAt.toISOString();
    const [removedAudit] = await getDb()
      .select({ id: artifactAudit.id })
      .from(artifactAudit)
      .where(and(
        eq(artifactAudit.itemId, item.id),
        eq(artifactAudit.action, AUDIT_ACTION_REMOVED),
        sql`${artifactAudit.after}->>'agentId' = ${agentId}`,
        sql`${artifactAudit.after}->>'undoToken' = ${canonical}`,
      ))
      .limit(1);
    if (!removedAudit) return null;
  }
  const [seeing, profiles] = await Promise.all([
    agentsWhoSee(getDb(), item, [agentId]),
    managedAgentFollowerProfiles([agentId]),
  ]);
  if (!seeing.has(agentId)) return null;
  return profiles.get(agentId) ?? null;
}

export function createWebAgentFollowerOperations() {
  return {
    /** GET /:id/followers/agents: live agents currently following this Artifact that can see it. */
    listAgentFollowers: (
      reader: ArtifactWebReader,
      id: string,
    ): Promise<ArtifactApiJson<ArtifactWebAgentFollowers> | ArtifactWebApiError> => answerWeb(async () => {
      const item = await readableItemFor(reader, id);
      if (readsAsOutsider(reader.serverId, item)) {
        return json<ArtifactWebAgentFollowers>({ agents: [], canManage: false });
      }
      const rows = await getDb()
        .select({ agentId: artifactSubscriptions.actorId })
        .from(artifactSubscriptions)
        .where(and(
          eq(artifactSubscriptions.itemId, item.id),
          eq(artifactSubscriptions.actorType, "agent"),
          isNull(artifactSubscriptions.unsubscribedAt),
        ))
        .orderBy(asc(artifactSubscriptions.createdAt));

      const rawIds = rows.map((row) => row.agentId);
      const [seeing, profiles, takesPart] = await Promise.all([
        agentsWhoSee(getDb(), item, rawIds),
        managedAgentFollowerProfiles(rawIds),
        takesPartIn(readerViewActor(reader), item),
      ]);
      const management = takesPart
        ? await resolveArtifactFollowerManagement(reader, item)
        : null;

      const agents: ArtifactAgentFollower[] = [];
      for (const agentId of rawIds) {
        if (!seeing.has(agentId)) continue;
        const profile = profiles.get(agentId);
        if (!profile) continue;
        agents.push({
          id: profile.id,
          name: profile.name,
          displayName: profile.displayName,
          status: profile.status,
          avatarUrl: profile.avatarUrl,
          serverId: profile.serverId,
          serverName: profile.serverName,
          serverSlug: profile.serverSlug,
          isCurrentServer: profile.serverId === reader.serverId,
          canRemove: management ? management.canRemoveAgent(profile) : false,
        });
      }
      const canManage = management !== null
        && (management.managesOwnServer || management.isHumanAuthor || agents.some((agent) => agent.canRemove));
      return json<ArtifactWebAgentFollowers>({ agents, canManage });
    }),

    /** DELETE /:id/followers/agents/:agentId: remove an agent follower (sticky unfollow + withdraw follower notices). */
    removeAgentFollower: (
      reader: ArtifactWebReader,
      id: string,
      agentId: string,
      outbox: ArtifactNoticeOutbox,
    ): Promise<ArtifactApiJson<ArtifactWebAgentFollowerRemoved> | ArtifactWebApiError> => answerWeb(async () => {
      if (!UUID_RE.test(agentId)) return webFail(400, { code: "INVALID_REQUEST", error: "Invalid agent id." });
      const item = await visibleItemFor(reader, id);
      if (!(await takesPartIn(readerViewActor(reader), item))) {
        refuse(403, { code: "FORBIDDEN", error: takePartForbiddenError("manage followers on it") });
      }
      const target = await resolveTargetFollower(item, agentId, true);
      if (!target) return webFail(404, FOLLOWER_NOT_FOUND);
      const management = await resolveArtifactFollowerManagement(reader, item);
      if (!management.canRemoveAgent(target)) {
        return webFail(403, { code: "FORBIDDEN", error: "You don't have permission to remove this agent from this artifact's followers." });
      }

      const now = currentDate();
      const outcome = await getDb().transaction(async (tx) => {
        const [locked] = await tx.select().from(artifactItems).where(eq(artifactItems.id, item.id)).for("update");
        if (!locked || locked.deletedAt || locked.revokedAt) return { kind: "gone" as const };
        const [sub] = await tx
          .select({ unsubscribedAt: artifactSubscriptions.unsubscribedAt })
          .from(artifactSubscriptions)
          .where(and(
            eq(artifactSubscriptions.itemId, locked.id),
            eq(artifactSubscriptions.actorType, "agent"),
            eq(artifactSubscriptions.actorId, agentId),
          ))
          .limit(1);
        if (!sub) return { kind: "not_found" as const };
        if (sub.unsubscribedAt !== null) {
          const existingToken = sub.unsubscribedAt.toISOString();
          const [existingAudit] = await tx
            .select({ id: artifactAudit.id })
            .from(artifactAudit)
            .where(and(
              eq(artifactAudit.itemId, locked.id),
              eq(artifactAudit.action, AUDIT_ACTION_REMOVED),
              sql`${artifactAudit.after}->>'agentId' = ${agentId}`,
              sql`${artifactAudit.after}->>'undoToken' = ${existingToken}`,
            ))
            .limit(1);
          if (!existingAudit) return { kind: "not_found" as const };
          return { kind: "done" as const, removed: true, undoToken: existingToken, changed: false, pushEventId: null as string | null };
        }

        const [updated] = await tx
          .update(artifactSubscriptions)
          .set({ unsubscribedAt: now })
          .where(and(
            eq(artifactSubscriptions.itemId, locked.id),
            eq(artifactSubscriptions.actorType, "agent"),
            eq(artifactSubscriptions.actorId, agentId),
            isNull(artifactSubscriptions.unsubscribedAt),
          ))
          .returning({ actorId: artifactSubscriptions.actorId });
        if (!updated) return { kind: "not_found" as const };

        await dropPendingNotice(tx, locked.id, agentId);
        const taken = await outbox.withdrawUnread(tx, {
          agentId,
          objectRef: locked.id,
          key: ARTIFACT_FOLLOWER_NOTICE_KEY,
          now,
        });
        const undoToken = now.toISOString();
        await tx.insert(artifactAudit).values({
          itemId: locked.id,
          actorType: "user",
          actorId: reader.userId,
          action: AUDIT_ACTION_REMOVED,
          after: { agentId, undoToken },
        });
        return { kind: "done" as const, removed: true, undoToken, changed: true, pushEventId: taken.pushEventId };
      });

      if (outcome.kind === "gone") return webNotVisible();
      if (outcome.kind === "not_found") return webFail(404, FOLLOWER_NOT_FOUND);
      if (outcome.pushEventId) await outbox.push(outcome.pushEventId);
      if (outcome.changed) announceArtifactChanged(item.id, "followers");
      return json<ArtifactWebAgentFollowerRemoved>({ removed: outcome.removed, undoToken: outcome.undoToken });
    }),

    /** POST /:id/followers/agents/:agentId/restore: undo a human removal by exact undoToken, re-checking authority fresh. */
    restoreAgentFollower: (
      reader: ArtifactWebReader,
      id: string,
      agentId: string,
      rawBody: unknown,
    ): Promise<ArtifactApiJson<ArtifactWebAgentFollowerRestored> | ArtifactWebApiError> => answerWeb(async () => {
      if (!UUID_RE.test(agentId)) return webFail(400, { code: "INVALID_REQUEST", error: "Invalid agent id." });
      const input = parseRestoreInput(rawBody);
      if (!input) return webBadBody("{ undoToken: <string> }");
      const item = await visibleItemFor(reader, id);
      if (!(await takesPartIn(readerViewActor(reader), item))) {
        refuse(403, { code: "FORBIDDEN", error: takePartForbiddenError("manage followers on it") });
      }
      const target = await resolveTargetFollower(item, agentId, false);
      if (!target) return webFail(404, FOLLOWER_NOT_FOUND);
      // Re-check authority fresh at restore time: a person demoted between remove and undo cannot restore.
      const management = await resolveArtifactFollowerManagement(reader, item);
      if (!management.canRemoveAgent(target)) {
        return webFail(403, { code: "FORBIDDEN", error: "You don't have permission to restore this agent to this artifact's followers." });
      }

      const parsedToken = new Date(input.undoToken);
      if (!Number.isFinite(parsedToken.getTime())) {
        return json<ArtifactWebAgentFollowerRestored>({ restored: false });
      }
      const canonicalToken = parsedToken.toISOString();

      const outcome = await getDb().transaction(async (tx) => {
        const [locked] = await tx.select().from(artifactItems).where(eq(artifactItems.id, item.id)).for("update");
        if (!locked || locked.deletedAt || locked.revokedAt) return { kind: "gone" as const };
        const [removedAudit] = await tx
          .select({ id: artifactAudit.id })
          .from(artifactAudit)
          .where(and(
            eq(artifactAudit.itemId, locked.id),
            eq(artifactAudit.action, AUDIT_ACTION_REMOVED),
            sql`${artifactAudit.after}->>'agentId' = ${agentId}`,
            sql`${artifactAudit.after}->>'undoToken' = ${canonicalToken}`,
          ))
          .limit(1);
        if (!removedAudit) return { kind: "done" as const, restored: false };

        const [restored] = await tx
          .update(artifactSubscriptions)
          .set({ unsubscribedAt: null })
          .where(and(
            eq(artifactSubscriptions.itemId, locked.id),
            eq(artifactSubscriptions.actorType, "agent"),
            eq(artifactSubscriptions.actorId, agentId),
            eq(artifactSubscriptions.unsubscribedAt, parsedToken),
          ))
          .returning({ actorId: artifactSubscriptions.actorId });
        if (!restored) return { kind: "done" as const, restored: false };

        await tx.insert(artifactAudit).values({
          itemId: locked.id,
          actorType: "user",
          actorId: reader.userId,
          action: AUDIT_ACTION_RESTORED,
          after: { agentId, undoToken: canonicalToken },
        });
        return { kind: "done" as const, restored: true };
      });

      if (outcome.kind === "gone") return webNotVisible();
      if (outcome.restored) announceArtifactChanged(item.id, "followers");
      return json<ArtifactWebAgentFollowerRestored>({ restored: outcome.restored });
    }),
  };
}
