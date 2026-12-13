// #oar-raft:#82: runtimeConfig.context (a Bottega agent's context size). An
// older Computer drops the field and runs the agent at bottega's default, so
// the Server saves a new or changed size only where the Computer advertises
// DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1 (bottegaContextGate.ts).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1, type RuntimeConfig } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { machines } from "../db/schema";
import { createAgent, getAgent } from "../services/agentService";

const test = createApiTest();
const tag = () => randomUUID().slice(0, 6);
const BOTTEGA = {
  version: 1,
  runtime: "bottega",
  provider: { kind: "preset", providerId: "deepseek", apiKey: "sk-bottega-context-test" },
  model: { kind: "preset", id: "deepseek/deepseek-v4-pro" },
  mode: { kind: "default" },
  reasoningEffort: null,
  envVars: null,
};

const patchBody = (body: unknown) => ({ method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const storedContext = async (id: string) => ((await getAgent(id))?.runtimeConfig as (RuntimeConfig & { context?: number }) | null)?.context;

test("a context size saves only on a Computer that advertises bottega-context:v1; an unchanged one keeps saving there", async ({ app, http, seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const [machine] = await getDb().insert(machines).values({
    serverId: server.id,
    userId: owner.id,
    name: `bottega-context-${tag()}`,
    apiKeyHash: `bottega-context-${tag()}`,
    runtimes: ["bottega"],
  }).returning();
  const state: { capable: boolean | null } = { capable: false };
  Object.assign(app.app.get("agentOrchestrator") as object, {
    machineCapabilityIfKnown: async (_machineId: string, capability: string) =>
      capability === DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1 ? state.capable : null,
    evictCache: () => {},
    liftWakeBlockForConfigChange: async () => {},
    applyAgentConfig: async () => "no_daemon",
  });
  const agent = await createAgent(server.id, `bottega${tag()}`, {
    runtime: "bottega",
    model: BOTTEGA.model.id,
    runtimeConfig: BOTTEGA as RuntimeConfig,
    machineId: machine!.id,
    creatorType: "user",
    creatorId: owner.id,
  });
  const editor = http.as(owner, server);

  const refused = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...BOTTEGA, context: 65_536 } }));
  assert.equal(refused.status, 409, await refused.clone().text());
  const refusal = await refused.json() as { code: string; error: string };
  assert.equal(refusal.code, "bottega_context_upgrade_required");
  assert.equal(refusal.error, "Upgrade this Computer to choose a context size.");
  assert.equal(await storedContext(agent.id), undefined, "nothing stored");

  state.capable = null;
  const offline = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...BOTTEGA, context: 65_536 } }));
  assert.equal(offline.status, 409);
  assert.equal((await offline.json() as { code: string }).code, "bottega_context_computer_unreachable");

  state.capable = true;
  const saved = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...BOTTEGA, context: 65_536 } }));
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(await storedContext(agent.id), 65_536);

  // The Computer went back to an older Raft: the stored size can be kept or cleared, not changed.
  state.capable = false;
  const kept = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...BOTTEGA, context: 65_536 } }));
  assert.equal(kept.status, 200, await kept.clone().text());
  const changed = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...BOTTEGA, context: 131_072 } }));
  assert.equal(changed.status, 409);
  assert.equal(await storedContext(agent.id), 65_536);
  const cleared = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...BOTTEGA } }));
  assert.equal(cleared.status, 200, await cleared.clone().text());

  // Create with a size on that Computer: refused, no agent.
  const name = `bottega-new-${tag()}`;
  const created = await editor.request("/api/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, machineId: machine!.id, runtimeConfig: { ...BOTTEGA, context: 65_536 } }),
  });
  assert.equal(created.status, 409, await created.clone().text());
  assert.equal((await created.json() as { code: string }).code, "bottega_context_upgrade_required");
});
