// The personal assistant was removed (#proj-assistant:#41). Pins: an assistant's credential is refused
// whole (assistant_removed), never served as an ordinary agent's, on the agent API and on its owner's
// routes alike; the removed routes old clients still call answer 410 assistant_removed, never a 5xx.
// The removal (scripts/archive-personal-assistants.ts) counts without `apply`, archives every assistant
// left as its owner's own delete did (credentials revoked, the hosted provider's DELETE queued), and a
// second run finds nothing.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { agentArchives, agentCredentials, agentRuntimeProvisions, agents } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { removePersonalAssistants } from "../services/personalAssistantRemoval";
import { parseArgs } from "../../scripts/archive-personal-assistants";
import { seedLegacyAssistant, withHostedRuntime } from "../test/hostedAssistantFixture";
import { createServer, headers, seedUser } from "./channels.api.fixtures";

const test = createApiTest();

async function seed() {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`pa-removal-owner-${suffix}@slock.test`, `pa-owner-${suffix}`);
  const server = await createServer("PA Removal", `pa-removal-${suffix}`, owner.id);
  const { agentId } = await seedLegacyAssistant({ serverId: server.id, ownerUserId: owner.id, hosted: true });
  const { apiKey } = await mintAgentCredential({ agentId, scopes: ["read", "send"], name: "pa-removal", issuedVia: "provision", createdByUserId: null });
  const token = await tokenForHuman(owner.email);
  return { owner, server, agentId, apiKey, token };
}

const agentGet = (baseUrl: string, apiKey: string, path: string) =>
  fetch(`${baseUrl}/internal/agent-api${path}`, { headers: { Authorization: `Bearer ${apiKey}` } });

test("an assistant's credential is refused whole, never an ordinary agent's", async ({ app }) => {
  await withHostedRuntime(async () => {
    const s = await seed();
    for (const path of ["", "/context", "/events", "/assistant/owner-inbox"]) {
      const res = await agentGet(app.baseUrl, s.apiKey, path);
      assert.equal(res.status, 403, path);
      assert.equal((await res.json() as { code: string }).code, "assistant_removed", path);
    }
    const send = await fetch(`${app.baseUrl}/internal/agent-api/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${s.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ target: `dm:@${s.owner.name}`, content: "hello" }),
    });
    assert.equal(send.status, 403);
    assert.equal((await send.json() as { code: string }).code, "assistant_removed");
    // Its owner's routes (where an `sk_agent` key once acted as its owner): the same answer.
    const asOwner = await fetch(`${app.baseUrl}/api/servers/${s.server.id}/channels`, { headers: { Authorization: `Bearer ${s.apiKey}`, "X-Server-Id": s.server.id } });
    assert.equal(asOwner.status, 403);
    assert.equal((await asOwner.json() as { code: string }).code, "assistant_removed");
  });
});

test("old clients: the removed assistant routes answer 410 assistant_removed, never a server error", async ({ app }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`pa-old-client-${suffix}@slock.test`, `pa-old-${suffix}`);
  const server = await createServer("PA Old Client", `pa-old-${suffix}`, owner.id);
  const h = headers(await tokenForHuman(owner.email), server.id);
  const web: Array<[string, string, Record<string, unknown>?]> = [
    ["GET", "/assistant"],
    ["POST", "/assistant", { name: "Ada" }],
    ["PATCH", "/assistant", { readsDms: false }],
    ["DELETE", "/assistant"],
    ["GET", "/assistant/setting-changes"],
    ["GET", "/assistant/wechat/status"],
    ["POST", "/assistant/wechat/attempts", {}],
    ["POST", `/assistant/wechat/attempts/${randomUUID()}/poll`, {}],
    ["DELETE", "/assistant/wechat/binding"],
  ];
  for (const [method, path, body] of web) {
    const res = await fetch(`${app.baseUrl}/api/servers/${server.id}${path}`, { method, headers: h, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(res.status, 410, `${method} ${path}`);
    assert.equal((await res.json() as { code: string }).code, "assistant_removed", `${method} ${path}`);
  }
  // An old plugin's assistant tools called with an ordinary agent's key: the same 410.
  const agent = await createAgent(server.id, `pa-old-agent-${suffix}`, { runtime: "external", model: "external" });
  const { apiKey } = await mintAgentCredential({ agentId: agent.id, scopes: ["read", "send"], name: "pa-old", issuedVia: "computer", createdByUserId: null });
  for (const [method, path] of [["GET", "/assistant/owner-inbox"], ["POST", "/assistant/send-as-owner"], ["DELETE", `/assistant/contact-rules/${randomUUID()}`]] as const) {
    const res = await fetch(`${app.baseUrl}/internal/agent-api${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    assert.equal(res.status, 410, `${method} ${path}`);
    assert.equal((await res.json() as { code: string }).code, "assistant_removed", `${method} ${path}`);
  }
});

test("the removal counts first, archives every assistant as the owner's delete does, and a second run finds nothing", async ({ app }) => {
  await withHostedRuntime(async () => {
    const s = await seed();

    const counted = await removePersonalAssistants({ apply: false, serverId: s.server.id });
    assert.deepEqual([counted.toArchive, counted.archived, counted.agentIds], [1, 0, [s.agentId]]);
    assert.equal((await getDb().select().from(agents).where(and(eq(agents.id, s.agentId), isNull(agents.deletedAt)))).length, 1, "counting changes nothing");

    const archivedIds: string[] = [];
    const applied = await removePersonalAssistants({ apply: true, serverId: s.server.id, onArchived: async (id) => { archivedIds.push(id); } });
    assert.deepEqual([applied.archived, applied.hostedDeletions, applied.failed, archivedIds], [1, 1, [], [s.agentId]]);
    const [row] = await getDb().select({ deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, s.agentId));
    assert.ok(row!.deletedAt, "archived");
    const [archive] = await getDb().select({ userId: agentArchives.archivedByUserId }).from(agentArchives).where(eq(agentArchives.agentId, s.agentId));
    assert.equal(archive?.userId, s.owner.id, "as its owner's own delete");
    const live = await getDb().select().from(agentCredentials).where(and(eq(agentCredentials.agentId, s.agentId), isNull(agentCredentials.revokedAt)));
    assert.equal(live.length, 0, "credentials revoked");
    const [provision] = await getDb().select({ state: agentRuntimeProvisions.state }).from(agentRuntimeProvisions).where(eq(agentRuntimeProvisions.agentId, s.agentId));
    assert.ok(provision && provision.state !== "active", `provider deletion queued: ${provision?.state}`);
    assert.equal((await agentGet(app.baseUrl, s.apiKey, "/context")).status, 401);

    const again = await removePersonalAssistants({ apply: true, serverId: s.server.id });
    assert.deepEqual([again.toArchive, again.archived], [0, 0]);
  });
});

test("the script's arguments: --apply and --server only", () => {
  assert.deepEqual(parseArgs([]), { apply: false });
  assert.deepEqual(parseArgs(["--", "--apply"]), { apply: true });
  const id = randomUUID();
  assert.deepEqual(parseArgs(["--server", id]), { apply: false, serverId: id });
  assert.throws(() => parseArgs(["--server", "x"]));
  assert.throws(() => parseArgs(["--all"]));
});
