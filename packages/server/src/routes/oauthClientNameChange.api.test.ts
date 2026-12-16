// #proj-apps:#165: an App's name is its bot's display name on every Server it
// is installed on, so the maker's paths (the web PATCH and the agent API, one
// budget per App) may change it only a few times a day. Real routes on pglite.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";
import { getDb } from "../db/index";
import { oauthClientMaintainers, oauthClients } from "../db/schema";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { __setOAuthClientNameChangeLimitForTests, OAUTH_CLIENT_NAME_CHANGE_RATE_LIMITED_CODE } from "../services/oauthClientNameChangeLimits";
import { createOAuthClient } from "../services/oauthService";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";

const test = createApiTest();

type Res = { status: number; headers: Headers; body: Record<string, any> };

const key = (label: string) => `${label}-${randomUUID().slice(0, 8)}`;

beforeEach(() => __setOAuthClientNameChangeLimitForTests(null));
afterEach(() => __setOAuthClientNameChangeLimitForTests(null));

async function send(url: string, method: string, token: string, body: unknown, serverId?: string): Promise<Res> {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(serverId ? { "X-Server-Id": serverId } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
}

const nameOf = async (id: string) =>
  (await getDb().select({ name: oauthClients.name }).from(oauthClients).where(eq(oauthClients.id, id)))[0]!.name;

test("an App's name changes are limited per day across the web and the agent API; other edits and refused ones spend none", async ({ app, seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const token = await tokenForHuman(owner.email);
  const clientKey = key("named");
  const { client } = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, clientId: clientKey, name: "Named", returnUrl: "https://app.example.test/callback", allowedScopes: ["openid"] });
  const agent = await createAgent(server.id, key("maker"), { runtime: "codex" });
  await getDb().insert(oauthClientMaintainers).values({ clientId: client.id, principalType: "agent", agentId: agent.id, role: "owner", assignedByType: "system" });
  const { apiKey } = await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read", "server"], name: "rename", issuedVia: "computer", createdByUserId: null });

  const onWeb = (body: Record<string, unknown>) => send(`${app.baseUrl}/api/integrations/clients/${client.id}`, "PATCH", token, body, server.id);
  const byAgent = (body: Record<string, unknown>) => send(`${app.baseUrl}/internal/agent-api/integrations/app/update`, "POST", apiKey, { clientKey, ...body });

  __setOAuthClientNameChangeLimitForTests(3);
  assert.equal((await onWeb({ name: "Named 1" })).status, 200);
  // The same name again, and an edit of another field, are no change of name.
  assert.equal((await onWeb({ name: "Named 1", description: "edited" })).status, 200);
  // A name the App rules refuse doesn't spend one.
  assert.equal((await onWeb({ name: "Raft Official" })).body.code, "APP_NAME_RESERVED");
  const second = await byAgent({ name: "Named 2" });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal((await onWeb({ name: "Named 3" })).status, 200);

  // The fourth, by either path, is refused with a retry-after, and the name stays.
  const tooMany = await onWeb({ name: "Named 4" });
  assert.equal(tooMany.status, 429, JSON.stringify(tooMany.body));
  assert.equal(tooMany.body.code, OAUTH_CLIENT_NAME_CHANGE_RATE_LIMITED_CODE);
  assert.ok(Number(tooMany.headers.get("retry-after")) > 0, "a retry-after");
  const agentTooMany = await byAgent({ name: "Named 4" });
  assert.equal(agentTooMany.status, 429, JSON.stringify(agentTooMany.body));
  assert.equal(agentTooMany.body.code, OAUTH_CLIENT_NAME_CHANGE_RATE_LIMITED_CODE);
  assert.equal(await nameOf(client.id), "Named 3");
  // Other fields still save.
  assert.equal((await onWeb({ description: "still editable" })).status, 200);
});
