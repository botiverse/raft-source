// The typed `reactions` of the agent API's message envelope (#wg-ax:#26 §2):
// per emoji its count and who reacted, by handle and kind, at most
// AGENT_API_MESSAGE_REACTION_REACTORS_MAX named. On every read that hands
// messages over, with no flag: `agent_reaction_notices_v0` is off here.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { AGENT_API_MESSAGE_REACTION_REACTORS_MAX, agentApiMessageEnvelopeSchema, type AgentApiMessageEnvelope } from "@botiverse/raft-shared";

import { createApiTest } from "../test/integration/apiTest";
import type { createSeed } from "../test/integration/seed";
import { getDb } from "../db/index";
import { agents, messageReactions, servers, thirdPartyAgentEvents, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent, deleteAgent } from "../services/agentService";
import { addAgent } from "../services/channelService";
import { createMessage } from "../services/messageService";

const test = createApiTest();

test("history and the reaction routes: each message's reactions name who reacted, by handle and kind, capped; none when it has none", async ({ app, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human({ name: `tygg-${suffix}`, displayName: "Tygg Display" });
  const people = [];
  for (let index = 0; index < AGENT_API_MESSAGE_REACTION_REACTORS_MAX; index += 1) people.push(await seed.human());
  const server = await seed.server({ owner, members: people });
  const channel = await seed.channel({ server, members: [owner, ...people], name: `proj-${suffix}` });
  const reader = await createAgent(server.id, `Reader${suffix}`, { runtime: "claude", model: "sonnet" });
  const other = await createAgent(server.id, `Other${suffix}`, { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, reader.id);
  await addAgent(channel.id, other.id);
  const key = async (agentId: string) => (await mintAgentCredential({ agentId, scopes: ["read", "send", "reactions"], name: `mr-${suffix}`, issuedVia: "computer", createdByUserId: null })).apiKey;
  const [readerKey, otherKey] = [await key(reader.id), await key(other.id)];
  const reacted = await createMessage(channel.id, "agent", reader.id, "Deploy plan is ready");
  const plain = await createMessage(channel.id, "user", owner.id, "no reactions here");

  // ✅ by tygg then the other agent; 👍 by tygg and five more people (six in all), in that order.
  const at = Date.now() - 60_000;
  const react = (reactorType: "user" | "agent", reactorId: string, emoji: string, order: number) =>
    getDb().insert(messageReactions).values({ messageId: reacted.id, reactorType, reactorId, emoji, createdAt: new Date(at + order * 1000) });
  await react("user", owner.id, "✅", 0);
  await react("agent", other.id, "✅", 1);
  await react("user", owner.id, "👍", 2);
  for (const [index, person] of people.entries()) await react("user", person.id, "👍", 3 + index);

  const history = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${channel.name}`)}&limit=50&consume=false`, {
    headers: { Authorization: `Bearer ${readerKey}` },
  });
  assert.equal(history.status, 200, await history.clone().text());
  const body = await history.json() as { messages: AgentApiMessageEnvelope[] };
  for (const message of body.messages) assert.equal(agentApiMessageEnvelopeSchema.safeParse(message).success, true);
  const envelope = body.messages.find((message) => message.id === reacted.id)!;
  assert.deepEqual(envelope.reactions?.map((reaction) => ({ emoji: reaction.emoji, count: reaction.count, reactors: reaction.reactors })), [
    {
      emoji: "✅",
      count: 2,
      reactors: [{ name: owner.name, kind: "human" }, { name: other.name, kind: "agent" }],
    },
    {
      emoji: "👍",
      // The true total; the list names the first five, in the order they reacted.
      count: AGENT_API_MESSAGE_REACTION_REACTORS_MAX + 1,
      reactors: [owner, ...people].slice(0, AGENT_API_MESSAGE_REACTION_REACTORS_MAX).map((person) => ({ name: person.name, kind: "human" })),
    },
  ]);
  assert.deepEqual(body.messages.find((message) => message.id === plain.id)!.reactions ?? [], []);

  // The reaction routes answer the same envelope.
  const add = await fetch(`${app.baseUrl}/internal/agent-api/messages/${plain.id}/reactions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${otherKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ emoji: "👀" }),
  });
  assert.equal(add.status, 200, await add.clone().text());
  const added = await add.json() as AgentApiMessageEnvelope;
  assert.deepEqual(added.reactions?.map((reaction) => ({ emoji: reaction.emoji, count: reaction.count, reactors: reaction.reactors })), [
    { emoji: "👀", count: 1, reactors: [{ name: other.name, kind: "agent" }] },
  ]);

  // Not gated: no reaction notice flag exists here, and nothing was queued for the reactions above.
  assert.deepEqual(await getDb().select({ id: thirdPartyAgentEvents.id }).from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.agentId, reader.id)), []);
});

/** One message in a new channel with a ✅ from each reactor, in order, and what the reading agent's history says of it after `change`. */
async function reactorsAsAnAgentReads(
  { app, seed }: { app: { baseUrl: string }; seed: ReturnType<typeof createSeed> },
  build: (made: { suffix: string; serverId: string }) => Promise<{ reactors: Array<["user" | "agent", string]>; change: () => Promise<void> }>,
  members: Array<typeof users.$inferSelect> = [],
) {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human({ name: `tygg-${suffix}`, displayName: "Tygg Display" });
  const server = await seed.server({ owner, members });
  const channel = await seed.channel({ server, members: [owner, ...members], name: `proj-${suffix}` });
  const reader = await createAgent(server.id, `Reader${suffix}`, { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, reader.id);
  const { apiKey } = await mintAgentCredential({ agentId: reader.id, scopes: ["read"], name: `mr-${suffix}`, issuedVia: "computer", createdByUserId: null });
  const message = await createMessage(channel.id, "user", owner.id, "Deploy plan is ready");
  const { reactors, change } = await build({ suffix, serverId: server.id });
  const at = Date.now() - 60_000;
  for (const [order, [reactorType, reactorId]] of [...reactors, ["user", owner.id] as ["user", string]].entries()) {
    await getDb().insert(messageReactions).values({ messageId: message.id, reactorType, reactorId, emoji: "✅", createdAt: new Date(at + order * 1000) });
  }
  await change();
  const history = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${channel.name}`)}&limit=50&consume=false`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  assert.equal(history.status, 200, await history.clone().text());
  const body = await history.json() as { messages: AgentApiMessageEnvelope[] };
  const envelope = body.messages.find((each) => each.id === message.id)!;
  assert.equal(agentApiMessageEnvelopeSchema.safeParse(envelope).success, true);
  return { owner, suffix, reactors: envelope.reactions![0]!.reactors };
}

test("a deleted agent's reaction is marked no_current_handle: its name is the display name the web shows, free text, never a handle", async ({ app, seed }) => {
  let live!: { id: string; name: string };
  let ownerName = "";
  const read = await reactorsAsAnAgentReads({ app, seed }, async ({ suffix, serverId }) => {
    live = await createAgent(serverId, `Live${suffix}`, { runtime: "claude", model: "sonnet" });
    const deleted = await createAgent(serverId, `Deleted${suffix}`, { runtime: "claude", model: "sonnet" });
    ownerName = `tygg-${suffix}`;
    return {
      reactors: [["agent", deleted.id], ["agent", live.id]],
      change: async () => {
        // A display name is free text: here it is the owner's handle, which passes the handle grammar.
        await getDb().update(agents).set({ displayName: ownerName }).where(eq(agents.id, deleted.id));
        await deleteAgent(deleted.id);
      },
    };
  });
  assert.deepEqual(read.reactors, [
    { name: ownerName, kind: "agent", no_current_handle: true },
    // A live account's own name carries no mark.
    { name: live.name, kind: "agent" },
    { name: read.owner.name, kind: "human" },
  ]);
});

test("a reaction from an agent of a closed server is marked no_current_handle, purged (the placeholder name) or not; a reopened server's agent is named again", async ({ app, seed }) => {
  for (const state of ["purged", "closed", "reopened"] as const) {
    let agent!: { id: string; name: string };
    let live!: { id: string; name: string };
    const read = await reactorsAsAnAgentReads({ app, seed }, async ({ suffix, serverId }) => {
      const other = await seed.server({ owner: await seed.human() });
      agent = await createAgent(other.id, `Elsewhere${suffix}`, { runtime: "claude", model: "sonnet" });
      live = await createAgent(serverId, `Live${suffix}`, { runtime: "claude", model: "sonnet" });
      return {
        reactors: [["agent", agent.id], ["agent", live.id]],
        change: async () => {
          await getDb().update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, other.id));
          // What the closed-server purge leaves: the row kept, not deleted, renamed to the placeholder.
          if (state === "purged") await getDb().update(agents).set({ name: `deleted-agent-${agent.id.replaceAll("-", "")}`, displayName: null }).where(eq(agents.id, agent.id));
          if (state === "reopened") await getDb().update(servers).set({ deletedAt: null }).where(eq(servers.id, other.id));
        },
      };
    });
    const [first, ...rest] = read.reactors!;
    assert.deepEqual(rest, [{ name: live.name, kind: "agent" }, { name: read.owner.name, kind: "human" }], state);
    if (state === "reopened") assert.deepEqual(first, { name: agent.name, kind: "agent" });
    else {
      assert.equal(first!.kind, "agent", state);
      assert.equal(first!.no_current_handle, true, state);
    }
  }
});

test("a person with no name, and a retired person, are marked no_current_handle: the name printed is not a live account's own", async ({ app, seed }) => {
  const tag = randomUUID().slice(0, 8);
  const nameless = await seed.human({ displayName: `shown-${tag}` });
  const retired = await seed.human({ name: `gone-${tag}` });
  const read = await reactorsAsAnAgentReads({ app, seed }, async () => ({
    reactors: [["user", nameless.id], ["user", retired.id]],
    change: async () => {
      await getDb().update(users).set({ name: "" }).where(eq(users.id, nameless.id));
      await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, retired.id));
    },
  }), [nameless, retired]);
  assert.deepEqual(read.reactors, [
    // Named by the display name, as the row a person reads names them.
    { name: `shown-${tag}`, kind: "human", no_current_handle: true },
    // A retired account keeps a name in its row, and is no live account.
    { name: `gone-${tag}`, kind: "human", no_current_handle: true },
    { name: read.owner.name, kind: "human" },
  ]);
});
