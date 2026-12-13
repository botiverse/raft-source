import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { Database } from "../db";
import { oauthAppLinkPreviews, oauthClientInstalls, oauthClients, servers, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { seedBoundGuest } from "../test/guestFixture";
import { createOAuthClient, resolveAgentManifest } from "../services/oauthService";
import { appProvenOrigins, appTabOrigin, installedAppOrigins, serverAppOrigins } from "../services/installedAppOrigins";

// GET /api/integrations/app-origins: the origins Raft Desktop (and the phone app from 1.31.0) opens as an installed
// App's tab (packages/web features/webPreview/installedApps.ts). Same Apps as registeredApps: enabled, actively
// installed on this Server (or a server_local App on its own Server with no installation row), the viewer a
// member, no account-mode App for a guest. An App's origins are only the ones it proved (its return URL's, its
// verified link-preview origin's), never its homepage's, and one no other App installed here proved too
// (serverAppOrigins; the App web-ownership rule v6, #proj-workspace:#455).
const test = createApiTest();
type Human = typeof users.$inferSelect;
type Server = typeof servers.$inferSelect;

async function installedApp(db: Database, owner: Human, publisher: Server, installOn: Server[], urls: { homepageUrl?: string; returnUrl?: string; preview?: string; agentManifestUrl?: string }) {
  const app = await createOAuthClient({
    serverId: publisher.id, createdByUserId: owner.id, clientId: `origins-${randomUUID().slice(0, 8)}`, name: "Origins", appType: "third_party_global",
    allowedScopes: ["openid", "profile"], homepageUrl: urls.homepageUrl ?? null, returnUrl: urls.returnUrl ?? null,
    agentManifestUrl: urls.agentManifestUrl ?? null,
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

test("lists the origins the Apps installed here proved: the link-preview origin and the return URL's, never a homepage's", async ({ app, db, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const here = await seed.server({ owner, members: [person] }); const elsewhere = await seed.server({ owner, members: [person] });
  const signIn = `https://signin-${suffix}.example.test`;
  const preview = `https://preview-${suffix}.example.test`;
  await installedApp(db, owner, publisher, [here], { homepageUrl: `${signIn}/home`, returnUrl: `${signIn}/login/raft/callback` });
  await installedApp(db, owner, publisher, [here], { homepageUrl: `${preview}/`, preview });
  // A homepage on a shared host its sign-in doesn't return to: not the App's origin; its return URL's is.
  await installedApp(db, owner, publisher, [here], { homepageUrl: `https://shared-${suffix}.example.test/org/app`, returnUrl: `https://own-${suffix}.example.test/cb` });
  await installedApp(db, owner, publisher, [elsewhere], { homepageUrl: `https://other-${suffix}.example.test`, returnUrl: `https://other-${suffix}.example.test/cb` });

  assert.deepEqual(await origins(app.baseUrl, person, here), [preview, signIn, `https://own-${suffix}.example.test`].sort());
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

test("gives each origin its App's registered icon (#proj-workspace:#420): none without one, and no origin two Apps proved", async ({ app, db, seed }) => {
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
  // The two Apps on site("shared") both proved it: neither has it, so it isn't listed at all.
  assert.deepEqual(read.origins, [site("plain"), site("vault"), site("vault-preview")].sort());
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

test("a homepage on github.com proves nothing: no origin, no web entry (#proj-workspace:#455)", async ({ app, db, seed }) => {
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const here = await seed.server({ owner, members: [person] });
  // An agent-only App (no sign-in, no domain verification) whose homepage is a doc page on a shared host.
  const docsOnly = await installedApp(db, owner, publisher, [here], { homepageUrl: "https://github.com/botiverse/raft-aliyun-federation#readme" });

  assert.deepEqual(await origins(app.baseUrl, person, here), []);
  const entry = (await serverAppOrigins(here.id)).apps.get(docsOnly);
  assert.ok(entry, "it is installed here");
  assert.deepEqual(entry.provenOrigins, []);
  assert.equal(entry.webEntry, null, "its homepage is only an intro link");
});

test("domain verification proves an origin: the App's homepage on it is its web entry; a suspended one proves nothing", async ({ app, db, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const here = await seed.server({ owner, members: [person] });
  const verified = `https://verified-${suffix}.example.test`;
  const id = await installedApp(db, owner, publisher, [here], { homepageUrl: `${verified}/start`, preview: verified });

  assert.deepEqual(await origins(app.baseUrl, person, here), [verified]);
  const entry = (await serverAppOrigins(here.id)).apps.get(id)!;
  assert.deepEqual({ origins: entry.origins, webEntry: entry.webEntry }, { origins: [verified], webEntry: `${verified}/start` });

  await db.update(oauthAppLinkPreviews).set({ suspendedAt: new Date(), suspendedReason: "proof_mismatch" }).where(eq(oauthAppLinkPreviews.clientId, id));
  assert.deepEqual(await origins(app.baseUrl, person, here), []);
  assert.equal((await serverAppOrigins(here.id)).apps.get(id)!.webEntry, null);
});

test("two Apps installed here that prove the same origin: neither gets it, and the conflict is reported", async ({ app, db, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const here = await seed.server({ owner, members: [person] }); const elsewhere = await seed.server({ owner, members: [person] });
  const shared = `https://shared-${suffix}.example.test`;
  const own = `https://own-${suffix}.example.test`;
  // One proves it by domain verification (and has a second origin of its own), the other by its return URL.
  const verifier = await installedApp(db, owner, publisher, [here, elsewhere], { homepageUrl: `${shared}/`, preview: shared, returnUrl: `${own}/cb` });
  const claimer = await installedApp(db, owner, publisher, [here], { homepageUrl: `${shared}/app`, returnUrl: `${shared}/cb` });

  assert.deepEqual(await origins(app.baseUrl, person, here), [own], "the shared origin is nobody's here");
  const read = await serverAppOrigins(here.id);
  assert.deepEqual(read.conflicts, [{ origin: shared, appIds: [verifier, claimer].sort() }]);
  for (const id of [verifier, claimer]) {
    const entry = read.apps.get(id)!;
    assert.deepEqual(entry.conflictedOrigins, [shared]);
    assert.equal(entry.webEntry, null, "a homepage on a conflicted origin is no web entry");
  }
  assert.deepEqual(read.apps.get(verifier)!.origins, [own]);
  // Another Server, where only one of them is installed: no conflict there.
  assert.deepEqual(await origins(app.baseUrl, person, elsewhere), [own, shared].sort());
  assert.equal((await serverAppOrigins(elsewhere.id)).apps.get(verifier)!.webEntry, `${shared}/`);
  assert.deepEqual((await serverAppOrigins(elsewhere.id)).conflicts, []);
});

test("a conflict counts every App installed here: a server's own App with no installation row, and one hidden from a guest; not a disabled or suspended one", async ({ app, db, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const here = await seed.server({ owner, members: [person] });
  const site = (name: string) => `https://${name}-${suffix}.example.test`;
  const proving = (name: string) => ({ homepageUrl: `${site(name)}/`, returnUrl: `${site(name)}/cb` });

  // A server_local App with no installation row and an installed App prove the same origin.
  await createOAuthClient({
    serverId: here.id, createdByUserId: owner.id, clientId: `local-${suffix}`, name: "Local", appType: "server_local",
    allowedScopes: ["openid", "profile"], ...proving("local"),
  });
  await installedApp(db, owner, publisher, [here], proving("local"));
  // An account-mode App a guest can't see still takes the origin from the other App, for the guest too.
  const account = await installedApp(db, owner, publisher, [here], proving("account"));
  await db.execute(sql`UPDATE "oauth_clients" SET "login_mode" = 'account' WHERE "id" = ${account}`);
  await installedApp(db, owner, publisher, [here], proving("account"));
  // A disabled App and a suspended installation are not installed here: no conflict with them.
  await installedApp(db, owner, publisher, [here], proving("disabled"));
  const disabled = await installedApp(db, owner, publisher, [here], proving("disabled"));
  await db.update(oauthClients).set({ enabled: false }).where(eq(oauthClients.id, disabled));
  await installedApp(db, owner, publisher, [here], proving("suspended"));
  const suspended = await installedApp(db, owner, publisher, [here], proving("suspended"));
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.clientId, suspended));

  assert.deepEqual(await origins(app.baseUrl, person, here), [site("disabled"), site("suspended")]);
  assert.deepEqual((await serverAppOrigins(here.id)).conflicts.map((conflict) => conflict.origin), [site("account"), site("local")]);
  await seedBoundGuest({ serverId: here.id, userId: person.id });
  assert.deepEqual(await origins(app.baseUrl, person, here), [site("disabled"), site("suspended")], "a guest: the same conflicts");
});

test("the agent manifest URL an App registers adds no origin", async ({ app, db, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const here = await seed.server({ owner, members: [person] });
  const id = await installedApp(db, owner, publisher, [here], {
    homepageUrl: `https://actions-${suffix}.example.test/`,
    agentManifestUrl: `https://actions-${suffix}.example.test/raft-agent-manifest.json`,
  });

  assert.deepEqual(await origins(app.baseUrl, person, here), []);
  assert.deepEqual((await serverAppOrigins(here.id)).apps.get(id)!.provenOrigins, []);
});

test("an App's proven origins: its verified link-preview origin and its return URL's, deduplicated", () => {
  assert.deepEqual(appProvenOrigins({ returnUrl: null, verifiedOrigin: null }), []);
  assert.deepEqual(appProvenOrigins({ returnUrl: "https://app.example.test/login/cb?x=1", verifiedOrigin: null }), ["https://app.example.test"]);
  assert.deepEqual(appProvenOrigins({ returnUrl: "https://app.example.test/cb", verifiedOrigin: "https://app.example.test" }), ["https://app.example.test"]);
  assert.deepEqual(appProvenOrigins({ returnUrl: "http://localhost:5173/cb", verifiedOrigin: "https://www.example.test" }), ["https://www.example.test", "http://localhost:5173"]);
});

test("the agent manifest is derived only from a proven origin, never from the homepage alone; a registered one is used as is", () => {
  const wellKnown = (origin: string) => ({ url: `${origin}/.well-known/raft-agent-manifest.json`, source: "well_known" });
  const manifest = (input: { agentManifestUrl?: string; homepageUrl?: string | null; returnUrl?: string | null; verifiedOrigin?: string | null }) =>
    resolveAgentManifest({ ...input, origins: appProvenOrigins({ returnUrl: input.returnUrl ?? null, verifiedOrigin: input.verifiedOrigin ?? null }) });
  // The homepage on a host the App never proved: nothing, rather than github.com's.
  assert.deepEqual(manifest({ homepageUrl: "https://github.com/org/app" }), { url: null, source: null });
  assert.deepEqual(manifest({ homepageUrl: "https://github.com/org/app", returnUrl: "https://app.example.test/cb" }), wellKnown("https://app.example.test"));
  assert.deepEqual(manifest({ verifiedOrigin: "https://verified.example.test" }), wellKnown("https://verified.example.test"));
  // Verified first, then the return URL's; a homepage on a proven origin goes first (the URL such an App already had).
  assert.deepEqual(manifest({ returnUrl: "https://signin.example.test/cb", verifiedOrigin: "https://verified.example.test" }), wellKnown("https://verified.example.test"));
  assert.deepEqual(manifest({ homepageUrl: "https://signin.example.test/home", returnUrl: "https://signin.example.test/cb", verifiedOrigin: "https://verified.example.test" }), wellKnown("https://signin.example.test"));
  // Loopback http proves an origin for a tab, but a manifest is fetched over https only.
  assert.deepEqual(manifest({ returnUrl: "http://localhost:5173/cb" }), { url: null, source: null });
  assert.deepEqual(
    manifest({ agentManifestUrl: "https://cdn.example.test/m.json", homepageUrl: "https://github.com/org/app" }),
    { url: "https://cdn.example.test/m.json", source: "explicit" },
  );
  // An origin the App holds nowhere here (another App installed here proved it too): not used.
  assert.deepEqual(resolveAgentManifest({ homepageUrl: "https://shared.example.test/", origins: [] }), { url: null, source: null });
});
