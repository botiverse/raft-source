import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, vi } from "vitest";
import type { Database } from "../db/index";
import {
  agents,
  featureFlags,
  linkCardOperations,
  oauthAppLinkPreviews,
  oauthAppPermissionRevisions,
  oauthClientInstalls,
  oauthClients,
  oauthUserConsents,
  serverMembers,
  servers,
} from "../db/schema";
import { showOAuthLoginMode } from "../../scripts/oauth-login-mode";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { allowLinkPreviews, declineLinkPreviews, listLinkPreviewChoices } from "../services/appLinkPreviewConsentService";
import { __setPreviewHttpForTests, __settleAppLinkPreviewRechecksForTests, registeredApps } from "../services/appLinkPreviewService";
import { OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { linkCardReceiptReadable, recheckLinkCardViewerInTransaction } from "../services/linkCardLiveState";
import {
  ACCOUNT_LOGIN_GATE_DECISION,
  createAccountLoginGateChecker,
  evaluateAccountLoginGate,
} from "../services/oauthAccountLogin";
import { createOAuthClient } from "../services/oauthService";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import { RETURN_URL } from "./oauthLoginAllowedMatrix.fixtures";

// RFC 079 §8.4: per-App emergency kill switch (`oauth_clients.account_login_suspended_at`)
// combined with the global `oauth_account_login` feature flag in one centralized gate
// (`evaluateAccountLoginGate`). Pins:
// 1. Both directions: global ON + single App suspended (leaves other account-mode Apps
//    working) and global OFF + single App not suspended.
// 2. Externally byte-identical refusals across both layers, while server traces
//    (`server.oauth.account_login_gate`) and structured logs distinguish `app_suspended`
//    vs `global_off`.
// 3. Every read surface: lookup, authorize/human, authorize/account, token exchange,
//    bearer token, link previews/prompts, allow/decline, Settings list, link card
//    execute/receipt, and installation member-role / agent-manage reads (membership
//    events covered in appNotificationDeliveryService.test.ts).
// 4. Per-App revoke (`/api/me/app-logins`) stays reachable while suspended, and resuming
//    immediately restores unrevoked logins/consents.
const test = createApiTest({ skipAuthRateLimit: true });

const BOTIVERSE_SERVER_ID = "95f993fa-2a68-4797-b8ae-7beb7d984ada";
const originalKey = process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY;

afterEach(async () => {
  vi.restoreAllMocks();
  await __settleAppLinkPreviewRechecksForTests();
  __setPreviewHttpForTests(null);
  if (originalKey === undefined) delete process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY;
  else process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY = originalKey;
});

async function setGlobalAccountLogin(db: Database, on: boolean) {
  const values = { enabled: true, killSwitch: !on, defaultEnabled: true };
  await db.insert(featureFlags)
    .values({ key: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, randomizationUnit: "user", salt: "per-app-kill-switch-test", ...values })
    .onConflictDoUpdate({ target: featureFlags.key, set: values });
}

async function ensureBotiverseHumanAdmin(db: Database, userId: string) {
  await db.insert(servers)
    .values({ id: BOTIVERSE_SERVER_ID, name: "Botiverse", slug: `botiverse-${randomUUID().slice(0, 8)}`, ownerId: userId })
    .onConflictDoNothing({ target: servers.id });
  await db.insert(serverMembers)
    .values({ serverId: BOTIVERSE_SERVER_ID, userId, role: "admin" })
    .onConflictDoNothing();
}

async function setAppSuspension(db: Database, clientId: string, suspended: boolean, reason: string, adminUserId: string) {
  const { rows: [row] } = await db.execute<{ result: Record<string, unknown> }>(
    sql`SELECT public.app_admin_set_account_login_suspension(${clientId}::uuid, ${suspended}, ${reason}, 'human', ${adminUserId}::uuid) AS result`,
  );
  return row!.result;
}

async function createInstalledAccountApp(db: Database, input: {
  serverId: string;
  ownerId: string;
  key: string;
  name: string;
  origin?: string;
  groups?: string[];
}) {
  const created = await createOAuthClient({
    serverId: input.serverId,
    createdByUserId: input.ownerId,
    appType: "third_party_global",
    name: input.name,
    clientId: input.key,
    returnUrl: RETURN_URL,
    allowedScopes: ["openid", "profile", "email"],
  });
  const groups = input.groups ?? [];
  let revisionId: string | null = null;
  if (groups.length > 0) {
    const [revision] = await db.insert(oauthAppPermissionRevisions).values({
      clientId: created.client.id,
      revision: 1,
      requestedGroups: groups,
      requestedEvents: [],
      state: "active",
      createdByType: "human",
      createdById: input.ownerId,
    }).returning();
    revisionId = revision!.id;
  }
  await db.update(oauthClients).set({
    loginMode: "account",
    publishStatus: "published",
    ...(revisionId ? {
      outboundRequestRevision: 1,
      outboundCurrentRevisionId: revisionId,
      outboundCurrentGroups: groups,
      outboundCurrentEvents: [],
    } : {}),
  }).where(eq(oauthClients.id, created.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({
    serverId: input.serverId,
    clientId: created.client.id,
    installedByUserId: input.ownerId,
    approvedScopes: ["openid", "profile", "email"],
    ...(revisionId ? {
      approvedRequestRevisionId: revisionId,
      approvedGroups: groups,
      grantRevision: 1,
    } : {}),
  }).returning();
  if (input.origin) {
    await db.insert(oauthAppLinkPreviews).values({
      clientId: created.client.id,
      origin: input.origin,
      endpoint: `${input.origin}/preview`,
      paths: ["/items/*"],
      actionEndpoint: `${input.origin}/actions`,
      verifiedAt: new Date(),
      provedClientKey: created.client.clientId,
    });
  }
  return { client: created.client, clientSecret: created.clientSecret, install: install! };
}

function captureGateSpan() {
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });
  return {
    sink,
    run: async <T>(work: () => Promise<T>): Promise<{ result: T; gateEvents: Array<Record<string, unknown>> }> => {
      const span = tracer.startSpan("test.account_login_gate", { surface: "server", kind: "server" });
      try {
        const result = await runWithTraceSpan(span, work, tracer);
        span.end("ok");
        const recorded = sink.getAllSpans().at(-1);
        const gateEvents = (recorded?.events ?? [])
          .filter((event) => event.name === ACCOUNT_LOGIN_GATE_DECISION.name)
          .map((event) => ({ ...(event.attrs ?? {}) }));
        return { result, gateEvents };
      } catch (error) {
        span.end("error");
        throw error;
      }
    },
  };
}

test("evaluateAccountLoginGate distinguishes app_suspended vs global_off in return value, traces and logs", async ({ db, seed }) => {
  const owner = await seed.human();
  const appAId = randomUUID();
  const appBId = randomUUID();
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  const tracer = captureGateSpan();

  // Global ON: active App passes; suspended App refuses with app_suspended.
  await setGlobalAccountLogin(db, true);
  const { result: okDecision, gateEvents: okEvents } = await tracer.run(() =>
    evaluateAccountLoginGate({
      userId: owner.id,
      clientRecordId: appAId,
      accountLoginSuspendedAt: null,
      surface: "bearer_token",
    }, db),
  );
  assert.deepEqual(okDecision, { allowed: true });
  assert.deepEqual(okEvents, []);
  assert.equal(warnSpy.mock.calls.length, 0);

  const { result: appSuspended, gateEvents: appSuspendedEvents } = await tracer.run(() =>
    evaluateAccountLoginGate({
      userId: owner.id,
      clientRecordId: appAId,
      accountLoginSuspendedAt: new Date(),
      surface: "bearer_token",
    }, db),
  );
  assert.deepEqual(appSuspended, { allowed: false, reason: "app_suspended" });
  assert.deepEqual(appSuspendedEvents, [{
    event_kind: "decision",
    outcome: "decided",
    action: "refused",
    reason: "app_suspended",
    surface: "bearer_token",
    client_id: appAId,
  }]);
  assert.deepEqual(warnSpy.mock.calls.at(-1), [
    "[oauth-account-login] refused",
    { reason: "app_suspended", surface: "bearer_token", clientId: appAId },
  ]);

  // Multi-App memoized checker isolates suspended App A from active App B.
  const { result: checkerResults, gateEvents: checkerEvents } = await tracer.run(async () => {
    const check = createAccountLoginGateChecker(owner.id, "link_preview_read", db);
    return [
      await check({ id: appAId, accountLoginSuspendedAt: new Date() }),
      await check({ id: appBId, accountLoginSuspendedAt: null }),
    ];
  });
  assert.deepEqual(checkerResults, [{ allowed: false, reason: "app_suspended" }, { allowed: true }]);
  assert.equal(checkerEvents.length, 1);
  assert.equal(checkerEvents[0]?.reason, "app_suspended");
  assert.equal(checkerEvents[0]?.client_id, appAId);

  // Global OFF, App NOT suspended: refuses with global_off.
  await setGlobalAccountLogin(db, false);
  const { result: globalOff, gateEvents: globalOffEvents } = await tracer.run(() =>
    evaluateAccountLoginGate({
      userId: owner.id,
      clientRecordId: appBId,
      accountLoginSuspendedAt: null,
      surface: "authorize",
    }, db),
  );
  assert.deepEqual(globalOff, { allowed: false, reason: "global_off" });
  assert.deepEqual(globalOffEvents, [{
    event_kind: "decision",
    outcome: "decided",
    action: "refused",
    reason: "global_off",
    surface: "authorize",
    client_id: appBId,
  }]);
  assert.deepEqual(warnSpy.mock.calls.at(-1), [
    "[oauth-account-login] refused",
    { reason: "global_off", surface: "authorize", clientId: appBId },
  ]);

  // Both layers off at once: per-App suspension takes precedence and skips the flag read.
  const { result: bothOff, gateEvents: bothOffEvents } = await tracer.run(() =>
    evaluateAccountLoginGate({
      userId: owner.id,
      clientRecordId: appAId,
      accountLoginSuspendedAt: new Date(),
      surface: "authorize",
    }, db),
  );
  assert.deepEqual(bothOff, { allowed: false, reason: "app_suspended" });
  assert.equal(bothOffEvents[0]?.reason, "app_suspended");
});

test("per-App kill switch stops only the suspended account-mode App across login/token routes with byte-identical refusal to global off", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  await ensureBotiverseHumanAdmin(db, owner.id);
  await setGlobalAccountLogin(db, true);

  const suffix = randomUUID().slice(0, 8);
  const appA = await createInstalledAccountApp(db, { serverId: server.id, ownerId: owner.id, key: `stamp-${suffix}`, name: "App A" });
  const appB = await createInstalledAccountApp(db, { serverId: server.id, ownerId: owner.id, key: `vault-${suffix}`, name: "App B" });
  const personBearer = await tokenForHuman(person.email);

  const authorizeAccount = (clientId: string) => fetch(`${app.baseUrl}/api/oauth/authorize/account`, {
    method: "POST",
    headers: { Authorization: `Bearer ${personBearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ clientId, returnUrl: RETURN_URL, scopes: ["openid", "profile"] }),
  });
  const authorizeHuman = (clientId: string) => fetch(`${app.baseUrl}/api/oauth/authorize/human`, {
    method: "POST",
    headers: { Authorization: `Bearer ${personBearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ clientId, serverId: server.id, returnUrl: RETURN_URL, scopes: ["openid", "profile"] }),
  });
  const lookup = (clientId: string) => fetch(`${app.baseUrl}/api/oauth/clients/lookup?client_id=${encodeURIComponent(clientId)}&server_id=${server.id}`, {
    headers: { Authorization: `Bearer ${personBearer}` },
  });
  const exchangeCode = (entry: typeof appA, code: string) => fetch(`${app.baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: entry.client.clientId, clientSecret: entry.clientSecret, grantType: "authorization_code", code }),
  });
  const userinfo = (accessToken: string) => fetch(`${app.baseUrl}/api/oauth/userinfo`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const answer = async (res: Response) => ({ status: res.status, body: await res.text() });

  // Issue live tokens and open codes for BOTH Apps before suspending App A.
  const codeA1 = (await (await authorizeAccount(appA.client.clientId)).json() as { code: string }).code;
  const codeB1 = (await (await authorizeAccount(appB.client.clientId)).json() as { code: string }).code;
  const tokenA = (await (await exchangeCode(appA, codeA1)).json() as { access_token: string }).access_token;
  const tokenB = (await (await exchangeCode(appB, codeB1)).json() as { access_token: string }).access_token;
  const openCodeA = (await (await authorizeAccount(appA.client.clientId)).json() as { code: string }).code;
  const openCodeB = (await (await authorizeAccount(appB.client.clientId)).json() as { code: string }).code;

  // Baseline: both work.
  assert.equal((await userinfo(tokenA)).status, 200);
  assert.equal((await userinfo(tokenB)).status, 200);

  // Suspend ONLY App A (global flag stays ON).
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  const suspended = await setAppSuspension(db, appA.client.id, true, "incident pause for App A", owner.id);
  assert.equal(suspended.suspended, true);

  // db:oauth-login-mode show reports the suspension state.
  const shownA = await showOAuthLoginMode(appA.client.clientId);
  assert.equal(shownA.accountLoginSuspendedReason, "incident pause for App A");
  assert.equal(typeof shownA.accountLoginSuspendedAt, "string");
  assert.equal((await showOAuthLoginMode(appB.client.clientId)).accountLoginSuspendedAt, null);

  // App A refused on every OAuth path; App B untouched.
  const suspendedLookupA = await answer(await lookup(appA.client.clientId));
  const suspendedAuthorizeHumanA = await answer(await authorizeHuman(appA.client.clientId));
  const suspendedAuthorizeA = await answer(await authorizeAccount(appA.client.clientId));
  const suspendedExchangeA = await answer(await exchangeCode(appA, openCodeA));
  const suspendedUserinfoA = await answer(await userinfo(tokenA));
  assert.equal(suspendedLookupA.status, 403);
  assert.equal(suspendedAuthorizeHumanA.status, 403);
  assert.equal(suspendedAuthorizeA.status, 403);
  assert.equal(suspendedExchangeA.status, 403);
  assert.equal(suspendedUserinfoA.status, 401);

  assert.equal((await lookup(appB.client.clientId)).status, 200);
  assert.equal((await authorizeHuman(appB.client.clientId)).status, 409);
  assert.equal((await authorizeAccount(appB.client.clientId)).status, 200);
  assert.equal((await exchangeCode(appB, openCodeB)).status, 200);
  assert.equal((await userinfo(tokenB)).status, 200);

  // Structured server logs recorded `app_suspended` for App A (never `global_off`).
  const appSuspendedReasons = warnSpy.mock.calls
    .filter(([msg]) => msg === "[oauth-account-login] refused")
    .map(([, fields]) => fields as { reason: string; surface: string; clientId: string });
  assert.ok(appSuspendedReasons.length >= 5);
  assert.ok(appSuspendedReasons.every((entry) => entry.reason === "app_suspended" && entry.clientId === appA.client.id));
  assert.deepEqual(
    new Set(appSuspendedReasons.map((entry) => entry.surface)),
    new Set(["lookup", "authorize", "token_exchange", "bearer_token"]),
  );

  // Per-App revoke (both GET and DELETE /api/me/app-logins) stays reachable while suspended
  // so users can inspect and remove their own access even during an App suspension.
  const myAppsRes = await fetch(`${app.baseUrl}/api/me/app-logins`, { headers: { Authorization: `Bearer ${personBearer}` } });
  assert.equal(myAppsRes.status, 200);
  const myApps = await myAppsRes.json() as Array<{ clientId: string }>;
  assert.ok(myApps.some((entry) => entry.clientId === appA.client.clientId));

  // Verify DELETE /api/me/app-logins/:clientId works for a second user while App A is suspended
  // (leaving `person`'s `tokenA` intact for the resume check below).
  const revokingPerson = await seed.human();
  await db.insert(serverMembers).values({ serverId: server.id, userId: revokingPerson.id, role: "member" });
  const revokingBearer = await tokenForHuman(revokingPerson.email);
  await setAppSuspension(db, appA.client.id, false, "briefly allow second user login", owner.id);
  const authSecond = await fetch(`${app.baseUrl}/api/oauth/authorize/account`, {
    method: "POST",
    headers: { Authorization: `Bearer ${revokingBearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: appA.client.clientId, returnUrl: RETURN_URL, scopes: ["openid", "profile"] }),
  });
  assert.equal(authSecond.status, 200);
  const { code: secondCode } = await authSecond.json() as { code: string };
  assert.equal((await exchangeCode(appA, secondCode)).status, 200);
  await setAppSuspension(db, appA.client.id, true, "re-suspend before user revoke", owner.id);
  const revokeRes = await fetch(`${app.baseUrl}/api/me/app-logins/${appA.client.clientId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${revokingBearer}` },
  });
  assert.equal(revokeRes.status, 204);
  const afterRevokeRes = await fetch(`${app.baseUrl}/api/me/app-logins`, { headers: { Authorization: `Bearer ${revokingBearer}` } });
  assert.equal(afterRevokeRes.status, 200);
  assert.equal(((await afterRevokeRes.json()) as Array<{ clientId: string }>).some((entry) => entry.clientId === appA.client.clientId), false);

  // Resume App A: existing unrevoked token immediately works again.
  await setAppSuspension(db, appA.client.id, false, "fix rolled out", owner.id);
  assert.equal((await userinfo(tokenA)).status, 200);
  assert.equal((await lookup(appA.client.clientId)).status, 200);

  // Now turn global flag OFF while App A is NOT suspended: external refusals must
  // match `app_suspended` byte-for-byte, while server logs report `global_off`.
  const openCodeA2 = (await (await authorizeAccount(appA.client.clientId)).json() as { code: string }).code;
  warnSpy.mockClear();
  await setGlobalAccountLogin(db, false);
  assert.deepEqual(await answer(await lookup(appA.client.clientId)), suspendedLookupA);
  assert.deepEqual(await answer(await authorizeHuman(appA.client.clientId)), suspendedAuthorizeHumanA);
  assert.deepEqual(await answer(await authorizeAccount(appA.client.clientId)), suspendedAuthorizeA);
  assert.deepEqual(await answer(await exchangeCode(appA, openCodeA2)), suspendedExchangeA);
  assert.deepEqual(await answer(await userinfo(tokenA)), suspendedUserinfoA);

  const globalOffReasons = warnSpy.mock.calls
    .filter(([msg]) => msg === "[oauth-account-login] refused")
    .map(([, fields]) => fields as { reason: string; clientId: string });
  assert.ok(globalOffReasons.length >= 5);
  assert.ok(globalOffReasons.every((entry) => entry.reason === "global_off" && entry.clientId === appA.client.id));
});

test("per-App kill switch isolates link previews/cards, Settings choices, execute/receipt and installation role reads", async ({ app, db, seed }) => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  const owner = await seed.human();
  const person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const channel = await seed.channel({ server, members: [owner, person] });
  await ensureBotiverseHumanAdmin(db, owner.id);
  await setGlobalAccountLogin(db, true);

  const suffix = randomUUID().slice(0, 8);
  const originA = `https://app-a-${suffix}.example.test`;
  const originB = `https://app-b-${suffix}.example.test`;
  const appA = await createInstalledAccountApp(db, { serverId: server.id, ownerId: owner.id, key: `appa-${suffix}`, name: "App A", origin: originA, groups: ["server", "agent"] });
  const appB = await createInstalledAccountApp(db, { serverId: server.id, ownerId: owner.id, key: `appb-${suffix}`, name: "App B", origin: originB, groups: ["server", "agent"] });

  const [ownedAgent] = await db.insert(agents).values({
    serverId: server.id,
    name: `agent-${suffix}`,
    creatorType: "user",
    creatorId: person.id,
  }).returning();

  // Sign person in to both Apps in account mode (creates account-mode tokens + account-mode consents).
  const personBearer = await tokenForHuman(person.email);
  for (const entry of [appA, appB]) {
    const authRes = await fetch(`${app.baseUrl}/api/oauth/authorize/account`, {
      method: "POST",
      headers: { Authorization: `Bearer ${personBearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: entry.client.clientId, returnUrl: RETURN_URL, scopes: ["openid", "profile"] }),
    });
    assert.equal(authRes.status, 200);
    const { code } = await authRes.json() as { code: string };
    const ex = await fetch(`${app.baseUrl}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: entry.client.clientId, clientSecret: entry.clientSecret, grantType: "authorization_code", code }),
    });
    assert.equal(ex.status, 200);
  }

  // Seed one message referencing both origins and link-card operations for both Apps.
  const urlA = `${originA}/items/1`;
  const urlB = `${originB}/items/1`;
  const msg = await seed.message({ channel, author: owner, content: `${urlA} ${urlB}` });
  const opAId = randomUUID();
  const opBId = randomUUID();
  const opCreatedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const makeOp = (id: string, entry: typeof appA, url: string) => ({
    operationId: id,
    viewerId: person.id,
    serverId: server.id,
    providerKind: "app" as const,
    providerKey: entry.client.clientId,
    installationKey: entry.install.id,
    registrationRevision: randomUUID(),
    viewNonce: randomUUID(),
    messageId: msg.id,
    urlSha256: createHash("sha256").update(url).digest("hex"),
    actionOrigin: entry === appA ? originA : originB,
    actionEndpointSha256: createHash("sha256").update(`${entry === appA ? originA : originB}/actions`).digest("hex"),
    createdAt: opCreatedAt,
    firstSendDeadline: new Date(opCreatedAt.getTime() + 10 * 60_000),
    actionId: "approve",
    requestSha256: createHash("sha256").update(id).digest("hex"),
    state: "done" as const,
  });
  const [opA, opB] = await db.insert(linkCardOperations).values([
    makeOp(opAId, appA, urlA),
    makeOp(opBId, appB, urlB),
  ]).returning();

  const instCredA = (await mintAppInstallationCredential({ clientId: appA.client.id, installationId: appA.install.id, requestedGroups: ["server", "agent"] }))!.token;
  const instCredB = (await mintAppInstallationCredential({ clientId: appB.client.id, installationId: appB.install.id, requestedGroups: ["server", "agent"] }))!.token;
  const readRole = async (cred: string) => (await (await fetch(`${app.baseUrl}/api/app-installation/members/${person.id}/role`, {
    headers: { Authorization: `Bearer ${cred}` },
  })).json()) as { role: string | null };
  const readManage = async (cred: string) => (await (await fetch(`${app.baseUrl}/api/app-installation/members/${person.id}/agents/${ownedAgent!.id}/manage`, {
    headers: { Authorization: `Bearer ${cred}` },
  })).json()) as { allowed: boolean };
  const readMsg = async () => ({ content: msg.content });

  // Capture live registeredApps entry for App A BEFORE suspending so we can test
  // recheckLinkCardViewerInTransaction catching a concurrent suspension inside the tx.
  const beforeEntries = await registeredApps(server.id, person.id, [originA, originB]);
  assert.deepEqual(beforeEntries.map((entry) => entry.app.id).sort(), [appA.client.id, appB.client.id].sort());
  const liveEntryA = beforeEntries.find((entry) => entry.app.id === appA.client.id)!;
  const liveEntryB = beforeEntries.find((entry) => entry.app.id === appB.client.id)!;

  // Baseline: both Apps work across every phase 3b surface.
  assert.deepEqual(await readRole(instCredA), { role: "member" });
  assert.deepEqual(await readRole(instCredB), { role: "member" });
  assert.deepEqual(await readManage(instCredA), { allowed: true });
  assert.deepEqual(await readManage(instCredB), { allowed: true });
  assert.equal(await linkCardReceiptReadable(opA!, readMsg), true);
  assert.equal(await linkCardReceiptReadable(opB!, readMsg), true);
  assert.deepEqual(
    (await listLinkPreviewChoices({ serverId: server.id, userId: person.id })).allowed.map((row) => row.app.id).sort(),
    [appA.client.id, appB.client.id].sort(),
  );

  // Suspend ONLY App A.
  await setAppSuspension(db, appA.client.id, true, "pause App A only", owner.id);

  // 1. registeredApps omits App A (no preview, no prompt) while keeping App B.
  const duringEntries = await registeredApps(server.id, person.id, [originA, originB]);
  assert.deepEqual(duringEntries.map((entry) => entry.app.id), [appB.client.id]);

  // 2. allowLinkPreviews & declineLinkPreviews refuse App A (not_found), allow App B.
  assert.deepEqual(await allowLinkPreviews({ serverId: server.id, userId: person.id, clientId: appA.client.id }), { kind: "not_found" });
  assert.deepEqual(await declineLinkPreviews({ serverId: server.id, userId: person.id, clientId: appA.client.id }), { kind: "not_found" });
  assert.equal((await allowLinkPreviews({ serverId: server.id, userId: person.id, clientId: appB.client.id })).kind, "allowed");

  // 3. Settings listLinkPreviewChoices omits App A's account-mode row while keeping App B.
  assert.deepEqual(
    (await listLinkPreviewChoices({ serverId: server.id, userId: person.id })).allowed.map((row) => row.app.id),
    [appB.client.id],
  );

  // 4. Link card execute in-tx re-check & receipt refuse App A, keep App B.
  const makeClaims = (entry: typeof appA, url: string) => ({
    viewInstanceId: randomUUID(),
    messageContentSha256: createHash("sha256").update(msg.content).digest("hex"),
    binding: {
      viewerId: person.id,
      serverId: server.id,
      providerKind: "app" as const,
      providerKey: entry.client.clientId,
      installationKey: entry.install.id,
      messageId: msg.id,
      urlSha256: createHash("sha256").update(url).digest("hex"),
    },
  });
  const execRefusalA = await db.transaction((tx) => recheckLinkCardViewerInTransaction(tx, {
    viewerId: person.id,
    serverId: server.id,
    claims: makeClaims(appA, urlA) as never,
    live: { entry: liveEntryA } as never,
    readMessage: readMsg,
  }));
  const execRefusalB = await db.transaction((tx) => recheckLinkCardViewerInTransaction(tx, {
    viewerId: person.id,
    serverId: server.id,
    claims: makeClaims(appB, urlB) as never,
    live: { entry: liveEntryB } as never,
    readMessage: readMsg,
  }));
  assert.equal(execRefusalA, "consent");
  assert.equal(execRefusalB, null);
  assert.equal(await linkCardReceiptReadable(opA!, readMsg), false);
  assert.equal(await linkCardReceiptReadable(opB!, readMsg), true);

  // 5. Installation role lookup & agent-manage check refuse App A, keep App B.
  assert.deepEqual(await readRole(instCredA), { role: null });
  assert.deepEqual(await readRole(instCredB), { role: "member" });
  assert.deepEqual(await readManage(instCredA), { allowed: false });
  assert.deepEqual(await readManage(instCredB), { allowed: true });

  // 6. A pre-switch per-Server consent on App A still counts on its Server while suspended
  // and does not emit a false-positive gate refusal log when no account-mode consent is present.
  await db.insert(oauthUserConsents).values({
    userId: person.id,
    serverId: server.id,
    clientId: appA.client.id,
    scopes: ["openid", "profile"],
    source: "login",
  });
  assert.deepEqual(
    (await listLinkPreviewChoices({ serverId: server.id, userId: person.id })).allowed.map((row) => row.app.id).sort(),
    [appA.client.id, appB.client.id].sort(),
  );
  // Temporarily remove person's account consent for App A to verify pure pre-switch Server
  // consent resolves without calling the account-mode gate or logging a refusal.
  const serverOnlyPerson = await seed.human();
  await db.insert(serverMembers).values({ serverId: server.id, userId: serverOnlyPerson.id, role: "member" });
  await db.insert(oauthUserConsents).values({
    userId: serverOnlyPerson.id,
    serverId: server.id,
    clientId: appA.client.id,
    scopes: ["openid", "profile"],
    source: "login",
  });
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  const serverOnlyEntries = await registeredApps(server.id, serverOnlyPerson.id, [originA]);
  assert.deepEqual(serverOnlyEntries.map((entry) => entry.app.id), [appA.client.id]);
  assert.equal(
    warnSpy.mock.calls.filter(([msg]) => msg === "[oauth-account-login] refused").length,
    0,
    "pre-switch Server consent must not emit a false-positive account-login refusal log",
  );
  await db.delete(oauthUserConsents).where(and(
    eq(oauthUserConsents.userId, person.id),
    eq(oauthUserConsents.serverId, server.id),
    eq(oauthUserConsents.clientId, appA.client.id),
  ));

  // Resume App A -> every phase 3b surface recovers immediately.
  await setAppSuspension(db, appA.client.id, false, "incident resolved", owner.id);
  assert.deepEqual((await registeredApps(server.id, person.id, [originA, originB])).map((entry) => entry.app.id).sort(), [appA.client.id, appB.client.id].sort());
  assert.equal(await linkCardReceiptReadable(opA!, readMsg), true);
  assert.deepEqual(await readRole(instCredA), { role: "member" });
  assert.deepEqual(await readManage(instCredA), { allowed: true });

  // Direction 2 (global OFF, neither App suspended): every phase 3b surface refuses both Apps
  // identically to `app_suspended`, while server logs record `global_off`.
  warnSpy.mockClear();
  await setGlobalAccountLogin(db, false);
  assert.deepEqual(await registeredApps(server.id, person.id, [originA, originB]), []);
  assert.deepEqual(await allowLinkPreviews({ serverId: server.id, userId: person.id, clientId: appA.client.id }), { kind: "not_found" });
  assert.deepEqual(await declineLinkPreviews({ serverId: server.id, userId: person.id, clientId: appB.client.id }), { kind: "not_found" });
  assert.deepEqual((await listLinkPreviewChoices({ serverId: server.id, userId: person.id })).allowed, []);
  const globalOffExecA = await db.transaction((tx) => recheckLinkCardViewerInTransaction(tx, {
    viewerId: person.id,
    serverId: server.id,
    claims: makeClaims(appA, urlA) as never,
    live: { entry: liveEntryA } as never,
    readMessage: readMsg,
  }));
  const globalOffExecB = await db.transaction((tx) => recheckLinkCardViewerInTransaction(tx, {
    viewerId: person.id,
    serverId: server.id,
    claims: makeClaims(appB, urlB) as never,
    live: { entry: liveEntryB } as never,
    readMessage: readMsg,
  }));
  assert.equal(globalOffExecA, "consent");
  assert.equal(globalOffExecB, "consent");
  assert.equal(await linkCardReceiptReadable(opA!, readMsg), false);
  assert.equal(await linkCardReceiptReadable(opB!, readMsg), false);
  assert.deepEqual(await readRole(instCredA), { role: null });
  assert.deepEqual(await readRole(instCredB), { role: null });
  assert.deepEqual(await readManage(instCredA), { allowed: false });
  assert.deepEqual(await readManage(instCredB), { allowed: false });

  const globalOffLogs = warnSpy.mock.calls
    .filter(([msg]) => msg === "[oauth-account-login] refused")
    .map(([, fields]) => fields as { reason: string; surface: string; clientId: string });
  assert.ok(globalOffLogs.length >= 10);
  assert.ok(globalOffLogs.every((entry) => entry.reason === "global_off"));
  assert.deepEqual(
    new Set(globalOffLogs.map((entry) => entry.surface)),
    new Set(["link_preview_read", "link_preview_consent", "link_preview_list", "link_card_execute", "link_card_receipt", "installation_member_role"]),
  );
});
