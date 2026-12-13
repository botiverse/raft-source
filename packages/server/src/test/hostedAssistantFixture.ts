// A hosted runtime as production configures it (a fake provider that records
// each call and answers it with success), and a personal assistant's row as
// the removed feature left it (`assistant_owner_user_id` set), for the tests
// of what still holds for those rows: their credentials are refused whole,
// nobody finds them, and the removal script archives them.
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { EXTERNAL_AGENT_RUNTIME_ID, EXTERNAL_AGENT_RUNTIME_MODEL } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agents } from "../db/schema";
import { createAgent } from "../services/agentService";
import { findOrCreateDM } from "../services/channelService";
import { recordAgentProvisioning } from "../services/agentRuntimeProvisionService";
import { __setAgentRuntimeProviderTransportForTests } from "../services/agentRuntimeProviderService";

const ENV_KEYS = ["SLOCK_PROVIDER_CREDENTIAL_KEY", "SERVER_URL", "DEPLOYMENT_ENV", "ANTIPROTON_PROVISIONING_TOKEN"] as const;

export type ProviderCall = { method: string; path: string };

/** Runs `run` with the hosted runtime configured; `calls` lists every provider request. */
export async function withHostedRuntime<T>(run: (calls: ProviderCall[]) => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.SLOCK_PROVIDER_CREDENTIAL_KEY = Buffer.alloc(32, 7).toString("base64");
  process.env.SERVER_URL = "https://raft.example.test/";
  delete process.env.DEPLOYMENT_ENV;
  process.env.ANTIPROTON_PROVISIONING_TOKEN = "pt-fake-provider-token-0123456789abcdef";
  const calls: ProviderCall[] = [];
  __setAgentRuntimeProviderTransportForTests({
    baseUrl: "https://antiproton.example.test",
    fetch: async (input, init) => {
      calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname });
      return init?.method === "POST" && String(input).endsWith("/provision/agents")
        ? Response.json({ providerAgentId: `raft_${(JSON.parse(String(init.body)) as { raftAgentId: string }).raftAgentId}`, status: "active", push: { registered: true } }, { status: 201 })
        : Response.json({});
    },
  });
  try {
    return await run(calls);
  } finally {
    __setAgentRuntimeProviderTransportForTests(null);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
}

/**
 * A personal assistant of `ownerUserId` as the removed feature made one: an
 * external agent with no machine, its owner link set, and its DM with its
 * owner. `hosted` (inside withHostedRuntime): its hosted provisioning queued,
 * as the feature queued it.
 */
export async function seedLegacyAssistant(input: { serverId: string; ownerUserId: string; hosted?: boolean }): Promise<{ agentId: string }> {
  const agent = await createAgent(input.serverId, `legacy-pa-${randomUUID().slice(0, 8)}`, {
    runtime: EXTERNAL_AGENT_RUNTIME_ID,
    model: EXTERNAL_AGENT_RUNTIME_MODEL,
    displayName: "Ottie",
    creatorType: "user",
    creatorId: input.ownerUserId,
    afterInsert: async (tx, created) => {
      await tx.update(agents).set({ assistantOwnerUserId: input.ownerUserId }).where(eq(agents.id, created.id));
      if (input.hosted) {
        await recordAgentProvisioning(tx, { agent: created, provider: "antiproton", createdByUserId: input.ownerUserId, model: null });
      }
    },
  });
  await findOrCreateDM(input.serverId, input.ownerUserId, agent.id);
  return { agentId: agent.id };
}

/** The same row set up after the fact, on an agent a test already made. */
export async function markLegacyAssistant(agentId: string, ownerUserId: string): Promise<void> {
  await getDb().update(agents).set({ assistantOwnerUserId: ownerUserId, machineId: null }).where(eq(agents.id, agentId));
}
