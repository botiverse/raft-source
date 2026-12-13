import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import type { Request } from "express";
import { afterEach, beforeEach, vi } from "vitest";
import { agents, channels, messages, oauthAccessTokens, oauthAppPermissionRevisions, oauthClientInstalls, oauthClients, serverMembers, servers, tasks, userChannelReadCursors } from "../db/schema";
import { signAccessToken } from "../middleware/auth";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { addHuman, getOrCreateThreadForChannel } from "../services/channelService";
import { attachComputer } from "../services/computerCredentialService";
import { registerMachine } from "../services/machineService";
import { createOAuthClient, hashSecret } from "../services/oauthService";
import { proofForDeviceLogin } from "../services/sessionIssueGate";
import { createSession } from "../services/sessionService";
import { signInForTest } from "../test/integration/credentials";
import { createMessage } from "../services/messageService";
import { createAgent } from "../services/agentService";
import { AGENT_API_KEY_HMAC_SECRET_ENV, mintAgentCredential } from "../services/agentCredentialService";
import * as taskService from "../services/taskService";
import { fillJointMembersFromChannelHumans } from "../test/jointMemberFill";
import { seedJointChannel } from "../test/integration/jointFixture";
import { seedBoundGuest, seedStrayGuestChannelRow } from "../test/guestFixture";
import {
  agentRouteResource,
  channelRouteResource,
  messageRouteResource,
  messageV2RouteResource,
  serverFromMessageResource,
  serverFromMessageV2Resource,
  taskRouteResource,
  type ResourceRef,
  type ResourceRequest,
} from "../middleware/serverFromResource";
import { createApiTest } from "../test/integration/apiTest";
import { createHttpClient } from "../test/integration/http";
import type { createSeed } from "../test/integration/seed";
import { waitForRequestSpans } from "../test/handlerTraceEvents";
import { agentRouter } from "./agents";
import { channelRouter } from "./channels";
import { messageRouter } from "./messages";
import { taskRouter } from "./tasks";

/**
 * A person's channel, message, agent and task routes take their server from
 * the resource (middleware/serverFromResource.ts, #triage:#664). Walks every
 * route of the four routers that names one of them in its path, plus the
 * routes that name one in the body or query: for a person in server A only, a
 * resource in server B answers exactly what a missing id answers, with the
 * header naming A and with no header. A person in both servers reaches B's
 * resource with a stale header naming A, with B's role. On the send routes, a
 * credential that is not a person's own sign-in (agent, assistant, App,
 * Computer, machine, device login) keeps the refusal it got before, and after
 * the rewrite every check (membership, Guest) is the channel's server's.
 */
const test = createApiTest();

beforeEach(() => {
  vi.stubEnv(AGENT_API_KEY_HMAC_SECRET_ENV, "agent-api-key-hmac-test-secret-0123456789");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type Mount = "/api/channels" | "/api/messages" | "/api/agents" | "/api/tasks";
type Mounted = { method: string; template: string; mount: Mount };
type Kind = ResourceRef["kind"];

/** The routes as Express registered them (`router.stack`), one per method. */
function mountedRoutes(router: unknown, mount: Mount): Mounted[] {
  const stack = (router as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack;
  return stack.flatMap((layer) => layer.route
    ? Object.keys(layer.route.methods).filter((method) => method !== "_all").map((method) => ({ method: method.toUpperCase(), template: layer.route!.path, mount }))
    : []);
}

/**
 * Which path params name a resource, per mount (`:id` is a channel under
 * /api/channels and an agent under /api/agents; `:taskId` under /api/agents
 * is a subagent run, not a task; `:messageId` there is read in the agent's
 * context and the agent is the resource).
 */
const PARAMS: Readonly<Record<Mount, Readonly<Record<string, Kind>>>> = {
  "/api/channels": { id: "channel", threadChannelId: "channel", channelId: "channel", messageId: "message" },
  "/api/messages": { channelId: "channel", messageId: "message" },
  "/api/agents": { id: "agent" },
  "/api/tasks": { channelId: "channel", taskId: "task" },
};

/**
 * Routes with a resource id in the path that keep the header, each with why.
 * Everything else that names one must be resolved (the coverage case below
 * fails on a new route that is neither).
 */
const KEEPS_HEADER: ReadonlyMap<string, string> = new Map([
  ["DELETE /api/channels/saved/:messageId", "the person's own saved item; the handler reads no server"],
]);

type Ids = { channelId: string; messageId: string; agentId: string; taskId: string };
const idOf = (ids: Ids, kind: Kind): string => kind === "message" ? ids.messageId
  : kind === "agent" ? ids.agentId
    : kind === "task" ? ids.taskId
      : ids.channelId;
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
  ["POST /api/agents/:id/failed-turns/:turnId/retry", { body: (ids) => ({ channelId: ids.channelId }) }],
]);

/**
 * Routes that name their resource in the JSON body or the query, each with
 * the resource it names (the resolver case checks the resolver agrees).
 */
type Call = { name: string; method: string; path: (ids: Ids) => string; body?: (ids: Ids) => unknown; resource?: Kind };
const NON_PATH_CALLS: readonly Call[] = [
  { name: "GET /api/messages/sync?channel_id", method: "GET", path: (ids) => `/api/messages/sync?channel_id=${ids.channelId}`, resource: "channel" },
  { name: "POST /api/messages {channelId}", method: "POST", path: () => "/api/messages", body: (ids) => ({ channelId: ids.channelId, content: "hi" }), resource: "channel" },
  { name: "POST /api/v2/messages {channelId}", method: "POST", path: () => "/api/v2/messages", body: (ids) => ({ channelId: ids.channelId, content: "hi" }), resource: "channel" },
  { name: "POST /api/channels/saved {messageId}", method: "POST", path: () => "/api/channels/saved", body: (ids) => ({ messageId: ids.messageId }), resource: "message" },
  // A short id is looked up in the asked conversation, which is the resource.
  { name: "GET /api/messages/context/:shortId?channelId", method: "GET", path: (ids) => `/api/messages/context/${ids.messageId.slice(0, 8)}?channelId=${ids.channelId}`, resource: "context_channel" },
];

function concretePath(route: Mounted, ids: Ids): string {
  return route.mount + route.template.replace(/:(\w+)/g, (_, name: string) => {
    const kind = PARAMS[route.mount][name];
    if (kind) return idOf(ids, kind);
    if (name === "targetType") return "user";
    if (name === "taskNumber") return "1";
    if (route.mount === "/api/agents" && name === "messageId") return ids.messageId;
    return randomUUID();
  });
}

const RESOLVERS: Readonly<Record<Mount, (req: ResourceRequest) => ResourceRef | null>> = {
  "/api/channels": channelRouteResource,
  "/api/messages": messageRouteResource,
  "/api/agents": agentRouteResource,
  "/api/tasks": taskRouteResource,
};

const firstResourceParam = (route: Mounted) => [...route.template.matchAll(/:(\w+)/g)].map(([, name]) => PARAMS[route.mount][name!]).find(Boolean);

const ALL_ROUTES = [
  ...mountedRoutes(channelRouter, "/api/channels"),
  ...mountedRoutes(messageRouter, "/api/messages"),
  ...mountedRoutes(agentRouter, "/api/agents"),
  ...mountedRoutes(taskRouter, "/api/tasks"),
];
const key = (route: Mounted) => `${route.method} ${route.mount}${route.template}`;
const RESOURCE_ROUTES: Mounted[] = ALL_ROUTES.filter((route) => firstResourceParam(route) && !KEEPS_HEADER.has(key(route)));

const freshIds = (): Ids => ({ channelId: randomUUID(), messageId: randomUUID(), agentId: randomUUID(), taskId: randomUUID() });

test("every channel/message/agent/task route that names its resource is resolved from it; the rest keep the header", () => {
  const ids = freshIds();
  for (const mount of Object.keys(PARAMS) as Mount[]) {
    assert.ok(RESOURCE_ROUTES.filter((route) => route.mount === mount).length >= 5, `${mount}: walked ${RESOURCE_ROUTES.length} routes`);
  }
  for (const route of ALL_ROUTES) {
    const path = concretePath(route, ids).slice(route.mount.length);
    const resolved = RESOLVERS[route.mount]({ method: route.method, path, query: {}, body: {} });
    if (RESOURCE_ROUTES.includes(route)) {
      // The first resource param in the path is the one resolved (`/:id/threads/:messageId` is the channel's).
      const kind = firstResourceParam(route)!;
      assert.deepEqual(resolved, { kind, id: idOf(ids, kind) }, key(route));
    } else {
      assert.equal(resolved, null, `${key(route)} names no resource and must keep the header`);
    }
  }
  for (const stale of KEEPS_HEADER.keys()) assert.ok(ALL_ROUTES.some((route) => key(route) === stale), `stale entry ${stale}`);
  // Body and query: each names what NON_PATH_CALLS says.
  const req = (method: string, path: string, query: Record<string, string>, body: unknown = {}) => ({ method, path, query, body });
  assert.deepEqual(messageRouteResource(req("GET", "/sync", { channel_id: ids.channelId })), { kind: "channel", id: ids.channelId });
  assert.equal(messageRouteResource(req("GET", "/sync", {})), null);
  assert.deepEqual(messageRouteResource(req("POST", "/", {}, { channelId: ids.channelId })), { kind: "channel", id: ids.channelId });
  assert.deepEqual(messageV2RouteResource(req("POST", "/", {}, { channelId: ids.channelId })), { kind: "channel", id: ids.channelId });
  assert.deepEqual(channelRouteResource(req("POST", "/saved", {}, { messageId: ids.messageId })), { kind: "message", id: ids.messageId });
  assert.deepEqual(messageRouteResource(req("GET", "/context/0123abcd", { channelId: ids.channelId })), { kind: "context_channel", id: ids.channelId });
  // Not a send, not a save, no id, or an id that is no UUID: the header.
  assert.equal(messageRouteResource(req("GET", "/", {}, { channelId: ids.channelId })), null);
  assert.equal(messageRouteResource(req("POST", "/", {}, { channelId: "general" })), null);
  assert.equal(messageRouteResource(req("POST", "/", {}, [ids.channelId])), null);
  assert.equal(channelRouteResource(req("GET", "/saved", {}, { messageId: ids.messageId })), null);
  assert.equal(messageRouteResource(req("POST", "/forward", {}, { channelId: ids.channelId, sourceMessageIds: [ids.messageId] })), null);
  assert.equal(taskRouteResource(req("POST", "/convert-message", {}, { messageId: ids.messageId })), null);
  assert.equal(channelRouteResource(req("POST", "/inbox/done", {}, { channelId: ids.channelId })), null);
  // Express matches routes regardless of case; so does the resolver.
  assert.deepEqual(messageRouteResource(req("GET", `/Channel/${ids.channelId}`, {})), { kind: "channel", id: ids.channelId });
  assert.deepEqual(messageRouteResource(req("GET", "/SYNC", { channel_id: ids.channelId })), { kind: "channel", id: ids.channelId });
  assert.deepEqual(taskRouteResource(req("GET", `/CHANNEL/${ids.channelId}`, {})), { kind: "channel", id: ids.channelId });
  assert.deepEqual(channelRouteResource(req("POST", "/SAVED", {}, { messageId: ids.messageId })), { kind: "message", id: ids.messageId });
  // A short id on the context route with no conversation asked: the header.
  assert.equal(messageRouteResource(req("GET", "/context/0123abcd", {})), null);
});

async function answer(response: Response) {
  return { status: response.status, body: await response.text() };
}

/**
 * Every resource route plus the body/query ones, as `person` with the header
 * naming `serverA` and with none: `resource` answers exactly what a missing
 * id does, a 404 with the header (the route's own check) and requireServer's
 * 400 without.
 */
async function walkAnswersAsMissing(baseUrl: string, person: { id: string }, serverA: { id: string }, resource: Ids, what: string, only?: ReadonlySet<Kind>) {
  const inA = createHttpClient(baseUrl).as(person, serverA);
  const noHeader = createHttpClient(baseUrl).as(person);
  const calls: Call[] = [
    ...RESOURCE_ROUTES.map((route) => ({
      name: key(route),
      method: route.method,
      path: (ids: Ids) => concretePath(route, ids) + (INPUT.get(key(route))?.query ?? ""),
      body: INPUT.get(key(route))?.body,
      resource: firstResourceParam(route),
    })),
    ...NON_PATH_CALLS,
  ].filter((call) => !only || only.has(call.resource!));
  for (const name of INPUT.keys()) assert.ok(RESOURCE_ROUTES.some((route) => key(route) === name), `stale input ${name}`);
  const wrongStatus: string[] = [];
  for (const call of calls) {
    for (const [label, client] of [["header A", inA], ["no header", noHeader]] as const) {
      const send = (ids: Ids) => client.request(call.path(ids), {
        method: call.method,
        ...(call.method === "GET" ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(call.body?.(ids) ?? {}) }),
      });
      // A body that echoes the request path (the unsupported-route 404) names the id asked: compared without it.
      const unnamed = (ids: Ids, got: { status: number; body: string }) => ({ ...got, body: Object.values(ids).reduce((body, id) => body.replaceAll(id, "<id>"), got.body) });
      const missingIds = freshIds();
      const found = unnamed(resource, await answer(await send(resource)));
      const missing = unnamed(missingIds, await answer(await send(missingIds)));
      assert.deepEqual(found, missing, `${call.name} (${label}): ${what} must answer as a missing one`);
      if (found.status !== (label === "header A" ? 404 : 400)) wrongStatus.push(`${call.name} (${label}): ${found.status} ${found.body}`);
    }
  }
  // Every walked route reached its resource check (else add its INPUT).
  assert.deepEqual(wrongStatus, []);
}

/** A channel, message, agent and task in `server`, made by `owner`. */
type Seed = ReturnType<typeof createSeed>;
async function seedResources(seed: Seed, server: Parameters<Seed["channel"]>[0]["server"], owner: Parameters<Seed["message"]>[0]["author"]) {
  const channel = await seed.channel({ server, members: [owner] });
  const message = await seed.message({ channel, author: owner, content: "in B" });
  const agent = await createAgent(server.id, `sfr-${randomUUID().slice(0, 8)}`, { runtime: "external", model: "external" });
  const { tasks: [task] } = await taskService.createTasks(channel.id, "user", owner.id, [{ title: "B's task" }], { initiatingServerId: server.id });
  return { channel, message, agent, task: task!, ids: { channelId: channel.id, messageId: message.id, agentId: agent.id, taskId: task!.id } };
}

test("a person in server A only: every resource route on server B's channel, message, agent or task answers as for a missing id, with and without the header", async ({ app, db, seed }) => {
  const person = await seed.human();
  const ownerB = await seed.human();
  const serverA = await seed.server({ owner: person });
  const serverB = await seed.server({ owner: ownerB });
  const b = await seedResources(seed, serverB, ownerB);
  const [before] = await db.select().from(channels).where(eq(channels.id, b.channel.id));
  const [agentBefore] = await db.select().from(agents).where(eq(agents.id, b.agent.id));
  const [taskBefore] = await db.select().from(tasks).where(eq(tasks.id, b.task.id));

  await walkAnswersAsMissing(app.baseUrl, person, serverA, b.ids, "B's resource");

  const [after] = await db.select().from(channels).where(eq(channels.id, b.channel.id));
  assert.deepEqual(after, before, "B's channel is untouched");
  const [message] = await db.select({ id: messages.id }).from(messages).where(eq(messages.id, b.message.id));
  assert.ok(message, "B's message is still there");
  assert.deepEqual((await db.select().from(agents).where(eq(agents.id, b.agent.id)))[0], agentBefore, "B's agent is untouched");
  assert.deepEqual((await db.select().from(tasks).where(eq(tasks.id, b.task.id)))[0], taskBefore, "B's task is untouched");
});

test("a deleted server's resources, for someone whose membership row outlived it, answer as missing ones", async ({ app, db, seed }) => {
  const person = await seed.human();
  const serverA = await seed.server({ owner: person });
  const serverB = await seed.server({ owner: person });
  const b = await seedResources(seed, serverB, person);
  // Deleting a server stamps deletedAt and keeps its server_members rows.
  await db.update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, serverB.id));

  await walkAnswersAsMissing(app.baseUrl, person, serverA, b.ids, "a deleted server's resource");
});

test("a joint channel's canonical stream, its messages and tasks, and an agent row there (the joint_storage server) answer as missing ones, even with a membership row there", async ({ app, db, seed }) => {
  const person = await seed.human();
  const hostOwner = await seed.human();
  const serverA = await seed.server({ owner: person });
  const host = await seed.server({ owner: hostOwner });
  const joint = await seedJointChannel({ name: "joint", serverIds: [host.id], createdByUserId: hostOwner.id });
  const message = await createMessage(joint.canonical.id, "user", hostOwner.id, "in the canonical stream");
  await addHuman(joint.projections[0]!.id, hostOwner.id);
  const { tasks: [task] } = await taskService.createTasks(joint.canonical.id, "user", hostOwner.id, [{ title: "joint task" }], { initiatingServerId: host.id });
  // No path writes either; seeded so the joint_storage condition (not the missing membership) is what keeps the header.
  const agent = await createAgent(joint.canonical.serverId, `sfr-joint-${randomUUID().slice(0, 8)}`, { runtime: "external", model: "external" });
  await db.insert(serverMembers).values({ serverId: joint.canonical.serverId, userId: person.id, role: "member" });

  await walkAnswersAsMissing(app.baseUrl, person, serverA, { channelId: joint.canonical.id, messageId: message.id, agentId: agent.id, taskId: task!.id }, "a joint_storage resource");
});

test("a person in both servers reaches B's channel, message, agent and task with a stale header naming A, and with none, as B's owner", async ({ app, db, seed }) => {
  const ownerA = await seed.human();
  const person = await seed.human();
  const serverA = await seed.server({ owner: ownerA, members: [person] });
  const serverB = await seed.server({ owner: person });
  const b = await seedResources(seed, serverB, person);
  const agentA = await createAgent(serverA.id, `sfr-a-${randomUUID().slice(0, 8)}`, { runtime: "external", model: "external" });
  const channelA = await seed.channel({ server: serverA, members: [ownerA, person] });
  const { tasks: [taskA] } = await taskService.createTasks(channelA.id, "user", ownerA.id, [{ title: "A's task" }], { initiatingServerId: serverA.id });

  const stale = createHttpClient(app.baseUrl).as(person, serverA);
  for (const path of [
    `/api/channels/${b.channel.id}`,
    `/api/channels/${b.channel.id}/members`,
    `/api/messages/channel/${b.channel.id}`,
    `/api/messages/sync?channel_id=${b.channel.id}`,
    `/api/messages/context/${b.message.id}`,
    `/api/messages/context/${b.message.id.slice(0, 8)}?channelId=${b.channel.id}`,
    `/api/agents/${b.agent.id}`,
    `/api/tasks/channel/${b.channel.id}`,
    `/api/tasks/channel/${b.channel.id}/number/${b.task.taskNumber}`,
    `/api/tasks/${b.task.id}/history`,
  ]) {
    const response = await stale.get(path);
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  }
  const sync = await (await stale.get(`/api/messages/sync?channel_id=${b.channel.id}`)).json() as Array<{ id: string }>;
  assert.ok(sync.some((row) => row.id === b.message.id), "the sync reads B's channel");

  const unnamed = createHttpClient(app.baseUrl).as(person);
  for (const path of [`/api/channels/${b.channel.id}`, `/api/agents/${b.agent.id}`, `/api/tasks/${b.task.id}/history`]) {
    assert.equal((await unnamed.get(path)).status, 200, `no header: ${path} names its server`);
  }

  // The role is B's: archiving needs a channel admin, which B's owner is and A's plain member is not.
  const archived = await stale.request(`/api/channels/${b.channel.id}/archive`, { method: "POST" });
  assert.equal(archived.status, 200, await archived.clone().text());
  const [row] = await db.select({ archivedAt: channels.archivedAt }).from(channels).where(eq(channels.id, b.channel.id));
  assert.ok(row?.archivedAt, "archived");
  // Unarchived again for the writes below.
  await db.update(channels).set({ archivedAt: null }).where(eq(channels.id, b.channel.id));

  const json = (method: string, body: unknown) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  // Editing an agent needs its creator or a server owner/admin: B's owner, not A's plain member.
  const edited = await stale.request(`/api/agents/${b.agent.id}`, json("PATCH", { description: "edited across a switch" }));
  assert.equal(edited.status, 200, await edited.clone().text());
  const [agentRow] = await db.select({ description: agents.description }).from(agents).where(eq(agents.id, b.agent.id));
  assert.equal(agentRow?.description, "edited across a switch");

  const moved = await stale.request(`/api/tasks/${b.task.id}/status`, json("PATCH", { status: "in_progress" }));
  assert.equal(moved.status, 200, await moved.clone().text());
  const [taskRow] = await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, b.task.id));
  assert.equal(taskRow?.status, "in_progress");

  // Body-keyed: sending (v1 and v2) and saving land in B.
  for (const path of ["/api/messages", "/api/v2/messages"]) {
    const sent = await stale.request(path, json("POST", { channelId: b.channel.id, content: `sent via ${path}` }));
    assert.ok(sent.ok, `${path}: ${sent.status} ${await sent.clone().text()}`);
    const [landed] = await db.select({ channelId: messages.channelId }).from(messages).where(eq(messages.content, `sent via ${path}`));
    assert.equal(landed?.channelId, b.channel.id);
  }
  const saved = await stale.request("/api/channels/saved", json("POST", { messageId: b.message.id }));
  assert.equal(saved.status, 200, await saved.clone().text());

  // Server-scoped listings still read the header: A's, not B's.
  const listed = await (await stale.get("/api/channels")).json() as Array<{ id: string }>;
  assert.ok(!listed.some((channel) => channel.id === b.channel.id), "the channel listing is A's");
  const agentList = JSON.stringify(await (await stale.get("/api/agents")).json());
  assert.ok(agentList.includes(agentA.id) && !agentList.includes(b.agent.id), "the agent listing is A's");
  const board = JSON.stringify(await (await stale.get("/api/tasks/server")).json());
  assert.ok(board.includes(taskA!.id) && !board.includes(b.task.id), "the server board is A's");
});

test("GET /api/messages/context/:shortId?channelId= goes through the server_from_resource phase and reads the channel's server", async ({ app, seed }) => {
  const sink = new MemoryTraceSink();
  app.app.set("serverTracer", new BasicTracer({ sink }));
  const ownerA = await seed.human();
  const person = await seed.human();
  const serverA = await seed.server({ owner: ownerA, members: [person] });
  const serverB = await seed.server({ owner: person });
  const channelB = await seed.channel({ server: serverB, members: [person] });
  const messageB = await seed.message({ channel: channelB, author: person, content: "short-id target" });
  sink.clear();

  const response = await createHttpClient(app.baseUrl).as(person, serverA).get(`/api/messages/context/${messageB.id.slice(0, 8)}?channelId=${channelB.id}`);
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { targetMessageId?: string };
  assert.equal(body.targetMessageId, messageB.id);

  const spans = await waitForRequestSpans(() => sink.getAllSpans().filter((span) => span.name === "server.http.request"));
  const span = spans.find((candidate) => String(candidate.attrs?.route_pattern ?? "").startsWith("/api/messages")) ?? spans[0];
  assert.ok(span, "the request span");
  const phases = span.events.filter((event) => event.name === "middleware.phase.finished").map((event) => event.attrs?.phase);
  assert.ok(phases.indexOf("server_from_resource") >= 0 && phases.indexOf("server_from_resource") < phases.indexOf("server_membership"), phases.join(","));
  const rewrite = span.events.find((event) => event.name === "server_context.from_resource");
  assert.deepEqual(rewrite?.attrs, { resource: "context_channel", header: "other_server" });
});

test("a short-id context read on a joint conversation's face keeps the header: each server answers through its own face", async ({ app, seed }) => {
  const person = await seed.human();
  const hostOwner = await seed.human();
  const host = await seed.server({ owner: hostOwner, members: [person] });
  const other = await seed.server({ owner: person });
  const joint = await seedJointChannel({ name: "joint", serverIds: [host.id, other.id], createdByUserId: hostOwner.id });
  const hostFace = joint.projections[0]!;
  const sink = new MemoryTraceSink();
  app.app.set("serverTracer", new BasicTracer({ sink }));
  sink.clear();

  // A permalink copied in the host names the host's face; asked with the other server's header, no rewrite to the host.
  const response = await createHttpClient(app.baseUrl).as(person, other).get(`/api/messages/context/0123abcd?channelId=${hostFace.id}`);
  await response.text();
  const spans = await waitForRequestSpans(() => sink.getAllSpans().filter((span) => span.name === "server.http.request"));
  const events = spans.flatMap((span) => span.events);
  assert.ok(events.some((event) => event.name === "db.query.finished" && event.attrs?.query_name === "channels.member_server_of_context_channel"), "looked up");
  assert.ok(!events.some((event) => event.name === "server_context.from_resource"), "the header is kept");
});

test("an agent credential on these routes is still no person: the same 401 for another server's resource and a missing one", async ({ app, seed }) => {
  const owner = await seed.human();
  const ownerB = await seed.human();
  const serverA = await seed.server({ owner });
  const serverB = await seed.server({ owner: ownerB, members: [owner] });
  const b = await seedResources(seed, serverB, ownerB);
  const agentA = await createAgent(serverA.id, `sfr-key-${randomUUID().slice(0, 8)}`, { runtime: "external", model: "external" });
  const { apiKey } = await mintAgentCredential({ agentId: agentA.id, scopes: ["read"], issuedVia: "human", createdByUserId: owner.id, name: "sfr" });
  const asAgent = (path: string) => fetch(new URL(path, app.baseUrl), { headers: { Authorization: `Bearer ${apiKey}`, "X-Server-Id": serverA.id } });
  const missing = freshIds();
  for (const path of [(ids: Ids) => `/api/agents/${ids.agentId}`, (ids: Ids) => `/api/tasks/${ids.taskId}/history`, (ids: Ids) => `/api/tasks/channel/${ids.channelId}`]) {
    const found = await answer(await asAgent(path(b.ids)));
    assert.deepEqual(found, await answer(await asAgent(path(missing))), path(b.ids));
    assert.equal(found.status, 401, found.body);
  }
});

test("the message context names the server it was read in: the message's, not the stale header's", async ({ app, seed }) => {
  const ownerA = await seed.human();
  const person = await seed.human();
  const serverA = await seed.server({ owner: ownerA, members: [person] });
  const serverB = await seed.server({ owner: person });
  const channelB = await seed.channel({ server: serverB, members: [person] });
  const messageB = await seed.message({ channel: channelB, author: person, content: "in B" });

  // A web link opened elsewhere asks each of the reader's servers in turn and
  // opens under the server the answer names (web otherServerMessageLink.ts).
  for (const path of [`/api/messages/context/${messageB.id}`, `/api/messages/context/${messageB.id}?channelId=${channelB.id}`]) {
    const response = await createHttpClient(app.baseUrl).as(person, serverA).get(path);
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
    const body = await response.json() as { serverId?: string; channelId: string };
    assert.deepEqual({ serverId: body.serverId, channelId: body.channelId }, { serverId: serverB.id, channelId: channelB.id }, path);
  }
});

test("a thread reply's message context names the message's server, with that server's thread ids, under a stale header", async ({ app, seed }) => {
  const ownerA = await seed.human();
  const person = await seed.human();
  const serverA = await seed.server({ owner: ownerA, members: [person] });
  const serverB = await seed.server({ owner: person });
  const channelB = await seed.channel({ server: serverB, members: [person] });
  const parent = await seed.message({ channel: channelB, author: person, content: "parent in B" });
  const thread = await getOrCreateThreadForChannel(channelB.id, parent.id, person.id, "user");
  const reply = await createMessage(thread.id, "user", person.id, "reply in B");

  const response = await createHttpClient(app.baseUrl).as(person, serverA).get(`/api/messages/context/${reply.id}?channelId=${channelB.id}`);
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { serverId?: string; channelId: string; canonicalTarget?: { kind: string; channelId: string; threadParentMessageId: string } };
  assert.equal(body.serverId, serverB.id);
  assert.equal(body.channelId, thread.id);
  assert.equal(body.canonicalTarget?.kind, "thread");
  assert.equal(body.canonicalTarget?.channelId, channelB.id);
  assert.equal(body.canonicalTarget?.threadParentMessageId, parent.id);
});

test("a short id keeps the header: it names the header's server, and another server's message is not found there", async ({ app, seed }) => {
  const person = await seed.human();
  const serverA = await seed.server({ owner: person });
  const serverB = await seed.server({ owner: person });
  const channelA = await seed.channel({ server: serverA, members: [person] });
  const channelB = await seed.channel({ server: serverB, members: [person] });
  const messageA = await seed.message({ channel: channelA, author: person, content: "in A" });
  const messageB = await seed.message({ channel: channelB, author: person, content: "in B" });
  const inA = createHttpClient(app.baseUrl).as(person, serverA);

  const local = await inA.get(`/api/messages/context/${messageA.id.slice(0, 8)}?channelId=${channelA.id}`);
  assert.equal(local.status, 200, await local.clone().text());
  assert.equal((await local.json() as { serverId?: string }).serverId, serverA.id);

  // Today a 404 (the header's server can't read B's channel). Should a short
  // id come to follow its message too, the answer must name B, never A.
  const other = await inA.get(`/api/messages/context/${messageB.id.slice(0, 8)}?channelId=${channelB.id}`);
  if (other.status === 200) {
    assert.equal((await other.json() as { serverId?: string }).serverId, serverB.id);
  } else {
    assert.equal(other.status, 404, await other.clone().text());
  }
});

test("a joint channel's message context names the server whose face was read: the header's", async ({ app, seed }) => {
  const person = await seed.human();
  const serverA = await seed.server({ owner: person });
  const serverB = await seed.server({ owner: person });
  const joint = await seedJointChannel({ name: "joint", serverIds: [serverA.id, serverB.id], createdByUserId: person.id });
  const [faceA, faceB] = joint.projections as [typeof joint.projections[0], typeof joint.projections[0]];
  await addHuman(faceA.id, person.id);
  await addHuman(faceB.id, person.id);
  await fillJointMembersFromChannelHumans([joint.jointChannelId]);
  const message = await createMessage(joint.canonical.id, "user", person.id, "in the joint channel");

  // A link copied in B names B's face; asked under A, the answer is A's face of it.
  for (const [server, face] of [[serverA, faceA], [serverB, faceB]] as const) {
    const response = await createHttpClient(app.baseUrl).as(person, server).get(`/api/messages/context/${message.id}?channelId=${faceB.id}`);
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as { serverId?: string; channelId: string };
    assert.deepEqual({ serverId: body.serverId, channelId: body.channelId }, { serverId: server.id, channelId: face.id });
  }
});

/**
 * Every credential that is not a person's own web sign-in, issued in server A
 * to someone who is also in server B: what `requireAuth` refuses before
 * serverFromResource runs, so a send naming B's channel follows nothing.
 */
async function serverScopedCredentials(owner: { id: string }, serverA: { id: string; slug: string }) {
  const db = getDb();
  const suffix = randomUUID().slice(0, 8);
  const agent = await createAgent(serverA.id, `sfr-send-agent-${suffix}`, { runtime: "external", model: "external", creatorType: "user", creatorId: owner.id });
  const assistant = await createAgent(serverA.id, `sfr-send-pa-${suffix}`, { runtime: "external", model: "external", creatorType: "user", creatorId: owner.id });
  await db.update(agents).set({ assistantOwnerUserId: owner.id }).where(eq(agents.id, assistant.id));
  // An installed App: its bot (an agent the installation manages), its installation token, and a person's OAuth access token for it.
  const client = await createOAuthClient({ serverId: serverA.id, createdByUserId: owner.id, appType: "third_party_global", name: "Send fixture", clientId: `sfr-send-${suffix}` });
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: ["server"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["server"], outboundCurrentEvents: [] }).where(eq(oauthClients.id, client.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: serverA.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["server"], grantRevision: 1 }).returning();
  const installation = await mintAppInstallationCredential({ clientId: client.client.id, installationId: install!.id, requestedGroups: ["server"] });
  assert.ok(installation, "installation token");
  const [bot] = await db.insert(agents).values({ serverId: serverA.id, name: `sfr-send-bot-${suffix}`, creatorType: "user", creatorId: owner.id, managedByAppInstallId: install!.id }).returning();
  const oauthToken = `slock_at_${randomBytes(32).toString("hex")}`;
  await db.insert(oauthAccessTokens).values({ clientId: client.client.id, userId: owner.id, principalType: "human", serverId: serverA.id, tokenHash: hashSecret(oauthToken), scopes: ["openid"], expiresAt: new Date(Date.now() + 60 * 60_000) });
  // A Computer and a legacy machine attached in A by the owner.
  const computer = await attachComputer({ userId: owner.id, serverSlug: serverA.slug, name: `sfr-send-computer-${suffix}` });
  assert.ok(computer.ok, "computer attached");
  const machine = await registerMachine(serverA.id, owner.id, `sfr-send-machine-${suffix}`);
  // The owner's device login (Raft Computer / CLI sign-in), not their web sign-in.
  const web = await signInForTest(owner.id);
  const device = await createSession(await proofForDeviceLogin(owner.id, web.familyId), undefined, { scope: "device" });
  const key = async (agentId: string) => (await mintAgentCredential({ agentId, scopes: ["read", "send"], issuedVia: "human", createdByUserId: owner.id, name: "sfr-send" })).apiKey;
  return [
    { kind: "agent token", token: await key(agent.id), status: 401, code: "auth_required" },
    { kind: "legacy personal assistant token", token: await key(assistant.id), status: 403, code: "assistant_removed" },
    { kind: "App bot agent token", token: await key(bot!.id), status: 401, code: "auth_required" },
    { kind: "App installation token", token: installation.token, status: 401, code: "auth_required" },
    { kind: "OAuth access token", token: oauthToken, status: 401, code: "auth_required" },
    { kind: "Computer key", token: computer.apiKey, status: 401, code: "auth_required" },
    { kind: "legacy machine key", token: machine.apiKey, status: 401, code: "auth_required" },
    { kind: "device-login session", token: signAccessToken(owner.id, device.familyId), status: 403, code: "device_session_not_allowed" },
  ] as const;
}

test("a server-scoped credential never follows the body: an agent, assistant, App, Computer, machine or device credential from A sending into B's channel gets exactly the answer a missing channel gets, on both send routes", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const ownerB = await seed.human();
  const serverA = await seed.server({ owner });
  // The credentials' person is in B and in B's channel: a send that followed the body would land.
  const serverB = await seed.server({ owner: ownerB, members: [owner] });
  const channelB = await seed.channel({ server: serverB, members: [ownerB, owner] });
  const credentials = await serverScopedCredentials(owner, serverA);

  for (const { kind, token, status, code } of credentials) {
    for (const path of ["/api/messages", "/api/v2/messages"]) {
      for (const [label, header] of [["header A", serverA.id], ["header B", serverB.id], ["no header", undefined]] as const) {
        const content = `sfr ${kind} ${path} ${label}`;
        const send = (channelId: string) => fetch(new URL(path, app.baseUrl), {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(header ? { "X-Server-Id": header } : {}) },
          body: JSON.stringify({ channelId, content }),
        });
        const missingId = randomUUID();
        const found = await answer(await send(channelB.id));
        const missing = await answer(await send(missingId));
        assert.deepEqual(found, { ...missing, body: missing.body.replaceAll(missingId, channelB.id) }, `${kind} ${path} (${label}): B's channel answers as a missing one`);
        // The refusal each credential got before the send routes resolved the body (requireAuth's own).
        assert.deepEqual({ status: found.status, code: (JSON.parse(found.body) as { code?: string }).code }, { status, code }, `${kind} ${path} (${label}): ${found.body}`);
        const [landed] = await db.select({ id: messages.id }).from(messages).where(eq(messages.content, content));
        assert.equal(landed, undefined, `${kind} ${path} (${label}): nothing sent`);
      }
    }
  }
});

test("a send's body is never resolved for anyone but a person's own sign-in: no user goes on synchronously with the header as it was", () => {
  const channelId = randomUUID();
  for (const middleware of [serverFromMessageResource, serverFromMessageV2Resource]) {
    for (const who of [{}]) {
      const req = { ...who, method: "POST", path: "/", query: {}, body: { channelId, content: "hi" }, headers: { "x-server-id": "credential-server" } } as unknown as Request;
      let called = false;
      middleware(req, {} as never, () => { called = true; });
      assert.equal(called, true, "no lookup: next() ran synchronously");
      assert.equal(req.headers["x-server-id"], "credential-server");
    }
  }
});

test("after a send's rewrite every check is B's: a Guest of B who is a full member of A is refused outside their channel exactly as with B's header, and posts in it", async ({ app, db, seed }) => {
  const ownerA = await seed.human();
  const ownerB = await seed.human();
  const person = await seed.human();
  const serverA = await seed.server({ owner: ownerA, members: [person] });
  const serverB = await seed.server({ owner: ownerB });
  const open = await seed.channel({ server: serverB, members: [ownerB] });
  const stray = await seed.channel({ server: serverB, members: [ownerB] });
  const home = await seedBoundGuest({ serverId: serverB.id, userId: person.id });
  // A stray channel_humans row from before Guests were bound grants nothing (canGuestReadChannel);
  // having read there before, they are told it exists (403), which only B's checks know: under A
  // the channel is not the server's and answers 404.
  await seedStrayGuestChannelRow({ channelId: stray.id, userId: person.id });
  await db.insert(userChannelReadCursors).values({ userId: person.id, channelId: stray.id });
  const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const staleA = createHttpClient(app.baseUrl).as(person, serverA);
  const inB = createHttpClient(app.baseUrl).as(person, serverB);
  for (const path of ["/api/messages", "/api/v2/messages"]) {
    for (const [channel, status] of [[open, 404], [stray, 403]] as const) {
      const content = `guest outside ${channel.id} ${path}`;
      const stale = await answer(await staleA.request(path, json({ channelId: channel.id, content })));
      const own = await answer(await inB.request(path, json({ channelId: channel.id, content })));
      assert.deepEqual(stale, own, `${path}: the stale header answers as B's`);
      assert.equal(stale.status, status, `${path}: ${stale.body}`);
      const [landed] = await db.select({ id: messages.id }).from(messages).where(eq(messages.content, content));
      assert.equal(landed, undefined, `${path}: nothing sent outside the Guest's channel`);
    }
    const content = `guest home ${path}`;
    const sent = await staleA.request(path, json({ channelId: home, content }));
    assert.equal(sent.status, 200, `${path}: ${await sent.clone().text()}`);
    const [landed] = await db.select({ channelId: messages.channelId }).from(messages).where(eq(messages.content, content));
    assert.equal(landed?.channelId, home);
  }
});

test("a Guest of B who is a full member of A, under A's header, cannot tell B's agent or task from a missing id: no rewrite into B's Guest refusal", async ({ app, seed }) => {
  const ownerA = await seed.human();
  const ownerB = await seed.human();
  const person = await seed.human();
  const serverA = await seed.server({ owner: ownerA, members: [person] });
  const serverB = await seed.server({ owner: ownerB });
  await seedBoundGuest({ serverId: serverB.id, userId: person.id });
  // B's agent and a task in a B channel the Guest is not bound to (seedResources' channel).
  const b = await seedResources(seed, serverB, ownerB);
  const inA = createHttpClient(app.baseUrl).as(person, serverA);
  const json = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
  const patch = { ...json, method: "PATCH" };
  const routes: Array<[string, (id: string) => string, RequestInit?]> = [
    ["GET /api/agents/:id", (id) => `/api/agents/${id}`],
    ["POST /api/agents/:id/interrupt-turn", (id) => `/api/agents/${id}/interrupt-turn`, json],
    ["POST /api/agents/:id/stop", (id) => `/api/agents/${id}/stop`, json],
    ["GET /api/tasks/:taskId/history", (id) => `/api/tasks/${id}/history`],
    ["PATCH /api/tasks/:taskId/claim", (id) => `/api/tasks/${id}/claim`, patch],
  ];
  for (const [name, path, init] of routes) {
    const id = name.includes("/api/agents/") ? b.agent.id : b.task.id;
    const missingId = randomUUID();
    const found = await answer(await inA.request(path(id), init ?? {}));
    const missing = await answer(await inA.request(path(missingId), init ?? {}));
    // Same status and the same body bytes.
    assert.deepEqual(found, missing, `${name}: B's resource must answer as a missing one`);
    assert.equal(found.status, 404, `${name}: ${found.body}`);
  }
});
