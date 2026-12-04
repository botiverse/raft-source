import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { Database } from "../db";
import { oauthAppLinkPreviews, oauthClientInstalls, oauthClients, servers, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { seedBoundGuest } from "../test/guestFixture";
import { createOAuthClient } from "../services/oauthService";
import { appTabOrigin, installedAppOrigins } from "../services/installedAppOrigins";

// GET /api/integrations/app-origins: the origins Raft Desktop opens as an installed App's tab
// (packages/web features/webPreview/installedApps.ts). Same Apps as registeredApps: enabled, actively
// installed on this Server (or a server_local App on its own Server with no installation row), the viewer a
// member, no account-mode App for a guest.
const test = createApiTest();
type Human = typeof users.$inferSelect;
type Server = typeof servers.$inferSelect;

async function installedApp(db: Database, owner: Human, publisher: Server, installOn: Server[], urls: { homepageUrl?: string; returnUrl?: string; preview?: string }) {
  const app = await createOAuthClient({
    serverId: publisher.id, createdByUserId: owner.id, clientId: `origins-${randomUUID().slice(0, 8)}`, name: "Origins", appType: "third_party_global",
    allowedScopes: ["openid", "profile"], homepageUrl: urls.homepageUrl ?? null, returnUrl: urls.returnUrl ?? null,
  });
  for (const server of installOn) await db.insert(oauthClientInstalls).values({ clientId: app.client.id, serverId: server.id, installedByUserId: owner.id }).onConflictDoNothing();
  if (urls.preview) await db.insert(oauthAppLinkPreviews).values({ clientId: app.client.id, origin: urls.preview, endpoint: `${urls.preview}/callback`, paths: ["/s"] });
  return app.client.id;
}

async function appOrigins(baseUrl: string, human: Human, server: Server) {
  const response = await fetch(`${baseUrl}/api/integrations/app-origins`, {
    headers: { Authorization: `Bearer ${await tokenForHuman(human.email)}`, "X-Server-Id": server.id },
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return (await response.json()) as { origins: string[]; icons: Record<string, string> };
}

async function origins(baseUrl: string, human: Human, server: Server) {
  return (await appOrigins(baseUrl, human, server)).origins;
}

test("lists the origins of the Apps installed here: the link-preview origin, and the homepage only where the App's sign-in returns", async ({ app, db, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const here = await seed.server({ owner, members: [person] }); const elsewhere = await seed.server({ owner, members: [person] });
  const signIn = `https://signin-${suffix}.example.test`;
  const preview = `https://preview-${suffix}.example.test`;
  await installedApp(db, owner, publisher, [here], { homepageUrl: `${signIn}/home`, returnUrl: `${signIn}/login/raft/callback` });
  await installedApp(db, owner, publisher, [here], { homepageUrl: `${preview}/`, preview });
  // A homepage on a shared host its sign-in doesn't return to: not the App's origin.
  await installedApp(db, owner, publisher, [here], { homepageUrl: `https://shared-${suffix}.example.test/org/app`, returnUrl: `https://own-${suffix}.example.test/cb` });
  await installedApp(db, owner, publisher, [elsewhere], { homepageUrl: `https://other-${suffix}.example.test`, returnUrl: `https://other-${suffix}.example.test/cb` });

  assert.deepEqual(await origins(app.baseUrl, person, here), [preview, signIn].sort());
  assert.deepEqual(await origins(app.baseUrl, person, elsewhere), [`https://other-${suffix}.example.test`]);
});

test("leaves out a disabled App, a suspended installation or registration, and an account-mode App for a guest", async ({ app, db, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const here = await seed.server({ owner, members: [person] });
  const site = (name: string) => `https://${name}-${suffix}.example.test`;
  const both = (name: string) => ({ homepageUrl: site(name), returnUrl: `${site(name)}/cb` });
  const disabled = await installedApp(db, owner, publisher, [here], both("disabled"));
  await db.update(oauthClients).set({ enabled: false }).where(eq(oauthClients.id, disabled));
  const suspended = await installedApp(db, owner, publisher, [here], both("suspended"));
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.clientId, suspended));
  await installedApp(db, owner, publisher, [here], { preview: site("paused") });
  await db.update(oauthAppLinkPreviews).set({ suspendedAt: new Date(), suspendedReason: "proof_mismatch" }).where(eq(oauthAppLinkPreviews.origin, site("paused")));
  const account = await installedApp(db, owner, publisher, [here], both("account"));
  await db.execute(sql`UPDATE "oauth_clients" SET "login_mode" = 'account' WHERE "id" = ${account}`);
  await installedApp(db, owner, publisher, [here], both("server"));

  assert.deepEqual(await origins(app.baseUrl, person, here), [site("account"), site("server")]);
  await seedBoundGuest({ serverId: here.id, userId: person.id });
  assert.deepEqual(await origins(app.baseUrl, person, here), [site("server")], "a guest: no account-mode App");
  assert.deepEqual(await installedAppOrigins(here.id, randomUUID()), [], "no member, no origins");
});

test("a server's own internal App's origins with no installation row; a suspended row drops them (#proj-workspace:#427)", async ({ app, db, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human(); const person = await seed.human();
  const here = await seed.server({ owner, members: [person] }); const elsewhere = await seed.server({ owner, members: [person] });
  const site = `https://notes-${suffix}.example.test`;
  const local = await createOAuthClient({
    serverId: here.id, createdByUserId: owner.id, clientId: `local-${suffix}`, name: "Local Notes", appType: "server_local",
    allowedScopes: ["openid", "profile"], homepageUrl: `${site}/`, returnUrl: `${site}/login/raft/callback`,
  });

  assert.deepEqual(await origins(app.baseUrl, person, here), [site], "its own server, no installation row");
  assert.deepEqual(await origins(app.baseUrl, person, elsewhere), [], "not on another server");
  await db.insert(oauthClientInstalls).values({ clientId: local.client.id, serverId: here.id, installedByUserId: owner.id, status: "suspended" });
  assert.deepEqual(await origins(app.baseUrl, person, here), [], "a suspended row: dropped");
});

test("gives each origin its App's registered icon (#proj-workspace:#420): none without one, none where two Apps' icons differ", async ({ app, db, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const here = await seed.server({ owner, members: [person] });
  const site = (name: string) => `https://${name}-${suffix}.example.test`;
  const both = (name: string) => ({ homepageUrl: `${site(name)}/home`, returnUrl: `${site(name)}/cb` });
  const logo = (clientId: string, logoUrl: string) => db.update(oauthClients).set({ logoUrl }).where(eq(oauthClients.id, clientId));
  // An App on two origins (its registration's and its homepage's): its icon on both.
  const vault = await installedApp(db, owner, publisher, [here], { ...both("vault"), preview: site("vault-preview") });
  await logo(vault, "/api/integration-logos/vault/abc.webp");
  await installedApp(db, owner, publisher, [here], both("plain"));
  const one = await installedApp(db, owner, publisher, [here], both("shared"));
  const other = await installedApp(db, owner, publisher, [here], both("shared"));
  await logo(one, "/api/integration-logos/one/a.webp");
  await logo(other, "/api/integration-logos/other/b.webp");

  const read = await appOrigins(app.baseUrl, person, here);
  assert.deepEqual(read.origins, [site("plain"), site("shared"), site("vault"), site("vault-preview")].sort());
  assert.deepEqual(read.icons, {
    [site("vault")]: "/api/integration-logos/vault/abc.webp",
    [site("vault-preview")]: "/api/integration-logos/vault/abc.webp",
  });
});

test("an App's tab origin is https, or http on loopback only", () => {
  assert.equal(appTabOrigin("https://app.example.test/x?y#z"), "https://app.example.test");
  assert.equal(appTabOrigin("http://localhost:5173/app"), "http://localhost:5173");
  assert.equal(appTabOrigin("http://app.example.test/"), null);
  assert.equal(appTabOrigin("ftp://app.example.test/"), null);
  assert.equal(appTabOrigin("not a url"), null);
  assert.equal(appTabOrigin(null), null);
});
