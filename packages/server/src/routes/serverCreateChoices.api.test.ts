// `raft server runtimes` (#triage:#821): GET /internal/agent-api/server/create-choices.
// Who sees what is the asking agent's OWN server role on its credential's
// server (Warden #triage:#821 msg=56769c23, member tier msg=8eb16a54):
// - a member agent: the server-wide runtimes and their compiled model lists,
//   byte-identical for every member agent, no Computer at all;
// - an admin agent (editMachines): each Computer from an allow-list of fields,
//   its runtimes as the dialog's runtime-options route projects them, and the
//   models from the shared cache only, unless one Computer and runtime are
//   named together (a live probe, rate-limited per agent and per Computer).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  AGENT_CREATE_CHOICES_PROBES_PER_AGENT,
  AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER,
  type RuntimeModelSourceOutcome,
} from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { machines, serverAgentMembers, serverMembers, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { ComputerProbeCacheService, createLocalComputerProbeCacheBackend } from "../services/computerProbeCacheService";
import { __peekCreateChoicesProbeCountsForTests, __resetCreateChoicesProbeCountsForTests } from "../services/createAgentChoices";
import { signReplicaRequestHeaders } from "../machineLocalReplay";
import { createServer } from "../services/serverService";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";

const test = createApiTest();

type AppHandle = { baseUrl: string; app: { get(name: string): unknown; set(name: string, value: unknown): void } };
type Body = Record<string, unknown>;

/** What only a Computer's own probe could know: never in the member tier. */
const CACHED_ONLY_MODEL = "gpt-cache-only-7b";
const CACHED: RuntimeModelSourceOutcome = {
  kind: "live",
  value: {
    models: [{ id: CACHED_ONLY_MODEL, label: "Cache Only 7B", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" }],
    default: CACHED_ONLY_MODEL,
  },
};
const LIVE: RuntimeModelSourceOutcome = {
  kind: "live",
  value: { models: [{ id: "gpt-live-now", label: "Live Now" }], default: "gpt-live-now" },
};

/** What the machine row holds that must never reach an agent. */
const SECRETS = {
  hostname: "secret-host-7f3a.local",
  os: "darwin-secret-os",
  daemonVersion: "9.8.7-secret",
  computerVersion: "6.5.4-secret",
};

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

async function setAgentRole(serverId: string, agentId: string, role: "member" | "admin") {
  await getDb().update(serverAgentMembers).set({ role })
    .where(and(eq(serverAgentMembers.serverId, serverId), eq(serverAgentMembers.agentId, agentId)));
}

async function seedServer(label: string) {
  const owner = await seedUser(`${label}-owner`);
  const short = randomUUID().slice(0, 8);
  const server = await createServer(`${label} server`, `${label}-${short}`, owner.id);
  const member = await seedUser(`${label}-member`);
  await getDb().insert(serverMembers).values({ serverId: server.id, userId: member.id, role: "member" });
  const [machine] = await getDb().insert(machines).values({
    serverId: server.id,
    userId: owner.id,
    name: `lab-mac-${short}`,
    description: "Browser QA only",
    apiKeyHash: `hash-${short}`,
    runtimes: ["codex", "claude"],
    ...SECRETS,
  }).returning();
  const agent = async (name: string, role: "member" | "admin") => {
    const created = await createAgent(server.id, `${name}${randomUUID().slice(0, 6)}`, { runtime: "claude", creatorType: "user", creatorId: owner.id });
    await setAgentRole(server.id, created.id, role);
    const { apiKey } = await mintAgentCredential({ agentId: created.id, scopes: ["read"], name: "create-choices", issuedVia: "human", createdByUserId: owner.id });
    return { ...created, key: apiKey };
  };
  return { owner, member, server, machine: machine!, agent };
}

/** The real orchestrator, with the Computer's status and model probe stubbed; counts the probes. */
function useComputer(app: AppHandle, detect: () => Promise<RuntimeModelSourceOutcome> = async () => LIVE) {
  const probes = new ComputerProbeCacheService(createLocalComputerProbeCacheBackend(Date.now, new Map()), { waitMs: 200 });
  app.app.set("computerProbeCache", probes);
  const real = app.app.get("agentOrchestrator") as Record<string, unknown>;
  const calls = { detect: 0, forced: [] as boolean[], status: "online" };
  const overrides: Record<string, unknown> = {
    hasMachineLocally: () => true,
    isMachineAccessRevoked: async () => false,
    getMachineStatus: async () => calls.status,
    detectMachineRuntimeModels: async (_machineId: string, _runtime: string, options?: { force?: boolean }) => {
      calls.detect += 1;
      calls.forced.push(options?.force === true);
      return detect();
    },
  };
  app.app.set("agentOrchestrator", new Proxy(real, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in overrides) return overrides[prop];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));
  return { probes, calls };
}

async function choices(app: AppHandle, key: string, query = "", headers: Record<string, string> = {}) {
  const res = await fetch(`${app.baseUrl}/internal/agent-api/server/create-choices${query}`, { headers: { ...headers, Authorization: `Bearer ${key}` } });
  const raw = await res.text();
  return { status: res.status, raw, body: (raw ? JSON.parse(raw) : {}) as Body };
}

function assertNoMachineSecrets(raw: string, machineId: string) {
  for (const secret of [machineId, ...Object.values(SECRETS)]) assert.ok(!raw.includes(secret), `leaked ${secret}`);
  assert.doesNotMatch(raw, /"(machineId|hostname|os|daemonVersion|computerVersion|path|workspacePath|owner|creator|attachedBy|controlledByCurrentUser|account|usage|raftCapabilities|capabilityStatus|admissionStatus|formDefinitionRef|runtimeFormV2)"/);
}

test.beforeEach(() => __resetCreateChoicesProbeCountsForTests());

test("an admin agent lists each Computer from the allow-list, with the dialog's runtime rows and the cached models; the listing never asks a Computer", async ({ app }) => {
  const { probes, calls } = useComputer(app);
  const f = await seedServer("cc-admin");
  const admin = await f.agent("admin", "admin");
  await probes.probeModels(f.machine.id, "codex", async () => CACHED);
  const before = calls.detect;

  const res = await choices(app, admin.key);
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.body.tier, "full");
  assert.equal(calls.detect, before, "a listing reads the cache only");
  assertNoMachineSecrets(res.raw, f.machine.id);

  const computers = res.body.computers as Array<Body>;
  assert.equal(computers.length, 1);
  assert.deepEqual(Object.keys(computers[0]!).sort(), ["description", "name", "online", "runtimes"]);
  assert.deepEqual([computers[0]!.name, computers[0]!.description, computers[0]!.online], [f.machine.name, "Browser QA only", true]);
  const runtimes = computers[0]!.runtimes as Array<Body>;
  for (const runtime of runtimes) assert.deepEqual(Object.keys(runtime).sort(), ["id", "models", "reason", "selectable"]);
  const codex = runtimes.find((runtime) => runtime.id === "codex")!;
  assert.equal(codex.selectable, true);
  const codexModels = codex.models as { state: string; fetchedAt?: string; groups: Array<{ models: Body[] }> };
  assert.equal(codexModels.state, "cached");
  assert.equal(typeof codexModels.fetchedAt, "string");
  assert.deepEqual(codexModels.groups[0]!.models, [{ id: CACHED_ONLY_MODEL, label: "Cache Only 7B", efforts: ["low", "high"], defaultEffort: "high" }]);
  const notInstalled = runtimes.find((runtime) => runtime.id !== "codex" && runtime.id !== "claude" && runtime.selectable === false);
  assert.deepEqual([notInstalled?.reason, notInstalled?.models], ["not_installed", null], "a runtime the Computer lacks: the dialog's reason, no models read");

  // Same rows as the dialog's own route gives the owner for this Computer.
  const web = await fetch(`${app.baseUrl}/api/servers/${f.server.id}/machines/${f.machine.id}/runtime-options`, {
    headers: { Authorization: `Bearer ${await tokenForHuman(f.owner.email)}`, "X-Server-Id": f.server.id, "X-Raft-Runtime-Form-V2": "1" },
  });
  assert.equal(web.status, 200);
  const webOptions = (await web.json() as { options: Array<{ runtimeId: string; canSelectInThisContext: boolean }> }).options;
  assert.deepEqual(
    runtimes.map((runtime) => [runtime.id, runtime.selectable]),
    webOptions.map((option) => [option.runtimeId, option.canSelectInThisContext]),
    "the agent's runtime set for this Computer is the dialog route's",
  );
});

test("member agents get the server-wide runtimes and compiled model lists only: byte-identical, no Computer, no probe-cache model, no hosted entry", async ({ app }) => {
  const { probes, calls } = useComputer(app);
  const f = await seedServer("cc-member");
  await probes.probeModels(f.machine.id, "codex", async () => CACHED);
  const one = await f.agent("plain", "member");
  const two = await f.agent("other", "member");
  const before = calls.detect;

  const a = await choices(app, one.key);
  const b = await choices(app, two.key);
  assert.equal(a.status, 200, a.raw);
  assert.equal(a.raw, b.raw, "every member agent gets the same answer");
  assert.deepEqual([a.body.tier, a.body.computers, a.body.hosted], ["member", null, null]);
  assert.ok(!a.raw.includes(CACHED_ONLY_MODEL), "nothing from the probe cache");
  assert.ok(!a.raw.includes(f.machine.name), "no Computer named");
  assertNoMachineSecrets(a.raw, f.machine.id);
  assert.equal(calls.detect, before);

  const runtimes = a.body.runtimes as Array<{ id: string; staticModels: Array<{ id: string; efforts?: string[] }> | null }>;
  const claude = runtimes.find((runtime) => runtime.id === "claude");
  assert.ok(claude?.staticModels?.some((model) => model.id === "sonnet" && (model.efforts ?? []).includes("high")), "Claude Code's compiled list, with efforts");
  assert.equal(runtimes.find((runtime) => runtime.id === "codex")?.staticModels, null, "codex's models come from each Computer: none here");

  // A Computer it may not see is the same 404 as one that does not exist.
  const admin = await f.agent("admin", "admin");
  const hidden = await choices(app, one.key, `?computer=${encodeURIComponent(f.machine.name)}&runtime=codex`);
  const missing = await choices(app, admin.key, `?computer=${encodeURIComponent("no-such-computer")}`);
  assert.equal(hidden.status, 404);
  assert.deepEqual(hidden.body, missing.body);
  assert.equal(calls.detect, before, "a member's named Computer is never probed");
});

test("one Computer and runtime named together: asked now, admin agents only, rate-limited per agent and per Computer", async ({ app }) => {
  const { calls } = useComputer(app);
  const f = await seedServer("cc-live");
  const query = `?computer=${encodeURIComponent(f.machine.name)}&runtime=codex`;
  const first = await f.agent("prober", "admin");

  const live = await choices(app, first.key, query);
  assert.equal(live.status, 200, live.raw);
  assert.equal(calls.detect, 1);
  assert.deepEqual(calls.forced, [true], "asked now: past the Computer's own model-list cache");
  const runtimes = (live.body.computers as Array<{ runtimes: Array<{ id: string; models: { state: string; groups: Array<{ models: Body[] }> } }> }>)[0]!.runtimes;
  assert.deepEqual(runtimes.map((runtime) => runtime.id), ["codex"]);
  assert.equal(runtimes[0]!.models.state, "live");
  assert.deepEqual(runtimes[0]!.models.groups[0]!.models.map((model) => model.id), ["gpt-live-now"]);
  assert.equal(live.body.hosted, null, "a named Computer: no hosted list");

  for (let i = 1; i < AGENT_CREATE_CHOICES_PROBES_PER_AGENT; i += 1) assert.equal((await choices(app, first.key, query)).status, 200);
  const perAgent = await choices(app, first.key, query);
  assert.equal(perAgent.status, 429, perAgent.raw);
  assert.match(String(perAgent.body.error), /This agent asked Computers/);
  assert.equal(calls.detect, AGENT_CREATE_CHOICES_PROBES_PER_AGENT, "a refused probe asks nobody");
  assert.equal((await choices(app, first.key)).status, 200, "the cached listing is not limited");

  // Other agents fill the Computer's window.
  let spent = AGENT_CREATE_CHOICES_PROBES_PER_AGENT;
  while (spent < AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER) {
    const next = await f.agent("prober", "admin");
    for (let i = 0; i < AGENT_CREATE_CHOICES_PROBES_PER_AGENT && spent < AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER; i += 1, spent += 1) {
      assert.equal((await choices(app, next.key, query)).status, 200);
    }
  }
  const fresh = await f.agent("late", "admin");
  const perComputer = await choices(app, fresh.key, query);
  assert.equal(perComputer.status, 429, perComputer.raw);
  assert.match(String(perComputer.body.error), /That Computer was asked/);
});

test("the server is the credential's: an admin agent of another server learns nothing of this server's Computers", async ({ app }) => {
  const { probes } = useComputer(app);
  const host = await seedServer("cc-host");
  await probes.probeModels(host.machine.id, "codex", async () => CACHED);
  const peerServer = await createServer("cc peer", `cc-peer-${randomUUID().slice(0, 8)}`, host.member.id);
  const peer = await createAgent(peerServer.id, `peer${randomUUID().slice(0, 6)}`, { runtime: "claude", creatorType: "user", creatorId: host.member.id });
  await setAgentRole(peerServer.id, peer.id, "admin");
  const { apiKey } = await mintAgentCredential({ agentId: peer.id, scopes: ["read"], name: "peer", issuedVia: "human", createdByUserId: host.member.id });

  const listed = await choices(app, apiKey);
  assert.equal(listed.status, 200, listed.raw);
  assert.deepEqual(listed.body.computers, []);
  assert.ok(!listed.raw.includes(host.machine.name));
  assert.ok(!listed.raw.includes(CACHED_ONLY_MODEL));
  assertNoMachineSecrets(listed.raw, host.machine.id);
  const named = await choices(app, apiKey, `?computer=${encodeURIComponent(host.machine.name)}&runtime=codex`);
  assert.equal(named.status, 404);
});

test("a live probe's budget is spent only when it goes out, and a full Computer costs the agent nothing", async ({ app }) => {
  const { calls } = useComputer(app);
  const f = await seedServer("cc-budget");
  const prober = await f.agent("prober", "admin");
  const named = (runtime: string) => `?computer=${encodeURIComponent(f.machine.name)}&runtime=${runtime}`;

  // Offline: the dialog lists no models there, so nothing is asked or spent.
  calls.status = "offline";
  const offline = await choices(app, prober.key, named("codex"));
  assert.equal(offline.status, 200, offline.raw);
  assert.deepEqual(await __peekCreateChoicesProbeCountsForTests(prober.id, f.machine.id), { agent: 0, computer: 0 });
  calls.status = "online";

  // A runtime the Computer does not have: not selectable there, nothing spent.
  const listed = await choices(app, prober.key);
  const missing = ((listed.body.computers as Array<{ runtimes: Array<{ id: string; selectable: boolean }> }>)[0]!.runtimes)
    .find((runtime) => !runtime.selectable)!;
  const notInstalled = await choices(app, prober.key, named(missing.id));
  assert.equal(notInstalled.status, 200, notInstalled.raw);
  assert.deepEqual(await __peekCreateChoicesProbeCountsForTests(prober.id, f.machine.id), { agent: 0, computer: 0 });
  assert.equal(calls.detect, 0);

  // Others fill the Computer's window; this agent is then refused without spending its own slot.
  let spent = 0;
  while (spent < AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER) {
    const next = await f.agent("filler", "admin");
    for (let i = 0; i < AGENT_CREATE_CHOICES_PROBES_PER_AGENT && spent < AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER; i += 1, spent += 1) {
      assert.equal((await choices(app, next.key, named("codex"))).status, 200);
    }
  }
  const refused = await choices(app, prober.key, named("codex"));
  assert.equal(refused.status, 429, refused.raw);
  assert.match(String(refused.body.error), /That Computer was asked/);
  assert.deepEqual(await __peekCreateChoicesProbeCountsForTests(prober.id, f.machine.id), { agent: 0, computer: AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER });
});

test("a replica's replay: a valid signature is not counted again; an invalid one is refused and counted once", async ({ app }) => {
  useComputer(app);
  const f = await seedServer("cc-replay");
  const prober = await f.agent("prober", "admin");
  // The signed path must be the request's own, byte for byte.
  const query = `?computer=${encodeURIComponent(f.machine.name)}&runtime=codex`;
  const path = `/internal/agent-api/server/create-choices${query}`;

  const replayed = await choices(app, prober.key, query, signReplicaRequestHeaders("GET", path, f.machine.id));
  assert.equal(replayed.status, 200, replayed.raw);
  assert.deepEqual(await __peekCreateChoicesProbeCountsForTests(prober.id, f.machine.id), { agent: 0, computer: 0 }, "the replica counted it");

  const forged = signReplicaRequestHeaders("GET", path, f.machine.id);
  const signatureHeader = Object.keys(forged).find((name) => /signature/i.test(name))!;
  forged[signatureHeader] = "0".repeat(forged[signatureHeader]!.length);
  const invalid = await choices(app, prober.key, query, forged);
  assert.equal(invalid.status, 400, invalid.raw);
  assert.deepEqual(await __peekCreateChoicesProbeCountsForTests(prober.id, f.machine.id), { agent: 1, computer: 1 });
});

test("a Computer name two Computers share is refused, never one picked; a member still gets the plain 404", async ({ app }) => {
  const { calls } = useComputer(app);
  const f = await seedServer("cc-twins");
  await getDb().insert(machines).values({
    serverId: f.server.id,
    userId: f.owner.id,
    name: f.machine.name,
    apiKeyHash: `hash-twin-${randomUUID().slice(0, 8)}`,
    runtimes: ["codex"],
  });
  const admin = await f.agent("admin", "admin");
  const member = await f.agent("plain", "member");

  for (const query of [`?computer=${encodeURIComponent(f.machine.name)}`, `?computer=${encodeURIComponent(f.machine.name)}&runtime=codex`]) {
    const res = await choices(app, admin.key, query);
    assert.equal(res.status, 409, res.raw);
    assert.equal(res.body.code, "computer_name_ambiguous");
    assert.match(String(res.body.error), /2 Computers on this server have that name/);
  }
  assert.equal(calls.detect, 0);
  assert.deepEqual(await __peekCreateChoicesProbeCountsForTests(admin.id, f.machine.id), { agent: 0, computer: 0 });
  const hidden = await choices(app, member.key, `?computer=${encodeURIComponent(f.machine.name)}`);
  assert.equal(hidden.status, 404);
});
