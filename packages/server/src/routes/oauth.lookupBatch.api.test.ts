import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { vi } from "vitest";

import { getDb } from "../db/index";
import { featureFlags, oauthClientInstalls, oauthClients, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { currentAppPermissions } from "../test/integration/appPermissions";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { addMember, createServer } from "../services/serverService";
import { seedBoundGuest } from "../test/guestFixture";
import { OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import * as oauthService from "../services/oauthService";
import { createOAuthClient, installMarketplaceOAuthClient } from "../services/oauthService";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { waitForRequestSpans } from "../test/handlerTraceEvents";

// GET /api/oauth/clients/lookup?server_ids=… (#proj-workspace:#459): one
// request answers the setup page's lookup for up to 50 Servers. Each entry is
// the single `server_id=` form's status and body for that Server, byte for
// byte (RFC 079 D4: a refusal never says why), in the order given; a Server
// whose lookup fails unexpectedly is a 500 entry and the rest still answer.
// The single form is pinned by oauthServerModeFrozen; here every entry is
// compared with it. The batch's rate-limit charge: app.rateLimit.test.ts.
const test = createApiTest({ skipAuthRateLimit: true });

const RETURN_URL = "https://batch.example.test/login/raft/callback";
const SCOPES = "openid profile";
const REFUSAL_BODY = JSON.stringify({ error: "This app isn't available to you.", code: "app_not_available" });

type Base = { baseUrl: string };
type Entry = { serverId: string; status: number; body: Record<string, unknown> };

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return { ...user!, bearer: await tokenForHuman(user!.email) };
}

/**
 * The person's Servers for one published Marketplace App (APP): installed
 * (ready), installed but suspended, not installed as admin and as guest (the
 * install offer, canInstall true and false), and a Server where APP is
 * installed but the person is not a member. Plus a private App installed
 * nowhere (outside the audience everywhere) and a server-local App of READY.
 */
async function seedBatch() {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("batch-owner");
  const person = await seedUser("batch-person");
  const publisher = await createServer("Batch Publisher", `batch-pub-${suffix}`, owner.id);
  const ready = await createServer("Batch Ready", `batch-ready-${suffix}`, owner.id);
  const suspendedHere = await createServer("Batch Suspended", `batch-susp-${suffix}`, owner.id);
  const installAdmin = await createServer("Batch Install Admin", `batch-inst-a-${suffix}`, owner.id);
  const installGuest = await createServer("Batch Install Guest", `batch-inst-g-${suffix}`, owner.id);
  const notMember = await createServer("Batch Not Member", `batch-nm-${suffix}`, owner.id);
  await addMember(ready.id, person.id, "member");
  await addMember(suspendedHere.id, person.id, "member");
  await addMember(installAdmin.id, person.id, "admin");
  await seedBoundGuest({ serverId: installGuest.id, userId: person.id });

  const register = async (label: string, serverId: string, appType: "server_local" | "third_party_global") => (
    await createOAuthClient({
      serverId,
      createdByUserId: owner.id,
      appType,
      clientId: `batch-${label}-${suffix}`,
      name: `Batch ${label}`,
      returnUrl: RETURN_URL,
      allowedScopes: ["openid", "profile"],
    })
  ).client;
  const app = await register("app", publisher.id, "third_party_global");
  const privateApp = await register("private", publisher.id, "third_party_global");
  const local = await register("local", ready.id, "server_local");
  await getDb().update(oauthClients)
    .set({ enabled: true, publishStatus: "published", humanMarketplaceVisible: true })
    .where(eq(oauthClients.id, app.id));
  for (const server of [ready, suspendedHere, notMember]) {
    assert.ok(await installMarketplaceOAuthClient({
      serverId: server.id,
      clientId: app.id,
      installedByUserId: owner.id,
      expected: await currentAppPermissions(app.id),
    }));
  }
  await getDb().update(oauthClientInstalls).set({ status: "suspended" }).where(and(
    eq(oauthClientInstalls.clientId, app.id),
    eq(oauthClientInstalls.serverId, suspendedHere.id),
  ));

  const serverIds = [ready.id, suspendedHere.id, installAdmin.id, installGuest.id, notMember.id, randomUUID(), "not-a-server-id"];
  return { suffix, owner, person, publisher, ready, suspendedHere, installAdmin, installGuest, notMember, app, privateApp, local, serverIds };
}

function single(app: Base, bearer: string, clientKey: string, serverId: string) {
  return fetch(`${app.baseUrl}/api/oauth/clients/lookup?${new URLSearchParams({ client_id: clientKey, server_id: serverId, scope: SCOPES })}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
}

function batch(app: Base, bearer: string | null, params: Record<string, string> | URLSearchParams) {
  return fetch(`${app.baseUrl}/api/oauth/clients/lookup?${new URLSearchParams(params)}`, {
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
  });
}

async function batchEntries(app: Base, bearer: string, clientKey: string, serverIds: string[]): Promise<Entry[]> {
  const res = await batch(app, bearer, { client_id: clientKey, server_ids: serverIds.join(","), scope: SCOPES });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const body = JSON.parse(text) as { results: Entry[] };
  assert.deepEqual(Object.keys(body), ["results"]);
  return body.results;
}

/** Every entry is the single form's answer for its Server: status and body bytes; in the order given. */
async function assertSameAsSingle(app: Base, bearer: string, clientKey: string, serverIds: string[], label: string) {
  const entries = await batchEntries(app, bearer, clientKey, serverIds);
  assert.deepEqual(entries.map((entry) => entry.serverId), serverIds, `${label}: the order given`);
  for (const entry of entries) {
    const res = await single(app, bearer, clientKey, entry.serverId);
    assert.deepEqual(
      { status: entry.status, body: JSON.stringify(entry.body) },
      { status: res.status, body: await res.text() },
      `${label}: ${entry.serverId}`,
    );
    assert.deepEqual(Object.keys(entry), ["serverId", "status", "body"], `${label}: ${entry.serverId} entry keys`);
  }
  return entries;
}

function availabilityOf(entry: Entry) {
  return entry.status === 200 ? entry.body.availability : entry.status;
}

async function setAccountLoginFlag(on: boolean) {
  const values = { enabled: true, killSwitch: false, defaultEnabled: on };
  await getDb().insert(featureFlags)
    .values({ key: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, randomizationUnit: "user", salt: "lookup-batch-test", ...values })
    .onConflictDoUpdate({ target: featureFlags.key, set: values });
}

test("each Server's entry is the single lookup's status and body, byte for byte, in the order given: ready, suspended, the install offer by role, and the one refusal for a non-member, an unknown Server, a non-id, an App outside the audience and an unknown App", async ({ app }) => {
  const f = await seedBatch();

  const appEntries = await assertSameAsSingle(app, f.person.bearer, f.app.clientId, f.serverIds, "Marketplace App");
  assert.deepEqual(appEntries.map(availabilityOf), ["ready", "suspended", "install_required", "install_required", 403, 403, 403]);
  assert.deepEqual(appEntries.slice(2, 4).map((entry) => entry.body.installation), [
    { serverId: f.installAdmin.id, canInstall: true },
    { serverId: f.installGuest.id, canInstall: false },
  ]);
  for (const entry of appEntries.filter((candidate) => candidate.status === 403)) {
    assert.equal(JSON.stringify(entry.body), REFUSAL_BODY, entry.serverId);
  }

  const privateEntries = await assertSameAsSingle(app, f.person.bearer, f.privateApp.clientId, f.serverIds, "App outside the audience");
  assert.deepEqual(privateEntries.map((entry) => entry.status), f.serverIds.map(() => 403));

  const localEntries = await assertSameAsSingle(app, f.person.bearer, f.local.clientId, f.serverIds, "server-local App");
  assert.deepEqual(localEntries.map(availabilityOf), ["ready", 403, 403, 403, 403, 403, 403]);

  const unknownEntries = await assertSameAsSingle(app, f.person.bearer, `batch-unknown-${f.suffix}`, f.serverIds, "unknown App");
  assert.ok(unknownEntries.every((entry) => entry.status === 403 && JSON.stringify(entry.body) === REFUSAL_BODY));

  // The App named by its record id: whatever the single form answers, the batch does.
  await assertSameAsSingle(app, f.person.bearer, f.app.id, f.serverIds, "the App by id");
});

test("account mode: ready, suspended and install answers carry loginMode as the single lookup's do; a guest and the switch off get the one refusal", async ({ app }) => {
  const f = await seedBatch();
  await getDb().execute(sql`UPDATE "oauth_clients" SET "login_mode" = 'account' WHERE "id" = ${f.app.id}`);
  try {
    await setAccountLoginFlag(true);
    const on = await assertSameAsSingle(app, f.person.bearer, f.app.clientId, f.serverIds, "account mode, switch on");
    assert.deepEqual(on.map(availabilityOf), ["ready", "suspended", "install_required", 403, 403, 403, 403], "the guest's install offer is refused in account mode");
    for (const entry of on.slice(0, 3)) assert.equal(entry.body.loginMode, "account", entry.serverId);

    await setAccountLoginFlag(false);
    const off = await assertSameAsSingle(app, f.person.bearer, f.app.clientId, f.serverIds, "account mode, switch off");
    assert.ok(off.every((entry) => entry.status === 403 && JSON.stringify(entry.body) === REFUSAL_BODY));
  } finally {
    await getDb().delete(featureFlags).where(eq(featureFlags.key, OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY));
  }
});

test("a Server whose lookup throws is a 500 lookup_failed entry; the other Servers answer; the Marketplace list is read once for the whole batch", async ({ app }) => {
  const f = await seedBatch();
  const original = oauthService.getOAuthClientForServer;
  const failing = vi.spyOn(oauthService, "getOAuthClientForServer").mockImplementation(async (input) => {
    if (input.serverId === f.suspendedHere.id) throw new Error("db down");
    return original(input);
  });
  const marketplaceReads = vi.spyOn(oauthService, "listPublicMarketplaceOAuthClients");
  const tracing = new MemoryTraceSink();
  app.app.set("serverTracer", new BasicTracer({ sink: tracing }));
  try {
    const entries = await batchEntries(app, f.person.bearer, f.app.clientId, f.serverIds);
    assert.deepEqual(entries.map((entry) => entry.serverId), f.serverIds);
    assert.deepEqual(entries.map(availabilityOf), ["ready", 500, "install_required", "install_required", 403, 403, 403]);
    const failed = entries[1]!;
    assert.equal(failed.body.code, "lookup_failed");
    assert.equal(failed.body.error, "Failed to load OAuth client");
    assert.equal(JSON.stringify(failed.body).includes("db down"), false, "the error's message stays in the log");
    assert.equal(marketplaceReads.mock.calls.length, 1, "one Marketplace read for three Servers that need it");
    // The answer is a 200, so the span's counts are the only place a 403 or 500 entry shows (AndyLok).
    const [span] = await waitForRequestSpans(() => tracing.getAllSpans().filter((candidate) => candidate.name === "server.http.request" && String(candidate.attrs?.route_pattern ?? "").includes("clients/lookup")));
    assert.equal(span?.attrs?.batch_size, 7);
    assert.equal(span?.attrs?.batch_refused_count, 3);
    assert.equal(span?.attrs?.batch_failed_count, 1);
  } finally {
    failing.mockRestore();
    marketplaceReads.mockRestore();
  }
});

test("400 for an empty list, an empty or blank entry, more than 50 Servers, a repeated Server (in any case), server_ids twice, or with server_id; 50 is fine; 401 unauthenticated, as the single form", async ({ app }) => {
  const f = await seedBatch();
  const clientKey = f.app.clientId;
  const fifty = Array.from({ length: 50 }, () => randomUUID());
  const repeated = new URLSearchParams({ client_id: clientKey });
  repeated.append("server_ids", f.ready.id);
  repeated.append("server_ids", f.installAdmin.id);
  const refused: Array<[label: string, params: Record<string, string> | URLSearchParams]> = [
    ["empty", { client_id: clientKey, server_ids: "" }],
    ["only commas and spaces", { client_id: clientKey, server_ids: " , " }],
    ["an empty entry", { client_id: clientKey, server_ids: `${f.ready.id},,${f.installAdmin.id}` }],
    ["51 Servers", { client_id: clientKey, server_ids: [...fifty, randomUUID()].join(",") }],
    ["a repeated Server", { client_id: clientKey, server_ids: `${f.ready.id},${f.installAdmin.id},${f.ready.id}` }],
    ["a repeated Server in other case", { client_id: clientKey, server_ids: `${f.ready.id},${f.ready.id.toUpperCase()}` }],
    ["a blank entry", { client_id: clientKey, server_ids: `${f.ready.id}, ,${f.installAdmin.id}` }],
    ["server_ids twice", repeated],
    ["with server_id", { client_id: clientKey, server_id: f.ready.id, server_ids: f.installAdmin.id }],
    ["with serverId", { client_id: clientKey, serverId: f.ready.id, server_ids: f.installAdmin.id }],
    ["no client", { server_ids: f.ready.id }],
  ];
  for (const [label, params] of refused) {
    const res = await batch(app, f.person.bearer, params);
    assert.equal(res.status, 400, label);
    assert.equal((await res.json() as { code: string }).code, "invalid_input", label);
  }

  const entries = await batchEntries(app, f.person.bearer, clientKey, fifty);
  assert.equal(entries.length, 50);
  assert.deepEqual(entries.map((entry) => entry.serverId), fifty);
  assert.ok(entries.every((entry) => entry.status === 403 && JSON.stringify(entry.body) === REFUSAL_BODY));

  const unauthenticatedSingle = await batch(app, null, { client_id: clientKey, server_id: f.ready.id });
  const unauthenticatedBatch = await batch(app, null, { client_id: clientKey, server_ids: f.ready.id });
  assert.equal(unauthenticatedBatch.status, 401);
  assert.deepEqual(
    { status: unauthenticatedBatch.status, body: await unauthenticatedBatch.text() },
    { status: unauthenticatedSingle.status, body: await unauthenticatedSingle.text() },
  );
});
