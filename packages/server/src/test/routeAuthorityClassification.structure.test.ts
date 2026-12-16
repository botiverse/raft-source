// Task #91 route enumeration contract. Every mutating route the app actually registers must appear exactly once in
// ROUTE_AUTHORITY_CLASSIFICATION with a bucket and a one-line reason, and every table row must still be registered.
// The route list comes from runtime registration (see routeRegistrationCapture.ts), cross-checked against Express's
// dispatch stack, so a new router, a chained `.route()`, a subrouter mount or an env-gated mount cannot slip past a
// source-text scan. The adjudicated #91a / #93 lists are pinned by count so moving a route between them is deliberate.
//
// RFC 085 §4.1, the delegable-route registry (Warden reviews every change to it): every human-session route declares
// `delegable`, the `card` list is pinned by content
// and each entry is complete, and security-sensitive routes stay `never`, by name (the never-delegable list below) and
// by keyword and bucket rules.
import assert from "node:assert/strict";
import express from "express";
import { z } from "zod";
import { PREPARED_REQUEST_OPERATION_PATTERN, SERVER_CAPABILITY_KEYS, type ServerCapability } from "@botiverse/raft-shared";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableOperation } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES, type DelegableSummaryTemplate } from "../services/delegableSummaryTemplates";
import { delegableBodyBackstopKey, delegableRouteBackstopRule } from "../services/delegableRouteBackstop";
import { preparedRequestParamWords } from "../services/preparedRequestCards";
import { installRouteRegistrationCapture } from "./routeRegistrationCapture";
import {
  DELEGABLE_NEVER_ROWS,
  PINNED_BUCKET_COUNTS,
  ROUTE_AUTHORITY_CLASSIFICATION,
  checkRouteClassification,
  type RouteAuthorityBucket,
  type RouteClassification,
  type RouteDelegable,
} from "./routeAuthorityClassification";

// Mount every env-gated surface so gated routes are enumerated rather than silently absent.
process.env.SLOCK_SELF_HOSTED_RUNNER_BOOTSTRAP_ENABLED = "true";
delete process.env.SLOCK_DEVICE_LOGIN_ENABLED;

const capture = installRouteRegistrationCapture();
const noop = (_req: unknown, res: { end: () => void }) => res.end();

test("capture positive controls: chained .route(), nested subrouters, array mounts, app.all, unmounted routers", () => {
  const session = capture.session();
  const app = express();
  const sub = express.Router();
  sub.route("/chained").post(noop).put(noop).get(noop);
  sub.delete("/plain/:id", noop);
  const nested = express.Router();
  nested.patch("/deep", noop);
  sub.use("/nested/:x", nested);
  app.use("/mounted", sub);
  app.use(["/a", "/b"], nested);
  app.all("/any", noop);
  app.post(/^\/regex$/, noop);
  const orphan = express.Router();
  orphan.post("/orphan", noop);

  const { routes, problems } = session.collect((app as unknown as { router: object }).router);
  // Express 5 `app.all` registers every HTTP method on the route individually, so each mutating method is enumerated.
  assert.deepEqual(routes.map((route) => `${route.method} ${route.path}`), [
    "DELETE /any",
    "DELETE /mounted/plain/:id",
    "PATCH /a/deep",
    "PATCH /any",
    "PATCH /b/deep",
    "PATCH /mounted/nested/:x/deep",
    "POST /^\\/regex$/",
    "POST /any",
    "POST /mounted/chained",
    "PUT /any",
    "PUT /mounted/chained",
  ]);
  assert.deepEqual(problems, ["unmounted router registers POST /orphan"]);
});

let appRouter: object | undefined;
let appSession: ReturnType<typeof capture.session> | undefined;

test("every registered mutating route is classified exactly once and every table row is registered", async () => {
  appSession = capture.session();
  const { createApp } = await import("../app");
  appRouter = (createApp() as unknown as { router: object }).router;
  const { routes, problems } = appSession.collect(appRouter);

  assert.deepEqual(problems, [], "route capture and dispatch stack must agree, with no unmounted mutating routers");
  const result = checkRouteClassification(routes);
  assert.deepEqual(result.unclassified, [], "registered mutating routes missing from ROUTE_AUTHORITY_CLASSIFICATION");
  assert.deepEqual(result.stale, [], "ROUTE_AUTHORITY_CLASSIFICATION rows that are no longer registered");
  assert.deepEqual(result.duplicates, [], "routes classified more than once");
  assert.deepEqual(result.missingReasons, [], "rows without a one-line reason");
  assert.deepEqual(result.pinnedCounts, PINNED_BUCKET_COUNTS, "adjudicated #91a / #93 bucket counts changed");
  assert.equal(routes.length, ROUTE_AUTHORITY_CLASSIFICATION.length);
});

test("reverse controls: an unclassified route on a mounted router, a dropped row and a stale row all turn red", async () => {
  assert.ok(appSession && appRouter, "depends on the enumeration test having built the app");
  const { agentRouter } = await import("../routes/agents");
  agentRouter.post("/:id/unclassified-structural-probe", noop);
  const { routes, problems } = appSession.collect(appRouter);
  assert.deepEqual(problems, []);
  assert.deepEqual(checkRouteClassification(routes).unclassified, ["POST /api/agents/:id/unclassified-structural-probe"]);

  const dropped = ROUTE_AUTHORITY_CLASSIFICATION.filter((row) => row.route !== "PUT /api/agents/:id/scopes");
  assert.ok(checkRouteClassification(routes, dropped).unclassified.includes("PUT /api/agents/:id/scopes"));

  const staleRow: RouteClassification = { route: "POST /api/agents/:id/no-such-route", bucket: "cat1", reason: "control" };
  assert.deepEqual(checkRouteClassification(routes, [...ROUTE_AUTHORITY_CLASSIFICATION, staleRow]).stale, [staleRow.route]);
});

// ---- RFC 085 §4.1: the delegable-route registry ----

/**
 * The `card` list, pinned by content: adding a route to services/delegableCardRoutes.ts or removing one changes this
 * test. RFC 085 §7 Phase 1: agent start and stop, and lowering a channel member's role.
 */
const PINNED_CARD_ROUTES: readonly string[] = [
  "POST /api/agents/:id/start",
  "POST /api/agents/:id/stop",
  "POST /api/agents/:id/reset",
  "PATCH /api/channels/:id/members/:targetType/:memberId/role",
  "POST /api/channels/:id/archive",
  "POST /api/channels/:id/unarchive",
  "PATCH /api/channels/:id",
  // channel:set_visibility: the same route as channel:update, held to `visibility` alone (sharesRoute).
  "PATCH /api/channels/:id (visibility)",
  "DELETE /api/channels/:id/members/user/:memberId",
  "DELETE /api/channels/:id/members/agent/:memberId",
  "DELETE /api/channels/threads/:threadChannelId/followers/agents/:agentId",
  "PATCH /api/agents/:id",
  "PATCH /api/tasks/:taskId/assignee",
  "POST /api/channels",
  "POST /api/agents",
  "DELETE /api/agents/:id",
  "POST /api/channels/:id/members/batch",
  "POST /api/channels/:id/leave",
];

/**
 * Never delegable, by name: RFC 085 §3.1's security-sensitive routes and §5's "not in any batch". Each entry must be a
 * classified route whose `delegable` is `never` (a `nonHuman` route always is). The list lives in this test, so adding
 * or removing an entry changes the test, and an entry whose route is renamed or removed fails it instead of quietly
 * protecting nothing. Sign-in flows before a session exists (login, register, callbacks, password reset) are not named:
 * the sign-in rule below holds everything under /api/auth but the profile.
 */
const NEVER_DELEGABLE: Readonly<Record<string, readonly string[]>> = {
  // Agent credentials, machine and Computer keys (issuing, rotating, revoking), App and webhook secrets, provider and
  // Computer runtime sign-ins, upgrades and installs, signed scope attestations.
  "credentials and keys": [
    "POST /api/agents/:id/credentials",
    "DELETE /api/agents/:id/credentials/:credentialId",
    "POST /api/agents/:id/bootstrap-tokens",
    "POST /api/servers/:id/machines",
    "POST /api/computer/attach",
    "POST /api/computer/adopt-legacy",
    "POST /api/servers/:id/machines/:machineId/rotate-key",
    "POST /api/servers/:id/machines/:machineId/revoke-computer-key",
    "DELETE /api/servers/:id/machines/:machineId",
    "POST /api/servers/:id/setup-reset",
    "POST /api/integrations/clients/:clientId/regenerate-secret",
    "POST /api/integrations/clients/:clientId/app-notifications/webhook/rotate-secret",
    "POST /api/servers/:id/machines/:machineId/runtime-auth/:runtime/login",
    "POST /api/servers/:id/machines/:machineId/runtime-auth/:runtime/login/:loginId/code",
    "POST /api/servers/:id/machines/:machineId/runtime-auth/:runtime/connect-provider",
    "POST /api/servers/:id/machines/:machineId/runtime-auth/:runtime/logout",
    // Runs a runtime's own updater: changes the Computer's software.
    "POST /api/servers/:id/machines/:machineId/runtimes/:runtime/upgrade",
    // Installs software on the Computer, and reads the commands it would run there.
    "POST /api/servers/:id/machines/:machineId/runtimes/:runtime/install-plan",
    "POST /api/servers/:id/machines/:machineId/runtimes/:runtime/install",
    "POST /api/mcp/apps/:appId/connections",
    "PATCH /api/mcp/apps/:appId/connections/:connectionId",
    "POST /api/servers/:id/scope-attestation",
  ],
  // Billing, paid seats, and spending a runtime account's limit reset (RFC 085 §8.3: anything that raises spend).
  "payment and seat charges": [
    "POST /api/billing/cancel",
    "POST /api/billing/checkout",
    "POST /api/billing/pack-quantity",
    "POST /api/billing/pack-quantity/preview",
    "POST /api/billing/portal",
    "POST /api/billing/prepaid/checkout",
    "POST /api/billing/prepaid/seats/checkout",
    "POST /api/billing/seat-pack-quantity",
    "POST /api/billing/seat-pack-quantity/preview",
    "POST /api/appsumo/redemption/bind",
    "POST /api/actions/:messageId/seats-added",
    "POST /api/servers/:id/machines/:machineId/runtime-account-usage/:provider/limit-reset",
    "POST /api/servers/:id/machines/:machineId/runtime-account-usage/:provider/limit-resets/read",
  ],
  // The signed-in person's own security: password (PATCH /api/auth/me also changes it), linked sign-in identities,
  // two-step verification and passkeys, device logins and sessions, and where push notifications are delivered.
  "sign-in, two-step and devices": [
    "PATCH /api/auth/me",
    "DELETE /api/auth/identities/:provider",
    "POST /api/auth/:provider/link/start",
    "POST /api/auth/mobile/oauth/:provider/link/start",
    "POST /api/auth/mobile/oauth/:provider/link/complete",
    "POST /api/auth/second-factor/enable",
    "POST /api/auth/second-factor/disable",
    "POST /api/auth/second-factor/totp/setup",
    "POST /api/auth/second-factor/totp/confirm",
    "POST /api/auth/second-factor/backup-codes/regenerate",
    "POST /api/auth/second-factor/passkeys/registration/options",
    "POST /api/auth/second-factor/passkeys/registration/verify",
    "PATCH /api/auth/second-factor/passkeys/:id",
    "DELETE /api/auth/second-factor/passkeys/:id",
    "POST /api/auth/second-factor/step-up",
    "POST /api/auth/second-factor/reauth/password",
    "DELETE /api/auth/second-factor/recovery",
    "POST /api/auth/device/approve",
    "POST /api/auth/device/authorize",
    "POST /api/auth/device/revoke",
    "POST /api/computer/retire-session",
    "POST /api/push/registrations",
    "PATCH /api/push/registrations/:installationId",
    "POST /api/push/subscribe",
  ],
  "account deletion": [
    "POST /api/me/account/deletion",
    "DELETE /api/me/account/deletion",
    "DELETE /api/me/account/deletion/requests/:requestId",
    "POST /api/me/account/deletion/email-code",
    "POST /api/me/account/deletion/notify-agent-owners",
    "POST /api/auth/account-deletion/cancel",
  ],
  "SSO": [
    "PUT /api/servers/:id/sso/connection",
    "DELETE /api/servers/:id/sso/connection",
    "PATCH /api/servers/:id/sso/rules",
    "POST /api/servers/:id/sso/test",
    "POST /api/servers/:id/sso/domains",
    "POST /api/servers/:id/sso/domains/:domainId/verify",
    "DELETE /api/servers/:id/sso/domains/:domainId",
  ],
  // Login with Raft and OAuth consent, App installs and grants (an install grants the App access), MCP grants,
  // Connections and OAuth, agents' provider connections, and committing an integration card.
  "OAuth and MCP grants": [
    "POST /api/oauth/authorize/human",
    "POST /api/oauth/authorize/account",
    "POST /api/auth/app-login/requests/:id/approve",
    "DELETE /api/me/app-logins/:clientId",
    "POST /api/integrations/agents/:agentId/grants",
    // Which agents an installed App reaches, one agent or the whole installation (#proj-apps:#102).
    "PUT /api/integrations/agents/:agentId/apps/:clientId",
    "PUT /api/integrations/installs/:installId/agent-access",
    "POST /api/integrations/grants/:grantId/revoke",
    "POST /api/integrations/requests/:requestId/approve",
    "POST /api/integrations/requests/:requestId/deny",
    "POST /api/integrations/marketplace/:clientId/install",
    "DELETE /api/integrations/marketplace/:clientId/install",
    "PUT /api/integrations/marketplace/:clientId/install/app-notifications/grant",
    "POST /api/integrations/clients/:clientId/install/bot",
    // Vouching lets every agent of the Server use the App with no one's approval.
    "PUT /api/integrations/clients/:clientId/server-vouch",
    // Which private addresses agents on the Server's self-hosted Computers may reach for an App (#proj-apps:#169).
    "PUT /api/integrations/clients/:clientId/private-network-access",
    "DELETE /api/integrations/clients/:clientId/private-network-access",
    "POST /api/integration-invites/:token/install",
    "POST /api/integrations/clients/:clientId/link-preview-consent",
    "POST /api/actions/:messageId/execute",
    "PUT /api/mcp/agents/:agentId/assignments",
    "PUT /api/mcp/agents/:agentId/assignments/:mcpServerId",
    "POST /api/mcp/apps/:appId/connections/oauth/start",
    // The desktop app finishing that sign-in (#proj-desktop:#63): it stores the tokens.
    "POST /api/mcp/oauth/attempts/:attemptId/complete",
    "DELETE /api/mcp/apps/:appId/connections/:connectionId/oauth",
    "POST /api/mcp/servers/:mcpServerId/oauth/start",
    "DELETE /api/mcp/servers/:mcpServerId/oauth",
    "PUT /api/mcp/apps/:appId/default",
    // As the App one above: every agent of the Server may use the MCP App with no one's approval.
    "PUT /api/mcp/apps/:appId/server-vouch",
    // RFC 087: whose account an agent acts as (members' own accounts, shared pins, revoking one).
    "PUT /api/mcp/apps/:appId/members-can-connect",
    "PUT /api/mcp/connections/:connectionId/agents",
    "PUT /api/mcp/connections/:connectionId/agents/:agentId",
    "DELETE /api/mcp/connections/:connectionId/agents/:agentId",
    "DELETE /api/mcp/connections/:connectionId",
    // #wg-apps-ux:#49 item 4: answering a card that asks one person for their own account.
    "POST /api/mcp/account-requests/:messageId/use",
    "POST /api/mcp/account-requests/:messageId/decline",
    "POST /api/agents/:id/connections/:provider",
    "POST /api/agents/:id/connections/:provider/confirm",
    "PUT /api/agents/:id/connections/:provider",
    "DELETE /api/agents/:id/connections/:provider",
    "DELETE /api/agents/:id/connections/:provider/connectors/:connectorId",
    "POST /api/slack-bridge/oauth/start",
    "POST /api/im-bridges/slack/oauth/start",
  ],
  // A member's server role (PATCH .../members/:memberId), an agent's scopes, and grants that widen what an agent reads.
  "server roles and agent scopes": [
    "PATCH /api/servers/:id/members/:memberId",
    "PUT /api/agents/:id/scopes",
    "POST /api/servers/:id/agent-context-view-grants",
    "DELETE /api/servers/:id/agent-context-view-grants/:grantId",
    "PUT /api/raftbench/readers/:agentId",
  ],
  // A public server, and an Artifact anyone with the link can open (its home made public).
  // A channel visitors can read (PATCH /api/channels/:id's visitorVisible) is held by its body instead: the route is
  // `card` for name and description only (channel:update), its schema takes no other key, and the body backstop
  // refuses visitorVisible in any card body (Warden, #proj-apps:0d5e5781).
  "making content public on the internet": [
    "PATCH /api/servers/:id/public-visibility",
    "POST /api/artifacts/:id/home",
  ],
  // RFC 085 §5: sending external or joint invites exposes a channel (and on conversion its history) outside the
  // server, the same class as making it public; so does mirroring channels to a Slack workspace.
  "channel content outside the server": [
    "POST /api/channels/:id/external-invites",
    "POST /api/channels/:id/external-invites/:inviteId/resend",
    "POST /api/channels/:id/external-connect-servers",
    "POST /api/channels/:id/joint-invites",
    "POST /api/channels/:id/joint-invite/resend",
    "POST /api/channels/:id/convert-to-joint",
    "POST /api/channels/:id/connect-my-servers",
    "POST /api/channels/:id/connect-new-server",
    "POST /api/slack-bridge/provisioning/connect",
    "PUT /api/slack-bridge/provisioning/channel-pairs",
    "POST /api/slack-bridge/provisioning/enable",
    "POST /api/im-bridges/slack/provisioning/connect",
    "PUT /api/im-bridges/slack/provisioning/channel-pairs",
    "POST /api/im-bridges/slack/provisioning/enable",
  ],
  // RFC 085 §5: deleting stays `never` (archiving is the card); a server likewise.
  "deleting a channel or server": [
    "DELETE /api/channels/:id",
    "DELETE /api/servers/:id",
  ],
};
const NEVER_DELEGABLE_ROUTES = Object.values(NEVER_DELEGABLE).flat();

type SensitiveRule = { name: string; method?: string; path?: RegExp; reason?: RegExp };

/** Buckets whose every route is security-sensitive: external auth and App grants. */
const NEVER_BUCKETS: readonly RouteAuthorityBucket[] = ["integrationLane"];

/**
 * Keyword rules (RFC 085 §3.1, §5): a route one catches, by its path or its row's reason, must be `never` whether the
 * list above names it or not, so a new route of one of these kinds is held before anyone has to remember it. Paths are
 * matched with every `:param` blanked to `:` (a param's name, like `:token`, is no keyword). Narrow where the RFC
 * plans a card: a role is a server role (PATCH .../members/:targetType/:memberId/role also demotes a channel member,
 * §7, and PATCH /api/agents/:id carries model and reasoning, §5; their cards' body schemas hold the rest), and joint
 * invites are caught on the sending side only (accepting one is a §5 card). RFC085_FIRST_BATCH keeps them that narrow.
 */
const SECURITY_SENSITIVE_RULES: readonly SensitiveRule[] = [
  {
    name: "credentials and keys",
    path: /credential|secret|token|(^|[/-])keys?($|[/-])|\/runtime-auth\/|scope-attestation/i,
    reason: /\b(credentials?|secrets?|issueAgentCredentials|rotateMachineKeys|rotateServerSecrets|(machine|Computer|API) keys?)\b/i,
  },
  { name: "payment and seat charges", path: /^\/api\/billing\/|seat|^\/api\/appsumo\/|limit-reset/i, reason: /\b(billing|seats?|manageBilling)\b/i },
  {
    name: "sign-in, two-step and devices",
    path: /^\/api\/auth\/(?!me(\/|$))|^\/api\/push\/|retire-session|app-logins/i,
    reason: /\b(two-step|second factor|passkeys?|device (registration|session))\b/i,
  },
  { name: "account deletion", path: /account[/-]deletion/i },
  { name: "SSO", path: /\/sso(\/|$)/i, reason: /\b(SSO|SAML|manageSso)\b/ },
  {
    name: "OAuth and MCP grants",
    path: /\/oauth(\/|$)|(^|[/-])grants?($|[/-])|consent|^\/api\/integration|^\/api\/mcp\/agents\/|^\/api\/mcp\/apps\/:\/(connections|default)|^\/api\/agents\/:\/connections/i,
    reason: /\b(OAuth|grants?|consents?|manageExternalAuth)\b/,
  },
  { name: "server roles and agent scopes", path: /(^|[/-])scopes?($|[/-])/i, reason: /\b(role transition|changeMemberRoles|transitionMemberRole|agent scopes?)\b/ },
  {
    name: "making content public on the internet",
    path: /public|visitor/i,
    reason: /\b(visitors?|visitorVisible|manageVisitorAccess|link sharing|signed-out|(made|make it|making) public)\b/i,
  },
  {
    name: "channel content outside the server",
    path: /^\/api\/channels\/:\/(external-|joint-|convert-to-joint|connect-my-servers|connect-new-server)|^\/api\/(slack-bridge|im-bridges\/slack)\/(oauth|provisioning\/(connect|enable|channel-pairs))/i,
    reason: /\bfederateChannels\b/,
  },
  { name: "deleting a channel or server", method: "DELETE", path: /^\/api\/(servers|channels)\/:$/, reason: /\bdeleteChannels\b/ },
  // Data export (#triage:#512): copying a person's or a server's data out of Raft; a person's own web sign-in only.
  { name: "data export", path: /(^|\/)data-exports(\/|$)/i, reason: /\bexportServerData\b/ },
];

/**
 * RFC 085 §5 and §7's planned cards: neither the rules nor the list may hold one, or they are broader than the RFC
 * (if the RFC changes, change this in the same review). Open is not delegable: each stays `never` until its card lands.
 */
const RFC085_FIRST_BATCH: readonly string[] = [
  "POST /api/agents/:id/start",
  "POST /api/agents/:id/stop",
  "POST /api/agents/:id/reset",
  "PATCH /api/agents/:id",
  "POST /api/agents/:id/migrate",
  "POST /api/servers/:id/machines/:machineId/computer/:action",
  "POST /api/servers/:id/invites",
  "DELETE /api/servers/:id/members/:memberId",
  "DELETE /api/channels/:id/members/user/:memberId",
  "DELETE /api/channels/:id/members/agent/:memberId",
  "PATCH /api/channels/:id/members/:targetType/:memberId/role",
  "POST /api/channels/:id/archive",
  // Added with archive's card as its reversible pair (AppFather, Warden, #proj-apps:0d5e5781).
  "POST /api/channels/:id/unarchive",
  "POST /api/channels/joint-invites/:inviteId/accept",
  "DELETE /api/channels/threads/:threadChannelId/followers/agents/:agentId",
  // Added for the personal assistant's management cards (#proj-assistant:#39).
  "PATCH /api/tasks/:taskId/assignee",
  // Added for the personal assistant's management cards (#proj-assistant:#39).
  "POST /api/channels",
  // Added for the personal assistant's management cards (#proj-assistant:#39).
  "POST /api/agents",
  // Added for the personal assistant's management cards (#proj-assistant:#39).
  "DELETE /api/agents/:id",
  // Added for the personal assistant's channel management (adding members, leaving).
  "POST /api/channels/:id/members/batch",
  "POST /api/channels/:id/leave",
];

/** The rules (and never-bucket) that catch a row, by name. */
function sensitiveRulesOf(row: RouteClassification): string[] {
  const space = row.route.indexOf(" ");
  const method = row.route.slice(0, space);
  const path = row.route.slice(space + 1).replace(/:[A-Za-z]\w*/g, ":");
  return [
    ...(NEVER_BUCKETS.includes(row.bucket) ? [`bucket ${row.bucket}`] : []),
    ...SECURITY_SENSITIVE_RULES
      .filter((rule) => (!rule.method || rule.method === method) && ((rule.path?.test(path) ?? false) || (rule.reason?.test(row.reason) ?? false)))
      .map((rule) => rule.name),
  ];
}

/**
 * Body keys no card may admit, whatever the route (Warden, #14720): a server
 * role, an agent's environment (it carries secrets), credentials and grants.
 */
const SENSITIVE_CARD_BODY_KEYS = [
  "serverRole", "envVars", "password", "currentPassword", "newPassword", "token", "secret", "apiKey", "credentials", "scopes",
] as const;

/**
 * A path param schema that only takes what preparedRequestParamAllowed lets into a path: a uuid (z.uuid(),
 * z.string().uuid()), or a z.enum of lower-case words (`:action`'s actions). Any other string, even one held
 * to `^[A-Za-z0-9_-]+$`, would let a word such as `me` stand in an id's place (Tenny 296b02bc).
 */
function isIdParamSchema(schema: unknown): boolean {
  if (preparedRequestParamWords(schema)) return true;
  // A string schema (z.string().uuid(), and z.uuid(), whose class is a string format's rather than ZodString), nothing wrapping it.
  if (!(schema instanceof z.ZodType) || (schema.def as { type?: string }).type !== "string") return false;
  const def = schema.def as { format?: string; checks?: Array<{ _zod: { def: { format?: string } } }> };
  if (def.format === "uuid" || def.format === "guid") return true;
  return (def.checks ?? []).some((check) => check._zod.def.format === "uuid" || check._zod.def.format === "guid");
}

/** A zod object that refuses unknown keys (z.strictObject / .strict()): its catchall is `never`. */
function isStrictObject(schema: unknown): schema is z.ZodObject {
  return schema instanceof z.ZodObject && (schema.def.catchall as { def?: { type?: string } } | undefined)?.def?.type === "never";
}

/**
 * What a `card` entry lacks of what RFC 085 §4.1 requires (and Tenny's and Warden's additions on #14720), and of what
 * the request card needs to prepare and show it (§4.2, §4.3): its agent-facing operation, and a template behind its id.
 */
function cardProblems(route: string, card: Partial<DelegableCardRoute>, templates: Readonly<Record<string, DelegableSummaryTemplate>>): string[] {
  const problems: string[] = [];
  if (typeof card.summaryTemplate !== "string" || card.summaryTemplate.trim() === "") problems.push("no summary template");
  else if (!Object.hasOwn(templates, card.summaryTemplate)) problems.push(`summary template ${card.summaryTemplate} has no implementation`);
  const operation: Partial<DelegableOperation> | undefined = card.operation;
  if (!operation || typeof operation.name !== "string" || !PREPARED_REQUEST_OPERATION_PATTERN.test(operation.name)) problems.push("no operation name");
  if (!operation || !isStrictObject(operation.argsSchema)) problems.push("operation args schema not a strict object");
  if (!operation || typeof operation.resolve !== "function") problems.push("operation does not resolve its args");
  // What `raft action prepare --list` tells agents (RFC 085 §4.2 discovery): every arg described, an example that fits.
  const doc = operation?.doc;
  if (!doc || !doc.summary?.trim() || !doc.confirmer?.trim() || !doc.args || !doc.example) problems.push("operation has no agent-facing doc");
  else if (operation && isStrictObject(operation.argsSchema)) {
    const argNames = Object.keys(operation.argsSchema.shape).sort();
    if (JSON.stringify(Object.keys(doc.args).sort()) !== JSON.stringify(argNames)) problems.push(`operation doc describes ${Object.keys(doc.args).sort().join(",") || "nothing"}, args are ${argNames.join(",") || "nothing"}`);
    if (!operation.argsSchema.safeParse(doc.example).success) problems.push("operation doc example does not fit its args");
  }
  if (!isStrictObject(card.paramsSchema)) problems.push("params schema not a strict object");
  else {
    const named = [...route.matchAll(/:([A-Za-z]\w*)/g)].map((match) => match[1]).sort();
    const bound = Object.keys(card.paramsSchema.shape).sort();
    if (JSON.stringify(named) !== JSON.stringify(bound)) problems.push(`params schema binds ${bound.join(",") || "nothing"}, route names ${named.join(",") || "nothing"}`);
    const loose = bound.filter((name) => !isIdParamSchema((card.paramsSchema!.shape as Record<string, unknown>)[name]));
    if (loose.length > 0) problems.push(`params ${loose.join(",")} not held to ids (a uuid, or an enum of lower-case words)`);
  }
  const body = card.bodySchema;
  if (!isStrictObject(body)) problems.push("body schema not a strict object");
  else {
    // The listed keys, and any key the runtime body backstop refuses (visitorVisible, snake_case spellings, ...).
    const sensitive = [...new Set([
      ...SENSITIVE_CARD_BODY_KEYS.filter((key) => Object.hasOwn(body.shape, key)),
      ...Object.keys(body.shape).filter((key) => delegableBodyBackstopKey({ [key]: true }) !== null),
    ])];
    if (sensitive.length > 0) problems.push(`body schema admits ${sensitive.join(",")}`);
  }
  if (!SERVER_CAPABILITY_KEYS.includes(card.permission as ServerCapability)) problems.push("no permission");
  // An entry sharing a route is keyed `<route> (<what>)`, and the route has an entry of its own.
  if (card.sharesRoute !== undefined && !route.startsWith(`${card.sharesRoute} (`)) problems.push(`keyed ${route}, not after the route it shares`);
  return problems;
}

type DelegabilityInput = {
  table: readonly RouteClassification[];
  cardRoutes: Readonly<Record<string, DelegableCardRoute>>;
  /** The summary templates the card entries name (services/delegableSummaryTemplates.ts). */
  templates: Readonly<Record<string, DelegableSummaryTemplate>>;
  neverDelegable: readonly string[];
};

function checkRouteDelegability({ table, cardRoutes, templates, neverDelegable }: DelegabilityInput) {
  const operationNames = Object.values(cardRoutes).map((card) => card.operation?.name).filter((name): name is string => typeof name === "string");
  const rows = new Map(table.map((row) => [row.route, row]));
  const human = table.filter((row) => row.bucket !== "nonHuman");
  const isNever = (row: RouteClassification) => (row.delegable ?? "never") === "never";
  const declaredBuckets = Object.keys(DELEGABLE_NEVER_ROWS);
  const marked = (value: RouteDelegable) => human.filter((row) => row.delegable === value).map((row) => row.route).sort();
  return {
    undeclared: human.filter((row) => row.delegable === undefined && !declaredBuckets.includes(row.bucket)).map((row) => row.route),
    onNonHuman: table.filter((row) => row.bucket === "nonHuman" && row.delegable !== undefined).map((row) => row.route),
    neverRows: Object.fromEntries(declaredBuckets.map((bucket) => [bucket, human.filter((row) => row.bucket === bucket && isNever(row)).length])),
    cardRows: marked("card"),
    cardEntries: Object.keys(cardRoutes).sort(),
    // The routes the entries run: an entry that shares a route (sharesRoute) runs another entry's.
    cardEntryRoutes: [...new Set(Object.entries(cardRoutes).map(([key, card]) => card.sharesRoute ?? key))].sort(),
    incompleteCards: Object.entries(cardRoutes).flatMap(([route, card]) => cardProblems(route, card, templates).map((problem) => `${route}: ${problem}`)),
    duplicateOperations: operationNames.filter((name, index) => operationNames.indexOf(name) !== index),
    neverListDuplicates: neverDelegable.filter((route, index) => neverDelegable.indexOf(route) !== index),
    neverListUnclassified: neverDelegable.filter((route) => !rows.has(route)),
    neverListDelegable: neverDelegable.filter((route) => rows.has(route) && !isNever(rows.get(route)!)),
    sensitiveDelegable: table.filter((row) => !isNever(row)).flatMap((row) => sensitiveRulesOf(row).map((rule) => `${row.route} (${rule})`)),
  };
}

async function currentDelegability(): Promise<DelegabilityInput> {
  return {
    table: ROUTE_AUTHORITY_CLASSIFICATION,
    cardRoutes: DELEGABLE_CARD_ROUTES,
    templates: DELEGABLE_SUMMARY_TEMPLATES,
    neverDelegable: NEVER_DELEGABLE_ROUTES,
  };
}

test("RFC 085 delegable: declared for every human-session route; card pinned and complete; security-sensitive routes never", async () => {
  const result = checkRouteDelegability(await currentDelegability());
  assert.deepEqual(result.undeclared, [], "human-session routes in a bucket with no DELEGABLE_NEVER_ROWS declaration and no delegable of their own");
  assert.deepEqual(result.onNonHuman, [], "a nonHuman route has no person to act for: no delegable");
  assert.deepEqual(
    result.neverRows,
    DELEGABLE_NEVER_ROWS,
    "a human-session route was added, removed or changed delegable: decide whether it is delegable (RFC 085 §4.1), then update DELEGABLE_NEVER_ROWS",
  );
  assert.deepEqual(result.cardEntries, [...PINNED_CARD_ROUTES].sort(), "the card list (services/delegableCardRoutes.ts) changed: update PINNED_CARD_ROUTES with Warden's review");
  assert.deepEqual(result.cardRows, result.cardEntryRoutes, "`card` rows and the routes card list entries run must be the same routes");
  assert.deepEqual(result.incompleteCards, [], "a card route needs a summary template (with its implementation), a body schema, the permission it needs and its operation");
  assert.deepEqual(result.duplicateOperations, [], "two card routes declare the same operation name");
  assert.deepEqual(result.neverListDuplicates, [], "never-delegable routes listed twice");
  assert.deepEqual(result.neverListUnclassified, [], "never-delegable routes that are no longer classified (renamed or removed): update the list");
  assert.deepEqual(result.neverListDelegable, [], "never-delegable routes that are not `never`");
  assert.deepEqual(result.sensitiveDelegable, [], "security-sensitive routes (keyword or bucket rule) that are not `never`");

  const rows = new Map(ROUTE_AUTHORITY_CLASSIFICATION.map((row) => [row.route, row]));
  const held = RFC085_FIRST_BATCH.flatMap((route) => {
    const row = rows.get(route);
    if (!row) return [`${route} (not classified)`];
    return [...(NEVER_DELEGABLE_ROUTES.includes(route) ? ["never-delegable list"] : []), ...sensitiveRulesOf(row)].map((why) => `${route} (${why})`);
  });
  assert.deepEqual(held, [], "RFC 085's planned cards must stay open: a rule or list entry holding one is broader than the RFC");
});

test("RFC 085 entries: lowering a channel role takes role member and nothing else; start and stop take no body; restart takes mode restart and nothing else; every param an id", () => {
  const role = DELEGABLE_CARD_ROUTES["PATCH /api/channels/:id/members/:targetType/:memberId/role"]!;
  assert.equal(role.operation.name, "channel:remove_admin");
  assert.ok(role.bodySchema.safeParse({ role: "member" }).success);
  // The same route promotes: every other role, a missing one and any other key are refused by the entry itself.
  for (const body of [{ role: "admin" }, { role: "owner" }, { role: "guest" }, { role: "Member" }, {}, { role: "member", serverRole: "member" }, { role: ["member"] }]) {
    assert.equal(role.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  const id = "00000000-0000-4000-8000-000000000001";
  assert.ok(role.paramsSchema.safeParse({ id, targetType: "user", memberId: id }).success);
  for (const params of [{ id: "me", targetType: "user", memberId: id }, { id, targetType: "server", memberId: id }, { id, targetType: "user", memberId: "a" }]) {
    assert.equal(role.paramsSchema.safeParse(params).success, false, JSON.stringify(params));
  }
  for (const route of ["POST /api/agents/:id/start", "POST /api/agents/:id/stop"] as const) {
    const entry = DELEGABLE_CARD_ROUTES[route]!;
    assert.ok(entry.bodySchema.safeParse({}).success, route);
    assert.equal(entry.bodySchema.safeParse({ reason: "x" }).success, false, route);
    assert.equal(entry.paramsSchema.safeParse({ id: "me" }).success, false, route);
  }
  // The reset route also resets the session (what a body with no `mode` means) and the workspace: restart only.
  const restart = DELEGABLE_CARD_ROUTES["POST /api/agents/:id/reset"]!;
  assert.equal(restart.operation.name, "agent:restart");
  assert.ok(restart.bodySchema.safeParse({ mode: "restart" }).success);
  for (const body of [{}, { mode: "session" }, { mode: "full" }, { clearWorkspace: true }, { mode: "restart", clearWorkspace: true }, { mode: "Restart" }, { mode: ["restart"] }]) {
    assert.equal(restart.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  assert.equal(restart.paramsSchema.safeParse({ id: "me" }).success, false);
  for (const route of ["POST /api/channels/:id/archive", "POST /api/channels/:id/unarchive"] as const) {
    const entry = DELEGABLE_CARD_ROUTES[route]!;
    assert.ok(entry.bodySchema.safeParse({}).success, route);
    assert.equal(entry.bodySchema.safeParse({ delete: true }).success, false, route);
    assert.equal(entry.paramsSchema.safeParse({ id: "general" }).success, false, route);
  }
  for (const route of ["DELETE /api/channels/:id/members/user/:memberId", "DELETE /api/channels/:id/members/agent/:memberId"] as const) {
    const entry = DELEGABLE_CARD_ROUTES[route]!;
    assert.ok(entry.bodySchema.safeParse({}).success, route);
    for (const body of [{ deleteIfLast: true }, { lastMember: "delete" }, { role: "admin" }]) assert.equal(entry.bodySchema.safeParse(body).success, false, `${route} ${JSON.stringify(body)}`);
    assert.equal(entry.paramsSchema.safeParse({ id: "8b0f2f4e-5d7a-4c1e-9f3a-2b6c8d0e1f2a", memberId: "alice" }).success, false, route);
  }
  // thread:remove_follower: no body; both params ids.
  const follower = DELEGABLE_CARD_ROUTES["DELETE /api/channels/threads/:threadChannelId/followers/agents/:agentId"]!;
  assert.ok(follower.bodySchema.safeParse({}).success);
  for (const body of [{ undoToken: "x" }, { all: true }, { reason: "quiet" }]) assert.equal(follower.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  assert.equal(follower.paramsSchema.safeParse({ threadChannelId: "8b0f2f4e-5d7a-4c1e-9f3a-2b6c8d0e1f2a", agentId: "scout" }).success, false);
  // agent:update_profile takes a display name and/or a description and nothing else: never the model, runtime, env
  // vars, a server role, the avatar or an empty body.
  const profile = DELEGABLE_CARD_ROUTES["PATCH /api/agents/:id"]!;
  for (const body of [{ displayName: "Builder" }, { description: "" }, { displayName: "Builder", description: "Builds." }]) assert.ok(profile.bodySchema.safeParse(body).success, JSON.stringify(body));
  for (const body of [
    {}, { model: "opus" }, { runtime: "codex" }, { runtimeConfig: {} }, { envVars: { A: "b" } }, { serverRole: "admin" }, { avatarUrl: "pixel:1" },
    { restartMode: "restart" }, { reasoningEffort: "high" }, { displayName: "Builder", serverRole: "member" }, { displayName: "" }, { description: "x".repeat(201) },
  ]) {
    assert.equal(profile.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  // task:assign takes the assignee and nothing else: never a reason (an agent's words in the person's name), never
  // unassigning (null), never a revision.
  const assign = DELEGABLE_CARD_ROUTES["PATCH /api/tasks/:taskId/assignee"]!;
  const someone = "8b0f2f4e-5d7a-4c1e-9f3a-2b6c8d0e1f2a";
  for (const type of ["user", "agent"]) assert.ok(assign.bodySchema.safeParse({ assignee: { type, id: someone } }).success, type);
  for (const body of [
    {}, { assignee: null }, { assignee: { type: "user", id: someone }, reason: "please" }, { assignee: { type: "user", id: someone }, expectedRevision: 3 },
    { assignee: { type: "server", id: someone } }, { assignee: { type: "user", id: "alice" } }, { assignee: { type: "user", id: someone, reason: "x" } },
  ]) {
    assert.equal(assign.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  // channel:create takes a public or private channel's name, description and first members: never joint, never an
  // action card's ids, never anything else; the body backstop refuses a joint visibility besides.
  const create = DELEGABLE_CARD_ROUTES["POST /api/channels"]!;
  for (const body of [{ name: "launch", visibility: "public" }, { name: "launch", visibility: "private", description: "Q3", userIds: [someone], agentIds: [someone] }]) {
    assert.ok(create.bodySchema.safeParse(body).success, JSON.stringify(body));
  }
  for (const body of [
    {}, { name: "launch" }, { name: "launch", visibility: "joint" }, { name: "launch", visibility: "public", actionCardMessageId: someone },
    { name: "launch", visibility: "public", actionCardConfirmationVersion: 1 }, { name: "launch", visibility: "public", jointInvites: [] },
    { name: "launch", visibility: "public", userIds: ["alice"] }, { name: "launch", visibility: "public", agentIds: Array(11).fill(someone) },
    { name: "launch", visibility: "public", description: "x".repeat(201) }, { name: "launch", visibility: "public", visitorVisible: true },
  ]) {
    assert.equal(create.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  assert.ok(delegableBodyBackstopKey({ name: "launch", visibility: "joint" }));
  // agent:create takes a name and a description only: the route's defaults pick the runtime, model and Computer.
  const newAgent = DELEGABLE_CARD_ROUTES["POST /api/agents"]!;
  for (const body of [{ name: "scout" }, { name: "scout", description: "Watches." }]) assert.ok(newAgent.bodySchema.safeParse(body).success, JSON.stringify(body));
  for (const body of [
    {}, { name: "scout", model: "opus" }, { name: "scout", runtime: "codex" }, { name: "scout", runtimeConfig: {} }, { name: "scout", envVars: { A: "b" } },
    { name: "scout", machineId: someone }, { name: "scout", external: true }, { name: "scout", provider: "x" }, { name: "scout", hostedModel: "x" },
    { name: "scout", onboarding: true }, { name: "scout", avatarUrl: "pixel:1" }, { name: "scout", actionCardMessageId: someone }, { name: "scout", description: "x".repeat(201) },
  ]) {
    assert.equal(newAgent.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  // agent:archive keeps the workspace: never `delete`, never an empty body (the route's default), never anything else.
  const archiveAgent = DELEGABLE_CARD_ROUTES["DELETE /api/agents/:id"]!;
  assert.ok(archiveAgent.bodySchema.safeParse({ workspace: "keep" }).success);
  for (const body of [{}, { workspace: "delete" }, { workspace: "Keep" }, { workspace: "keep", force: true }, { workspace: ["keep"] }]) {
    assert.equal(archiveAgent.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  assert.equal(archiveAgent.paramsSchema.safeParse({ id: "me" }).success, false);
  assert.deepEqual(Object.fromEntries(Object.entries(DELEGABLE_CARD_ROUTES).map(([route, entry]) => [route, [entry.operation.name, entry.permission, entry.summaryTemplate]])), {
    "POST /api/agents/:id/start": ["agent:start", "controlAgentRuntime", "agent.start"],
    "POST /api/agents/:id/stop": ["agent:stop", "stopAgents", "agent.stop"],
    "POST /api/agents/:id/reset": ["agent:restart", "controlAgentRuntime", "agent.restart"],
    "PATCH /api/channels/:id/members/:targetType/:memberId/role": ["channel:remove_admin", "changeChannelMemberRoles", "channel.admin.remove"],
    "POST /api/channels/:id/archive": ["channel:archive", "archiveChannels", "channel.archive"],
    "POST /api/channels/:id/unarchive": ["channel:unarchive", "archiveChannels", "channel.unarchive"],
    "PATCH /api/channels/:id": ["channel:update", "editChannelMetadata", "channel.update"],
    "PATCH /api/channels/:id (visibility)": ["channel:set_visibility", "changeChannelVisibility", "channel.visibility"],
    "DELETE /api/channels/:id/members/user/:memberId": ["channel:remove_member", "removeChannelMembers", "channel.member.remove"],
    "DELETE /api/channels/:id/members/agent/:memberId": ["channel:remove_agent", "removeChannelMembers", "channel.agent.remove"],
    "DELETE /api/channels/threads/:threadChannelId/followers/agents/:agentId": ["thread:remove_follower", "removeChannelMembers", "thread.follower.remove"],
    "PATCH /api/agents/:id": ["agent:update_profile", "editAgents", "agent.profile.update"],
    "PATCH /api/tasks/:taskId/assignee": ["task:assign", "assignTasks", "task.assign"],
    "POST /api/channels": ["channel:create", "createPublicChannels", "channel.create"],
    "POST /api/agents": ["agent:create", "createAgents", "agent.create"],
    "DELETE /api/agents/:id": ["agent:archive", "deleteAgents", "agent.archive"],
    "POST /api/channels/:id/members/batch": ["channel:add_members", "addChannelMembers", "channel.members.add"],
    "POST /api/channels/:id/leave": ["channel:leave", "joinPublicChannels", "channel.leave"],
  });
  // channel:update takes a name, a description and/or the pinned Artifact (an id, or null to unpin) and nothing else:
  // never visitorVisible (making the channel public), visibility (channel:set_visibility's) or an empty body; the
  // body backstop refuses visitorVisible besides.
  const update = DELEGABLE_CARD_ROUTES["PATCH /api/channels/:id"]!;
  for (const body of [{ name: "launch" }, { description: "" }, { name: "launch", description: "Q3" }, { announcement: null }, { announcement: "pt_abc123" }]) {
    assert.ok(update.bodySchema.safeParse(body).success, JSON.stringify(body));
  }
  for (const body of [
    {}, { visitorVisible: true }, { guestVisible: true }, { visibility: "public" }, { name: "launch", visibility: "private" }, { announcement: "" },
    { name: "launch", visitorVisible: false }, { description: "x".repeat(201) },
  ]) {
    assert.equal(update.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  assert.ok(delegableBodyBackstopKey({ name: "launch", visitorVisible: true }));
  // channel:set_visibility takes public or private alone, on the same route: never joint, never anything beside it.
  const visibility = DELEGABLE_CARD_ROUTES["PATCH /api/channels/:id (visibility)"]!;
  assert.equal(visibility.sharesRoute, "PATCH /api/channels/:id");
  for (const body of [{ visibility: "public" }, { visibility: "private" }]) assert.ok(visibility.bodySchema.safeParse(body).success, JSON.stringify(body));
  for (const body of [{}, { visibility: "joint" }, { visibility: "public", name: "launch" }, { visibility: "public", visitorVisible: true }, { visibility: "Public" }]) {
    assert.equal(visibility.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  // channel:add_members takes user and agent ids, up to ten each, and never another card's ids.
  const add = DELEGABLE_CARD_ROUTES["POST /api/channels/:id/members/batch"]!;
  for (const body of [{ userIds: [someone] }, { agentIds: [someone] }, { userIds: [someone], agentIds: [someone] }]) assert.ok(add.bodySchema.safeParse(body).success, JSON.stringify(body));
  for (const body of [
    {}, { userIds: [] }, { userIds: ["alice"] }, { agentIds: Array(11).fill(someone) }, { userIds: [someone], actionCardMessageId: someone },
    { userIds: [someone], actionCardConfirmationVersion: 1 }, { userIds: [someone], role: "admin" },
  ]) {
    assert.equal(add.bodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
  // channel:leave takes no body.
  const leave = DELEGABLE_CARD_ROUTES["POST /api/channels/:id/leave"]!;
  assert.ok(leave.bodySchema.safeParse({}).success);
  assert.equal(leave.bodySchema.safeParse({ userId: someone }).success, false);
  // RFC 085 §9: the consequential (C tier) operations, each only ever its own card, never a plan card's step.
  assert.deepEqual(Object.values(DELEGABLE_CARD_ROUTES).filter((entry) => entry.consequential === true).map((entry) => entry.operation.name).sort(), ["agent:archive", "agent:create", "agent:restart", "channel:set_visibility"]);
});

test("RFC 085 entries: the refusal codes whose sentence a card shows are pinned per route, and none is a code a route answers with text passed through", () => {
  // A listed code's sentence reaches everyone who sees the card, people from other servers in a shared channel too
  // (Tenny, #proj-apps:#67 7a43ddb4): each is a fixed sentence in its route. Changing a list changes this test.
  assert.deepEqual(Object.fromEntries(Object.entries(DELEGABLE_CARD_ROUTES).map(([route, entry]) => [route, entry.shownRefusalCodes ?? []])), {
    "POST /api/agents/:id/start": [
      "agent_not_found", "insufficient_role", "external_agent_lifecycle_unsupported",
      "machine_unassigned", "computer_access_revoked", "computer_version_unsupported",
    ],
    "POST /api/agents/:id/stop": ["agent_not_found", "insufficient_role", "external_agent_lifecycle_unsupported"],
    "POST /api/agents/:id/reset": ["agent_not_found", "insufficient_role", "external_agent_lifecycle_unsupported"],
    "PATCH /api/channels/:id/members/:targetType/:memberId/role": [
      "channel_not_found", "channel_capability_required", "protected_server_role", "unsupported_channel_shape",
      "channel_archived", "channel_member_required", "channel_admin_self_demote_forbidden",
    ],
    "POST /api/channels/:id/archive": ["channel_not_found", "channel_archive_forbidden"],
    "POST /api/channels/:id/unarchive": ["channel_not_found", "channel_unarchive_unsupported", "channel_unarchive_forbidden", "joint_cleanup_pending"],
    "PATCH /api/channels/:id": [
      "channel_not_found", "channel_archived", "channel_metadata_edit_forbidden", "channel_update_capability_required",
      "channel_name_invalid", "channel_description_invalid",
    ],
    "PATCH /api/channels/:id (visibility)": [
      "channel_not_found", "channel_archived", "channel_visibility_change_forbidden", "channel_visibility_invalid", "channel_membership_required",
      "all_channel_visibility_managed_separately",
    ],
    "DELETE /api/channels/:id/members/user/:memberId": [
      "channel_not_found", "channel_human_remove_forbidden", "channel_archived", "channel_member_remove_capability_required", "all_channel_membership_fixed",
      "last_member_deletes_channel",
    ],
    "DELETE /api/channels/:id/members/agent/:memberId": [
      "channel_not_found", "channel_agent_remove_forbidden", "channel_archived", "channel_member_remove_capability_required", "all_channel_membership_fixed",
      "last_member_deletes_channel",
    ],
    "DELETE /api/channels/threads/:threadChannelId/followers/agents/:agentId": [
      "thread_follower_ids_invalid", "thread_not_found", "thread_follower_manage_forbidden", "agent_follower_not_found", "thread_follower_other_server_forbidden",
    ],
    "PATCH /api/agents/:id": ["agent_not_found", "insufficient_role", "profile_description_invalid"],
    "PATCH /api/tasks/:taskId/assignee": [
      "task_not_found", "channel_deleted_terminal_only", "joint_task_read_only", "channel_archived", "task_assign_forbidden",
      "assignee_required", "assignee_invalid", "task_done", "task_channel_unavailable", "assignee_not_found", "assignee_not_member",
    ],
    "POST /api/channels": [
      "channel_create_forbidden", "channel_visibility_invalid", "channel_name_invalid", "channel_name_reserved", "channel_description_invalid",
      "agent_not_in_server", "user_not_in_server", "guest_other_channel",
    ],
    "POST /api/agents": ["agent_create_forbidden"],
    "DELETE /api/agents/:id": [
      "agent_not_found", "insufficient_role", "app_bot_lifecycle_managed", "archive_workspace_choice_invalid", "archive_workspace_unavailable",
      "archive_migration_active",
    ],
    "POST /api/channels/:id/members/batch": ["channel_not_found", "channel_archived", "channel_member_add_forbidden", "empty_member_batch", "invalid_member_batch"],
    "POST /api/channels/:id/leave": ["channel_not_found", "channel_type_not_leavable", "channel_archived", "thread_membership", "all_channel_membership_fixed", "last_member_deletes_channel"],
  });
  // PATCH /api/channels/:id's catch path answers channel_update_forbidden with the service error's own message.
  assert.ok(!(DELEGABLE_CARD_ROUTES["PATCH /api/channels/:id"].shownRefusalCodes ?? []).includes("channel_update_forbidden"));
  // POST /api/channels/:id/archive's catch path answers channel_archive_unsupported with the service error's own message.
  assert.ok(!(DELEGABLE_CARD_ROUTES["POST /api/channels/:id/archive"].shownRefusalCodes ?? []).includes("channel_archive_unsupported"));
  // POST /api/agents/:id/start answers these with text it doesn't fix: its catch-all passes the failing layer's
  // `err.message` through (machine_offline and the runtime upgrade errors), and the others carry an error's own
  // message or the agent's runtime. Never listed.
  const start = DELEGABLE_CARD_ROUTES["POST /api/agents/:id/start"].shownRefusalCodes ?? [];
  for (const code of ["machine_offline", "upgrade_required", "builtin_provider_missing", "codex_access_upgrade_required", "builtin_catalog_unavailable", "runtime_retired", "server_membership_revoked"]) {
    assert.ok(!start.includes(code), code);
  }
});

test("RFC 085 delegable reverse controls:a listed or rule-caught route made delegable, an undecided route, stray markings, an incomplete card and a stale list entry all turn red", async () => {
  const input = await currentDelegability();
  const check = (overrides: Partial<DelegabilityInput>) => checkRouteDelegability({ ...input, ...overrides });
  const flip = (route: string, delegable: RouteDelegable) => {
    assert.ok(input.table.some((row) => row.route === route), `${route} is classified`);
    return input.table.map((row) => (row.route === route ? { ...row, delegable } : row));
  };

  // A listed route made `card`: refused by name and by its rule, and it has no card entry.
  const checkout = check({ table: flip("POST /api/billing/checkout", "card") });
  assert.deepEqual(checkout.neverListDelegable, ["POST /api/billing/checkout"]);
  assert.deepEqual(checkout.sensitiveDelegable, ["POST /api/billing/checkout (payment and seat charges)"]);
  assert.notDeepEqual(checkout.cardRows, checkout.cardEntryRoutes);
  // A route only a rule holds (the list does not name it) made `card`: the rule refuses it.
  const seatRequest = check({ table: flip("POST /api/actions/seat-requests", "card") });
  assert.deepEqual(seatRequest.neverListDelegable, []);
  assert.deepEqual(seatRequest.sensitiveDelegable, ["POST /api/actions/seat-requests (payment and seat charges)"]);
  // A never-bucket route (not listed, no keyword) made `card`.
  assert.deepEqual(
    check({ table: flip("PUT /api/integrations/clients/:clientId/prompt-text/confirm", "card") }).sensitiveDelegable,
    ["PUT /api/integrations/clients/:clientId/prompt-text/confirm (bucket integrationLane)", "PUT /api/integrations/clients/:clientId/prompt-text/confirm (OAuth and MCP grants)"],
  );
  // A listed route no rule catches is held by the list alone (POST /api/artifacts/:id/home: making an Artifact public).
  const artifactHome = check({ table: flip("POST /api/artifacts/:id/home", "card") });
  assert.deepEqual(artifactHome.neverListDelegable, ["POST /api/artifacts/:id/home"]);

  // A new human-session route nobody decided: its bucket's `never` count moves.
  const undecided = check({ table: [...input.table, { route: "POST /api/agents/:id/undecided-probe", bucket: "cat3", reason: "control" }] });
  assert.notDeepEqual(undecided.neverRows, DELEGABLE_NEVER_ROWS);
  assert.equal(undecided.neverRows.cat3, DELEGABLE_NEVER_ROWS.cat3 + 1);
  // A `delegable` on a nonHuman row.
  assert.deepEqual(check({ table: flip("POST /internal/agent-api/send", "card") }).onNonHuman, ["POST /internal/agent-api/send"]);

  // A card entry without its template, schema, permission or operation, and with no `card` row; then a complete one.
  const incomplete = check({ cardRoutes: { "POST /api/agents/:id/start": { summaryTemplate: " ", permission: "startAnything" } as unknown as DelegableCardRoute } });
  assert.deepEqual(incomplete.incompleteCards, [
    "POST /api/agents/:id/start: no summary template",
    "POST /api/agents/:id/start: no operation name",
    "POST /api/agents/:id/start: operation args schema not a strict object",
    "POST /api/agents/:id/start: operation does not resolve its args",
    "POST /api/agents/:id/start: operation has no agent-facing doc",
    "POST /api/agents/:id/start: params schema not a strict object",
    "POST /api/agents/:id/start: body schema not a strict object",
    "POST /api/agents/:id/start: no permission",
  ]);
  // The operation an agent names (RFC 085 §4.2), and the template behind the entry's id (§4.3).
  const stubTemplate = { display: { title: "actionCard.field.agent", verb: "actionCard.field.agent", fields: [] }, model: async () => ({ ok: true, model: {} }), names: async () => ({}) } as DelegableSummaryTemplate;
  const doc = { summary: "Start an agent.", args: { agent: "its handle" }, confirmer: "a member", example: { agent: "@builder" } };
  const operation = (name: string): DelegableOperation => ({ name, argsSchema: z.strictObject({ agent: z.string() }), resolve: async () => ({ ok: true, params: {}, body: {} }), doc });
  const templates = { "agent.config": stubTemplate, "agent.start": stubTemplate };
  const noTemplate = check({ cardRoutes: { "POST /api/agents/:id/start": {
    summaryTemplate: "agent.missing", paramsSchema: z.strictObject({ id: z.uuid() }), bodySchema: z.strictObject({}), permission: "controlAgentRuntime",
    operation: { name: "Agent Start", argsSchema: z.object({ agent: z.string() }), resolve: async () => ({ ok: true, params: {}, body: {} }), doc },
  } }, templates });
  assert.deepEqual(noTemplate.incompleteCards, [
    "POST /api/agents/:id/start: summary template agent.missing has no implementation",
    "POST /api/agents/:id/start: no operation name",
    "POST /api/agents/:id/start: operation args schema not a strict object",
  ]);
  // What `raft action prepare --list` says of it (RFC 085 §4.2 discovery): every arg described, and an example that fits.
  const docOf = (next: Partial<DelegableOperation["doc"]> | undefined) => check({ cardRoutes: { "POST /api/agents/:id/start": {
    summaryTemplate: "agent.start", paramsSchema: z.strictObject({ id: z.uuid() }), bodySchema: z.strictObject({}), permission: "controlAgentRuntime",
    operation: { ...operation("agent:start"), doc: next as DelegableOperation["doc"] },
  } }, templates }).incompleteCards;
  assert.deepEqual(docOf(undefined), ["POST /api/agents/:id/start: operation has no agent-facing doc"]);
  assert.deepEqual(docOf({ ...doc, summary: " " }), ["POST /api/agents/:id/start: operation has no agent-facing doc"]);
  assert.deepEqual(docOf({ ...doc, args: { agent: "its handle", why: "a reason" } }), ["POST /api/agents/:id/start: operation doc describes agent,why, args are agent"]);
  assert.deepEqual(docOf({ ...doc, example: { agent: "@builder", extra: "x" } }), ["POST /api/agents/:id/start: operation doc example does not fit its args"]);
  assert.deepEqual(docOf(doc), []);
  const twice = check({ cardRoutes: {
    "POST /api/agents/:id/start": { summaryTemplate: "agent.start", paramsSchema: z.strictObject({ id: z.uuid() }), bodySchema: z.strictObject({}), permission: "controlAgentRuntime", operation: operation("agent:start") },
    "POST /api/agents/:id/stop": { summaryTemplate: "agent.start", paramsSchema: z.strictObject({ id: z.uuid() }), bodySchema: z.strictObject({}), permission: "stopAgents", operation: operation("agent:start") },
  }, templates });
  assert.deepEqual(twice.duplicateOperations, ["agent:start"]);
  // A body that strips unknown keys instead of refusing them, a sensitive key, and params that don't match the route.
  const loose = check({ cardRoutes: { "PATCH /api/agents/:id": {
    summaryTemplate: "agent.config", paramsSchema: z.strictObject({ agentId: z.string() }),
    bodySchema: z.object({ model: z.string() }), permission: "controlAgentRuntime", operation: operation("agent:configure"),
  } }, templates });
  assert.deepEqual(loose.incompleteCards, [
    "PATCH /api/agents/:id: params schema binds agentId, route names id",
    "PATCH /api/agents/:id: params agentId not held to ids (a uuid, or an enum of lower-case words)",
    "PATCH /api/agents/:id: body schema not a strict object",
  ]);
  // Path params are a uuid, or an enum of lower-case words (`:action`); never a bare string, a word pattern (`me` in an
  // id's place), or a looser one (`..`, `.`, `/`).
  const params = (id: z.ZodType) => check({ cardRoutes: { "POST /api/agents/:id/start": {
    summaryTemplate: "agent.start", paramsSchema: z.strictObject({ id }), bodySchema: z.strictObject({}), permission: "controlAgentRuntime", operation: operation("agent:start"),
  } }, templates }).incompleteCards;
  for (const held of [z.uuid(), z.string().uuid(), z.enum(["approve", "deny"])]) assert.deepEqual(params(held), []);
  for (const loose of [
    z.string(), z.string().regex(/^.+$/), z.string().regex(/^[A-Za-z0-9_.-]+$/), z.string().regex(/^[A-Za-z0-9_-]+$/),
    z.uuid().optional(), z.number(), z.enum(["Approve", "../x"]),
  ]) {
    assert.deepEqual(params(loose), ["POST /api/agents/:id/start: params id not held to ids (a uuid, or an enum of lower-case words)"]);
  }
  const sensitive = check({ cardRoutes: { "PATCH /api/agents/:id": {
    summaryTemplate: "agent.config", paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({ model: z.string(), serverRole: z.literal("member"), envVars: z.record(z.string(), z.string()) }), permission: "controlAgentRuntime",
    operation: operation("agent:configure"),
  } }, templates });
  assert.deepEqual(sensitive.incompleteCards, ["PATCH /api/agents/:id: body schema admits serverRole,envVars"]);
  assert.notDeepEqual(incomplete.cardEntries, [...PINNED_CARD_ROUTES]);
  assert.notDeepEqual(incomplete.cardRows, incomplete.cardEntryRoutes);
  // A complete next entry beside the listed ones (a planned card, RFC 085 §5): its row `card`, its entry whole.
  const complete = check({
    table: flip("POST /api/channels/:id/archive", "card"),
    cardRoutes: { ...input.cardRoutes, "POST /api/channels/:id/archive": { summaryTemplate: "agent.start", paramsSchema: z.strictObject({ id: z.uuid() }), bodySchema: z.object({}).strict(), permission: "archiveChannels", operation: operation("channel:archive") } },
    templates: { ...input.templates, ...templates },
  });
  assert.deepEqual([complete.incompleteCards, complete.sensitiveDelegable, complete.duplicateOperations], [[], [], []]);
  assert.deepEqual(complete.cardRows, complete.cardEntryRoutes);
  // A listed entry whose row lost its `card` marking.
  const unmarkedCard = check({ table: flip("POST /api/agents/:id/stop", "never") });
  assert.notDeepEqual(unmarkedCard.cardRows, unmarkedCard.cardEntryRoutes);

  // A list entry whose route was renamed away, and one listed twice.
  const stale = check({ neverDelegable: [...input.neverDelegable, "POST /api/billing/no-such-route", "POST /api/billing/checkout"] });
  assert.deepEqual(stale.neverListUnclassified, ["POST /api/billing/no-such-route"]);
  assert.deepEqual(stale.neverListDuplicates, ["POST /api/billing/checkout"]);
});

test("RFC 085 runtime backstop: every route the never-delegable list names, in all its classes, is refused by the product's own check, and no planned card is", () => {
  // Never-delegable routes the backstop can't hold by path: none since PATCH /api/channels/:id became `card` for
  // name and description only (its visitorVisible is held by the entry's schema and the body backstop, pinned below).
  const LIST_ONLY: Readonly<Record<string, string>> = {};
  assert.equal(Object.keys(NEVER_DELEGABLE).length, 10, "the classes this assertion covers: all of them");
  for (const route of Object.keys(LIST_ONLY)) assert.ok(NEVER_DELEGABLE_ROUTES.includes(route), `${route} is still on the list`);
  const missed = Object.entries(NEVER_DELEGABLE).flatMap(([name, routes]) => routes
    .filter((route) => !Object.hasOwn(LIST_ONLY, route) && !delegableRouteBackstopRule(route))
    .map((route) => `${name}: ${route}`));
  assert.deepEqual(missed, [], "never-delegable routes services/delegableRouteBackstop.ts lets through");
  // Every classified route (any bucket, any mount: /oidc/:server/api/oauth/... too) that the sensitive rules catch
  // by its path, or that sits in a never bucket, is caught as well: the same word rules, in product code.
  const pathRulesOf = (row: RouteClassification) => {
    const space = row.route.indexOf(" ");
    const method = row.route.slice(0, space);
    const path = row.route.slice(space + 1).replace(/:[A-Za-z]\w*/g, ":");
    return SECURITY_SENSITIVE_RULES.filter((rule) => (!rule.method || rule.method === method) && (rule.path?.test(path) ?? false)).map((rule) => rule.name);
  };
  const lettedThrough = ROUTE_AUTHORITY_CLASSIFICATION
    .filter((row) => !Object.hasOwn(LIST_ONLY, row.route) && (pathRulesOf(row).length > 0 || NEVER_BUCKETS.includes(row.bucket)))
    .filter((row) => !delegableRouteBackstopRule(row.route))
    .map((row) => `${row.route} (${[...pathRulesOf(row), ...(NEVER_BUCKETS.includes(row.bucket) ? [`bucket ${row.bucket}`] : [])].join(", ")})`);
  assert.deepEqual(lettedThrough, [], "classified routes the sensitive rules or a never bucket hold, which the backstop lets through");
  for (const route of ["POST /oidc/:server/api/oauth/installation-token", "POST /oidc/:server/api/oauth/installations/:installationId/bot-token"]) {
    if (ROUTE_AUTHORITY_CLASSIFICATION.some((row) => row.route === route)) assert.ok(delegableRouteBackstopRule(route), route);
  }
  assert.deepEqual(RFC085_FIRST_BATCH.filter((route) => delegableRouteBackstopRule(route)), [], "RFC 085's planned cards the backstop would refuse");
  // The planned cards that sit next to refused routes stay open: lowering a channel member's role (not a server
  // member's), accepting a joint invite (not sending one), removing a member (not changing their role).
  for (const route of [
    "PATCH /api/channels/:id/members/:targetType/:memberId/role",
    "POST /api/channels/joint-invites/:inviteId/accept",
    "DELETE /api/servers/:id/members/:memberId",
    "POST /api/channels/:id/archive",
  ]) assert.equal(delegableRouteBackstopRule(route), null, route);
  // The rule-caught routes the list doesn't name, too.
  assert.ok(delegableRouteBackstopRule("POST /api/actions/seat-requests"));
  assert.ok(delegableRouteBackstopRule("POST /api/actions/:messageId/execute"));
});
