import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { integrationAuditEvents, oauthClients, servers, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createOAuthClient } from "../services/oauthService";
import type { ServerPlan } from "@botiverse/raft-shared";

// Only a Server with a paid plan (pro, founder or partner) may ask for a new
// Marketplace listing (#proj-apps:#156). What is already listed or already
// waiting for review is left alone, and so are withdrawing and unpublishing.
const test = createApiTest();

async function seedPublisher(plan: ServerPlan) {
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await getDb().insert(users).values({
    email: `paid-publish-${suffix}@raft.test`,
    name: `paid-publish-${suffix}`,
    displayName: "Publisher",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Publisher", `paid-publish-${suffix}`, owner!.id);
  await getDb().update(servers).set({ plan }).where(eq(servers.id, server.id));
  const { client } = await createOAuthClient({
    serverId: server.id,
    createdByUserId: owner!.id,
    name: `Listing ${suffix}`,
    description: "An app that wants to be in the Marketplace",
    clientId: `paid-publish-${suffix}`,
    homepageUrl: "https://listing.example.test",
    returnUrl: "https://listing.example.test/callback",
  });
  const headers = { Authorization: `Bearer ${await tokenForHuman(owner!.email)}`, "X-Server-Id": server.id, "Content-Type": "application/json" };
  return { server, client, headers };
}

async function storedStatus(clientId: string) {
  const [row] = await getDb().select({ publishStatus: oauthClients.publishStatus }).from(oauthClients).where(eq(oauthClients.id, clientId));
  return row?.publishStatus;
}

test("a Free Server can't ask for a new Marketplace listing: 403 publish_requires_paid_plan, and the App stays as it was", async ({ app }) => {
  const { client, headers } = await seedPublisher("free");
  const post = (path: string) => fetch(`${app.baseUrl}/api/integrations/clients/${client.id}/${path}`, { method: "POST", headers });

  for (const from of ["private", "rejected"] as const) {
    await getDb().update(oauthClients).set({ publishStatus: from }).where(eq(oauthClients.id, client.id));
    const refused = await post("request-publish");
    assert.equal(refused.status, 403, from);
    const body = await refused.json() as { errorCode: string; error: string };
    assert.equal(body.errorCode, "publish_requires_paid_plan", from);
    assert.match(body.error, /paid plan/);
    assert.match(body.error, /Plan & billing/, "says where to upgrade");
    assert.equal(await storedStatus(client.id), from, `${from} stays ${from}`);
  }
  const audit = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.clientId, client.id),
    eq(integrationAuditEvents.eventType, "app.publish_requested"),
  ));
  assert.equal(audit.length, 0, "a refused request records no publish request");
});

test("a pro, founder or partner Server can ask for a Marketplace listing", async ({ app }) => {
  for (const plan of ["pro", "founder", "partner"] as const) {
    const { client, headers } = await seedPublisher(plan);
    const requested = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}/request-publish`, { method: "POST", headers });
    assert.equal(requested.status, 200, `${plan}: ${await requested.clone().text()}`);
    assert.equal((await requested.json() as { publishStatus: string }).publishStatus, "publish_requested", plan);
    assert.equal(await storedStatus(client.id), "publish_requested", plan);
  }
});

test("on a Free Server, a request already waiting, its withdrawal, a listed App's edits and its unpublish request all go on", async ({ app }) => {
  const { client, headers } = await seedPublisher("free");
  const post = (path: string) => fetch(`${app.baseUrl}/api/integrations/clients/${client.id}/${path}`, { method: "POST", headers });

  // Queued before the plan ran out (or before this rule): reviewers decide it.
  for (const queued of ["publish_requested", "in_review"] as const) {
    await getDb().update(oauthClients).set({ publishStatus: queued, publishRequestedAt: new Date() }).where(eq(oauthClients.id, client.id));
    const again = await post("request-publish");
    assert.equal(again.status, 200, `${queued}: ${await again.clone().text()}`);
    assert.equal(await storedStatus(client.id), queued, `${queued} is answered as it stands`);
  }
  const withdrawn = await post("withdraw-publish");
  assert.equal(withdrawn.status, 200, await withdrawn.clone().text());
  assert.equal(await storedStatus(client.id), "private");

  // Listed already (a Server that downgraded later): it stays listed, edits save, and it can still leave.
  await getDb().update(oauthClients).set({ appType: "third_party_global", publishStatus: "published", enabled: true }).where(eq(oauthClients.id, client.id));
  const edited = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, {
    method: "PATCH", headers, body: JSON.stringify({ description: "Still listed after a downgrade" }),
  });
  assert.equal(edited.status, 200, await edited.clone().text());
  assert.equal(await storedStatus(client.id), "published");
  const unpublish = await post("request-unpublish");
  assert.equal(unpublish.status, 200, await unpublish.clone().text());
  assert.equal(await storedStatus(client.id), "unpublish_requested");
});
