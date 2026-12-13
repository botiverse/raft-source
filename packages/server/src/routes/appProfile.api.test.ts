// App profile fields (summary, privacy policy, support, example requests, what
// it keeps itself): every write path runs the shared validator (appProfile.ts)
// and refuses with what to fix,
// the database CHECKs repeat the limits, and the readers the detail page uses
// project them to members and admins alike, as homepageUrl.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { renderThirdPartyInertText } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { oauthClientMaintainers, oauthClients, servers, users } from "../db/schema";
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
  await getDb().update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id)); // A paid plan asks for a Marketplace listing (#proj-apps:#156).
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

test("POST and PATCH refuse a homepage that is not an http(s) URL, as the agent path does, and store a good one as typed", async ({ app }) => {
  const { client, ownerHeaders } = await seedLocalApp();
  const homepage = async (id: string) => (await getDb().select({ homepageUrl: oauthClients.homepageUrl }).from(oauthClients).where(eq(oauthClients.id, id)))[0]?.homepageUrl;
  const refusals: Array<[string, RegExp]> = [
    ["not a url", /homepageUrl must be a valid URL/],
    ["javascript:alert(1)", /homepageUrl must use http or https/],
    ["ftp://files.example.test/app", /homepageUrl must use http or https/],
    ["https://user:secret@profile.example.test/", /homepageUrl must not include credentials/],
  ];
  for (const [homepageUrl, message] of refusals) {
    const name = `Homepage Bad ${randomUUID().slice(0, 8)}`;
    const created = await fetch(`${app.baseUrl}/api/integrations/clients`, { method: "POST", headers: ownerHeaders, body: JSON.stringify({ name, homepageUrl }) });
    assert.equal(created.status, 400, homepageUrl);
    assert.match((await created.json() as { error?: string }).error ?? "", message);
    assert.deepEqual(await getDb().select({ id: oauthClients.id }).from(oauthClients).where(eq(oauthClients.name, name)), [], "nothing created");
    const patched = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, { method: "PATCH", headers: ownerHeaders, body: JSON.stringify({ homepageUrl }) });
    assert.equal(patched.status, 400, homepageUrl);
    assert.match((await patched.json() as { error?: string }).error ?? "", message);
  }
  assert.equal(await homepage(client.id), "https://profile.example.test", "no refusal reached the row");

  const good = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, { method: "PATCH", headers: ownerHeaders, body: JSON.stringify({ homepageUrl: " https://github.com/org/app " }) });
  assert.equal(good.status, 200, await good.clone().text());
  assert.equal(await homepage(client.id), "https://github.com/org/app", "an intro link anywhere is fine; it proves nothing");
  const cleared = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, { method: "PATCH", headers: ownerHeaders, body: JSON.stringify({ homepageUrl: "" }) });
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.equal(await homepage(client.id), null);

  // One stored before the check, sent back unchanged by a form that sends every field: the other edits still save.
  await getDb().update(oauthClients).set({ homepageUrl: "www.profile.example.test" }).where(eq(oauthClients.id, client.id));
  const unchanged = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, {
    method: "PATCH", headers: ownerHeaders, body: JSON.stringify({ homepageUrl: "www.profile.example.test", description: "edited" }),
  });
  assert.equal(unchanged.status, 200, await unchanged.clone().text());
  assert.equal(await homepage(client.id), "www.profile.example.test");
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

async function storedListing(clientId: string) {
  const [row] = await getDb().select({
    summary: oauthClients.summary,
    dataAccessSummary: oauthClients.dataAccessSummary,
  }).from(oauthClients).where(eq(oauthClients.id, clientId));
  return row!;
}

test("PATCH and POST write the summary and what the App keeps itself, normalized, refused with what to fix, and cleared (#wg-apps-ux:#47)", async ({ app }) => {
  const { client, ownerHeaders } = await seedLocalApp();
  const patch = (body: Record<string, unknown>) => fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, {
    method: "PATCH", headers: ownerHeaders, body: JSON.stringify(body),
  });

  const set = await patch({
    summary: "  View and change feature flags, with a confirmation step.  ",
    dataAccessSummary: " Keeps each flag change and who approved it.\r\nDeletes them after 90 days. ",
  });
  assert.equal(set.status, 200, await set.clone().text());
  const expected = {
    summary: "View and change feature flags, with a confirmation step.",
    dataAccessSummary: "Keeps each flag change and who approved it.\nDeletes them after 90 days.",
  };
  const setBody = await set.json() as { summary?: string | null; dataAccessSummary?: string | null };
  assert.deepEqual({ summary: setBody.summary, dataAccessSummary: setBody.dataAccessSummary }, expected, "the PATCH answer carries both");
  assert.deepEqual(await storedListing(client.id), expected);

  const refusals: Array<[Record<string, unknown>, RegExp]> = [
    [{ summary: "first line\nsecond line" }, /summary must be a single line/],
    [{ summary: "tab\there" }, /summary must be a single line/],
    [{ summary: "a\u2028b" }, /summary must be a single line/],
    [{ summary: "a".repeat(121) }, /summary is 121 characters long; shorten it to at most 120/],
    [{ summary: "\u200B" }, /summary has no visible text/],
    [{ summary: 42 }, /summary must be text/],
    [{ dataAccessSummary: "a".repeat(501) }, /dataAccessSummary is 501 characters long; shorten it to at most 500/],
    [{ dataAccessSummary: "bell\u0007" }, /dataAccessSummary must be plain text/],
    [{ dataAccessSummary: ["list"] }, /dataAccessSummary must be text/],
  ];
  for (const [body, message] of refusals) {
    const res = await patch(body);
    assert.equal(res.status, 400, `expected a refusal for ${JSON.stringify(body).slice(0, 80)}`);
    const refusal = await res.json() as { code?: string; error?: string };
    assert.equal(refusal.code, "APP_PROFILE_INVALID");
    assert.match(refusal.error ?? "", message);
  }
  assert.deepEqual(await storedListing(client.id), expected, "nothing a refusal carried reached the row");

  // The limits count code points, not UTF-16 units.
  const limit = await patch({ summary: "💬".repeat(120), dataAccessSummary: "中".repeat(500) });
  assert.equal(limit.status, 200, await limit.clone().text());
  assert.deepEqual(await storedListing(client.id), { summary: "💬".repeat(120), dataAccessSummary: "中".repeat(500) });

  const cleared = await patch({ summary: " ", dataAccessSummary: null });
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.deepEqual(await storedListing(client.id), { summary: null, dataAccessSummary: null });

  const created = await fetch(`${app.baseUrl}/api/integrations/clients`, {
    method: "POST", headers: ownerHeaders,
    body: JSON.stringify({ name: "Listing Create", summary: "Runs team retros.", dataAccessSummary: "Keeps retro notes." }),
  });
  const text = await created.text();
  assert.equal(created.status, 200, text);
  const createdId = (JSON.parse(text) as { client: { id: string } }).client.id;
  assert.deepEqual(await storedListing(createdId), { summary: "Runs team retros.", dataAccessSummary: "Keeps retro notes." });
});

test("a published App's summary and what it keeps take effect as saved, with no review, and a publish request keeps them", async ({ app }) => {
  const { client, ownerHeaders, memberHeaders } = await seedLocalApp();
  const patch = (body: Record<string, unknown>) => fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, {
    method: "PATCH", headers: ownerHeaders, body: JSON.stringify(body),
  });
  const listing = { summary: "Runs team retros.", dataAccessSummary: "Keeps retro notes for 30 days." };
  assert.equal((await patch(listing)).status, 200);

  // Requesting a Marketplace listing no longer clears what the App keeps; the body's legacy field is still ignored.
  const requested = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}/request-publish`, {
    method: "POST", headers: ownerHeaders, body: JSON.stringify({ dataAccessSummary: "Legacy free-text must be ignored" }),
  });
  assert.equal(requested.status, 200, await requested.clone().text());
  assert.equal((await requested.json() as { publishStatus: string }).publishStatus, "publish_requested");
  assert.deepEqual(await storedListing(client.id), listing);

  // Published: an edit is live at once on the Marketplace row, for a member too, and starts no text review.
  await getDb().update(oauthClients).set({ appType: "third_party_global", publishStatus: "published" }).where(eq(oauthClients.id, client.id));
  const edited = { summary: "Collects notes and posts a summary card.", dataAccessSummary: "Keeps retro notes for 7 days." };
  const saved = await patch(edited);
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.deepEqual(await storedListing(client.id), edited);
  const [pending] = await getDb().select({ id: oauthClients.textPendingRevisionId }).from(oauthClients).where(eq(oauthClients.id, client.id));
  assert.equal(pending?.id, null, "not prompt text: nothing waits for review");
  type ListingRow = { id: string; summary?: string | null; dataAccessSummary?: string | null };
  for (const headers of [ownerHeaders, memberHeaders]) {
    const res = await fetch(`${app.baseUrl}/api/integrations/marketplace`, { headers });
    assert.equal(res.status, 200);
    const row = (await res.json() as ListingRow[]).find((candidate) => candidate.id === client.id);
    assert.deepEqual({ summary: row?.summary, dataAccessSummary: row?.dataAccessSummary }, edited);
    const own = await fetch(`${app.baseUrl}/api/integrations/clients`, { headers });
    const ownRow = (await own.json() as ListingRow[]).find((candidate) => candidate.id === client.id);
    assert.equal(ownRow?.summary, edited.summary, "the Server's own list carries it for members and admins");
  }
});

test("an agent's Marketplace search matches the summary and reads what the App keeps only inert-rendered", async ({ app }) => {
  const fixture = await seedAuthFixture();
  const developer = await seedUser("listing-developer");
  const developerServer = await createServer("Listing Developer", `listing-dev-${randomUUID().slice(0, 8)}`, developer.id);
  const token = `zq${randomUUID().slice(0, 8)}`;
  const keeps = "Keeps notes @alice writes in #general.\nDeletes them after 30 days.";
  const { client: listed } = await createOAuthClient({
    serverId: developerServer.id,
    createdByUserId: developer.id,
    appType: "third_party_global",
    clientId: `listing-${randomUUID().slice(0, 8)}`,
    name: "Listing Search App",
    description: "listed",
    returnUrl: "https://listing.example.test/callback",
    summary: `Runs ${token} retros.`,
    dataAccessSummary: keeps,
  });
  await getDb().update(oauthClients).set({ publishStatus: "published" }).where(eq(oauthClients.id, listed.id));

  // Only the summary carries the token: the search matched it.
  const res = await fetch(`${app.baseUrl}/internal/agent-api/integrations/marketplace?query=${token}&limit=10`, {
    headers: jsonHeaders(fixture.agentApiKey),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const apps = (JSON.parse(text) as { apps: Array<{ id: string; dataAccessSummary: string | null }> }).apps;
  assert.deepEqual(apps.map((row) => row.id), [listed.id]);
  // The developer's text reaches an agent only through the inert third-party renderer: no live mention or channel.
  const rendered = apps[0]!.dataAccessSummary;
  assert.equal(rendered, renderThirdPartyInertText({ field: "data_access", value: keeps }));
  assert.ok(rendered && !rendered.includes("@alice") && !rendered.includes("#general"), rendered ?? "null");
});

test("the summary CHECK refuses what no write path may store", async ({ app }) => {
  void app; // the fixture starts the database
  const { client } = await seedLocalApp();
  const write = (summary: string) => getDb().update(oauthClients).set({ summary }).where(eq(oauthClients.id, client.id));
  for (const summary of ["a".repeat(121), "line\nbreak", "tab\there", "nel\u0085"]) {
    await assert.rejects(write(summary), (error: unknown) => {
      const text = `${(error as Error).message} ${String((error as { cause?: unknown }).cause ?? "")}`;
      return text.includes("oauth_clients_summary_valid");
    }, `expected oauth_clients_summary_valid to refuse ${JSON.stringify(summary).slice(0, 40)}`);
  }
  await write("中".repeat(120));
  assert.equal((await storedListing(client.id)).summary, "中".repeat(120));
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
