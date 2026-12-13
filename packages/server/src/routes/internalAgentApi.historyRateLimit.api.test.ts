// The per-agent hourly history limit (app.ts createAgentHistoryReadLimiter)
// as createApp mounts it on /internal/agent-api: after agent credential auth,
// so it counts each credential's agent (a limiter mounted before auth would
// see no agent and count nothing). Enforced here through the environment it
// is read from; app.agentHistoryLimit.test.ts covers the modes and the store.

import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll } from "vitest";
import { parseAgentApiRateLimitedBody } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { mintAgentCredential } from "../services/agentCredentialService";

const saved = { limit: process.env.AGENT_HISTORY_RATE_LIMIT_PER_HOUR, mode: process.env.AGENT_HISTORY_RATE_LIMIT_MODE };
beforeAll(() => {
  process.env.AGENT_HISTORY_RATE_LIMIT_PER_HOUR = "2";
  process.env.AGENT_HISTORY_RATE_LIMIT_MODE = "enforce";
});
afterAll(() => {
  for (const [key, value] of [["AGENT_HISTORY_RATE_LIMIT_PER_HOUR", saved.limit], ["AGENT_HISTORY_RATE_LIMIT_MODE", saved.mode]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const test = createApiTest();

async function seed() {
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await getDb().insert(users).values({
    email: `hist-${suffix}@slock.test`,
    name: `hist${suffix}`,
    displayName: "hist",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("History Limit", `history-limit-${suffix}`, owner!.id);
  const channel = await createChannel(server.id, `hist-${suffix}`);
  await addHuman(channel.id, owner!.id);
  const agent = async (name: string) => {
    const row = await createAgent(server.id, `${name}${suffix}`, { runtime: "claude", model: "sonnet" });
    await addAgent(channel.id, row.id);
    const { apiKey } = await mintAgentCredential({
      agentId: row.id,
      scopes: ["send", "read", "mentions", "tasks", "reactions", "channels"],
      name: "history-limit-test",
      issuedVia: "computer",
      createdByUserId: null,
    });
    return apiKey;
  };
  return { channel, a: await agent("HistA"), b: await agent("HistB") };
}

test("past its hourly budget an agent's history read answers 429 RATE_LIMITED with Retry-After; another agent and other reads keep going", async ({ app }) => {
  const s = await seed();
  const read = (apiKey: string, path = `/history?channel=${encodeURIComponent(`#${s.channel.name}`)}`) =>
    fetch(`${app.baseUrl}/internal/agent-api${path}`, { headers: { Authorization: `Bearer ${apiKey}` } });

  assert.equal((await read(s.a)).status, 200);
  assert.equal((await read(s.a)).status, 200);
  const refused = await read(s.a);
  assert.equal(refused.status, 429);
  const body = parseAgentApiRateLimitedBody(await refused.json());
  assert.ok(body, "the agent API's 429 body");
  assert.equal(body.details.operation, "historyRead");
  assert.equal(body.details.limit, 2);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);

  assert.equal((await read(s.b)).status, 200, "another agent has its own budget");
  assert.equal((await read(s.a, `/channel-members?channel=${encodeURIComponent(`#${s.channel.name}`)}`)).status, 200, "other reads are not counted");
  // A bad credential is answered by auth, never counted against anyone.
  assert.equal((await read("sk_agent_not-a-real-key")).status, 401);
});
