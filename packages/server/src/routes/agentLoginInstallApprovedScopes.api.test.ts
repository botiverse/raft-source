// Incident 12-09: an installed third-party App added a login scope
// (`identity`) that the installing Server had not approved yet. Every agent
// login that named no scopes then asked for it, waited for an approval card no
// one could make good (approving is refused until an owner or admin approves
// the App's update), and asked again: a loop until the update was approved.
//
// The guards: a login that names no scopes asks only for the defaults the
// installation approved, so an existing grant serves it and the token carries
// no new scope; a login naming the new scope is refused with no request and no
// card; once the update is approved, the default login includes it.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { actionCards, oauthAccessRequests, oauthClientInstalls, oauthClients, oauthGrants } from "../db/schema";
import { createServer } from "../services/serverService";
import { exchangeAccessRequest, installMarketplaceOAuthClient } from "../services/oauthService";
import { getAppNotificationInstallationState } from "../services/appNotificationManagementService";
import { updateAppInstallationGrant } from "../services/appOutboundPermissionService";
import { jsonHeaders, seedAuthFixture, type AuthFixture } from "./internalAgentApi.auth.testkit";
import { currentAppPermissions } from "../test/integration/appPermissions";

const test = createApiTest();

const APPROVED = ["openid", "profile"];
const WIDENED = ["identity", "openid", "profile"];

async function seedInstalledThirdPartyApp(fixture: AuthFixture) {
  const suffix = randomUUID().slice(0, 8);
  const publisher = await createServer("Publisher", `login-scope-pub-${suffix}`, fixture.ownerId);
  const [client] = await getDb().insert(oauthClients).values({
    serverId: publisher.id,
    createdByUserId: fixture.ownerId,
    clientId: `login-scope-app-${suffix}`,
    clientSecretHash: createHash("sha256").update(randomUUID()).digest("hex"),
    appType: "third_party_global",
    enabled: true,
    publishStatus: "published",
    humanMarketplaceVisible: true,
    name: "Login Scope App",
    allowedScopes: APPROVED,
  }).returning();
  assert.ok(client);
  assert.ok(await installMarketplaceOAuthClient({
    serverId: fixture.serverId,
    clientId: client.id,
    installedByUserId: fixture.ownerId,
    expected: { scopes: APPROVED, groups: [], textRevisionId: (await currentAppPermissions(client.id)).textRevisionId },
  }));
  const [install] = await getDb().select().from(oauthClientInstalls).where(eq(oauthClientInstalls.clientId, client.id));
  assert.ok(install);
  return { client, install };
}

type LoginBody = { status?: string; scopes?: string[]; requestId?: string; code?: string; error?: string };

async function approveUpdate(fixture: AuthFixture, clientId: string, installationId: string) {
  const state = await getAppNotificationInstallationState({ clientId, serverId: fixture.serverId });
  assert.ok(state);
  assert.equal(state.approvalRequired, true);
  assert.ok(await updateAppInstallationGrant({
    installationId,
    actorUserId: fixture.ownerId,
    expected: { scopes: state.requestedScopes, groups: state.requestedGroups },
  }));
}

test("an App's scope added after install: a default agent login keeps the approved scopes with no card, a named one is refused with no card, until the update is approved (both login routes)", async ({ app }) => {
  const fixture = await seedAuthFixture();
  const { client, install } = await seedInstalledThirdPartyApp(fixture);
  const routes = [
    { url: `${app.baseUrl}/internal/agent-api/integrations/login`, key: fixture.agentApiKey },
    { url: `${app.baseUrl}/internal/agent/${fixture.agentId}/integrations/login`, key: fixture.machineApiKey },
  ];
  const login = async (route: typeof routes[number], scopes?: string[]) => {
    const response = await fetch(route.url, {
      method: "POST",
      headers: jsonHeaders(route.key),
      // A target, so a login that waits for a person would post its card.
      body: JSON.stringify({ service: client.clientId, target: `#${fixture.channelName}`, ...(scopes ? { scopes } : {}) }),
    });
    return { status: response.status, body: await response.json() as LoginBody };
  };
  const tokenScopes = async (requestId: string | undefined) => {
    assert.ok(requestId);
    return (await exchangeAccessRequest({ clientId: client.id, requestId })).scopes;
  };
  const loginCards = () => getDb().select({ id: actionCards.id }).from(actionCards).where(and(
    eq(actionCards.requesterAgentId, fixture.agentId),
    eq(actionCards.actionType, "integration:approve_agent_login"),
  ));
  const pendingRequests = () => getDb().select({ id: oauthAccessRequests.id }).from(oauthAccessRequests).where(and(
    eq(oauthAccessRequests.clientId, client.id),
    eq(oauthAccessRequests.status, "pending"),
  ));

  // Before the App changes: the agent logs in and holds a grant for the approved defaults.
  const first = await login(routes[0]!);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, "logged_in");
  assert.deepEqual(first.body.scopes, APPROVED);

  // The developer adds `identity`; this Server has not approved the update.
  await getDb().update(oauthClients).set({ allowedScopes: WIDENED }).where(eq(oauthClients.id, client.id));

  for (const route of routes) {
    // Default login: the existing grant serves it, and the token has no new scope.
    const defaults = await login(route);
    assert.equal(defaults.status, 200, `${route.url}: ${JSON.stringify(defaults.body)}`);
    assert.equal(defaults.body.status, "already_logged_in", route.url);
    assert.deepEqual(defaults.body.scopes, APPROVED, route.url);
    assert.deepEqual(await tokenScopes(defaults.body.requestId), APPROVED, route.url);

    // A login naming the new scope is refused, saying who clears it.
    const named = await login(route, WIDENED);
    assert.equal(named.status, 403, `${route.url}: ${JSON.stringify(named.body)}`);
    assert.equal(named.body.code, "INTEGRATION_LOGIN_APP_UPDATE_NOT_APPROVED");
    assert.equal(
      named.body.error,
      `The app ${client.clientId} asks for a permission this server hasn't approved yet (identity). A server owner or admin approves its update in Settings → Apps; log in again after that. A person approving your login can't grant this, so don't ask for that.`,
    );
  }
  assert.deepEqual(await loginCards(), [], "no approval card for a login no approval could clear");
  assert.deepEqual(await pendingRequests(), [], "no request waiting for a person");
  const grants = await getDb().select({ scopes: oauthGrants.scopes }).from(oauthGrants).where(eq(oauthGrants.clientId, client.id));
  assert.deepEqual(grants.map((grant) => grant.scopes), [APPROVED]);

  // An owner or admin approves the App's update: the default login now includes it.
  await approveUpdate(fixture, client.id, install.id);
  const widened = await login(routes[0]!);
  assert.equal(widened.status, 200, JSON.stringify(widened.body));
  assert.equal(widened.body.status, "logged_in");
  assert.deepEqual(widened.body.scopes, WIDENED);
  assert.deepEqual(await tokenScopes(widened.body.requestId), WIDENED);
  const named = await login(routes[1]!, WIDENED);
  assert.equal(named.status, 200, JSON.stringify(named.body));
  assert.equal(named.body.status, "already_logged_in");
  assert.deepEqual(await loginCards(), []);
});

test("a v1 App's default agent login after it adds a scope: the old grant covers the narrowed scopes at the token exchange too", async ({ app }) => {
  const fixture = await seedAuthFixture();
  const { client, install } = await seedInstalledThirdPartyApp(fixture);
  await getDb().update(oauthClients).set({ agentHandoffProtocol: "v1" }).where(eq(oauthClients.id, client.id));
  const login = async () => {
    const verifier = randomBytes(32).toString("base64url");
    const response = await fetch(`${app.baseUrl}/internal/agent-api/integrations/login`, {
      method: "POST",
      headers: jsonHeaders(fixture.agentApiKey),
      body: JSON.stringify({
        service: client.clientId,
        target: `#${fixture.channelName}`,
        agentHandoffChallenge: createHash("sha256").update(verifier).digest("base64url"),
      }),
    });
    const body = await response.json() as LoginBody;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.ok(body.requestId);
    return { body, scopes: async () => (await exchangeAccessRequest({ clientId: client.id, requestId: body.requestId!, codeVerifier: verifier })).scopes };
  };

  const first = await login();
  assert.equal(first.body.status, "logged_in");
  assert.deepEqual(await first.scopes(), APPROVED);

  await getDb().update(oauthClients).set({ allowedScopes: WIDENED }).where(eq(oauthClients.id, client.id));
  const again = await login();
  assert.equal(again.body.status, "already_logged_in");
  assert.deepEqual(again.body.scopes, APPROVED);
  assert.deepEqual(await again.scopes(), APPROVED);

  await approveUpdate(fixture, client.id, install.id);
  const widened = await login();
  assert.equal(widened.body.status, "logged_in");
  assert.deepEqual(await widened.scopes(), WIDENED);
});
