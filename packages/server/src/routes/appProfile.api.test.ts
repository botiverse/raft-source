// App profile fields (privacy policy, support, example requests): every write
// path runs the shared validator (appProfile.ts) and refuses with what to fix,
// the database CHECKs repeat the limits, and the readers the detail page uses
// project them to members and admins alike, as homepageUrl.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { oauthClientMaintainers, oauthClients, users } from "../db/schema";
import { addMember, createServer } from "../services/serverService";
import { createOAuthClient } from "../services/oauthService";
import { jsonHeaders, seedAuthFixture } from "./internalAgentApi.auth.testkit";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`,
    name: `${label}-${suffix}`,
    displayName: label,
    passwordHash: "x",
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function storedProfile(clientId: string) {
  const [row] = await getDb().select({
    privacyPolicyUrl: oauthClients.privacyPolicyUrl,
    supportUrl: oauthClients.supportUrl,
    examples: oauthClients.examples,
  }).from(oauthClients).where(eq(oauthClients.id, clientId));
  return row!;
}

async function seedLocalApp() {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("profile-owner");
  const member = await seedUser("profile-member");
  const server = await createServer("App Profile", `app-profile-${suffix}`, owner.id);
  await addMember(server.id, member.id, "member");
  const { client } = await createOAuthClient({
    serverId: server.id,
    createdByUserId: owner.id,
    clientId: `profile-${suffix}`,
    name: "Profile App",
    description: "demo",
    homepageUrl: "https://profile.example.test",
    returnUrl: "https://profile.example.test/callback",
  });
  const headers = (token: string) => ({ Authorization: `Bearer ${token}`, "X-Server-Id": server.id, "content-type": "application/json" });
  return {
    server,
    client,
    ownerHeaders: headers(await tokenForHuman(owner.email)),
    memberHeaders: headers(await tokenForHuman(member.email)),
  };
}

test("PATCH stores the App profile normalized, refuses each bad value with what to fix, and clears it", async ({ app }) => {
  const { client, ownerHeaders } = await seedLocalApp();
  const patch = (body: Record<string, unknown>) => fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, {
    method: "PATCH", headers: ownerHeaders, body: JSON.stringify(body),
  });

  const set = await patch({
    privacyPolicyUrl: " https://profile.example.test/privacy ",
    supportUrl: "help@profile.example.test",
    examples: ["  Open a PR for the flaky login test ", "", "总结一下昨天的 PR review"],
  });
  assert.equal(set.status, 200, await set.clone().text());
  const setBody = await set.json() as { privacyPolicyUrl?: string | null; supportUrl?: string | null; examples?: string[] };
  const expected = {
    privacyPolicyUrl: "https://profile.example.test/privacy",
    supportUrl: "mailto:help@profile.example.test",
    examples: ["Open a PR for the flaky login test", "总结一下昨天的 PR review"],
  };
  assert.deepEqual({ privacyPolicyUrl: setBody.privacyPolicyUrl, supportUrl: setBody.supportUrl, examples: setBody.examples }, expected);
  assert.deepEqual(await storedProfile(client.id), expected);

  const refusals: Array<[Record<string, unknown>, RegExp]> = [
    [{ privacyPolicyUrl: "http://profile.example.test/privacy" }, /privacyPolicyUrl must be a full https:\/\/ address/],
    [{ privacyPolicyUrl: "javascript:alert(1)" }, /privacyPolicyUrl must be a full https:\/\/ address/],
    [{ privacyPolicyUrl: "https://user:secret@profile.example.test/privacy" }, /user name or password/],
    [{ privacyPolicyUrl: `https://profile.example.test/${"p".repeat(2000)}` }, /at most 2000/],
    // Under 2,000 as typed, over it as stored (the parser adds a slash; é is %C3%A9): refused, never a CHECK 500.
    [{ privacyPolicyUrl: `https://${"a".repeat(1984)}.example` }, /2001 characters long once encoded/],
    [{ privacyPolicyUrl: `https://profile.example.test/${"é".repeat(600)}` }, /once encoded; use an address of at most 2000/],
    [{ supportUrl: `https://profile.example.test/${"é".repeat(600)}` }, /once encoded/],
    [{ supportUrl: "a\u0001b@profile.example.test" }, /one email address/],
    [{ supportUrl: "a\u0085b@profile.example.test" }, /one email address/],
    [{ supportUrl: "mailto:a%2Cb@profile.example.test" }, /one email address/],
    [{ examples: ["ok", "\u200B"] }, /Example 2 has no visible text/],
    [{ supportUrl: "ftp://profile.example.test/help" }, /supportUrl must be a full https:\/\/ address or a mailto: address/],
    [{ supportUrl: "mailto:help@profile.example.test?subject=hi" }, /one email address, alone or after mailto:/],
    [{ supportUrl: "mailto:a@profile.example.test,b@profile.example.test" }, /one email address, alone or after mailto:/],
    [{ examples: ["one", "two", "three", "four"] }, /keep at most 3/],
    [{ examples: ["ok", "a".repeat(81)] }, /Example 2 is 81 characters long; shorten it to at most 80/],
    [{ examples: ["first line\nsecond line"] }, /Example 1 must be a single line/],
    [{ examples: "Open a PR" }, /examples must be a list/],
    [{ examples: [42] }, /must be text/],
  ];
  for (const [body, message] of refusals) {
    const res = await patch(body);
    assert.equal(res.status, 400, `expected a refusal for ${JSON.stringify(body).slice(0, 80)}`);
    const refusal = await res.json() as { code?: string; error?: string };
    assert.equal(refusal.code, "APP_PROFILE_INVALID");
    assert.match(refusal.error ?? "", message);
  }
  // Nothing a refusal carried reached the row.
  assert.deepEqual(await storedProfile(client.id), expected);

  // 80 characters is the limit, counted in code points (not UTF-16 units).
  const atLimit = "💬".repeat(80);
  const limit = await patch({ examples: [atLimit] });
  assert.equal(limit.status, 200, await limit.clone().text());
  assert.deepEqual((await storedProfile(client.id)).examples, [atLimit]);

  const cleared = await patch({ privacyPolicyUrl: "", supportUrl: null, examples: [] });
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.deepEqual(await storedProfile(client.id), { privacyPolicyUrl: null, supportUrl: null, examples: [] });
});

test("POST /api/integrations/clients stores the App profile or refuses it before creating anything", async ({ app }) => {
  const { server, ownerHeaders } = await seedLocalApp();
  const create = (body: Record<string, unknown>) => fetch(`${app.baseUrl}/api/integrations/clients`, {
    method: "POST", headers: ownerHeaders, body: JSON.stringify(body),
  });
  const bad = await create({ name: "Profile Bad Create", examples: ["a", "b", "c", "d"] });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json() as { code?: string }).code, "APP_PROFILE_INVALID");
  const named = await getDb().select({ id: oauthClients.id }).from(oauthClients).where(eq(oauthClients.name, "Profile Bad Create"));
  assert.deepEqual(named, []);

  const good = await create({
    name: "Profile Good Create",
    privacyPolicyUrl: "https://good.example.test/privacy",
    supportUrl: "https://good.example.test/help",
    examples: ["Draft the release notes"],
  });
  const text = await good.text();
  assert.equal(good.status, 200, text);
  const created = (JSON.parse(text) as { client: { id: string; serverId: string } }).client;
  assert.equal(created.serverId, server.id);
  assert.deepEqual(await storedProfile(created.id), {
    privacyPolicyUrl: "https://good.example.test/privacy",
    supportUrl: "https://good.example.test/help",
    examples: ["Draft the release notes"],
  });
});

test("the CHECK constraints refuse a profile no write path may store", async ({ app }) => {
  void app; // the fixture starts the database
  const { client } = await seedLocalApp();
  const db = getDb();
  const write = (values: Partial<typeof oauthClients.$inferInsert>) =>
    db.update(oauthClients).set(values).where(eq(oauthClients.id, client.id));

  for (const [values, constraint] of [
    [{ privacyPolicyUrl: "http://x.example.test/privacy" }, "oauth_clients_privacy_policy_url_valid"],
    [{ privacyPolicyUrl: "https://x.example.test/a b" }, "oauth_clients_privacy_policy_url_valid"],
    [{ supportUrl: "ftp://x.example.test" }, "oauth_clients_support_url_valid"],
    [{ supportUrl: "mailto:help@x.example.test?subject=hi" }, "oauth_clients_support_url_valid"],
    [{ examples: ["a", "b", "c", "d"] }, "oauth_clients_examples_valid"],
    [{ examples: ["ok", "a".repeat(81)] }, "oauth_clients_examples_valid"],
    [{ examples: ["ok", ""] }, "oauth_clients_examples_valid"],
    [{ examples: ["line\nbreak"] }, "oauth_clients_examples_valid"],
  ] as Array<[Partial<typeof oauthClients.$inferInsert>, string]>) {
    await assert.rejects(write(values), (error: unknown) => {
      const text = `${(error as Error).message} ${String((error as { cause?: unknown }).cause ?? "")}`;
      return text.includes(constraint);
    }, `expected ${constraint} to refuse ${JSON.stringify(values).slice(0, 60)}`);
  }

  // What the validator stores passes: three examples at the limit, an https policy, a mailto support address.
  await write({
    privacyPolicyUrl: "https://x.example.test/privacy",
    supportUrl: "mailto:help@x.example.test",
    examples: ["a".repeat(80), "中".repeat(80), "b"],
  });
  assert.deepEqual((await storedProfile(client.id)).examples, ["a".repeat(80), "中".repeat(80), "b"]);
});

test("members and admins read the same profile: the Server's own App and another Server's Marketplace App", async ({ app }) => {
  const { client, ownerHeaders, memberHeaders } = await seedLocalApp();
  const profile = {
    privacyPolicyUrl: "https://profile.example.test/privacy",
    supportUrl: "mailto:help@profile.example.test",
    examples: ["Open a PR for the flaky login test"],
  };
  const patched = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, { method: "PATCH", headers: ownerHeaders, body: JSON.stringify(profile) });
  assert.equal(patched.status, 200, await patched.clone().text());

  type ProfileRow = { id: string; privacyPolicyUrl?: string | null; supportUrl?: string | null; examples?: string[] };
  const pick = (row: ProfileRow | undefined) => ({ privacyPolicyUrl: row?.privacyPolicyUrl, supportUrl: row?.supportUrl, examples: row?.examples });
  for (const headers of [ownerHeaders, memberHeaders]) {
    const res = await fetch(`${app.baseUrl}/api/integrations/clients`, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual(pick((await res.json() as ProfileRow[]).find((row) => row.id === client.id)), profile);
  }

  // A published App of another Server: its Marketplace row carries the same fields, for a member here too.
  const developer = await seedUser("profile-developer");
  const developerServer = await createServer("Profile Developer", `profile-dev-${randomUUID().slice(0, 8)}`, developer.id);
  const { client: listed } = await createOAuthClient({
    serverId: developerServer.id,
    createdByUserId: developer.id,
    appType: "third_party_global",
    clientId: `profile-listed-${randomUUID().slice(0, 8)}`,
    name: "Profile Listed App",
    description: "listed",
    returnUrl: "https://listed.example.test/callback",
    ...profile,
  });
  await getDb().update(oauthClients).set({ publishStatus: "published" }).where(eq(oauthClients.id, listed.id));
  for (const headers of [ownerHeaders, memberHeaders]) {
    const res = await fetch(`${app.baseUrl}/api/integrations/marketplace`, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual(pick((await res.json() as ProfileRow[]).find((row) => row.id === listed.id)), profile);
  }
});

test("an agent's app update sets the profile through the same validator, and app status reads it back", async ({ app }) => {
  const fixture = await seedAuthFixture();
  const clientKey = `profile-agent-${randomUUID().slice(0, 8)}`;
  const { client } = await createOAuthClient({
    serverId: fixture.serverId,
    createdByUserId: fixture.ownerId,
    clientId: clientKey,
    name: "Profile Agent App",
    description: "demo",
    returnUrl: "https://agent.example.test/callback",
  });
  await getDb().insert(oauthClientMaintainers).values({
    clientId: client.id, principalType: "agent", agentId: fixture.agentId, role: "owner", assignedByType: "system",
  });
  const update = (body: Record<string, unknown>) => fetch(`${app.baseUrl}/internal/agent-api/integrations/app/update`, {
    method: "POST", headers: jsonHeaders(fixture.agentApiKey), body: JSON.stringify({ clientKey, ...body }),
  });

  const bad = await update({ supportUrl: "http://agent.example.test/help" });
  assert.equal(bad.status, 400);
  const refusal = await bad.json() as { code?: string; error?: string };
  assert.equal(refusal.code, "APP_PROFILE_INVALID");
  assert.match(refusal.error ?? "", /supportUrl must be a full https:\/\/ address or a mailto: address/);

  const set = await update({
    privacyPolicyUrl: "https://agent.example.test/privacy",
    supportUrl: "mailto:help@agent.example.test",
    examples: ["Summarize yesterday’s reviews", "Open a PR"],
  });
  assert.equal(set.status, 200, await set.clone().text());
  assert.deepEqual((await set.json() as { updatedFields: string[] }).updatedFields, ["privacyPolicyUrl", "supportUrl", "examples"]);

  const status = await fetch(`${app.baseUrl}/internal/agent-api/integrations/app/status?client=${clientKey}`, { headers: jsonHeaders(fixture.agentApiKey) });
  assert.equal(status.status, 200, await status.clone().text());
  const appStatus = (await status.json() as { app: { privacyPolicyUrl?: string | null; supportUrl?: string | null; examples?: string[] } }).app;
  assert.deepEqual(
    { privacyPolicyUrl: appStatus.privacyPolicyUrl, supportUrl: appStatus.supportUrl, examples: appStatus.examples },
    { privacyPolicyUrl: "https://agent.example.test/privacy", supportUrl: "mailto:help@agent.example.test", examples: ["Summarize yesterday’s reviews", "Open a PR"] },
  );

  // An empty list clears the examples; the other fields stay.
  const clear = await update({ examples: [] });
  assert.equal(clear.status, 200, await clear.clone().text());
  assert.deepEqual(await storedProfile(client.id), {
    privacyPolicyUrl: "https://agent.example.test/privacy",
    supportUrl: "mailto:help@agent.example.test",
    examples: [],
  });
});
