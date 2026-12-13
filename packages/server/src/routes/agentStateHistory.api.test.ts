// Agent state history (#wg-rbac:#142, revised by artin #triage msg=3a6d34ff):
// the reader agent's OWN server role decides (admin reads any other live,
// ordinary agent of its server; a member reads none; the creator's role
// confers nothing); state and time only, 24 hours; one 404 for every refusal;
// the read log and who sees it; the reader's rate limit, counted first; the
// removed grant routes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { AGENT_STATE_HISTORY_READS_PER_WINDOW } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentActivityEvents, agentStateReadGrants, agentStateReads, agents, serverAgentMembers, serverMembers, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent, deleteAgent } from "../services/agentService";
import { __resetAgentStateHistoryReadCountsForTests } from "../services/agentStateHistoryService";
import { createServer } from "../services/serverService";
import { seedBoundGuest } from "../test/guestFixture";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";

const test = createApiTest();

type AppHandle = { baseUrl: string };
type Body = Record<string, unknown>;

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

/**
 * Owner, admin, the agents' creator (a member), a plain member and a Guest;
 * reader and target agents the creator made. The reader has the admin role on
 * the server (its own server_agent_members row); `memberReader` keeps the
 * default member role.
 */
async function seedWorld() {
  const owner = await seedUser("sh-owner");
  const admin = await seedUser("sh-admin");
  const creator = await seedUser("sh-creator");
  const member = await seedUser("sh-member");
  const guest = await seedUser("sh-guest");
  const short = randomUUID().slice(0, 8);
  const server = await createServer("State History", `state-history-${short}`, owner.id);
  await getDb().insert(serverMembers).values([
    { serverId: server.id, userId: admin.id, role: "admin" },
    { serverId: server.id, userId: creator.id, role: "member" },
    { serverId: server.id, userId: member.id, role: "member" },
  ]);
  await seedBoundGuest({ serverId: server.id, userId: guest.id });
  const newAgent = async (name: string, serverId = server.id, creatorId = creator.id) =>
    createAgent(serverId, `${name}${randomUUID().slice(0, 6)}`, { runtime: "claude", creatorType: "user", creatorId });
  const reader = await newAgent("reader");
  const target = await newAgent("target");
  const other = await newAgent("other");
  const memberReader = await newAgent("plain");
  await setAgentRole(server.id, reader.id, "admin");
  const keyFor = async (agentId: string) =>
    (await mintAgentCredential({ agentId, scopes: ["read"], name: "sh-reader", issuedVia: "human", createdByUserId: creator.id })).apiKey;
  const readerKey = await keyFor(reader.id);
  const memberReaderKey = await keyFor(memberReader.id);
  return { owner, admin, creator, member, guest, server, reader, target, other, memberReader, readerKey, memberReaderKey, newAgent, keyFor };
}

type World = Awaited<ReturnType<typeof seedWorld>>;

async function setAgentRole(serverId: string, agentId: string, role: "member" | "admin") {
  await getDb().update(serverAgentMembers).set({ role })
    .where(and(eq(serverAgentMembers.serverId, serverId), eq(serverAgentMembers.agentId, agentId)));
}

async function human(app: AppHandle, method: string, f: World, path: string, email: string, body?: unknown) {
  const res = await fetch(`${app.baseUrl}/api/servers/${f.server.id}/agent-state-history${path}`, {
    method,
    headers: { Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": f.server.id, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Body };
}

async function read(app: AppHandle, key: string, name: string, query = "") {
  const res = await fetch(`${app.baseUrl}/internal/agent-api/agents/${encodeURIComponent(name)}/state-history${query}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const raw = await res.text();
  return { status: res.status, raw, body: (raw ? JSON.parse(raw) : {}) as Body };
}

async function seedActivity(agentId: string, rows: Array<{ activity: "online" | "thinking" | "working" | "error" | "offline"; minutesAgo: number }>) {
  const now = Date.now();
  await getDb().insert(agentActivityEvents).values(rows.map((row) => ({
    agentId,
    activity: row.activity,
    detail: `secret detail ${row.activity}`,
    entries: [{ type: "tool", text: "private tool call" }] as never,
    createdAt: new Date(now - row.minutesAgo * 60_000),
  })));
}


const unknownName = () => `nobody-${randomUUID().slice(0, 6)}`;

test("an admin agent reads another agent of its server with no grant: state and time only, oldest first, within the window; never detail or entries", async ({ app }) => {
  const f = await seedWorld();
  assert.equal((await getDb().select().from(agentStateReadGrants).where(eq(agentStateReadGrants.serverId, f.server.id))).length, 0);
  await seedActivity(f.target.id, [
    { activity: "online", minutesAgo: 120 },
    { activity: "working", minutesAgo: 60 },
    { activity: "offline", minutesAgo: 30 },
    { activity: "thinking", minutesAgo: 25 * 60 },
  ]);
  const res = await read(app, f.readerKey, `@${f.target.name}`);
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(Object.keys(res.body).sort(), ["agent", "events", "from", "to", "truncated"]);
  assert.deepEqual(res.body.agent, { name: f.target.name });
  const events = res.body.events as Array<Record<string, unknown>>;
  assert.deepEqual(events.map((event) => event.state), ["online", "working", "offline"], "the 25-hour-old event is outside the default window");
  for (const event of events) assert.deepEqual(Object.keys(event).sort(), ["at", "state"]);
  assert.doesNotMatch(res.raw, /secret detail|private tool call|"detail"|"entries"/);
  assert.equal(res.body.truncated, false);
  assert.equal(Date.parse(res.body.to as string) - Date.parse(res.body.from as string), 24 * 60 * 60 * 1000);

  const narrow = await read(app, f.readerKey, f.target.name, `?from=${encodeURIComponent(new Date(Date.now() - 90 * 60_000).toISOString())}`);
  assert.equal(narrow.status, 200, narrow.raw);
  assert.deepEqual((narrow.body.events as Array<{ state: string }>).map((event) => event.state), ["working", "offline"]);

  // Any other agent of the server, not one named pair: the member agent too.
  assert.equal((await read(app, f.readerKey, f.memberReader.name)).status, 200);
});

test("a window over 24 hours, a reversed window and a time that is not one are refused 400; nothing is logged", async ({ app }) => {
  const f = await seedWorld();
  const now = Date.now();
  const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
  for (const query of [
    `?from=${iso(now - 25 * 60 * 60_000)}&to=${iso(now)}`,
    `?from=${iso(now - 25 * 60 * 60_000)}`,
    `?from=${iso(now)}&to=${iso(now - 60_000)}`,
    "?from=yesterday",
  ]) {
    const res = await read(app, f.readerKey, f.target.name, query);
    assert.equal(res.status, 400, `${query}: ${res.raw}`);
    assert.equal(res.body.code, "state_history_window_invalid");
  }
  assert.equal((await getDb().select().from(agentStateReads).where(eq(agentStateReads.serverId, f.server.id))).length, 0);
});

test("a member agent reads nothing: a 404 byte for byte the same as an unknown agent, even with a leftover grant row", async ({ app }) => {
  const f = await seedWorld();
  const unknown = await read(app, f.memberReaderKey, unknownName());
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, "agent_not_found");
  assert.doesNotMatch(unknown.raw, /grant/i);
  const refused = await read(app, f.memberReaderKey, f.target.name);
  assert.equal(refused.status, 404);
  assert.equal(refused.raw, unknown.raw);

  // A live row from the per-pair grants that were removed confers nothing.
  await getDb().insert(agentStateReadGrants).values({ serverId: f.server.id, readerAgentId: f.memberReader.id, targetAgentId: f.target.id, grantedByUserId: f.owner.id });
  const granted = await read(app, f.memberReaderKey, f.target.name);
  assert.equal(granted.status, 404);
  assert.equal(granted.raw, unknown.raw);
  assert.equal((await getDb().select().from(agentStateReads).where(eq(agentStateReads.readerAgentId, f.memberReader.id))).length, 0);
});

test("the reader's creator being the owner or an admin confers nothing: only the agent's own role counts", async ({ app }) => {
  const f = await seedWorld();
  const unknown = await read(app, f.readerKey, unknownName());
  for (const creator of [f.owner, f.admin]) {
    const agent = await f.newAgent("bossmade", f.server.id, creator.id);
    const key = await f.keyFor(agent.id);
    const res = await read(app, key, f.target.name);
    assert.equal(res.status, 404, creator.email);
    assert.equal(res.raw, unknown.raw);
  }
});

test("demoting the reader from admin to member makes the next read 404; promoting it lets it read", async ({ app }) => {
  const f = await seedWorld();
  const unknown = await read(app, f.readerKey, unknownName());
  assert.equal((await read(app, f.readerKey, f.target.name)).status, 200);
  await setAgentRole(f.server.id, f.reader.id, "member");
  const after = await read(app, f.readerKey, f.target.name);
  assert.equal(after.status, 404);
  assert.equal(after.raw, unknown.raw);

  await setAgentRole(f.server.id, f.memberReader.id, "admin");
  assert.equal((await read(app, f.memberReaderKey, f.target.name)).status, 200);
});

test("an admin agent still gets the one 404 for itself, another server's agent, an archived agent and a personal assistant", async ({ app }) => {
  const f = await seedWorld();
  const unknown = await read(app, f.readerKey, unknownName());
  assert.equal(unknown.status, 404);

  const self = await read(app, f.readerKey, f.reader.name);
  assert.equal(self.raw, unknown.raw, "self");

  const elsewhere = await seedWorld();
  const cross = await read(app, f.readerKey, elsewhere.target.name);
  assert.equal(cross.status, 404);
  assert.equal(cross.raw, unknown.raw, "another server");

  const archived = await f.newAgent("gone");
  await deleteAgent(archived.id);
  assert.equal((await read(app, f.readerKey, archived.name)).raw, unknown.raw, "archived");

  const assistant = await f.newAgent("assistant");
  await getDb().update(agents).set({ assistantOwnerUserId: f.creator.id }).where(eq(agents.id, assistant.id));
  assert.equal((await read(app, f.readerKey, assistant.name)).raw, unknown.raw, "personal assistant");
});

test("every read is logged with reader, target and window; the target's creator and owners/admins see the log, a plain member and a Guest do not", async ({ app }) => {
  const f = await seedWorld();
  await seedActivity(f.target.id, [{ activity: "working", minutesAgo: 10 }]);
  const res = await read(app, f.readerKey, f.target.name);
  assert.equal(res.status, 200, res.raw);

  const logged = await getDb().select().from(agentStateReads).where(eq(agentStateReads.serverId, f.server.id));
  assert.equal(logged.length, 1);
  assert.deepEqual([logged[0]!.readerAgentId, logged[0]!.targetAgentId, logged[0]!.eventCount, logged[0]!.grantId], [f.reader.id, f.target.id, 1, null]);
  assert.equal(logged[0]!.windowFrom.toISOString(), res.body.from);
  assert.equal(logged[0]!.windowTo.toISOString(), res.body.to);

  for (const email of [f.owner.email, f.admin.email, f.creator.email]) {
    const all = await human(app, "GET", f, "/reads", email);
    assert.equal(all.status, 200, email);
    const reads = all.body.reads as Array<{ reader: { id: string }; target: { id: string }; eventCount: number; from: string; to: string }>;
    assert.equal(reads.length, 1, email);
    assert.deepEqual([reads[0]!.reader.id, reads[0]!.target.id, reads[0]!.eventCount, reads[0]!.from], [f.reader.id, f.target.id, 1, res.body.from]);
    const one = await human(app, "GET", f, `/reads?agentId=${f.target.id}`, email);
    assert.equal((one.body.reads as unknown[]).length, 1, email);
  }

  const member = await human(app, "GET", f, `/reads?agentId=${f.target.id}`, f.member.email);
  assert.equal(member.status, 403);
  const memberAll = await human(app, "GET", f, "/reads", f.member.email);
  assert.equal(memberAll.status, 200);
  assert.deepEqual(memberAll.body.reads, [], "a plain member sees no one's reads");
  assert.equal((await human(app, "GET", f, "/reads", f.guest.email)).status, 403);
});

test("an activity value outside the five states is left out of the read, never a 500", async ({ app }) => {
  const f = await seedWorld();
  await seedActivity(f.target.id, [{ activity: "working", minutesAgo: 30 }, { activity: "online", minutesAgo: 10 }]);
  // The column is plain text: nothing in the database stops another value.
  await getDb().insert(agentActivityEvents).values({
    agentId: f.target.id,
    activity: "hibernating" as never,
    detail: "",
    entries: [] as never,
    createdAt: new Date(Date.now() - 20 * 60_000),
  });
  const res = await read(app, f.readerKey, f.target.name);
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual((res.body.events as Array<{ state: string }>).map((e) => e.state), ["working", "online"]);
  assert.equal(res.raw.includes("hibernating"), false);
  const [logged] = await getDb().select().from(agentStateReads).where(eq(agentStateReads.readerAgentId, f.reader.id));
  assert.equal(logged!.eventCount, 2);
});

test("the read log pages on (readAt, id): rows sharing a readAt at a page boundary are not skipped", async ({ app }) => {
  const f = await seedWorld();
  const at = new Date(Date.now() - 60_000);
  const shared = Array.from({ length: 5 }, () => ({
    serverId: f.server.id,
    readerAgentId: f.reader.id,
    targetAgentId: f.target.id,
    windowFrom: new Date(at.getTime() - 3_600_000),
    windowTo: at,
    eventCount: 0,
    readAt: at,
  }));
  // One row logged under a grant before they were removed: still listed.
  const older = { ...shared[0]!, grantId: randomUUID(), readAt: new Date(at.getTime() - 1_000) };
  await getDb().insert(agentStateReads).values([...shared, older]);

  const seen: string[] = [];
  let query = "/reads?limit=2";
  for (let pages = 0; pages < 10; pages += 1) {
    const page = await human(app, "GET", f, query, f.owner.email);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    seen.push(...(page.body.reads as Array<{ id: string }>).map((r) => r.id));
    const next = page.body.nextBefore as { readAt: string; id: string } | null;
    if (!next) break;
    query = `/reads?limit=2&before=${encodeURIComponent(next.readAt)}&beforeId=${next.id}`;
  }
  assert.equal(seen.length, 6, "every row once");
  assert.equal(new Set(seen).size, 6);

  // The cursor is both parts or neither.
  assert.equal((await human(app, "GET", f, `/reads?before=${encodeURIComponent(at.toISOString())}`, f.owner.email)).status, 400);
  assert.equal((await human(app, "GET", f, `/reads?beforeId=${randomUUID()}`, f.owner.email)).status, 400);
});

test("the removed grant routes: GET /grants lists none, POST and DELETE answer 410 and write nothing, Guests 403", async ({ app }) => {
  const f = await seedWorld();
  for (const email of [f.owner.email, f.creator.email, f.member.email]) {
    const listed = await human(app, "GET", f, "/grants", email);
    assert.equal(listed.status, 200, email);
    assert.deepEqual(listed.body, { grants: [] });
  }
  assert.equal((await human(app, "GET", f, "/grants", f.guest.email)).status, 403);
  const created = await human(app, "POST", f, "/grants", f.owner.email, { readerAgentId: f.memberReader.id, targetAgentId: f.target.id });
  assert.equal(created.status, 410, JSON.stringify(created.body));
  assert.equal(created.body.code, "state_history_grants_removed");
  const revoked = await human(app, "DELETE", f, `/grants/${randomUUID()}`, f.owner.email);
  assert.equal(revoked.status, 410);
  assert.equal((await getDb().select().from(agentStateReadGrants).where(eq(agentStateReadGrants.serverId, f.server.id))).length, 0);
  assert.equal((await read(app, f.memberReaderKey, f.target.name)).status, 404);
});

test("an agent credential cannot reach the people routes", async ({ app }) => {
  const f = await seedWorld();
  for (const [method, path] of [["GET", "/grants"], ["POST", "/grants"], ["GET", "/reads"]] as const) {
    const res = await fetch(`${app.baseUrl}/api/servers/${f.server.id}/agent-state-history${path}`, {
      method,
      headers: { Authorization: `Bearer ${f.readerKey}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify({ readerAgentId: f.reader.id, targetAgentId: f.other.id }) } : {}),
    });
    assert.equal(res.status, 401, `${method} ${path}`);
  }
});

test(`the reader's rate limit, counted first: ${AGENT_STATE_HISTORY_READS_PER_WINDOW} reads per window, then 429 with Retry-After and nothing logged`, async ({ app }) => {
  __resetAgentStateHistoryReadCountsForTests();
  const f = await seedWorld();
  for (let i = 0; i < AGENT_STATE_HISTORY_READS_PER_WINDOW; i += 1) {
    assert.equal((await read(app, f.readerKey, f.target.name)).status, 200, `read ${i + 1}`);
  }
  const res = await fetch(`${app.baseUrl}/internal/agent-api/agents/${f.target.name}/state-history`, { headers: { Authorization: `Bearer ${f.readerKey}` } });
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) > 0);
  const body = await res.json() as Body;
  assert.equal(body.code, "RATE_LIMITED");
  // Unknown targets count too: the limit is per reader, whatever the target.
  assert.equal((await read(app, f.readerKey, "nobody")).status, 429);
  const logged = await getDb().select().from(agentStateReads).where(eq(agentStateReads.readerAgentId, f.reader.id));
  assert.equal(logged.length, AGENT_STATE_HISTORY_READS_PER_WINDOW);

  // A member agent's refused reads count as well: the limit comes before the role.
  for (let i = 0; i < AGENT_STATE_HISTORY_READS_PER_WINDOW; i += 1) {
    assert.equal((await read(app, f.memberReaderKey, f.target.name)).status, 404, `member read ${i + 1}`);
  }
  assert.equal((await read(app, f.memberReaderKey, f.target.name)).status, 429);
});
