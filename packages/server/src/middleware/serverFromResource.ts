import type { NextFunction, Request, Response } from "express";
import { and, eq, isNull, ne, notExists, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { getDb } from "../db/index";
import { agents, channelAgents, channels, jointChannelServers, jointChannels, messages, serverMembers, servers, tasks } from "../db/schema";
import { isMessageShortId, UUID_RE } from "../lib/messageId";
import { addTraceEvent, createTraceDbQueryTracer, traceMiddlewarePhase } from "../tracing/semanticTrace";

/**
 * The one resource a person's request names, relative to the router's mount:
 * in its path, or for a few routes in its query or JSON body (each resolver
 * below lists which). `context_channel` is the conversation a short-id
 * `GET /messages/context/:shortId?channelId=` is looked up in (see
 * `memberServerOfResource` for how it differs from `channel`).
 */
export type ResourceRef = { kind: "channel" | "message" | "agent" | "task" | "context_channel"; id: string };

/** What the resolvers read: never anything a route sets. */
export type ResourceRequest = Pick<Request, "method" | "path" | "query" | "body">;

// Case-insensitive as Express matches routes.
const FIRST_SEGMENT = /^\/([^/]+)(?:\/|$)/;
const THREAD_FOLLOWERS = /^\/threads\/([^/]+)\/followers\//i;
const MESSAGES_CHANNEL = /^\/channel\/([^/]+)(?:\/|$)/i;
const MESSAGES_CONTEXT = /^\/context\/([^/]+)\/?$/i;
const MESSAGES_ITEM = /^\/([^/]+)(?:\/|$)/;
const TASKS_CHANNEL = /^\/channel\/([^/]+)(?:\/|$)/i;
const ROOT = /^\/?$/;
const SAVED = /^\/saved\/?$/i;

function uuidRef(kind: ResourceRef["kind"], id: unknown): ResourceRef | null {
  return typeof id === "string" && UUID_RE.test(id) ? { kind, id } : null;
}

/** A JSON body's string field (the global `express.json()` parsed it before these mounts). */
function bodyField(req: ResourceRequest, field: string): unknown {
  const body: unknown = req.body;
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>)[field] : undefined;
}

/**
 * `POST /` on `/api/messages` and `/api/v2/messages` (sending a message):
 * the body's `channelId` is the conversation it is posted in, and the one
 * resource the route acts on (its attachments are checked against it).
 */
function sentMessageChannel(req: ResourceRequest): ResourceRef | null {
  return req.method === "POST" && ROOT.test(req.path) ? uuidRef("channel", bodyField(req, "channelId")) : null;
}

/**
 * `/api/channels`: `/:id[/...]` names a channel, and so does
 * `/threads/:threadChannelId/followers/...`. `POST /saved` names the message
 * it saves in its body (`messageId`): the saved row is kept under the
 * message's server. Every other first segment is a literal (`dm`, `inbox`,
 * `saved`, ...), never a UUID: a server-scoped listing or a write keyed by
 * something else, which keeps the header. `POST /inbox/done` and
 * `/inbox/undone` name a channel in the body too but are left out: they
 * already read the channel's own server themselves.
 */
export function channelRouteResource(req: ResourceRequest): ResourceRef | null {
  if (req.method === "POST" && SAVED.test(req.path)) return uuidRef("message", bodyField(req, "messageId"));
  const thread = THREAD_FOLLOWERS.exec(req.path);
  if (thread) return uuidRef("channel", thread[1]);
  return uuidRef("channel", FIRST_SEGMENT.exec(req.path)?.[1]);
}

/**
 * `/api/messages`: `/channel/:channelId[/...]` and `/sync?channel_id=` name a
 * channel; `/:messageId/...` and `/context/:messageId` a message; sending
 * (`POST /`) the body's `channelId`. A short id on the context route names
 * no message on its own: it is looked up in its `channelId` query's
 * conversation, which is then the resource (`context_channel`); without one
 * it keeps the header. `POST /forward` (several sources and destinations)
 * and `/mention-actions/execute` (resolution ids) name no one resource and
 * keep the header.
 */
export function messageRouteResource(req: ResourceRequest): ResourceRef | null {
  const sent = sentMessageChannel(req);
  if (sent) return sent;
  const channel = MESSAGES_CHANNEL.exec(req.path);
  if (channel) return uuidRef("channel", channel[1]);
  if (/^\/sync\/?$/i.test(req.path)) return uuidRef("channel", req.query.channel_id);
  const context = MESSAGES_CONTEXT.exec(req.path);
  if (context) {
    return context[1] && isMessageShortId(context[1])
      ? uuidRef("context_channel", req.query.channelId)
      : uuidRef("message", context[1]);
  }
  return uuidRef("message", MESSAGES_ITEM.exec(req.path)?.[1]);
}

/** `/api/v2/messages`: its one route, sending (`POST /`, the body's `channelId`). */
export function messageV2RouteResource(req: ResourceRequest): ResourceRef | null {
  return sentMessageChannel(req);
}

/**
 * `/api/agents`: `/:id[/...]` names an agent (every by-id route, View
 * Context's `/:id/messages/:messageId/context` included: the agent is whose
 * context is read). `/`, `/archived` and the other literals are server
 * listings and keep the header.
 */
export function agentRouteResource(req: ResourceRequest): ResourceRef | null {
  return uuidRef("agent", FIRST_SEGMENT.exec(req.path)?.[1]);
}

/**
 * `/api/tasks`: `/channel/:channelId[/...]` names a channel (the board, a
 * task by number, creating tasks), `/:taskId[/...]` a task. `/server/...`
 * (the server's board and metrics) keeps the header, and so does
 * `POST /convert-message` (body `messageId`): refused under task v2 for every
 * message, it is kept only so older clients show that refusal.
 */
export function taskRouteResource(req: ResourceRequest): ResourceRef | null {
  const channel = TASKS_CHANNEL.exec(req.path);
  if (channel) return uuidRef("channel", channel[1]);
  return uuidRef("task", FIRST_SEGMENT.exec(req.path)?.[1]);
}

/**
 * The server `resource` belongs to, if `userId` is a member of it, under the
 * conditions `requireServer` checks membership with (no joint storage, not
 * deleted). A message's and a task's server is its channel's; an agent's its
 * own row's (a deleted agent's too: its archive routes act on it).
 *
 * A joint channel's canonical stream, and a thread under it, has no one
 * server: each participant reads it through its own projection, chosen by the
 * header. It is joint storage in production, and kept on the header
 * explicitly too, whichever server its row names. A joint task lives there.
 *
 * A Guest of the agent's server keeps the header too: every agent operation
 * route refuses a Guest with 403 whatever the id names, so taking the agent's
 * server would tell a Guest's "that server's agent" (403) from "no such
 * agent" (the header's 404). With the header they get that server's answer
 * only when they name it, as before.
 *
 * An agent in a joint conversation (a member of a channel a
 * joint_channel_servers row names) keeps the header too: another
 * participating server shows it as a peer through its own joint profile
 * (GET /agents/:id, `toJointAgentProfile`), chosen by the header, and a
 * person in both servers would otherwise get the home server's view there.
 *
 * `context_channel` also keeps the header for a joint conversation's face
 * (a channel or thread a joint_channel_servers row names, or a thread under
 * one): a permalink keeps the id of the server it was copied in, and the
 * context route maps it onto the header's server's own face of the same
 * conversation (the web asks each of the person's servers in turn,
 * otherServerMessageLink.ts). Taking the face's server would answer every ask
 * from that one server.
 */
async function memberServerOfResource(resource: ResourceRef, userId: string): Promise<string | null> {
  const db = getDb();
  const memberOf = (serverId: PgColumn) => and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId));
  const liveServer = (serverId: PgColumn) => and(eq(servers.id, serverId), ne(servers.kind, "joint_storage"), isNull(servers.deletedAt));
  const notJointCanonical = notExists(db.select({ one: sql`1` }).from(jointChannels).where(or(
    eq(jointChannels.canonicalChannelId, channels.id),
    eq(jointChannels.canonicalChannelId, channels.parentChannelId),
  )));
  const notJointFace = notExists(db.select({ one: sql`1` }).from(jointChannelServers).where(or(
    eq(jointChannelServers.localChannelId, channels.id),
    eq(jointChannelServers.localChannelId, channels.parentChannelId),
  )));
  const notInJointConversation = notExists(db.select({ one: sql`1` }).from(channelAgents)
    .innerJoin(jointChannelServers, eq(jointChannelServers.localChannelId, channelAgents.channelId))
    .where(eq(channelAgents.agentId, agents.id)));
  const query = createTraceDbQueryTracer("server_from_resource");
  const channelServer = (queryName: string, where: SQL | undefined) => query(queryName, async () => db.select({ serverId: channels.serverId })
    .from(channels)
    .innerJoin(serverMembers, memberOf(channels.serverId))
    .innerJoin(servers, liveServer(channels.serverId))
    .where(and(where, notJointCanonical))
    .limit(1));
  const [row] = await (() => {
    switch (resource.kind) {
      case "channel":
        return channelServer("channels.member_server_of_channel", eq(channels.id, resource.id));
      case "context_channel":
        return channelServer("channels.member_server_of_context_channel", and(eq(channels.id, resource.id), notJointFace));
      case "message":
        return query("messages.member_server_of_message", async () => db.select({ serverId: channels.serverId })
          .from(messages)
          .innerJoin(channels, eq(channels.id, messages.channelId))
          .innerJoin(serverMembers, memberOf(channels.serverId))
          .innerJoin(servers, liveServer(channels.serverId))
          .where(and(eq(messages.id, resource.id), notJointCanonical))
          .limit(1));
      case "task":
        return query("tasks.member_server_of_task", async () => db.select({ serverId: channels.serverId })
          .from(tasks)
          .innerJoin(channels, eq(channels.id, tasks.channelId))
          .innerJoin(serverMembers, memberOf(channels.serverId))
          .innerJoin(servers, liveServer(channels.serverId))
          .where(and(eq(tasks.id, resource.id), notJointCanonical))
          .limit(1));
      case "agent":
        return query("agents.member_server_of_agent", async () => db.select({ serverId: agents.serverId })
          .from(agents)
          .innerJoin(serverMembers, and(memberOf(agents.serverId), ne(serverMembers.role, "guest")))
          .innerJoin(servers, liveServer(agents.serverId))
          .where(and(eq(agents.id, resource.id), notInJointConversation))
          .limit(1));
    }
  })();
  return row?.serverId ?? null;
}

/**
 * A person's request on a channel, message, agent or task takes its server
 * from the resource, not from X-Server-Id (#triage:#664, Tenny's direction in
 * #triage:bef892ae). Mounted ahead of `requireServer` on `/api/channels`,
 * `/api/messages`, `/api/v2/messages`, `/api/agents` and `/api/tasks`.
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
 * Every named resource is looked up, whatever the header says: no cache (an
 * answer kept from before a removal would be stale) and no "header already
 * matches" shortcut (that is only known after the lookup).
 *
 * Only for a person's own sign-in: agent, Computer and app credentials never
 * reach these routes as a person.
 */
export function serverFromResource(resourceOf: (req: ResourceRequest) => ResourceRef | null): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, _res: Response, untracedNext: NextFunction) => {
    if (!req.userId) {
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
export const serverFromMessageV2Resource = serverFromResource(messageV2RouteResource);
export const serverFromAgentResource = serverFromResource(agentRouteResource);
export const serverFromTaskResource = serverFromResource(taskRouteResource);
