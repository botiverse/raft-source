// Task #113: runtimeConfig.codexAccess (how a Codex agent runs: absent = All
// Access, "auto", "inherit"). The Server stores it, and starts an agent with
// it, only where the Computer advertises DAEMON_CAPABILITY_CODEX_ACCESS_V1 (an
// older one would run Codex with full access); a client that predates the
// field keeps the stored choice; and only a person who may edit the agent can
// change it: the agent's own key reaches no route that writes runtimeConfig
// (nor envVars, where CODEX_HOME would be set). The choice is rolled out per
// server by codex_access_v0: off, the form has no Access field and a save that
// sets or changes it is refused (keeping or clearing a stored one still saves).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DAEMON_CAPABILITY_CODEX_ACCESS_V1, type RuntimeConfig } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { machines } from "../db/schema";
import { createAgent, getAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { CodexAccessUpgradeRequiredError } from "../services/agentOrchestrator";
import { enableCodexAccessForServer } from "../test/codexAccessFlagFixture";

const test = createApiTest();
const tag = () => randomUUID().slice(0, 6);
const CODEX = { version: 1, runtime: "codex", model: { kind: "preset", id: "gpt-5.5" }, mode: { kind: "default" }, reasoningEffort: null, envVars: null };

type Capability = boolean | null;

async function setup(app: { app: { get(key: string): unknown } }, seed: { human(): Promise<{ id: string }>; server(input: { owner: { id: string } }): Promise<{ id: string }> }, capable: Capability, options: { flag?: boolean } = {}) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  // codex_access_v0 (the per-server rollout): on unless a test turns it off.
  if (options.flag !== false) await enableCodexAccessForServer(server.id);
  const [machine] = await getDb().insert(machines).values({
    serverId: server.id,
    userId: owner.id,
    name: `codex-access-${tag()}`,
    apiKeyHash: `codex-access-${tag()}`,
    runtimes: ["codex"],
  }).returning();
  const orchestrator = app.app.get("agentOrchestrator") as Record<string, unknown>;
  const state = { capable };
  Object.assign(orchestrator, {
    machineCapabilityIfKnown: async (_machineId: string, capability: string) =>
      capability === DAEMON_CAPABILITY_CODEX_ACCESS_V1 ? state.capable : null,
    evictCache: () => {},
    liftWakeBlockForConfigChange: async () => {},
    applyAgentConfig: async () => "no_daemon",
  });
  const agent = await createAgent(server.id, `codex${tag()}`, { runtime: "codex", model: "gpt-5.5", machineId: machine!.id, creatorType: "user", creatorId: owner.id });
  return { owner, server, machine: machine!, agent, state };
}

const patchBody = (body: unknown) => ({ method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const storedAccess = async (id: string) => ((await getAgent(id))?.runtimeConfig as (RuntimeConfig & { codexAccess?: string }) | null)?.codexAccess;

test("a Codex access choice saves only on a Computer that advertises codex-access:v1", async ({ app, http, seed }) => {
  const { owner, server, agent, state } = await setup(app, seed, false);
  const editor = http.as(owner, server);

  const refused = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...CODEX, codexAccess: "auto" } }));
  assert.equal(refused.status, 409, await refused.clone().text());
  const refusal = await refused.json() as { code: string; error: string };
  assert.equal(refusal.code, "codex_access_upgrade_required");
  assert.equal(refusal.error, "Upgrade this Computer to use this Codex access choice.");
  assert.equal(await storedAccess(agent.id), undefined, "nothing stored: the agent keeps All Access");

  state.capable = null;
  const offline = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...CODEX, codexAccess: "inherit" } }));
  assert.equal(offline.status, 409);
  assert.equal((await offline.json() as { code: string }).code, "codex_access_computer_unreachable", "an unreachable Computer can't confirm a new choice");

  state.capable = true;
  const saved = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...CODEX, codexAccess: "auto" } }));
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(await storedAccess(agent.id), "auto");

  // A whole-config write from a client that predates the field (or sends null) keeps it.
  for (const body of [{ runtimeConfig: { ...CODEX, model: { kind: "preset", id: "gpt-5.6-sol" } } }, { runtimeConfig: { ...CODEX, codexAccess: null } }, { model: "gpt-5.5" }]) {
    const kept = await editor.request(`/api/agents/${agent.id}`, patchBody(body));
    assert.equal(kept.status, 200, await kept.clone().text());
    assert.equal(await storedAccess(agent.id), "auto", JSON.stringify(body));
  }

  // The Computer went back to an older Raft: even a model-only edit is refused, so the choice can't be resaved there.
  state.capable = false;
  const downgraded = await editor.request(`/api/agents/${agent.id}`, patchBody({ model: "gpt-5.6-sol" }));
  assert.equal(downgraded.status, 409);
  // ...but switching back to All Access (the v2 form says so) always works.
  const v2Full = await editor.request(`/api/agents/${agent.id}`, patchBody({
    formDefinitionRef: { protocolVersion: 2, runtimeId: "codex" },
    formValues: { model: "gpt-5.5", codexAccess: "full", envVars: {} },
  }));
  assert.equal(v2Full.status, 200, await v2Full.clone().text());
  assert.equal(await storedAccess(agent.id), undefined, "All Access stores no value");

  // A value for another runtime, or not one of the two, is refused.
  state.capable = true;
  const bad = await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...CODEX, codexAccess: "full" } }));
  assert.equal(bad.status, 400);
});

test("the start route answers a refused Codex access start 409 with the Computer upgrade words (the gate: agentOrchestrator.deterministic.test)", async ({ app, http, seed }) => {
  const { owner, server, agent } = await setup(app, seed, true);
  Object.assign(app.app.get("agentOrchestrator") as object, {
    hasMachineLocally: () => true,
    isMachineAccessRevoked: async () => false,
    startAgent: async () => { throw new CodexAccessUpgradeRequiredError(); },
  });
  const started = await http.as(owner, server).request(`/api/agents/${agent.id}/start`, { method: "POST" });
  assert.equal(started.status, 409, await started.clone().text());
  assert.deepEqual(await started.json(), { code: "codex_access_upgrade_required", error: "Upgrade this Computer to use this Codex access choice." });
});

test("an agent's own key cannot change its Codex access or its environment variables", async ({ app, http, seed }) => {
  const { owner, server, agent } = await setup(app, seed, true);
  const editor = http.as(owner, server);
  assert.equal((await editor.request(`/api/agents/${agent.id}`, patchBody({ runtimeConfig: { ...CODEX, codexAccess: "auto" } }))).status, 200);
  const envBefore = (await getAgent(agent.id))?.envVars ?? null;
  const { apiKey } = await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read"], name: "self", issuedVia: "human", createdByUserId: owner.id });
  const asAgent = { Authorization: `Bearer ${apiKey}`, "X-Server-Id": server.id, "Content-Type": "application/json" };

  // The person's edit route, with the agent's own key (requireAuth's assistant-as-owner path).
  for (const body of [
    { runtimeConfig: { ...CODEX, codexAccess: "inherit" } },
    { runtimeConfig: { ...CODEX } },
    { runtimeConfig: { ...CODEX, envVars: { CODEX_HOME: "/tmp/elsewhere" } } },
    { envVars: { CODEX_HOME: "/tmp/elsewhere" } },
  ]) {
    const res = await fetch(`${app.baseUrl}/api/agents/${agent.id}`, { method: "PATCH", headers: asAgent, body: JSON.stringify(body) });
    assert.ok(res.status === 401 || res.status === 403, `${JSON.stringify(body)}: ${res.status} ${await res.text()}`);
  }

  // The agent's own profile update takes only profile fields.
  for (const body of [{ runtimeConfig: { ...CODEX, codexAccess: "inherit" } }, { codexAccess: "inherit" }, { envVars: { CODEX_HOME: "/tmp/elsewhere" } }]) {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/profile`, { method: "POST", headers: asAgent, body: JSON.stringify(body) });
    assert.equal(res.status, 400, `${JSON.stringify(body)}: ${res.status} ${await res.text()}`);
  }

  assert.equal(await storedAccess(agent.id), "auto");
  assert.deepEqual((await getAgent(agent.id))?.envVars ?? null, envBefore);
});

type FormBody = { dataSchema: { properties: Record<string, unknown> }; uiSchema?: { order?: string[] }; optionSources?: Record<string, unknown>; values?: Record<string, unknown> };
const V3 = "clientCapabilities=dependent_select.custom_value_with_options,runtime_form.v3";

test("codex_access_v0 off: no Access field in the Codex create or edit form (v3); on: it is there; v2 without runtime_form.v3 is 410", async ({ app, http, seed }) => {
  const off = await setup(app, seed, true, { flag: false });
  const on = await setup(app, seed, true);
  const forms = async (fixture: typeof off) => {
    const client = http.as(fixture.owner, fixture.server);
    const out: Array<[string, FormBody]> = [];
    for (const [name, path] of [
      ["create v2", `/api/servers/${fixture.server.id}/machines/${fixture.machine.id}/runtime-forms/v2/codex`],
      ["edit v2", `/api/agents/${fixture.agent.id}/runtime-form`],
    ] as const) {
      const res = await client.request(path, {});
      assert.equal(res.status, 410, `${name}: ${await res.clone().text()}`);
      assert.equal((await res.json() as { code: string }).code, "runtime_form_v2_retired", name);
    }
    for (const [name, path] of [
      ["create v3", `/api/servers/${fixture.server.id}/machines/${fixture.machine.id}/runtime-forms/v2/codex?${V3}`],
      ["edit v3", `/api/agents/${fixture.agent.id}/runtime-form?${V3}`],
    ] as const) {
      const res = await client.request(path, {});
      assert.equal(res.status, 200, `${name}: ${await res.clone().text()}`);
      out.push([name, await res.json() as FormBody]);
    }
    return out;
  };
  for (const [name, form] of await forms(off)) {
    assert.equal("codexAccess" in form.dataSchema.properties, false, `flag off, ${name}: no field`);
    assert.equal(form.uiSchema?.order?.includes("codexAccess") ?? false, false, `flag off, ${name}: not ordered`);
    assert.equal("codexAccess" in (form.optionSources ?? {}), false, `flag off, ${name}: no source`);
    assert.equal("codexAccess" in (form.values ?? {}), false, `flag off, ${name}: no value`);
    assert.ok("model" in form.dataSchema.properties, `flag off, ${name}: the rest of the form stays`);
  }
  for (const [name, form] of await forms(on)) {
    assert.ok("codexAccess" in form.dataSchema.properties, `flag on, ${name}: the field`);
    if (name.startsWith("edit")) assert.equal(form.values?.codexAccess, "full", `flag on, ${name}: All Access`);
  }
});

test("codex_access_v0 off: setting or changing a Codex access choice is refused; keeping a stored one or clearing it to All Access saves", async ({ app, http, seed }) => {
  const { owner, server, machine, agent } = await setup(app, seed, true, { flag: false });
  const editor = http.as(owner, server);

  for (const body of [
    { runtimeConfig: { ...CODEX, codexAccess: "auto" } },
    { formDefinitionRef: { protocolVersion: 2, runtimeId: "codex" }, formValues: { model: "gpt-5.5", codexAccess: "inherit", envVars: {} } },
  ]) {
    const refused = await editor.request(`/api/agents/${agent.id}`, patchBody(body));
    assert.equal(refused.status, 409, await refused.clone().text());
    const refusal = await refused.json() as { code: string; error: string };
    assert.equal(refusal.code, "codex_access_unavailable", JSON.stringify(body));
    assert.equal(refusal.error, "This Codex access choice isn't available on this server yet.");
    assert.equal(await storedAccess(agent.id), undefined);
  }

  // Create with a choice: refused the same way, no agent.
  const created = await editor.request("/api/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: `codex-off-${tag()}`, machineId: machine.id, runtimeConfig: { ...CODEX, codexAccess: "auto" } }),
  });
  assert.equal(created.status, 409, await created.clone().text());
  assert.equal((await created.json() as { code: string }).code, "codex_access_unavailable");

  // A choice stored while the flag was on (or before it): kept by a model-only edit and a form edit that doesn't send it.
  const stored = await createAgent(server.id, `codex${tag()}`, {
    runtime: "codex",
    model: "gpt-5.5",
    runtimeConfig: { ...CODEX, codexAccess: "auto" } as RuntimeConfig,
    machineId: machine.id,
    creatorType: "user",
    creatorId: owner.id,
  });
  assert.equal(await storedAccess(stored.id), "auto");
  for (const body of [
    { model: "gpt-5.6-sol" },
    { runtimeConfig: { ...CODEX, codexAccess: "auto" } },
    { formDefinitionRef: { protocolVersion: 2, runtimeId: "codex" }, formValues: { model: "gpt-5.5", envVars: {} } },
  ]) {
    const kept = await editor.request(`/api/agents/${stored.id}`, patchBody(body));
    assert.equal(kept.status, 200, `${JSON.stringify(body)}: ${await kept.clone().text()}`);
    assert.equal(await storedAccess(stored.id), "auto", JSON.stringify(body));
  }
  // ...but not changed to another choice.
  const changed = await editor.request(`/api/agents/${stored.id}`, patchBody({ runtimeConfig: { ...CODEX, codexAccess: "inherit" } }));
  assert.equal(changed.status, 409);
  assert.equal((await changed.json() as { code: string }).code, "codex_access_unavailable");
  assert.equal(await storedAccess(stored.id), "auto");

  // Clearing to All Access works.
  const cleared = await editor.request(`/api/agents/${stored.id}`, patchBody({
    formDefinitionRef: { protocolVersion: 2, runtimeId: "codex" },
    formValues: { model: "gpt-5.5", codexAccess: "full", envVars: {} },
  }));
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.equal(await storedAccess(stored.id), undefined, "All Access stores no value");
});
