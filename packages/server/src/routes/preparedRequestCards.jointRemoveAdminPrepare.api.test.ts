// channel:remove_admin on a Joint channel is prepared only on the host's copy (Tenny, #triage:#735). On a
// participant copy a confirmed card runs without the confirmer's host standing and the route always answers
// channel_capability_required, so the resolver refuses it with that code before any card exists.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { channelAgents, channelHumans } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { connected } from "../test/jointHumanMembershipScenarios";
import type { Fixture } from "../test/actionCardFormFixture";
import { enableFlag, prepare, reset } from "../test/preparedRequestFixture";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { updateAgentScopes } from "../services/agentScopesService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import type { Database } from "../db";

const test = createApiTest();

async function messageCount(db: Database): Promise<number> {
  const result = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM messages`);
  return Number(result.rows[0]?.n ?? 0);
}

test("channel:remove_admin on a Joint channel: refused at prepare on a participant copy, prepared on the host's copy", async ({ app, db, seed }) => {
  const j = await connected({ db, seed });
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  try {
    // An agent of `server` in `channel` (its card conversation), allowed to prepare.
    const agentIn = async (server: { id: string }, channel: { id: string; name: string }) => {
      await enableFlag(server.id);
      const agent = await createAgent(server.id, `scout-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
      await db.insert(channelAgents).values({ channelId: channel.id, agentId: agent.id });
      await updateAgentScopes({ agentId: agent.id, scopes: ["action:prepare", "message:read"], updatedByUserId: j.owner.id });
      const minted = await mintAgentCredential({ agentId: agent.id, scopes: ["read", "tasks"], name: "joint-remove-admin", issuedVia: "computer", createdByUserId: null });
      return { server, channel, agentKey: minted.apiKey } as unknown as Fixture;
    };
    const makeAdmin = (channelId: string) => db.insert(channelHumans).values({ channelId, userId: j.peer.id, role: "admin" })
      .onConflictDoUpdate({ target: [channelHumans.channelId, channelHumans.userId], set: { role: "admin" } });
    const args = (name: string) => ({ to: `@${j.owner.name}`, operation: "channel:remove_admin", args: { channel: `#${name}`, member: `@${j.peer.name}~human` } });

    // The participant copy (B's): even with an admin row there, no card.
    await makeAdmin(j.target.id);
    const participant = await agentIn(j.b, j.target);
    const before = await messageCount(db);
    const refused = await prepare(app.baseUrl, participant, args(j.target.name));
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.body.code, "channel_capability_required");
    assert.match(String(refused.body.error), /host server/);
    assert.equal(await messageCount(db), before, "no card was created");

    // The host's copy (A's): prepared as before.
    const hostChannel = j.joint.channel;
    await makeAdmin(hostChannel.id);
    const host = await agentIn(j.a, hostChannel);
    const prepared = await prepare(app.baseUrl, host, args(hostChannel.name));
    assert.equal(prepared.status, 201, prepared.text);
  } finally {
    reset();
  }
});
