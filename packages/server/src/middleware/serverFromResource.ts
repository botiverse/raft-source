import type { NextFunction, Request, Response } from "express";
import { and, eq, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { channels, jointChannels, messages, serverMembers, servers } from "../db/schema";
import { UUID_RE } from "../lib/messageId";
import { addTraceEvent, createTraceDbQueryTracer, traceMiddlewarePhase } from "../tracing/semanticTrace";

/**
 * The channel or message a person's request names in its path (or, for
 * `GET /messages/sync`, its `channel_id`), relative to the router's mount.
 */
export type ResourceRef = { kind: "channel" | "message"; id: string };

// Case-insensitive as Express matches routes.
const FIRST_SEGMENT = /^\/([^/]+)(?:\/|$)/;
const THREAD_FOLLOWERS = /^\/threads\/([^/]+)\/followers\//i;
const MESSAGES_CHANNEL = /^\/channel\/([^/]+)(?:\/|$)/i;
const MESSAGES_CONTEXT = /^\/context\/([^/]+)\/?$/i;
const MESSAGES_ITEM = /^\/([^/]+)\//;

function uuidRef(kind: ResourceRef["kind"], id: string | undefined): ResourceRef | null {
  return id && UUID_RE.test(id) ? { kind, id } : null;
}

/**
 * `/api/channels`: `/:id[/...]` names a channel, and so does
 * `/threads/:threadChannelId/followers/...`. Every other first segment is a
 * literal (`dm`, `inbox`, `saved`, ...), never a UUID: a server-scoped listing
 * or a write keyed by something else, which keeps the header.
 */
export function channelRouteResource(req: Pick<Request, "path" | "query">): ResourceRef | null {
  const thread = THREAD_FOLLOWERS.exec(req.path);
  if (thread) return uuidRef("channel", thread[1]);
  return uuidRef("channel", FIRST_SEGMENT.exec(req.path)?.[1]);
}

/**
 * `/api/messages`: `/channel/:channelId[/...]` and `/sync?channel_id=` name a
 * channel; `/:messageId/...` and `/context/:messageId` a message (a short id
 * on the context route is no UUID and keeps the header).
 */
export function messageRouteResource(req: Pick<Request, "path" | "query">): ResourceRef | null {
  const channel = MESSAGES_CHANNEL.exec(req.path);
  if (channel) return uuidRef("channel", channel[1]);
  if (/^\/sync\/?$/i.test(req.path)) {
    const channelId = req.query.channel_id;
    return typeof channelId === "string" ? uuidRef("channel", channelId) : null;
  }
  const context = MESSAGES_CONTEXT.exec(req.path);
  if (context) return uuidRef("message", context[1]);
  return uuidRef("message", MESSAGES_ITEM.exec(req.path)?.[1]);
}

/**
 * The server `resource` belongs to, if `userId` is a member of it, under the
 * conditions `requireServer` checks membership with (no joint storage, not
 * deleted). A message's server is its channel's.
 *
 * A joint channel's canonical stream, and a thread under it, has no one
 * server: each participant reads it through its own projection, chosen by the
 * header. It is joint storage in production, and kept on the header
 * explicitly too, whichever server its row names.
 */
async function memberServerOfResource(resource: ResourceRef, userId: string): Promise<string | null> {
  const db = getDb();
  const memberOf = and(
    eq(serverMembers.serverId, channels.serverId),
    eq(serverMembers.userId, userId),
  );
  const liveServer = and(eq(servers.id, channels.serverId), ne(servers.kind, "joint_storage"), isNull(servers.deletedAt));
  const notJointCanonical = notExists(db.select({ one: sql`1` }).from(jointChannels).where(or(
    eq(jointChannels.canonicalChannelId, channels.id),
    eq(jointChannels.canonicalChannelId, channels.parentChannelId),
  )));
  const query = createTraceDbQueryTracer("server_from_resource");
  const [row] = resource.kind === "channel"
    ? await query("channels.member_server_of_channel", async () => db.select({ serverId: channels.serverId })
      .from(channels)
      .innerJoin(serverMembers, memberOf)
      .innerJoin(servers, liveServer)
      .where(and(eq(channels.id, resource.id), notJointCanonical))
      .limit(1))
    : await query("messages.member_server_of_message", async () => db.select({ serverId: channels.serverId })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .innerJoin(serverMembers, memberOf)
      .innerJoin(servers, liveServer)
      .where(and(eq(messages.id, resource.id), notJointCanonical))
      .limit(1));
  return row?.serverId ?? null;
}

/**
 * A person's request on a channel or message takes its server from the
 * resource, not from X-Server-Id (#triage:#664, Tenny's direction in
 * #triage:bef892ae). Mounted ahead of `requireServer`.
 *
 * For a signed-in person the header only chose which server membership and
 * role are checked against; the boundary is "is this person a member of the
 * server the resource belongs to". So when they are, the header is set to that
 * server and `requireServer` checks membership against it as for any request;
 * the handlers then compute the role there, and their
 * `resource.serverId !== req.serverId` checks hold by construction (they stay
 * as the second check).
 *
 * Otherwise (no such resource, or a server they are not in) nothing changes:
 * the request goes on with the header it carried and gets the answer it got
 * before this step, byte for byte. No new refusal: telling "wrong server" apart
 * from "missing" would say that the id exists in a server they can't see.
 *
 * Only for a person's own sign-in. A personal assistant acting as its owner
 * (`assistantAsOwner.ts`) keeps the server its credential is bound to; agent,
 * Computer and app credentials never reach these routes as a person.
 */
export function serverFromResource(resourceOf: (req: Request) => ResourceRef | null): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, _res: Response, untracedNext: NextFunction) => {
    if (!req.userId || req.sessionScope === "assistant_as_owner" || req.viaAssistant) {
      untracedNext();
      return;
    }
    const resource = resourceOf(req);
    if (!resource) {
      untracedNext();
      return;
    }
    const next = traceMiddlewarePhase("server_from_resource", untracedNext);
    memberServerOfResource(resource, req.userId).then((serverId) => {
      const header = req.headers["x-server-id"];
      if (serverId && serverId !== header) {
        addTraceEvent("server_context.from_resource", { resource: resource.kind, header: header ? "other_server" : "absent" });
        req.headers["x-server-id"] = serverId;
      }
      next();
    }).catch(next);
  };
}

export const serverFromChannelResource = serverFromResource(channelRouteResource);
export const serverFromMessageResource = serverFromResource(messageRouteResource);
