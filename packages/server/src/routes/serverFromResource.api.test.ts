import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Request } from "express";
import { channels, messages, serverMembers, servers } from "../db/schema";
import { createMessage } from "../services/messageService";
import { seedJointChannel } from "../test/integration/jointFixture";
import { channelRouteResource, messageRouteResource, serverFromChannelResource, type ResourceRef } from "../middleware/serverFromResource";
import { createApiTest } from "../test/integration/apiTest";
import { createHttpClient } from "../test/integration/http";
import { channelRouter } from "./channels";
import { messageRouter } from "./messages";

/**
 * A person's channel and message routes take their server from the resource
 * (middleware/serverFromResource.ts, #triage:#664). Walks every route of the
 * two routers that names a channel or a message: for a person in server A
 * only, a resource in server B answers exactly what a missing id answers, with
 * the header naming A and with no header. A person in both servers reaches B's
 * resource with a stale header naming A, with B's role.
 */
const test = createApiTest();

type Mounted = { method: string; template: string; mount: "/api/channels" | "/api/messages" };

/** The routes as Express registered them (`router.stack`), one per method. */
function mountedRoutes(router: unknown, mount: Mounted["mount"]): Mounted[] {
  const stack = (router as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack;
  return stack.flatMap((layer) => layer.route
    ? Object.keys(layer.route.methods).filter((method) => method !== "_all").map((method) => ({ method: method.toUpperCase(), template: layer.route!.path, mount }))
    : []);
}

const CHANNEL_PARAMS = new Set(["id", "threadChannelId", "channelId"]);
const MESSAGE_PARAMS = new Set(["messageId"]);

/**
 * Routes with a channel or message id in the path that keep the header, each
 * with why. Everything else that names one must be resolved (the coverage
 * case below fails on a new route that is neither).
 */
const KEEPS_HEADER: ReadonlyMap<string, string> = new Map([
  ["DELETE /api/channels/saved/:messageId", "the person's own saved item; the handler reads no server"],
]);

type Ids = { channelId: string; messageId: string };
type RouteInput = { body?: (ids: Ids) => unknown; query?: string };
/**
 * A body or query for the routes that check their input before the resource,
 * so that every walked route reaches its resource check (asserted: 404).
 */
const INPUT: ReadonlyMap<string, RouteInput> = new Map<string, RouteInput>([
  ["POST /api/channels/threads/:threadChannelId/followers/agents/:agentId/restore", { body: () => ({ undoToken: "undo" }) }],
  ["POST /api/channels/:id/members/batch", { body: () => ({ userIds: [randomUUID()], agentIds: [] }) }],
  ["PATCH /api/channels/:id/members/:targetType/:memberId/role", { body: () => ({ role: "member" }) }],
  ["POST /api/channels/:id/threads", { body: (ids) => ({ parentMessageId: ids.messageId, content: "reply" }) }],
  ["POST /api/messages/:messageId/link-cards/read", { body: () => ({ view_instance_id: randomUUID(), capabilities: [], locale: "en" }) }],
  ["GET /api/messages/:messageId/reactions/actors", { query: "?emoji=%F0%9F%91%8D" }],
  ["POST /api/messages/:messageId/reactions", { body: () => ({ emoji: "👍" }) }],
  ["DELETE /api/messages/:messageId/reactions", { body: () => ({ emoji: "👍" }) }],
]);

function concretePath(route: Mounted, ids: Ids): string {
  return route.mount + route.template.replace(/:(\w+)/g, (_, name: string) =>
    CHANNEL_PARAMS.has(name) ? ids.channelId
      : MESSAGE_PARAMS.has(name) ? ids.messageId
        : name === "targetType" ? "user"
          : randomUUID());
}

function resolverFor(route: Mounted): (req: Pick<Request, "path" | "query">) => ResourceRef | null {
  return route.mount === "/api/channels" ? channelRouteResource : messageRouteResource;
}

function namesResource(template: string): boolean {
  return [...template.matchAll(/:(\w+)/g)].some(([, name]) => CHANNEL_PARAMS.has(name!) || MESSAGE_PARAMS.has(name!));
}

const ALL_ROUTES = [...mountedRoutes(channelRouter, "/api/channels"), ...mountedRoutes(messageRouter, "/api/messages")];
const key = (route: Mounted) => `${route.method} ${route.mount}${route.template}`;
const RESOURCE_ROUTES: Mounted[] = ALL_ROUTES.filter((route) => namesResource(route.template) && !KEEPS_HEADER.has(key(route)));

test("every channel/message route that names its resource is resolved from it; the rest keep the header", () => {
  const ids = { channelId: randomUUID(), messageId: randomUUID() };
  assert.ok(RESOURCE_ROUTES.length > 40, `walked ${RESOURCE_ROUTES.length} routes`);
  for (const route of ALL_ROUTES) {
    const path = concretePath(route, ids).slice(route.mount.length);
    const resolved = resolverFor(route)({ path, query: {} });
    if (RESOURCE_ROUTES.includes(route)) {
      // The first resource param in the path is the one resolved (`/:id/threads/:messageId` is the channel's).
      const first = [...route.template.matchAll(/:(\w+)/g)].map(([, name]) => name!).find((name) => CHANNEL_PARAMS.has(name) || MESSAGE_PARAMS.has(name))!;
      const expected: ResourceRef = CHANNEL_PARAMS.has(first) ? { kind: "channel", id: ids.channelId } : { kind: "message", id: ids.messageId };
      assert.deepEqual(resolved, expected, key(route));
    } else {
      assert.equal(resolved, null, `${key(route)} names no resource and must keep the header`);
    }
  }
  for (const stale of KEEPS_HEADER.keys()) assert.ok(ALL_ROUTES.some((route) => key(route) === stale), `stale entry ${stale}`);
  // The sync read names its channel in the query.
  assert.deepEqual(messageRouteResource({ path: "/sync", query: { channel_id: ids.channelId } }), { kind: "channel", id: ids.channelId });
  assert.equal(messageRouteResource({ path: "/sync", query: {} }), null);
  // Express matches routes regardless of case; so does the resolver.
  assert.deepEqual(messageRouteResource({ path: `/Channel/${ids.channelId}`, query: {} }), { kind: "channel", id: ids.channelId });
  assert.deepEqual(messageRouteResource({ path: "/SYNC", query: { channel_id: ids.channelId } }), { kind: "channel", id: ids.channelId });
  // A short id on the context route is no UUID: the header.
  assert.equal(messageRouteResource({ path: "/context/0123abcd", query: {} }), null);
});

async function answer(response: Response) {
  return { status: response.status, body: await response.text() };
}

/**
 * Every resource route plus the sync read, as `person` with the header naming
 * `serverA` and with none: `resource` answers exactly what a missing id does,
 * a 404 with the header (the route's own check) and requireServer's 400 without.
 */
async function walkAnswersAsMissing(baseUrl: string, person: { id: string }, serverA: { id: string }, resource: Ids, what: string) {
  const inA = createHttpClient(baseUrl).as(person, serverA);
  const noHeader = createHttpClient(baseUrl).as(person);
  const calls = [
    ...RESOURCE_ROUTES.map((route) => ({ name: key(route), method: route.method, path: (ids: Ids) => concretePath(route, ids) + (INPUT.get(key(route))?.query ?? "") })),
    { name: "GET /api/messages/sync?channel_id", method: "GET", path: (ids: Ids) => `/api/messages/sync?channel_id=${ids.channelId}` },
  ];
  for (const name of INPUT.keys()) assert.ok(calls.some((call) => call.name === name), `stale input ${name}`);
  for (const call of calls) {
    for (const [label, client] of [["header A", inA], ["no header", noHeader]] as const) {
      const send = (ids: Ids) => {
        const body = INPUT.get(call.name)?.body?.(ids) ?? {};
        return client.request(call.path(ids), {
          method: call.method,
          ...(call.method === "GET" ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
        });
      };
      const found = await answer(await send(resource));
      const missing = await answer(await send({ channelId: randomUUID(), messageId: randomUUID() }));
      assert.deepEqual(found, missing, `${call.name} (${label}): ${what} must answer as a missing one`);
      assert.equal(found.status, label === "header A" ? 404 : 400, `${call.name} (${label}): ${found.body}`);
    }
  }
}

test("a person in server A only: every resource route on server B's channel or message answers as for a missing id, with and without the header", async ({ app, db, seed }) => {
  const person = await seed.human();
  const ownerB = await seed.human();
  const serverA = await seed.server({ owner: person });
  const serverB = await seed.server({ owner: ownerB });
  const channelB = await seed.channel({ server: serverB, members: [ownerB] });
  const messageB = await seed.message({ channel: channelB, author: ownerB, content: "in B" });
  const [before] = await db.select().from(channels).where(eq(channels.id, channelB.id));

  await walkAnswersAsMissing(app.baseUrl, person, serverA, { channelId: channelB.id, messageId: messageB.id }, "B's resource");

  const [after] = await db.select().from(channels).where(eq(channels.id, channelB.id));
  assert.deepEqual(after, before, "B's channel is untouched");
  const [message] = await db.select({ id: messages.id }).from(messages).where(eq(messages.id, messageB.id));
  assert.ok(message, "B's message is still there");
});

test("a deleted server's channel, for someone whose membership row outlived it, answers as a missing one", async ({ app, db, seed }) => {
  const person = await seed.human();
  const serverA = await seed.server({ owner: person });
  const serverB = await seed.server({ owner: person });
  const channelB = await seed.channel({ server: serverB, members: [person] });
  const messageB = await seed.message({ channel: channelB, author: person, content: "in B" });
  // Deleting a server stamps deletedAt and keeps its server_members rows.
  await db.update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, serverB.id));

  await walkAnswersAsMissing(app.baseUrl, person, serverA, { channelId: channelB.id, messageId: messageB.id }, "a deleted server's resource");
});

test("a joint channel's canonical stream and its messages (the joint_storage server) answer as missing ones, even with a membership row there", async ({ app, db, seed }) => {
  const person = await seed.human();
  const hostOwner = await seed.human();
  const serverA = await seed.server({ owner: person });
  const host = await seed.server({ owner: hostOwner });
  const joint = await seedJointChannel({ name: "joint", serverIds: [host.id], createdByUserId: hostOwner.id });
  const message = await createMessage(joint.canonical.id, "user", hostOwner.id, "in the canonical stream");
  // No path writes one; seeded so the joint_storage condition (not the missing membership) is what keeps the header.
  await db.insert(serverMembers).values({ serverId: joint.canonical.serverId, userId: person.id, role: "member" });

  await walkAnswersAsMissing(app.baseUrl, person, serverA, { channelId: joint.canonical.id, messageId: message.id }, "a joint_storage resource");
});

test("a person in both servers reaches B's channel and message with a stale header naming A, and with none, as B's owner", async ({ app, db, seed }) => {
  const ownerA = await seed.human();
  const person = await seed.human();
  const serverA = await seed.server({ owner: ownerA, members: [person] });
  const serverB = await seed.server({ owner: person });
  const channelB = await seed.channel({ server: serverB, members: [person] });
  const messageB = await seed.message({ channel: channelB, author: person, content: "in B" });

  const stale = createHttpClient(app.baseUrl).as(person, serverA);
  for (const path of [
    `/api/channels/${channelB.id}`,
    `/api/channels/${channelB.id}/members`,
    `/api/messages/channel/${channelB.id}`,
    `/api/messages/sync?channel_id=${channelB.id}`,
    `/api/messages/context/${messageB.id}`,
  ]) {
    const response = await stale.get(path);
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  }
  const sync = await (await stale.get(`/api/messages/sync?channel_id=${channelB.id}`)).json() as Array<{ id: string }>;
  assert.ok(sync.some((row) => row.id === messageB.id), "the sync reads B's channel");

  const unnamed = await createHttpClient(app.baseUrl).as(person).get(`/api/channels/${channelB.id}`);
  assert.equal(unnamed.status, 200, "no header: the channel names its server");

  // The role is B's: archiving needs a channel admin, which B's owner is and A's plain member is not.
  const archived = await stale.request(`/api/channels/${channelB.id}/archive`, { method: "POST" });
  assert.equal(archived.status, 200, await archived.clone().text());
  const [row] = await db.select({ archivedAt: channels.archivedAt }).from(channels).where(eq(channels.id, channelB.id));
  assert.ok(row?.archivedAt, "archived");

  // A server-scoped listing still reads the header: A's channels, not B's.
  const listed = await (await stale.get("/api/channels")).json() as Array<{ id: string }>;
  assert.ok(!listed.some((channel) => channel.id === channelB.id), "the listing is A's");
});

test("a personal assistant acting as its owner keeps its credential's server: no lookup, the header as it was", async () => {
  const req = { userId: randomUUID(), sessionScope: "assistant_as_owner", viaAssistant: { agentId: "a", serverId: "s", actionKey: "k" },
    path: `/${randomUUID()}`, query: {}, headers: { "x-server-id": "assistant-server" } } as unknown as Request;
  let called = false;
  serverFromChannelResource(req, {} as never, () => { called = true; });
  assert.equal(called, true);
  assert.equal(req.headers["x-server-id"], "assistant-server");
});
