import { expect, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { agents, channels, featureFlags, messages, raftbenchConfigs, raftbenchLatestRuns, raftbenchServiceAgents, serverAgentMembers, serverMembers, servers } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { advanceServer } from "./controls";

// The source check's per-channel lookups, and whether a transaction was open when each ran.
// `onFirstCheck` runs once, at the first lookup made outside a transaction.
const observed = vi.hoisted(() => ({
  lookups: [] as Array<{ call: string; channelId: string; inTransaction: boolean }>,
  onFirstCheck: null as null | (() => Promise<void>),
}));
vi.mock("../services/channelService", async (importOriginal) => {
  const real = await importOriginal<typeof import("../services/channelService")>();
  const { isInTransaction } = await import("../db/ambientTransaction");
  const watch = <F extends (channelId: string, ...rest: never[]) => Promise<unknown>>(call: string, lookup: F) =>
    (async (channelId: string, ...rest: never[]) => {
      const inTransaction = isInTransaction();
      observed.lookups.push({ call, channelId, inTransaction });
      const hook = inTransaction ? null : observed.onFirstCheck;
      observed.onFirstCheck = null;
      if (hook) await hook();
      return lookup(channelId, ...rest);
    }) as F;
  return {
    ...real,
    getChannel: watch("getChannel", real.getChannel),
    canUserAccessChannel: watch("canUserAccessChannel", real.canUserAccessChannel),
    canAgentAccessChannel: watch("canAgentAccessChannel", real.canAgentAccessChannel),
  };
});

const test = createApiTest();
const serverId = "90623df1-20ed-4321-88a1-e4e2b411a252";

// #proj-deploy:#64: run inside the locking transaction, these lookups held the
// config/run FOR UPDATE locks and a pool connection for 10–75 s under load.
test("RaftBench source checks run before the locking transaction, and a scope change between them is checked again", async ({ app, db, seed, onTestFinished }) => {
  const oldEnv = process.env.DEPLOYMENT_ENV;
  process.env.DEPLOYMENT_ENV = "staging";
  onTestFinished(() => { if (oldEnv === undefined) delete process.env.DEPLOYMENT_ENV; else process.env.DEPLOYMENT_ENV = oldEnv; });
  const owner = await seed.human();
  await db.insert(featureFlags).values({ key: "raftbench_overview_v0", randomizationUnit: "server", salt: "synthetic", defaultEnabled: true }).onConflictDoUpdate({ target: featureFlags.key, set: { enabled: true, killSwitch: false, defaultEnabled: true } });
  await db.insert(servers).values({ id: serverId, ownerId: owner.id, name: "Synthetic QA", slug: "synthetic-source-checks" });
  await db.insert(serverMembers).values({ serverId, userId: owner.id, role: "owner", setupStatus: "complete" });
  const [agent] = await db.insert(agents).values({ serverId, name: "AnalysisService", runtime: "external" }).returning();
  await db.insert(serverAgentMembers).values({ serverId, agentId: agent.id, role: "member" });
  const [first, second] = await db.insert(channels).values([{ serverId, name: "synthetic-first", type: "channel" }, { serverId, name: "synthetic-second", type: "channel" }]).returning();
  await db.insert(messages).values([first, second].map(channel => ({ channelId: channel.id, senderId: owner.id, senderType: "user" as const, content: `Synthetic ${channel.name}`, createdAt: new Date(Date.now() - 60_000) })));
  await db.insert(raftbenchConfigs).values({ serverId, configuredByUserId: owner.id, enabled: true, agentId: agent.id, channelIds: [first.id], revision: 1 });
  await db.insert(raftbenchServiceAgents).values({ serverId, agentId: agent.id });
  const credential = await mintAgentCredential({ agentId: agent.id, scopes: ["read", "raftbench"], name: "Synthetic analysis", issuedVia: "human", createdByUserId: owner.id });
  const call = (path: string, body?: unknown) => fetch(`${app.baseUrl}/internal/agent-api/raftbench/${path}`, { headers: { Authorization: `Bearer ${credential.apiKey}`, "Content-Type": "application/json" }, method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  // The scope changes after the worker checked it and before it locks the config: it must check again.
  observed.onFirstCheck = async () => { await db.update(raftbenchConfigs).set({ channelIds: [first.id, second.id] }).where(eq(raftbenchConfigs.serverId, serverId)); };
  await advanceServer(serverId);
  const [run] = await db.select().from(raftbenchLatestRuns).where(eq(raftbenchLatestRuns.serverId, serverId));
  expect(run?.status).toBe("queued");
  expect(observed.lookups.filter(lookup => lookup.inTransaction)).toEqual([]);
  expect(observed.lookups.some(lookup => lookup.call === "canAgentAccessChannel" && lookup.channelId === second.id)).toBe(true);

  const workerLookups = observed.lookups.length;
  const context = await call(`context?runId=${run.runId}`);
  const contextBody = await context.json();
  expect(context.status, JSON.stringify(contextBody)).toBe(200);
  expect(contextBody.sourceText).toContain("Synthetic synthetic-second");
  const submitted = await call("submit", { runId: run.runId, revision: 1, status: "incomplete", reason: "Synthetic batch", patterns: [], gaps: ["partial_scan"] });
  expect(submitted.status, await submitted.clone().text()).toBe(200);
  // Both agent calls checked their sources, and neither did it inside its transaction.
  expect(observed.lookups.length).toBeGreaterThan(workerLookups);
  expect(observed.lookups.filter(lookup => lookup.inTransaction)).toEqual([]);
});
