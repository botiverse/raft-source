import { getAppInstallationSetup } from "../services/appSetupService";
import { installedAppTabs } from "../services/installedAppOrigins";
import { denyServerGuests } from "../middleware/denyServerGuests";
import { broadcastAgentUpdated } from "./agentUpdatedBroadcast";
import { announceRemovedAppBots } from "./appBotRemovalBroadcast";
import type { Server as SocketServer } from "socket.io";
import * as channelService from "../services/channelService";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { Router, type Request, type Response, type Router as RouterType } from "express";
import { and, eq, isNull, sql } from "drizzle-orm";
import multer from "multer";
import { isAppAgentAccessMode, APP_AGENT_ACCESS_MODES, knownAppNotificationGroups, type ServerCapability, type ServerRole } from "@botiverse/raft-shared";
import { AgentJwtPolicyError, getLegacyAppAgentJwtSettings } from "../services/agentAudienceJwtPolicyService";
import { actorHasServerCapabilityInServer, agentAppAccessActingAs, getActorServerRoleInServer, roleCanInspectAgentPrivateSurfaces } from "../lib/actorPermissions";
import { getDb } from "../db/index";
import { agents, appBotBindings, oauthClientInstalls, oauthClients, officialAppRegistry } from "../db/schema";
import { recordIntegrationAuditEvent } from "../services/integrationAuditService";
import * as oauthService from "../services/oauthService";
import { listMarketplaceListings, parseMarketplaceListingsQuery } from "../services/marketplaceListings";
import * as agentService from "../services/agentService";
import {
  AGENT_APP_EVENTS_MAX_LIMIT,
  decodeAgentAppEventCursor,
  getAgentAppEvent,
  listAgentAppEvents,
  SYSTEM_ASSISTANT_APP,
} from "../services/agentAppEventsService";
import {
  createAvatarUpload,
  PROFILE_AVATAR_BAD_FORMAT_MESSAGE,
  PROFILE_AVATAR_TOO_LARGE_MESSAGE,
} from "../services/avatarService";
import { APP_LOGO_BAD_FORMAT_MESSAGE, renderIntegrationLogo, renderMonochromeIcon } from "../services/integrationIconImage";
import { imageDecodeKey } from "../services/attachmentImageDecode/decodeScheduler";
import { getCdnStorage, getStorage } from "../services/storageService";
import { streamStorageResponse } from "../services/storageResponseStream";
import { broadcastTasksUpdated } from "../services/taskMutationBroadcast";
import { emitAgentsInvalidatedToJointRooms } from "../services/actorUpdatedBroadcastService";
import { notifyAppRemovedByMaker } from "../services/appRemovedByMakerNotice";
import {
  AppOutboundPermissionError,
  createAppOutboundPermissionRevision,
  groupGatedSubscriptions,
  updateAppInstallationGrant,
} from "../services/appOutboundPermissionService";
import {
  countAppPermissionUpdates,
  getAppNotificationDeveloperState,
  getAppNotificationInstallationState,
} from "../services/appNotificationManagementService";
import {
  AppWebhookConfigError,
  configureAppWebhook,
  disableAppWebhook,
  rotateAppWebhookSecret,
} from "../services/appWebhookConfigService";
import { oauthClientIsUserManagedPredicate } from "../services/oauthClientManagementPolicy";
import {
  APP_PERMISSIONS_CHANGED,
  AppPermissionsChangedError,
  EXPECTED_PERMISSIONS_REQUIRED,
  ExpectedPermissionsRequiredError,
  parseExpectedAppPermissions,
} from "../services/appPermissionExpectation";
import {
  confirmPromptTextForSource,
  getAppPromptTextState,
  promptTextRevisionView,
  type AppPromptText,
} from "../services/appPromptTextService";
import {
  allowCardButtons, appsOnLinkPreviewVersion1, cardButtonsView, getActionEndpointState, withdrawCardButtons,
  type ActionEndpointState, type CardButtonsChangeResult, type CardButtonsView,
} from "../services/appLinkPreviewService";
import {
  allowLinkPreviews,
  declineLinkPreviews,
  LINK_PREVIEW_APP_NOT_FOUND,
  LINK_PREVIEW_SCOPES_NOT_ALLOWED,
  listLinkPreviewChoices,
} from "../services/appLinkPreviewConsentService";
import { readInstalledAppDetail } from "../services/installedAppDetailService";
import { computerGetsPrivateNetworkGrants, listPrivateNetworkGrantsInForce, readPrivateNetworkAccess, removePrivateNetworkAccess, setPrivateNetworkAccess } from "../services/appPrivateNetworkGrants";
import { PRIVATE_NETWORK_GRANT_ALLOWED_BLOCKS, PRIVATE_NETWORK_GRANT_MAX_RANGES } from "@botiverse/raft-shared/src/privateNetworkGrant";
import { ServerMembershipRevokedError } from "../lib/actorMembershipFence";
import { sendJsonServerError } from "./errorResponse";
import { refuseUnverifiedApprover, refuseWithoutRecentSecondFactor } from "./secondFactor";
import { webSessionFamilyOf } from "../services/sessionService";
import { guardUuidPathParams } from "../lib/uuidPathParams";
import { hideUnfindableAgentsByParam } from "./unfindableAgentGate";
import { OAuthClientKeyTakenError } from "../services/oauthClientKeys";
import { oneLineValue, refuse, RefusalError } from "../lib/refusal";
import { imageUploadFormRefusal } from "../lib/imageUploadFormRefusal";
import { serviceMessageRefusal } from "./agentRouteRefusals";
import { enforceOAuthAppRegistrationRate } from "../services/oauthClientRegistrationLimits";
import { ownerDispatchRequestId } from "../services/ownerDispatchContext";
import {
  createAppReleaseNote,
  listAppReleaseNotesForDevelopers,
  listVisibleAppReleaseNotes,
  withdrawAppReleaseNote,
} from "../services/appReleaseNotesService";

export const integrationRouter: RouterType = Router();
export const integrationInviteRouter: RouterType = Router();
export const integrationLogoPublicRouter: RouterType = Router();
// Uniform 404 for non-UUID path params (task #12); every id below is a uuid column.
guardUuidPathParams(integrationRouter, {
  clientId: "App",
  linkId: "Share link",
  agentId: "Agent",
  eventId: "Event",
  requestId: "Access request",
  grantId: "Grant",
  installId: "Installation",
  noteId: "Release note",
});
// Another person's personal assistant reads as an unknown agent (agentFindableBy).
hideUnfindableAgentsByParam(integrationRouter, "agentId");
// An App's logo and monochrome icon may also be SVG (rasterised; #proj-apps:#152).
const logoUpload = createAvatarUpload({ app: true });

function currentUserHasServerCapability(req: Request, capability: ServerCapability) {
  return actorHasServerCapabilityInServer(req.serverId!, "user", req.userId!, capability);
}

/**
 * The person themself in their own sign-in: not a confirmed card's dispatch. Also the MCP App server vouch (routes/managedMcp.ts).
 */
export function isPersonsOwnSession(req: Request): boolean {
  return req.sessionScope === "full" && ownerDispatchRequestId() === null;
}

/**
 * `needsAdminReview` for each App row (#proj-apps task #24): only for a caller
 * who can handle what waits (manageIntegrations); everyone else gets no field.
 */
async function needsAdminReviewFields(req: Request): Promise<(clientId: string) => { needsAdminReview?: boolean }> {
  if (!await currentUserHasServerCapability(req, "manageIntegrations")) return () => ({});
  const ids = await oauthService.appsNeedingAdminReview(req.serverId!);
  return (clientId) => ({ needsAdminReview: ids.has(clientId) });
}

/**
 * Who reads an App's `agentAccess` (#proj-apps:#102): its `turnedOff` names who turned an agent
 * off to an owner or admin, and shows anyone else only the agents they may switch as creator
 * (oauthService.oauthAppAgentAccess). Role read fresh, as agentAccessAuthority does.
 */
async function agentAccessViewer(req: Request): Promise<{ userId: string; role: ServerRole | null }> {
  return { userId: req.userId!, role: await getActorServerRoleInServer(req.serverId!, "user", req.userId!) };
}

/** For the App's page under My Apps (#proj-apps:#55): App managers only, like needsAdminReview. */
async function linkPreviewReadOnlyFields(req: Request): Promise<(clientId: string) => { linkPreviewReadOnly?: true }> {
  if (!await currentUserHasServerCapability(req, "manageIntegrations")) return () => ({});
  const ids = await appsOnLinkPreviewVersion1(req.serverId!);
  return (clientId) => (ids.has(clientId) ? { linkPreviewReadOnly: true } : {});
}

/** For the App's edit page: an official App's client ID goes through review, so the field isn't offered (RFC 084 §3). */
async function officialAppFields(req: Request): Promise<(clientId: string) => { official?: true }> {
  const rows = await getDb().select({ id: officialAppRegistry.oauthClientId }).from(officialAppRegistry)
    .innerJoin(oauthClients, eq(oauthClients.id, officialAppRegistry.oauthClientId))
    .where(eq(oauthClients.serverId, req.serverId!));
  const ids = new Set(rows.map((row) => row.id));
  return (clientId) => (ids.has(clientId) ? { official: true } : {});
}

async function currentServerOwnsOAuthClient(req: Request, clientId: string) {
  const [client] = await getDb().select({ id: oauthClients.id }).from(oauthClients)
    .where(and(
      eq(oauthClients.id, clientId),
      eq(oauthClients.serverId, req.serverId!),
      oauthClientIsUserManagedPredicate(),
    ))
    .limit(1);
  return !!client;
}

/** Shared with the MCP App logo route, so both answer a bad upload the same way. */
export function handleLogoUploadError(err: unknown, res: Response, field: "logo" | "icon" = "logo") {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    refuse(res, 400, { code: "PROFILE_AVATAR_TOO_LARGE", error: PROFILE_AVATAR_TOO_LARGE_MESSAGE });
    return true;
  }
  const formRefusal = imageUploadFormRefusal(err, field);
  if (formRefusal) {
    refuse(res, 400, formRefusal);
    return true;
  }
  if (err instanceof Error && (err.message.includes(APP_LOGO_BAD_FORMAT_MESSAGE) || err.message.includes(PROFILE_AVATAR_BAD_FORMAT_MESSAGE))) {
    refuse(res, 400, serviceMessageRefusal("PROFILE_AVATAR_BAD_FORMAT", err.message, APP_LOGO_BAD_FORMAT_MESSAGE));
    return true;
  }
  return false;
}

/** The App image a multipart request carries in `field` (`logo`, or `icon` for the monochrome icon). */
export function runSingleLogoUpload(req: Request, field: "logo" | "icon" = "logo"): Promise<Express.Multer.File | null> {
  return new Promise((resolve, reject) => {
    logoUpload.single(field)(req, {} as never, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(req.file ?? null);
    });
  });
}

integrationLogoPublicRouter.get("/:clientId/:filename", async (req, res) => {
  try {
    const { clientId, filename } = req.params;
    if (!/^[0-9a-f]{32}\.webp$/.test(filename)) {
      refuse(res, 400, { code: "invalid_input", error: "Invalid filename" });
      return;
    }
    const contentHash = filename.slice(0, -".webp".length);
    const storageKey = await oauthService.getOAuthClientLogoStorageKey({ clientId, contentHash });
    if (!storageKey) {
      refuse(res, 404, { code: "not_found", error: "Logo not found" });
      return;
    }

    const storage = getCdnStorage() || getStorage();
    if (!storage) {
      res.status(500).json({ error: "Storage not configured" });
      return;
    }

    const stream = await storage.get(storageKey);
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    // Public: an App's logo is also its bot's avatar, shown by Apps on other sites.
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    await streamStorageResponse(stream, res);
  } catch {
    if (res.destroyed || res.headersSent) return;
    refuse(res, 404, { code: "not_found", error: "Logo not found" });
  }
});

integrationRouter.get("/overview", denyServerGuests, async (req, res) => {
  try {
    const items = await oauthService.getServerIntegrationsOverview(req.serverId!);
    res.json(items);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to load integrations overview", logPrefix: "List integrations overview error:", err });
  }
});

integrationRouter.get("/built-in", (_req, res) => {
  // Compatibility-only endpoint for cached Web clients. The retired class is
  // never queried; new clients do not call this route.
  res.json([]);
});

integrationRouter.get("/permission-updates", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    // `count` drives the permission-update notice; `needsAdminReview` the
    // Apps rail dot, which also covers prompt text awaiting confirmation.
    const [count, needsAdminReview] = await Promise.all([
      countAppPermissionUpdates(req.serverId!),
      oauthService.appsNeedingAdminReview(req.serverId!),
    ]);
    res.json({ count, needsAdminReview: needsAdminReview.size > 0 });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to read App permission updates", logPrefix: "App permission updates error:", err });
  }
});

integrationRouter.get("/marketplace", denyServerGuests, async (req, res) => {
  try {
    const [clients, adminReview, viewer] = await Promise.all([
      oauthService.listMarketplaceOAuthClients(req.serverId!),
      needsAdminReviewFields(req),
      agentAccessViewer(req),
    ]);
    // Which agents can use it: for an App installed here (the installed detail), null otherwise.
    const agentAccess = await oauthService.oauthAppAgentAccess(req.serverId!, clients.filter((client) => client.installationId).map((client) => client.id), { viewer });
    res.json(clients.map((client) => ({ ...client, ...adminReview(client.id), agentAccess: agentAccess.get(client.id) ?? null })));
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to list marketplace OAuth clients", logPrefix: "List marketplace OAuth clients error:", err });
  }
});

// The Marketplace as pages, with Raft-recommended MCP App templates (contract:
// marketplaceListingsContract.ts in shared). Same audience as GET /marketplace,
// any member of this server; installing an App or adding an MCP App from a
// template stays gated on manageIntegrations where it is done.
integrationRouter.get("/marketplace/listings", denyServerGuests, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const parsed = parseMarketplaceListingsQuery(req.query);
    if (!parsed.ok) {
      refuse(res, 400, { code: parsed.code, error: parsed.error });
      return;
    }
    res.json(await listMarketplaceListings({
      serverId: req.serverId!,
      request: parsed.request,
    }));
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to list the Marketplace", logPrefix: "List Marketplace listings error:", err });
  }
});

integrationRouter.get("/clients/:clientId/setup", denyServerGuests, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!UUID_RE.test(req.params.clientId)) { refuse(res, 400, { code: "invalid_input", error: "clientId must be an App ID" }); return; }
    const setup = await getAppInstallationSetup({ clientId: req.params.clientId, serverId: req.serverId! });
    if (!setup) { refuse(res, 404, { code: "installation_not_found", error: "Active installation not found" }); return; }
    const canConfigure = await currentUserHasServerCapability(req, "manageIntegrations");
    res.json({ ...setup, canConfigure, url: canConfigure ? setup.url : null });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to read App setup", logPrefix: "Read App setup error:", err });
  }
});

// An installed App's detail for anyone in the Server, read only (#wg-apps-ux:#43,
// shared/installedAppDetailContract.ts): its card buttons' state here, its link
// previews with the reader's own answer, and what this Server approved for it.
// The admins' reads of the same things (/action-endpoint, /install/app-notifications)
// stay theirs. Guests: the same refusal as the other App reads.
integrationRouter.get("/clients/:clientId/installed-detail", denyServerGuests, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const detail = await readInstalledAppDetail({ clientId: req.params.clientId, serverId: req.serverId!, userId: req.userId! });
    if (!detail) { refuse(res, 404, { code: "installation_not_found", error: "Active installation not found" }); return; }
    res.json(detail);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to read the installed App", logPrefix: "Read installed App detail error:", err });
  }
});

integrationRouter.get("/clients", denyServerGuests, async (req, res) => {
  try {
    // This Server's own Apps: the Installed tab lists its server-local ones from here.
    const [clients, adminReview, linkPreviewReadOnly, official, viewer] = await Promise.all([
      oauthService.listOAuthClientsWithInstallState(req.serverId!),
      needsAdminReviewFields(req),
      linkPreviewReadOnlyFields(req),
      officialAppFields(req),
      agentAccessViewer(req),
    ]);
    // Which of this Server's agents can use each App (its detail's agent avatars and switches).
    const agentAccess = await oauthService.oauthAppAgentAccess(req.serverId!, clients.map((client) => client.id), { viewer });
    res.json(clients.map((client) => ({
      ...client, ...adminReview(client.id), ...linkPreviewReadOnly(client.id), ...official(client.id),
      agentAccess: agentAccess.get(client.id) ?? null,
    })));
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to list OAuth clients", logPrefix: "List OAuth clients error:", err });
  }
});

integrationRouter.post("/clients", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const { name, description, summary, whenToUse, homepageUrl, privacyPolicyUrl, supportUrl, examples, dataAccessSummary, returnUrl, agentManifestUrl, setupUrl, setupDescription, clientId, allowedScopes, category, notificationCategories, agentTokenSigningAlg, agentTokenType } = req.body ?? {};
    // Creating an app answers with its first client secret: as regenerating one.
    if (await refuseWithoutRecentSecondFactor(res, req.userId!, webSessionFamilyOf(req), "integration_app_register")) return;
    await enforceOAuthAppRegistrationRate(req.serverId!);
    const created = await oauthService.createOAuthClient({
      serverId: req.serverId!,
      createdByUserId: req.userId!,
      name,
      description,
      whenToUse,
      homepageUrl,
      // The App's profile (summary, privacy policy, support, example requests, what it keeps itself); the service
      // validates and refuses with what to fix.
      summary, privacyPolicyUrl, supportUrl, examples, dataAccessSummary,
      returnUrl,
      agentManifestUrl, setupUrl, setupDescription,
      clientId,
      allowedScopes,
      category,
      // #proj-apps:#101: validated by the service (a refusal names the field).
      notificationCategories,
      agentTokenSigningAlg,
      // The `typ` of its agent tokens (at+jwt | JWT, JWT only without a returnUrl); validated by the service.
      agentTokenType,
      // A server owner or admin creating it vouches for it; createOAuthClient checks the capability.
      vouchAsCreator: isPersonsOwnSession(req),
    });
    res.json(created);
  } catch (err: any) {
    if (err instanceof RefusalError) {
      refuse(res, err.status, err.refusal);
      return;
    }
    const message = err?.message || "Failed to create OAuth client";
    if (err instanceof OAuthClientKeyTakenError) {
      refuse(res, 409, { code: "CLIENT_KEY_TAKEN", error: "Client ID is already taken" });
      return;
    }
    if (
      message.includes("required") ||
      message.includes("clientId") ||
      message.includes("agentManifestUrl") || message.includes("setup") ||
      message.includes("scope") ||
      message.includes("category") ||
      message.includes("returnUrl") ||
      message.includes("homepageUrl") ||
      message.includes("whenToUse") ||
      message.includes("agentTokenSigningAlg") ||
      message.includes("agentTokenType")
    ) {
      refuse(res, 400, { code: "invalid_request", error: message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to create OAuth client", logPrefix: "Create OAuth client error:", err });
  }
});

/**
 * Removing or re-adding a Bot keeps its membership rows, so no membership event
 * fires. Tell open clients to re-read the agent directory (its `inMemberLists`
 * decides the members tab and pickers) and each channel member list that shows
 * the Bot. Runs after commit; a failure is logged, not returned.
 */
async function broadcastManagedBotListingChanged(req: Request, bot: { serverId: string; agentId: string }): Promise<void> {
  try {
    broadcastAgentUpdated(req, bot.serverId, bot.agentId);
    const io = req.app.get("io") as SocketServer | undefined;
    if (!io) return;
    for (const channel of await channelService.getListableChannelsListingAgent(bot.serverId, bot.agentId)) {
      io.to(channel.type === "channel" ? `server:${bot.serverId}` : `channel:${channel.id}`)
        .emit("channel:members-updated", { channelId: channel.id });
    }
  } catch (error) {
    console.warn("Failed to broadcast App Bot member listing change:", serializeErrorForLog(error));
  }
}

/** P4b: managed bots read identity through the install→client join, so any
 * app identity edit (name/description/logo) must push agent:updated to every
 * live bound bot, or open profile panels keep showing the pre-edit app. */
async function broadcastManagedBotProfileUpdates(req: Request, clientDbId: string): Promise<void> {
  // Installations live on whichever server installed the app — a third-party
  // app's bots span servers, and each bound bot's own server must get the
  // event, not only the server where the developer saved the edit.
  const botRows = await getDb()
    .select({ agentId: appBotBindings.agentId, serverId: oauthClientInstalls.serverId })
    .from(appBotBindings)
    .innerJoin(oauthClientInstalls, eq(oauthClientInstalls.id, appBotBindings.installId))
    .where(and(
      eq(oauthClientInstalls.clientId, clientDbId),
      sql`${appBotBindings.state} != 'uninstalled'`,
    ));
  for (const row of botRows) {
    broadcastAgentUpdated(req, row.serverId, row.agentId);
  }
}

/** The fields `PATCH /clients/:clientId` reads; any other field is refused, never dropped. */
const OAUTH_CLIENT_PATCH_FIELDS = new Set([
  "name", "description", "summary", "whenToUse", "homepageUrl", "privacyPolicyUrl", "supportUrl", "examples", "dataAccessSummary", "returnUrl", "returnUrls",
  "agentManifestUrl", "setupUrl", "setupDescription", "allowedScopes", "category", "notificationCategories", "enableBot",
  "agentTokenSigningAlg", "agentTokenType", "clientId",
  "agentAccessDefault",
]);

/**
 * A field this route does not read is a 400 naming it, not a silent 200: `{ enabled: false }`
 * answered 200 and left the App issuing tokens, so the caller believed it was off. An owner
 * cannot disable an App here; deleting it is how an owner turns it off.
 */
function unknownOAuthClientPatchFieldsRefusal(body: unknown): { code: string; error: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const unknown = Object.keys(body).filter((key) => !OAUTH_CLIENT_PATCH_FIELDS.has(key));
  if (unknown.length === 0) return null;
  const named = unknown.map((key) => JSON.stringify(key)).join(", ");
  const hint = unknown.includes("enabled")
    ? " An App can't be disabled through this route; delete the App to turn it off."
    : "";
  return {
    code: "APP_UPDATE_UNKNOWN_FIELD",
    error: `This route can't change ${named}. Fields it accepts: ${[...OAUTH_CLIENT_PATCH_FIELDS].join(", ")}.${hint}`,
  };
}

integrationRouter.patch("/clients/:clientId", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const unknownFields = unknownOAuthClientPatchFieldsRefusal(req.body);
    if (unknownFields) {
      refuse(res, 400, unknownFields);
      return;
    }
    const { name, description, summary, whenToUse, homepageUrl, privacyPolicyUrl, supportUrl, examples, dataAccessSummary, returnUrl, returnUrls, agentManifestUrl, setupUrl, setupDescription, allowedScopes, category, notificationCategories, enableBot, agentTokenSigningAlg, agentTokenType, agentAccessDefault, clientId: newClientKey } = req.body ?? {};
    const removedBots: Array<{ serverId: string; agentId: string }> = [];
    const updated = await getDb().transaction(async (tx) => {
      const row = await oauthService.updateOAuthClient({
        serverId: req.serverId!,
        clientId: req.params.clientId,
        actorUserId: req.userId!,
        name,
        description,
        whenToUse,
        homepageUrl,
        // The App's profile; validated by the service (APP_PROFILE_INVALID names what to fix). Written as saved,
        // on a published App too: none of it is prompt text or reviewed.
        summary, privacyPolicyUrl, supportUrl, examples, dataAccessSummary,
        returnUrl,
        // The whole ordered list (entry 1 is returnUrl): up to 5, each canonical; extras redirect only.
        returnUrls,
        agentManifestUrl, setupUrl, setupDescription,
        allowedScopes,
        category,
        // #proj-apps:#101: the whole declaration; a declared id can only be deprecated (refused otherwise).
        notificationCategories,
        enableBot,
        // How Raft signs this App's agent tokens (ES256 | RS256); validated by the service.
        agentTokenSigningAlg,
        // The `typ` of its agent tokens (at+jwt | JWT); the service refuses JWT next to a returnUrl under the row lock.
        agentTokenType,
        // Which agents it suggests a new installation opens to (all | selected): a preselection, no review.
        agentAccessDefault,
        // The App's own Server changing its client id (RFC 084); a form sends it unchanged, which is no change.
        ...(typeof newClientKey === "string" ? { newClientKey } : {}),
      }, tx);
      // Turning the capability off must cascade: disable every granted bot
      // (binding disabled, keys revoked), otherwise a live bot outlives the
      // flag. Those installs go back to "pending" (audited, and each App
      // installation told with installation.bot_changed).
      if (row && enableBot === false) {
        const { resetBotGrantsForAppWithoutBot } = await import("../services/appBotIdentityService");
        removedBots.push(...await resetBotGrantsForAppWithoutBot(tx, {
          clientId: row.id,
          actor: { type: "human", id: req.userId! },
        }));
      }
      return row;
    });
    if (!updated) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    for (const bot of removedBots) await broadcastManagedBotListingChanged(req, bot);
    if (name !== undefined || description !== undefined) {
      await broadcastManagedBotProfileUpdates(req, updated.id);
    }
    // Respond with the install-joined editor row (same shape as GET /clients):
    // the bare update result drops botGrant/installationId, and the editor
    // replaces its row with the response — it would lose the grant state on
    // every unrelated save, and show a stale grant after a disable cascade.
    const editorRow = await oauthService.getOAuthClientWithInstallState(req.serverId!, updated.id);
    res.json(editorRow ?? updated);
  } catch (err: any) {
    // Before the message checks below: a refusal's sentence can name an id that contains "scope".
    if (err instanceof RefusalError) {
      refuse(res, err.status, err.refusal);
      return;
    }
    const message = err?.message || "Failed to update OAuth client";
    if (message.includes("required") || message.includes("agentManifestUrl") || message.includes("setup") || message.includes("scope") || message.includes("category") || message.includes("returnUrl") || message.includes("homepageUrl") || message.includes("whenToUse") || message.includes("agentTokenSigningAlg") || message.includes("agentTokenType") || message.includes("agentAccessDefault")) {
      refuse(res, 400, { code: "invalid_request", error: message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to update OAuth client", logPrefix: "Update OAuth client error:", err });
  }
});

/**
 * Vouch for this Server's own server_local App, or end the vouch: `{ vouched: boolean }`. A
 * vouched App is granted to every agent here automatically (autoGrantAgentClientRule), whatever
 * its creator's role. manageExternalAuth, as approving or granting an agent's App access; a
 * person's own session only (never delegable, no agent API). Ending it stops future automatic
 * grants only; existing grants stay. Answers the editor row.
 */
integrationRouter.put("/clients/:clientId/server-vouch", async (req, res) => {
  try {
    if (!isPersonsOwnSession(req)) {
      refuse(res, 403, { code: "SERVER_VOUCH_PERSON_ONLY", error: "Only a server owner or admin, signed in themselves, can vouch for an App." });
      return;
    }
    if (!await currentUserHasServerCapability(req, "manageExternalAuth")) {
      refuse(res, 403, { code: "SERVER_VOUCH_FORBIDDEN", error: "Only server owners and admins can vouch for an App." });
      return;
    }
    const vouched = req.body?.vouched;
    if (typeof vouched !== "boolean") {
      refuse(res, 400, { code: "SERVER_VOUCH_INVALID", error: "Send vouched as true or false." });
      return;
    }
    // Vouching lets every agent here use the App: the same second step as approving one agent's access.
    if (vouched && await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), "Confirm it's you with your second step before letting every agent use this app.")) return;
    const result = await oauthService.setOAuthClientServerVouch({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      actorUserId: req.userId!,
      vouched,
    });
    if (result.status === "not_found") {
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    }
    if (result.status === "not_server_local") {
      refuse(res, 409, { code: "SERVER_VOUCH_NOT_SERVER_LOCAL", error: "Only an App built on this Server, not a published one, can be vouched for here." });
      return;
    }
    res.json(await oauthService.getOAuthClientWithInstallState(req.serverId!, req.params.clientId));
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to update the App's server vouch", logPrefix: "Server vouch error:", err });
  }
});

/**
 * Private-network access (#proj-apps:#169; services/appPrivateNetworkGrants.ts): a server owner
 * or admin lets one of this Server's own Apps be reached at its exact HTTPS origin where the name
 * resolves to private addresses inside the ranges they write, for agents on this Server's
 * self-hosted Computers only. GET reads it for one App made here (any type, so the page can say
 * why a shared or published one cannot have it); manageIntegrations, else 404 like an unknown App.
 */
function privateNetworkAccessView(state: NonNullable<Awaited<ReturnType<typeof readPrivateNetworkAccess>>>) {
  return {
    app: state.app,
    ineligibleReason: state.ineligibleReason,
    manifestUrl: state.manifestUrl,
    manifestOrigin: state.manifestOrigin,
    grant: state.grant && {
      origin: state.grant.origin,
      addressRanges: state.grant.addressRanges,
      inForce: state.grant.inForce,
      updatedAt: state.grant.updatedAt.toISOString(),
      updatedBy: state.grant.updatedBy,
    },
  };
}

async function sendPrivateNetworkAccess(req: Request, res: Response, appId: string) {
  const state = await readPrivateNetworkAccess(req.serverId!, appId);
  if (!state) {
    refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
    return;
  }
  res.json(privateNetworkAccessView(state));
}

integrationRouter.get("/clients/:clientId/private-network-access", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    }
    await sendPrivateNetworkAccess(req, res, req.params.clientId);
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to load the app's private network access", logPrefix: "Read private network access error:", err: error });
  }
});

const PRIVATE_NETWORK_PERSON_ONLY = {
  code: "PRIVATE_NETWORK_PERSON_ONLY",
  error: "Only a server owner or admin, signed in themselves, can change an App's private network access.",
};

/**
 * PUT `{ origin, addressRanges }`: set or replace the grant. `origin` is the App's manifest origin
 * exactly as shown; each range a private-use CIDR (10/8, 172.16/12, 192.168/16, 100.64/10,
 * fc00::/7, nothing overlapping loopback, link-local, multicast or unspecified space). A person's
 * own session only, never an agent or a card dispatched for one; the same second step as letting
 * every agent use an App. Nothing is written on any refusal.
 */
integrationRouter.put("/clients/:clientId/private-network-access", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!isPersonsOwnSession(req)) {
      refuse(res, 403, PRIVATE_NETWORK_PERSON_ONLY);
      return;
    }
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some((key) => key !== "origin" && key !== "addressRanges")) {
      refuse(res, 400, { code: "PRIVATE_NETWORK_INVALID", error: "Send only origin and addressRanges." });
      return;
    }
    if (await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), "Confirm it's you with your second step before letting agents reach a private address.")) return;
    const result = await setPrivateNetworkAccess({
      serverId: req.serverId!, appId: req.params.clientId, actorUserId: req.userId!, origin: body.origin, addressRanges: body.addressRanges,
    });
    switch (result.status) {
      case "ok":
        await sendPrivateNetworkAccess(req, res, req.params.clientId);
        return;
      case "not_found":
        refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
        return;
      case "ineligible":
        refuse(res, 409, result.reason === "disabled"
          ? { code: "PRIVATE_NETWORK_APP_DISABLED", error: "This App is turned off, so it cannot be given private network access." }
          : { code: "PRIVATE_NETWORK_NOT_SERVER_PRIVATE", error: "Only an App built on this Server and used only here can be given private network access, not a shared or published one." });
        return;
      case "no_manifest":
        refuse(res, 409, { code: "PRIVATE_NETWORK_NO_MANIFEST", error: "This App has no https agent manifest URL, so there is no origin to allow." });
        return;
      case "invalid_origin":
        refuse(res, 400, { code: "PRIVATE_NETWORK_INVALID_ORIGIN", error: "Send origin as https://host or https://host:port, exactly as shown." });
        return;
      case "origin_mismatch":
        refuse(res, 409, {
          code: "PRIVATE_NETWORK_ORIGIN_CHANGED",
          error: `The App's manifest is at ${oneLineValue(result.manifestOrigin)} now, not the origin you sent; check it before allowing it.`,
        });
        return;
      case "invalid_ranges":
        refuse(res, 400, {
          code: "PRIVATE_NETWORK_INVALID_RANGES",
          error: result.reason === "too_many"
            ? `Send at most ${PRIVATE_NETWORK_GRANT_MAX_RANGES} address ranges.`
            : "Send addressRanges as a list of at least one address range, such as 100.64.0.0/10.",
        });
        return;
      case "invalid_range":
        refuse(res, 400, {
          code: "PRIVATE_NETWORK_INVALID_RANGE",
          error: result.refusal === "host_bits_set"
            ? `${oneLineValue(result.value)} has bits set after its prefix; write ${oneLineValue(result.network ?? "its network address")}.`
            : result.refusal === "not_a_range"
              ? `${oneLineValue(result.value)} is not an address range; write it as address/prefix, such as 100.64.0.0/10.`
              : `${oneLineValue(result.value)} is not inside private-use space; a range must lie within ${PRIVATE_NETWORK_GRANT_ALLOWED_BLOCKS.join(", ")}.`,
        });
        return;
    }
  } catch (error) {
    if (error instanceof ServerMembershipRevokedError) {
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to set the app's private network access", logPrefix: "Set private network access error:", err: error });
  }
});

/** DELETE: remove the grant (any App made here, so one left on a since-shared App can go). Same authority; audited. */
integrationRouter.delete("/clients/:clientId/private-network-access", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!isPersonsOwnSession(req)) {
      refuse(res, 403, PRIVATE_NETWORK_PERSON_ONLY);
      return;
    }
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    }
    const result = await removePrivateNetworkAccess({ serverId: req.serverId!, appId: req.params.clientId, actorUserId: req.userId! });
    if (result.status === "not_found") {
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    }
    await sendPrivateNetworkAccess(req, res, req.params.clientId);
  } catch (error) {
    if (error instanceof ServerMembershipRevokedError) {
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to remove the app's private network access", logPrefix: "Remove private network access error:", err: error });
  }
});

/**
 * Every private-network grant in force on this Server: which Apps agents may reach at a private
 * address, where, and who allowed it. With `?machineId=`, also `appliesToComputer`: whether they
 * reach that Computer's agents (its Owner is an owner or admin here now, #proj-apps:#173; false for
 * a machine not on this Server). For anyone here who can see its Computers (viewMachines: members,
 * admins, owners; not guests), so a Computer's owner sees what reaches into their network.
 */
integrationRouter.get("/private-network-grants", denyServerGuests, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "viewMachines")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only people who can see this Server's Computers can read this." });
      return;
    }
    const { machineId } = req.query;
    if (machineId !== undefined && (typeof machineId !== "string" || !UUID_RE.test(machineId))) {
      refuse(res, 400, { code: "invalid_input", error: "machineId must be a Computer ID" });
      return;
    }
    const [grants, appliesToComputer] = await Promise.all([
      listPrivateNetworkGrantsInForce(req.serverId!),
      machineId === undefined ? undefined : computerGetsPrivateNetworkGrants(req.serverId!, machineId),
    ]);
    res.json({
      ...(appliesToComputer === undefined ? {} : { appliesToComputer }),
      grants: grants.map((grant) => ({
        app: grant.app,
        origin: grant.origin,
        addressRanges: grant.addressRanges,
        updatedAt: grant.updatedAt.toISOString(),
        updatedBy: grant.updatedBy,
      })),
    });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to list private network grants", logPrefix: "List private network grants error:", err: error });
  }
});

// Agent JWT is built in (no per-App or per-installation switch). These two
// routes only answer web bundles from the previous release; remove both next release.
integrationRouter.get("/clients/:clientId/agent-jwt", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can read Agent JWT access" });
      return;
    }
    res.json(await getLegacyAppAgentJwtSettings(req.serverId!, req.params.clientId));
  } catch (error) {
    if (error instanceof AgentJwtPolicyError) { res.status(error.status).json({ error: error.message }); return; }
    sendJsonServerError(req, res, { error: "Failed to load Agent JWT settings", logPrefix: "Agent JWT settings error:", err: error });
  }
});

integrationRouter.put("/clients/:clientId/agent-jwt", (_req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  refuse(res, 410, { code: "agent_jwt_setting_retired", error: "Agent JWT is built in for every App; there is no setting to change" });
});

integrationRouter.get("/clients/:clientId/app-notifications", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only an owner or admin of the app source server can read App Notifications settings" });
      return;
    }
    const state = await getAppNotificationDeveloperState({
      clientId: req.params.clientId,
      sourceServerId: req.serverId!,
    });
    if (!state) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "App not found" });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      source_installation: state.sourceInstallation ? {
        installation_id: state.sourceInstallation.id,
        status: state.sourceInstallation.status,
        enabled: state.sourceInstallation.enabled,
        approved_request_revision_id: state.sourceInstallation.approvedRequestRevisionId,
        approved_groups: state.sourceInstallation.approvedGroups,
      } : null,
      request_revision: state.requestRevision,
      current_revision_id: state.currentRevisionId,
      current_groups: state.currentGroups,
      current_events: state.currentEvents,
      pending_revision: state.pendingRevision ? {
        id: state.pendingRevision.id,
        revision: state.pendingRevision.revision,
        groups: state.pendingRevision.groups,
        events: state.pendingRevision.events,
        created_at: state.pendingRevision.createdAt,
      } : null,
      webhook: state.webhook ? {
        endpoint_url: state.webhook.endpointUrl,
        config_revision: state.webhook.revision,
        enabled: state.webhook.enabled,
        previous_valid_until: state.webhook.previousValidUntil,
        updated_at: state.webhook.updatedAt,
      } : null,
    });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to load App Notifications settings", logPrefix: "Read App Notifications developer state error:", err: error });
  }
});

integrationRouter.put("/clients/:clientId/app-notifications/permissions", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")
      || !await currentServerOwnsOAuthClient(req, req.params.clientId)) {
      refuse(res, 403, { code: "insufficient_role", error: "Only an owner or admin of the app source server can update App Notifications permissions" });
      return;
    }
    const result = await createAppOutboundPermissionRevision({
      clientId: req.params.clientId,
      actor: { type: "human", id: req.userId! },
      groups: req.body?.groups,
      events: req.body?.events,
    });
    if (!result) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    res.json({
      request_revision_id: result.revision.id,
      revision: result.revision.revision,
      state: result.revision.state,
      current_groups: result.currentGroups,
      current_events: result.currentEvents,
      requires_marketplace_review: result.requiresReview,
      invalidated_installation_count: result.invalidatedInstallationCount,
    });
  } catch (error) {
    if (error instanceof AppOutboundPermissionError) {
      refuse(res, 400, { code: "invalid_input", error: error.message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to update App Notifications permission request", logPrefix: "Update App Notifications permission request error:", err: error });
  }
});

// Prompt text (task #4, #proj-apps): the app's own Server's admins read its
// current, pending and rejected revisions. Platform review of a pending
// revision is decided in App Admin (public.app_admin_decide_prompt_text_review,
// #proj-apps:#147).
integrationRouter.get("/clients/:clientId/prompt-text", async (req, res) => {
  try {
    const state = await getAppPromptTextState(req.params.clientId);
    const isSourceAdmin = Boolean(state)
      && state!.serverId === req.serverId
      && await currentUserHasServerCapability(req, "manageIntegrations");
    if (!state || !isSourceAdmin) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "App not found" });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      current: state.current ? promptTextRevisionView(state.current) : null,
      pending: state.pending ? promptTextRevisionView(state.pending) : null,
      rejected: state.rejected ? promptTextRevisionView(state.rejected) : null,
      local_confirmed_revision_id: state.localConfirmedRevisionId,
    });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to load app prompt text", logPrefix: "Read app prompt text error:", err: error });
  }
});

// Interactive link cards (RFC 076 §4, §17): a Server's admins (manageIntegrations)
// read an App's action endpoint and its card buttons there. On the App's own
// Server, also the added or changed endpoint waiting for marketplace review
// (decided in App Admin) and the last reject reason; on a Server it is
// actively installed on, the endpoints without the reject reason (the
// developer's). Both also read the registration's origin and `paths`. Anyone
// else, or an App with no link-preview registration: 404.
integrationRouter.get("/clients/:clientId/action-endpoint", async (req, res) => {
  try {
    const state = await currentUserHasServerCapability(req, "manageIntegrations")
      ? await getActionEndpointState(req.params.clientId, req.serverId!)
      : null;
    if (!state) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "App not found" });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    const { own_server_actions, card_buttons } = cardButtonsAnswer(state);
    res.json({
      origin: state.origin,
      // Its other registered origins (#proj-apps:#159), sorted; `paths` apply on each.
      additional_origins: state.additionalOrigins,
      // The link-preview paths the App registered, in its order: shown read-only on its Cards and links tab.
      paths: state.paths,
      action_endpoint: state.live,
      pending_action_endpoint: state.pending,
      requested_at: state.requestedAt?.toISOString() ?? null,
      reject_reason: state.source ? state.rejectReason : null,
      own_server_actions,
      card_buttons,
    });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to load the app's action endpoint", logPrefix: "Read app action endpoint error:", err: error });
  }
});

/**
 * The card-button fields of the read above and of the writes below:
 * - `card_buttons` (cardButtonsView; null for an official App or one not
 *   installed here): `mode`, `state`, `in_force`, `action_endpoint` (the one
 *   in force, which an allow sends exactly), `pending_action_endpoint` (not
 *   allowable), `allowed_action_endpoint`, `changed_at`, `changed_by`
 *   (`{ type: "human" | "agent", id, name }` or null);
 * - `own_server_actions`, the shape the web read before card buttons moved to
 *   the installation (server_local Apps on their own Server only, else null):
 *   on is `allowed` (or `suspended`) with the endpoint in force as
 *   `confirmed_action_endpoint`, off is `not_allowed`;
 * - `confirmed_action_endpoint` / `confirmed_at` (the writes only), what they
 *   answered before: what acts here now (the endpoint on; the allowed one), or null.
 */
function cardButtonsAnswer(state: ActionEndpointState) {
  const view = cardButtonsView(state);
  const legacy = view?.mode === "own_server" ? legacyOwnServerActionsView(state, view) : null;
  const confirmed = view?.mode === "allow" ? { endpoint: view.allowedActionEndpoint, at: view.changedAt?.toISOString() ?? null }
    : { endpoint: legacy?.confirmed_action_endpoint ?? null, at: legacy?.confirmed_at ?? null };
  return {
    own_server_actions: legacy,
    card_buttons: view && {
      mode: view.mode,
      state: view.state,
      in_force: view.inForce,
      action_endpoint: view.actionEndpoint,
      pending_action_endpoint: view.pendingActionEndpoint,
      allowed_action_endpoint: view.allowedActionEndpoint,
      changed_at: view.changedAt?.toISOString() ?? null,
      changed_by: view.changedBy,
    },
    confirmed_action_endpoint: confirmed.endpoint,
    confirmed_at: confirmed.at,
  };
}

/**
 * `own_server_actions` for the web client that reads it (useOwnServerCardButtons):
 * its `confirmed_at` is when the buttons were last switched on (or confirmed
 * before the move), else the registration's last change, and
 * `confirmed_by` who did that, when known.
 */
function legacyOwnServerActionsView(state: ActionEndpointState, view: CardButtonsView) {
  const on = view.state === "on" || view.state === "suspended";
  const switchedOn = state.lastChange && state.lastChange.eventType !== "app.link_card_actions_off" ? state.lastChange : null;
  return {
    state: view.state === "no_endpoint" ? "no_endpoint" as const : view.state === "off" ? "not_allowed" as const : view.state === "suspended" ? "suspended" as const : "allowed" as const,
    confirmed_action_endpoint: on ? view.actionEndpoint : null,
    confirmed_at: on ? (switchedOn?.at ?? state.updatedAt).toISOString() : null,
    confirmed_by: on && switchedOn?.by ? { id: switchedOn.by.id, name: switchedOn.by.name } : null,
    in_force: view.inForce,
  };
}

const OWN_SERVER_ACTIONS_INVALID = "OWN_SERVER_ACTIONS_INVALID";
const OWN_SERVER_ACTIONS_NO_ENDPOINT = "OWN_SERVER_ACTIONS_NO_ENDPOINT";
const OWN_SERVER_ACTIONS_ENDPOINT_CHANGED = "OWN_SERVER_ACTIONS_ENDPOINT_CHANGED";
const OWN_SERVER_ACTIONS_PENDING_REVIEW = "OWN_SERVER_ACTIONS_PENDING_REVIEW";
const OWN_SERVER_ACTIONS_OFFICIAL_APP = "OWN_SERVER_ACTIONS_OFFICIAL_APP";
const OWN_SERVER_ACTIONS_APPROVE_UPDATE_REQUIRED = "OWN_SERVER_ACTIONS_APPROVE_UPDATE_REQUIRED";
const OWN_SERVER_ACTIONS_PERSON_APPROVAL_REQUIRED = "OWN_SERVER_ACTIONS_PERSON_APPROVAL_REQUIRED";
/** The same answer as GET .../action-endpoint for anyone who isn't this Server's admin, or an App not from or installed on it. */
const OWN_SERVER_APP_NOT_FOUND = { code: "APP_NOT_FOUND", error: "No App with this id belongs to this Server." };

// RFC 076 §17: a person with manageIntegrations on this Server (this router
// takes no agent credential; agents use the agent API's card-buttons route)
// sets the App's card buttons on its installation here. PUT: on a
// server_local App's own Server, switch them on; anywhere else, allow them
// for the endpoint in force. DELETE: switch off, or withdraw the allow. The
// PUT body names the endpoint exactly as shown: if the App changed it
// meanwhile, 409 with nothing written (a change still waiting for review:
// 409 OWN_SERVER_ACTIONS_PENDING_REVIEW). An allow the App's endpoint change
// left behind (`endpoint_changed`) is never allowed again here: 409
// OWN_SERVER_ACTIONS_APPROVE_UPDATE_REQUIRED, nothing written; Approve update
// (PUT .../install/app-notifications/grant, expected_action_endpoint)
// re-allows it (RFC 076 §17, #wg-apps-ux:#35). Not this Server's admin, an App
// not actively installed here, an unknown App: 404, the same as the read above.
integrationRouter.put("/clients/:clientId/action-endpoint/own-server-actions", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const actionEndpoint = typeof req.body?.action_endpoint === "string" ? req.body.action_endpoint : null;
    if (!actionEndpoint || Object.keys(req.body ?? {}).some((key) => key !== "action_endpoint")) {
      refuse(res, 400, { code: OWN_SERVER_ACTIONS_INVALID, error: "Send only action_endpoint, with the action endpoint exactly as you were shown it." });
      return;
    }
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    }
    const result = await allowCardButtons({ clientId: req.params.clientId, serverId: req.serverId!, actor: { type: "human", id: req.userId! }, actionEndpoint });
    await sendCardButtonsResult(res, req.params.clientId, req.serverId!, result);
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to allow the app's card actions", logPrefix: "Allow card actions error:", err: error });
  }
});

integrationRouter.delete("/clients/:clientId/action-endpoint/own-server-actions", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    }
    const result = await withdrawCardButtons({ clientId: req.params.clientId, serverId: req.serverId!, actor: { type: "human", id: req.userId! } });
    await sendCardButtonsResult(res, req.params.clientId, req.serverId!, result);
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to withdraw the app's card actions", logPrefix: "Withdraw card actions error:", err: error });
  }
});

async function sendCardButtonsResult(res: Response, clientId: string, serverId: string, result: CardButtonsChangeResult) {
  switch (result.kind) {
    case "not_found":
      refuse(res, 404, OWN_SERVER_APP_NOT_FOUND);
      return;
    case "no_action_endpoint":
      refuse(res, 409, { code: OWN_SERVER_ACTIONS_NO_ENDPOINT, error: "This App has no action endpoint to allow yet." });
      return;
    case "endpoint_changed":
      // The one in force is in the GET above; the person reads it again before allowing it.
      refuse(res, 409, { code: OWN_SERVER_ACTIONS_ENDPOINT_CHANGED, error: "The App changed its action endpoint, so check the new one before allowing it." });
      return;
    case "approve_update_required":
      refuse(res, 409, {
        code: OWN_SERVER_ACTIONS_APPROVE_UPDATE_REQUIRED,
        error: "The App changed the action endpoint allowed here, so it is approved in the App's Approve update, which shows the new one; nothing changed here.",
        suggestedNextAction: "Open the App's page and approve its update there, or withdraw its card buttons.",
      });
      return;
    case "person_approval_required":
      // Only an agent's allow gets it (#wg-apps-ux:#36); this router acts for people, so it is here for completeness.
      refuse(res, 409, {
        code: OWN_SERVER_ACTIONS_PERSON_APPROVAL_REQUIRED,
        error: "The App's action endpoint changed since its card buttons were last allowed here, so a server owner or admin allows the new one.",
      });
      return;
    case "pending_review":
      refuse(res, 409, { code: OWN_SERVER_ACTIONS_PENDING_REVIEW, error: "This action endpoint is waiting for Raft's review. Only the reviewed one in force can be allowed." });
      return;
    case "official":
      refuse(res, 409, { code: OWN_SERVER_ACTIONS_OFFICIAL_APP, error: "This is an official App: Raft decides its card buttons on every Server, so there is nothing to allow here." });
      return;
    case "changed": {
      const state = await getActionEndpointState(clientId, serverId);
      const { confirmed_action_endpoint, confirmed_at, card_buttons } = state ? cardButtonsAnswer(state) : { confirmed_action_endpoint: null, confirmed_at: null, card_buttons: null };
      res.json({ confirmed_action_endpoint, confirmed_at, card_buttons });
      return;
    }
  }
}

// First-view link-preview prompt (docs/development/app-link-previews.md). A
// member answers for themselves on the current Server; the App must be
// enabled, installed here and registered for link previews, or the answer is
// a uniform 404. Declining is also how previews are turned off later.
function sendLinkPreviewAppNotFound(res: Response) {
  refuse(res, 404, { code: LINK_PREVIEW_APP_NOT_FOUND, error: "App not found" });
}

integrationRouter.post("/clients/:clientId/link-preview-consent", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const result = await allowLinkPreviews({ serverId: req.serverId!, userId: req.userId!, clientId: req.params.clientId });
    if (result.kind === "not_found") {
      sendLinkPreviewAppNotFound(res);
      return;
    }
    if (result.kind === "scopes_not_allowed") {
      refuse(res, 409, { code: LINK_PREVIEW_SCOPES_NOT_ALLOWED, error: "This App is not allowed to receive your Raft profile" });
      return;
    }
    res.json({ app: result.app, scopes: result.scopes, source: result.source, granted_at: result.grantedAt.toISOString() });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to allow link previews", logPrefix: "Allow link previews error:", err: error });
  }
});

integrationRouter.post("/clients/:clientId/link-preview-decline", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const result = await declineLinkPreviews({ serverId: req.serverId!, userId: req.userId!, clientId: req.params.clientId });
    if (result.kind === "not_found") {
      sendLinkPreviewAppNotFound(res);
      return;
    }
    res.json({ app: result.app, declined_at: result.declinedAt.toISOString() });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to decline link previews", logPrefix: "Decline link previews error:", err: error });
  }
});

integrationRouter.get("/link-preview-consents", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const { allowed, declined } = await listLinkPreviewChoices({ serverId: req.serverId!, userId: req.userId! });
    res.json({
      // `additional_origins`: the registration's other origins (#proj-apps:#159), whose links the answer covers too.
      allowed: allowed.map((row) => ({ app: row.app, origin: row.origin, additional_origins: row.additionalOrigins, scopes: row.scopes, source: row.source, granted_at: row.grantedAt.toISOString() })),
      declined: declined.map((row) => ({ app: row.app, origin: row.origin, additional_origins: row.additionalOrigins, declined_at: row.declinedAt.toISOString() })),
    });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to load link preview choices", logPrefix: "List link preview choices error:", err: error });
  }
});

// The origins of the Apps the viewer can use here (installedAppOrigins): in Raft Desktop (and the phone app from 1.31.0)
// a link to one opens as that App's tab. Only origins an App proved and no other App here proved too
// (serverAppOrigins), never a homepage's alone. Any member, a guest too (an account-mode App is left out for a guest,
// as its link previews are).
// `icons`: each origin's App's registered icon, the one Raft serves (installedAppTabs), shown on that App's tab.
integrationRouter.get("/app-origins", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    res.json(await installedAppTabs(req.serverId!, req.userId!));
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to list App origins", logPrefix: "List App origins error:", err: error });
  }
});

const PROMPT_TEXT_REVISION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The app's own Server confirms its current text: a server_local app, or the
// source installation of a shared or published one.
integrationRouter.put("/clients/:clientId/prompt-text/confirm", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can confirm an app's prompt text" });
      return;
    }
    const expectedRevisionId = typeof req.body?.expected_revision_id === "string" ? req.body.expected_revision_id.trim() : "";
    if (!PROMPT_TEXT_REVISION_ID.test(expectedRevisionId)) {
      sendExpectedPermissionsRequired(res);
      return;
    }
    const result = await confirmPromptTextForSource({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      userId: req.userId!,
      expectedRevisionId,
    });
    if (result.kind === "not_found") {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "App not found" });
      return;
    }
    if (result.kind === "changed") {
      // refusal-ok: top-level current_text_revision_id and current_text carry the text to review again (web/src/lib/appPromptText.ts reads them); refuse() writes no top-level fields
      res.status(409).json({
        error: "The app's text changed after it was shown. Review the current text and confirm again.",
        code: APP_PERMISSIONS_CHANGED,
        current_text_revision_id: result.current.revisionId,
        current_text: promptTextBody(result.current.text),
      });
      return;
    }
    res.json({ local_confirmed_revision_id: result.revisionId });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to confirm app prompt text", logPrefix: "Confirm app prompt text error:", err: error });
  }
});

integrationRouter.put("/clients/:clientId/app-notifications/webhook", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")
      || !await currentServerOwnsOAuthClient(req, req.params.clientId)) {
      refuse(res, 403, { code: "insufficient_role", error: "Only an owner or admin of the app source server can configure its webhook" });
      return;
    }
    const configured = await configureAppWebhook({
      clientId: req.params.clientId,
      actorUserId: req.userId!,
      endpointUrl: req.body?.endpointUrl ?? req.body?.endpoint_url,
    });
    if (!configured) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    res.json({
      endpoint_url: configured.endpointUrl,
      config_revision: configured.revision,
      enabled: configured.enabled,
      ...(configured.secret ? { signing_secret: configured.secret } : {}),
    });
  } catch (error) {
    if (error instanceof AppWebhookConfigError) {
      refuse(res, 400, { code: "invalid_request", error: error.message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to configure app webhook", logPrefix: "Configure app webhook error:", err: error });
  }
});

integrationRouter.post("/clients/:clientId/app-notifications/webhook/rotate-secret", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "rotateServerSecrets")
      || !await currentServerOwnsOAuthClient(req, req.params.clientId)) {
      refuse(res, 403, { code: "insufficient_role", error: "Only an owner or admin of the app source server can rotate its webhook secret" });
      return;
    }
    if (await refuseWithoutRecentSecondFactor(res, req.userId!, webSessionFamilyOf(req), "integration_webhook_secret_rotate")) return;
    const rotated = await rotateAppWebhookSecret({
      clientId: req.params.clientId,
      actorUserId: req.userId!,
      emergency: req.body?.emergency === true,
    });
    if (!rotated) {
      refuse(res, 404, { code: "not_found", error: "Active webhook configuration not found" });
      return;
    }
    res.json({
      signing_secret: rotated.secret,
      config_revision: rotated.revision,
      previous_valid_until: rotated.previousValidUntil,
      emergency: rotated.emergency,
    });
  } catch (error) {
    if (error instanceof AppWebhookConfigError) {
      refuse(res, 400, { code: "invalid_request", error: error.message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to rotate app webhook secret", logPrefix: "Rotate app webhook secret error:", err: error });
  }
});

integrationRouter.delete("/clients/:clientId/app-notifications/webhook", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")
      || !await currentServerOwnsOAuthClient(req, req.params.clientId)) {
      refuse(res, 403, { code: "insufficient_role", error: "Only an owner or admin of the app source server can disable its webhook" });
      return;
    }
    const disabled = await disableAppWebhook({ clientId: req.params.clientId, actorUserId: req.userId! });
    if (!disabled) {
      refuse(res, 404, { code: "not_found", error: "Webhook configuration not found" });
      return;
    }
    res.json({ config_revision: disabled.revision, enabled: disabled.enabled });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to disable app webhook", logPrefix: "Disable app webhook error:", err: error });
  }
});

integrationRouter.post("/clients/:clientId/regenerate-secret", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "rotateServerSecrets")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    if (await refuseWithoutRecentSecondFactor(res, req.userId!, webSessionFamilyOf(req), "integration_client_secret_regenerate")) return;
    const regenerated = await oauthService.regenerateClientSecretForUser({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      actorUserId: req.userId!,
    });
    if (!regenerated) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    res.json(regenerated);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to regenerate client secret", logPrefix: "Regenerate OAuth client secret error:", err });
  }
});

integrationRouter.post("/clients/:clientId/request-publish", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const updated = await oauthService.requestOAuthClientPublish({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      requestedByUserId: req.userId!,
    });
    if (!updated) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    // Respond with the install-joined editor row (same shape as GET /clients):
    // the bare update result drops botGrant/installationId, and the editor
    // replaces its row with the response — it would lose the grant state on
    // every unrelated save, and show a stale grant after a disable cascade.
    const editorRow = await oauthService.getOAuthClientWithInstallState(req.serverId!, updated.id);
    res.json(editorRow ?? updated);
  } catch (err: any) {
    const message = err?.message || "Failed to request marketplace publish";
    if (message.includes("description")) {
      refuse(res, 400, { code: "invalid_request", error: message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to request marketplace publish", logPrefix: "Request OAuth client publish error:", err });
  }
});

// Withdraw a marketplace publish request that is still waiting for review:
// the app goes back to private and keeps everything else.
integrationRouter.post("/clients/:clientId/withdraw-publish", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const updated = await oauthService.withdrawOAuthClientPublishRequest({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      requestedByUserId: req.userId!,
    });
    if (!updated) {
      refuse(res, 404, { code: "not_found", error: "No marketplace publish request is waiting for review" });
      return;
    }
    res.json(updated);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to withdraw marketplace publish request", logPrefix: "Withdraw OAuth client publish request error:", err });
  }
});

integrationRouter.post("/clients/:clientId/request-unpublish", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const updated = await oauthService.requestOAuthClientUnpublish({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      requestedByUserId: req.userId!,
    });
    if (!updated) {
      refuse(res, 404, { code: "not_found", error: "Published marketplace app not found" });
      return;
    }
    res.json(updated);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to request marketplace offline review", logPrefix: "Request OAuth client unpublish error:", err });
  }
});

// Private share links: each installs the App once, on the one Server the
// creator names by slug (#proj-apps:769a57d4). Creation answers the same shape
// whether or not the slug names a Server, and never echoes a resolved name or
// id. /api/integrations has no write limiter; these routes add none.
integrationRouter.get("/clients/:clientId/share-links", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const links = await oauthService.listOAuthClientShareLinks({
      serverId: req.serverId!,
      clientId: req.params.clientId,
    });
    // Where it was shared (#wg-apps-ux:#48): each used link with the slug typed
    // then and whether it is installed, and whether "only this server" is open.
    const used = links ? await oauthService.listUsedShareLinks({ serverId: req.serverId!, clientId: req.params.clientId }) : null;
    if (!links || !used) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    res.json({ links, usedLinks: used.usedLinks, serverOnly: used.serverOnly });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to load private share links", logPrefix: "List OAuth client share links error:", err });
  }
});

integrationRouter.post("/clients/:clientId/share-links", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const targetServerSlug = oauthService.normalizeShareLinkTargetServerSlug(req.body?.targetServerSlug);
    if (!targetServerSlug) {
      refuse(res, 400, {
        code: "share_link_target_required",
        error: "targetServerSlug is required: the slug of the one server this link installs the app on",
      });
      return;
    }
    const created = await oauthService.createOAuthClientShareLink({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      targetServerSlug,
      createdByUserId: req.userId!,
      expiresInDays: typeof req.body?.expiresInDays === "number" ? req.body.expiresInDays : undefined,
    });
    if (!created) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    res.json(created);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to create private share link", logPrefix: "Create OAuth client share link error:", err });
  }
});

integrationRouter.delete("/clients/:clientId/share-links/:linkId", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const [link] = await oauthService.revokeOAuthClientShareLinks({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      linkId: req.params.linkId,
      revokedByUserId: req.userId!,
    }) ?? [];
    if (!link) {
      refuse(res, 404, { code: "not_found", error: "OAuth client share link not found" });
      return;
    }
    res.json(link);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to revoke private share link", logPrefix: "Revoke OAuth client share link error:", err });
  }
});

// Remove the App from the Server that used this share link (#wg-apps-ux:#48,
// Tenny bb40584a): an uninstall there by the App's side. A person's own
// session with a recent second factor: it ends other people's sign-ins and
// can't be undone. The answer is the same whether or not it was installed;
// that Server's owners and admins get a fixed notice when it was.
integrationRouter.post("/clients/:clientId/share-links/:linkId/remove", async (req, res) => {
  try {
    if (!isPersonsOwnSession(req)) {
      refuse(res, 403, { code: "APP_REMOVE_PERSON_ONLY", error: "Only a server owner or admin, signed in themselves, can remove an app from another server." });
      return;
    }
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    if (await refuseWithoutRecentSecondFactor(res, req.userId!, webSessionFamilyOf(req), "app_remove_from_server")) return;
    const result = await oauthService.removeOAuthClientShareInstall({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      linkId: req.params.linkId,
      actorUserId: req.userId!,
    });
    if (result.status === "not_found") {
      refuse(res, 404, { code: "not_found", error: "OAuth client share link not found" });
      return;
    }
    if (result.status === "not_used") {
      refuse(res, 409, { code: "SHARE_LINK_NOT_USED", error: "Nobody has used this link yet, so there is nothing to remove. Revoke the link instead." });
      return;
    }
    if (result.removed) {
      const { releasedTaskIds, jointInvalidations, ...removed } = result.removed;
      // Other servers' clients that saw its Bot through a joint channel: drop and re-resolve it.
      emitAgentsInvalidatedToJointRooms(req.app.get("io"), jointInvalidations);
      // The tasks its Bot had claimed there are unclaimed now. Not awaited: it never throws.
      void broadcastTasksUpdated(req.app.get("io"), releasedTaskIds, "app removed by its maker");
      void notifyAppRemovedByMaker(removed);
    }
    res.json({ removed: true });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to remove the app from that server", logPrefix: "Remove share-link install error:", err });
  }
});

// Back to "only this server" (#wg-apps-ux:#48): the App turns server_local
// again once nothing else has it (oauthService.makeOAuthClientServerLocal
// names what blocks it, 409). Answers the editor row.
integrationRouter.post("/clients/:clientId/server-only", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const result = await oauthService.makeOAuthClientServerLocal({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      actorUserId: req.userId!,
    });
    const row = result ? await oauthService.getOAuthClientWithInstallState(req.serverId!, req.params.clientId) : null;
    if (!row) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    res.json(row);
  } catch (err) {
    if (err instanceof RefusalError) {
      refuse(res, err.status, err.refusal);
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to make the app server-only", logPrefix: "Make OAuth client server-only error:", err });
  }
});

// App release notes (#proj-apps:#111, docs/raft-app/release-notes.md), behind
// app_release_notes_v0. The developers' routes: this Server's own App, by
// whoever may edit it here (manageIntegrations, as PATCH /clients/:clientId).
// There is no update: a note's content never changes; withdraw it and write a
// new one. Off on this Server: writes refuse APP_RELEASE_NOTES_UNAVAILABLE, the
// list answers `available: false` with no notes.
const RELEASE_NOTES_ROLE_REFUSAL = { code: "insufficient_role", error: "Only server owners and admins can write an App's release notes." };

function refuseReleaseNoteError(req: Request, res: Response, err: unknown, failure: string) {
  if (err instanceof RefusalError) {
    refuse(res, err.status, err.refusal);
    return;
  }
  sendJsonServerError(req, res, { error: failure, logPrefix: `${failure}:`, err });
}

integrationRouter.get("/clients/:clientId/release-notes", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, RELEASE_NOTES_ROLE_REFUSAL);
      return;
    }
    res.json(await listAppReleaseNotesForDevelopers({
      sourceServerId: req.serverId!,
      app: { by: "id", id: req.params.clientId },
      actor: { type: "human", id: req.userId! },
    }));
  } catch (err) {
    refuseReleaseNoteError(req, res, err, "Failed to list the App's release notes");
  }
});

integrationRouter.post("/clients/:clientId/release-notes", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, RELEASE_NOTES_ROLE_REFUSAL);
      return;
    }
    const created = await createAppReleaseNote({
      sourceServerId: req.serverId!,
      app: { by: "id", id: req.params.clientId },
      actor: { type: "human", id: req.userId! },
      title: req.body?.title,
      body: req.body?.body,
    });
    res.status(201).json(created);
  } catch (err) {
    refuseReleaseNoteError(req, res, err, "Failed to write the release note");
  }
});

integrationRouter.post("/clients/:clientId/release-notes/:noteId/withdraw", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, RELEASE_NOTES_ROLE_REFUSAL);
      return;
    }
    res.json(await withdrawAppReleaseNote({
      sourceServerId: req.serverId!,
      app: { by: "id", id: req.params.clientId },
      actor: { type: "human", id: req.userId! },
      noteId: req.params.noteId,
      reason: req.body?.reason,
    }));
  } catch (err) {
    refuseReleaseNoteError(req, res, err, "Failed to withdraw the release note");
  }
});

// The readers' route (the App detail page): any member of this Server but a
// guest, for an App this Server may see (its own, installed here, or listed
// in the Marketplace). Its own App: internal and approved notes; another
// Server's: approved only. Off on this Server: `available: false`, no notes.
integrationRouter.get("/marketplace/:clientId/release-notes", denyServerGuests, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const listed = await listVisibleAppReleaseNotes({ readerServerId: req.serverId!, clientId: req.params.clientId });
    if (!listed) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "No App with this id can be seen from this Server." });
      return;
    }
    res.json(listed);
  } catch (err) {
    refuseReleaseNoteError(req, res, err, "Failed to list the App's release notes");
  }
});

/**
 * One answer for every invite that can't install for this caller and isn't
 * theirs to ask about: unknown token, revoked, used or expired link, a link to
 * an unknown slug, a link for a Server they aren't in, an install on another
 * Server. The same status and body on both routes, so none can be told apart.
 */
function sendPrivateAppInviteInvalid(res: Response) {
  refuse(res, 404, { code: "private_app_invite_invalid", error: "This private app invite is invalid or has expired" });
}

/**
 * A member of the link's target Server without owner/admin: they are in that
 * Server, so naming it tells them nothing new, only whom to ask.
 */
function sendPrivateAppInviteAdminRequired(res: Response, targetServer: { name: string; slug: string }) {
  // refusal-ok: top-level targetServer names the Server whose admin to ask (web/src/pages/IntegrationInvitePage.tsx reads it); refuse() writes no top-level fields
  res.status(403).json(privateAppInviteAdminRequiredBody(targetServer));
}

/** The 403's body. The sentence names the Server on one line (a name stored before the one-line rule); `targetServer` is the stored value, for the page. */
export function privateAppInviteAdminRequiredBody(targetServer: { name: string; slug: string }): { error: string; code: string; targetServer: { name: string; slug: string } } {
  return {
    error: `An owner or admin of ${oneLineValue(targetServer.name)} needs to install this app`,
    code: "private_app_invite_admin_required",
    targetServer,
  };
}

function sendPrivateAppInviteLookup(res: Response, found: oauthService.ShareInviteLookup | null) {
  if (!found) {
    sendPrivateAppInviteInvalid(res);
    return;
  }
  if (found.status === "admin_required") {
    sendPrivateAppInviteAdminRequired(res, found.targetServer);
    return;
  }
  res.json(found.invite);
}

integrationInviteRouter.get("/:token", async (req, res) => {
  try {
    sendPrivateAppInviteLookup(res, await oauthService.getOAuthClientShareInvite({
      token: req.params.token,
      userId: req.userId!,
    }));
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to load private app invite", logPrefix: "Get OAuth client share invite error:", err });
  }
});

/** An install's refusal without the second step (the install card's, actionCardSecondFactor.ts, says the same). */
const INSTALL_APP_SECOND_FACTOR_ERROR = "Confirm it's you with your second step before installing this app.";

integrationInviteRouter.post("/:token/install", async (req, res) => {
  try {
    const serverId = typeof req.body?.serverId === "string" ? req.body.serverId.trim() : "";
    if (!serverId) {
      refuse(res, 400, { code: "invalid_input", error: "serverId is required" });
      return;
    }
    const expected = parseExpectedAppPermissions(req.body);
    if (!expected) {
      sendExpectedPermissionsRequired(res);
      return;
    }
    // Optional, as the marketplace install: also add the App's bot (true) or
    // decline it (false); absent leaves the choice for later ("pending").
    const bot: unknown = req.body?.bot;
    if (bot !== undefined && typeof bot !== "boolean") {
      refuse(res, 400, { code: "invalid_input", error: "bot must be a boolean" });
      return;
    }
    // Optional, as the marketplace install: which agents it opens to.
    const agentAccess: unknown = req.body?.agentAccess;
    if (agentAccess !== undefined && !isAppAgentAccessMode(agentAccess)) {
      refuse(res, 400, { code: "invalid_input", error: `agentAccess must be one of: ${APP_AGENT_ACCESS_MODES.join(", ")}` });
      return;
    }
    // Installing grants the app access to the server: as the marketplace install.
    if (await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), INSTALL_APP_SECOND_FACTOR_ERROR)) return;
    const found = await oauthService.installOAuthClientShareInvite({
      token: req.params.token,
      userId: req.userId!,
      serverId,
      expected,
      bot,
      agentAccess,
    });
    // The install added the App's bot: member lists show it now (#11295).
    const addedBot = found?.status === "ok" && bot === true ? found.invite.client.bot : undefined;
    if (addedBot?.grant === "granted" && addedBot.agentId) {
      await broadcastManagedBotListingChanged(req, { serverId, agentId: addedBot.agentId });
    }
    sendPrivateAppInviteLookup(res, found);
  } catch (err) {
    if (sendInstallExpectationError(res, err)) return;
    sendJsonServerError(req, res, { error: "Failed to install private app invite", logPrefix: "Install OAuth client share invite error:", err });
  }
});

// Install and approve-update record the scopes and groups the admin was shown,
// and the prompt-text revision they read (task #4): the client
// sends them back, and only an exact match with the app's current declaration
// passes.
function sendExpectedPermissionsRequired(res: Response) {
  refuse(res, 400, {
    code: EXPECTED_PERMISSIONS_REQUIRED,
    error: "This request didn't say which permissions you were shown, so nothing changed. Reload the page and review them again.",
  });
}

function promptTextBody(text: AppPromptText) {
  return { name: text.name, description: text.description, when_to_use: text.whenToUse };
}

function sendAppPermissionsChanged(res: Response, error: AppPermissionsChangedError) {
  // refusal-ok: top-level current_scopes, current_groups, current_text_revision_id, current_text (and, from Approve update, current_action_endpoint) carry the set to review again (web/src/lib/appPermissionExpectation.ts reads them); refuse() writes no top-level fields
  res.status(409).json({
    error: error.message,
    code: APP_PERMISSIONS_CHANGED,
    current_scopes: error.current.scopes,
    current_groups: error.current.groups,
    current_text_revision_id: error.current.textRevisionId ?? null,
    current_text: error.current.text ? promptTextBody(error.current.text) : null,
    ...(error.current.actionEndpoint ? { current_action_endpoint: error.current.actionEndpoint } : {}),
  });
}

/** 409 / 400 for a request that didn't confirm what is current; false for anything else. */
function sendInstallExpectationError(res: Response, error: unknown): boolean {
  if (error instanceof AppPermissionsChangedError) {
    sendAppPermissionsChanged(res, error);
    return true;
  }
  if (error instanceof ExpectedPermissionsRequiredError) {
    sendExpectedPermissionsRequired(res);
    return true;
  }
  return false;
}

integrationRouter.post("/marketplace/:clientId/install", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can install marketplace apps" });
      return;
    }
    const expected = parseExpectedAppPermissions(req.body);
    if (!expected) {
      sendExpectedPermissionsRequired(res);
      return;
    }
    // Optional: also add the App's bot (true) or decline it (false) in the
    // same transaction; absent leaves the choice for later ("pending").
    const bot: unknown = req.body?.bot;
    if (bot !== undefined && typeof bot !== "boolean") {
      refuse(res, 400, { code: "invalid_input", error: "bot must be a boolean" });
      return;
    }
    // Optional: which agents the installation opens to; absent takes the App's suggestion.
    const agentAccess: unknown = req.body?.agentAccess;
    if (agentAccess !== undefined && !isAppAgentAccessMode(agentAccess)) {
      refuse(res, 400, { code: "invalid_input", error: `agentAccess must be one of: ${APP_AGENT_ACCESS_MODES.join(", ")}` });
      return;
    }
    // Installing grants the app access to the server, as the install card
    // (services/actionCardSecondFactor.ts integration:install_marketplace_app).
    if (await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), INSTALL_APP_SECOND_FACTOR_ERROR)) return;
    const installed = await oauthService.installMarketplaceOAuthClient({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      installedByUserId: req.userId!,
      expected,
      bot,
      agentAccess,
    });
    if (!installed) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "Marketplace app not found" });
      return;
    }
    // The install added the App's bot (bot: true): member lists show it now (#11295).
    const addedBot = (installed as { bot?: { grant?: string; agentId?: string } }).bot;
    if (addedBot?.grant === "granted" && addedBot.agentId) {
      await broadcastManagedBotListingChanged(req, { serverId: req.serverId!, agentId: addedBot.agentId });
    }
    res.json(installed);
  } catch (err) {
    if (sendInstallExpectationError(res, err)) return;
    sendJsonServerError(req, res, { error: "Failed to install marketplace app", logPrefix: "Install marketplace OAuth client error:", err });
  }
});

integrationRouter.get("/marketplace/:clientId/install/app-notifications", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can read installed App Notifications settings" });
      return;
    }
    const state = await getAppNotificationInstallationState({
      clientId: req.params.clientId,
      serverId: req.serverId!,
    });
    if (!state) {
      refuse(res, 404, { code: "installation_not_found", error: "Active app installation not found" });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      installation_id: state.installationId,
      status: state.status,
      approved_request_revision_id: state.approvedRequestRevisionId,
      requested_groups: state.requestedGroups,
      requested_events: state.requestedEvents,
      approved_groups: state.approvedGroups,
      // The installer approves groups; the App's own installation events
      // (installation.bot_changed) need none and are not listed here.
      subscribed_events: groupGatedSubscriptions(state.subscribedEvents),
      effective_groups: state.effective.groups,
      effective_events: state.effective.events,
      grant_revision: state.grantRevision,
      subscription_revision: state.subscriptionRevision,
      app_review_pending: !!state.pendingRevisionId,
      approval_required: state.approvalRequired,
      requested_scopes: state.requestedScopes,
      approved_scopes: state.approvedScopes,
      new_scopes: state.newScopes,
      // Task #4: approving with expected_text_revision_id = current.id also
      // confirms the text this Server's agents read.
      prompt_text: {
        confirmed: state.promptText.confirmed ? promptTextRevisionView(state.promptText.confirmed) : null,
        current: state.promptText.current ? promptTextRevisionView(state.promptText.current) : null,
        confirmation_required: state.promptText.confirmationRequired,
      },
      // RFC 076 §17, #wg-apps-ux:#16: `endpoint_changed` is part of
      // approval_required; approving with expected_action_endpoint = current
      // allows it again.
      action_endpoint: state.actionEndpoint,
    });
  } catch (error) {
    sendJsonServerError(req, res, { error: "Failed to load installed App Notifications settings", logPrefix: "Read installed App Notifications state error:", err: error });
  }
});

integrationRouter.put("/marketplace/:clientId/install/app-notifications/grant", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can approve App Notifications permissions" });
      return;
    }
    const [install] = await getDb().select({ id: oauthClientInstalls.id })
      .from(oauthClientInstalls)
      .where(and(
        eq(oauthClientInstalls.serverId, req.serverId!),
        eq(oauthClientInstalls.clientId, req.params.clientId),
        eq(oauthClientInstalls.status, "active"),
      )).limit(1);
    if (!install) {
      refuse(res, 404, { code: "installation_not_found", error: "Active app installation not found" });
      return;
    }
    const expected = parseExpectedAppPermissions(req.body);
    if (!expected) {
      sendExpectedPermissionsRequired(res);
      return;
    }
    // The card-button endpoint shown (action_endpoint.current in the GET above).
    const expectedActionEndpoint: unknown = req.body?.expected_action_endpoint ?? null;
    if (expectedActionEndpoint !== null && (typeof expectedActionEndpoint !== "string" || expectedActionEndpoint.length === 0)) {
      refuse(res, 400, { code: "invalid_input", error: "expected_action_endpoint must be the action endpoint exactly as shown" });
      return;
    }
    // Approving an installed app's new scopes and data groups grants it more access.
    if (await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), "Confirm it's you with your second step before approving this app's new permissions.")) return;
    const updated = await updateAppInstallationGrant({
      installationId: install.id,
      actorUserId: req.userId!,
      expected,
      expectedActionEndpoint,
    });
    if (!updated) {
      refuse(res, 404, { code: "installation_not_found", error: "Active app installation not found" });
      return;
    }
    res.json({
      installation_id: updated.id,
      approved_request_revision_id: updated.approvedRequestRevisionId,
      approved_groups: knownAppNotificationGroups(updated.approvedGroups),
      subscribed_events: groupGatedSubscriptions(updated.subscribedEvents),
      grant_revision: updated.grantRevision,
      subscription_revision: updated.subscriptionRevision,
      approved_scopes: updated.approvedScopes,
      confirmed_text_revision_id: updated.confirmedTextRevisionId,
      allowed_action_endpoint: updated.allowedActionEndpoint,
    });
  } catch (error) {
    if (sendInstallExpectationError(res, error)) return;
    if (error instanceof AppOutboundPermissionError) {
      refuse(res, 400, { code: "invalid_input", error: error.message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to update installed App Notifications permissions", logPrefix: "Update installed App Notifications permissions error:", err: error });
  }
});

integrationRouter.delete("/marketplace/:clientId/install", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can uninstall marketplace apps" });
      return;
    }
    const result = await oauthService.uninstallMarketplaceOAuthClient({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      revokedByUserId: req.userId!,
    });
    if (!result) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "Marketplace app not found" });
      return;
    }
    const { releasedTaskIds, jointInvalidations, ...uninstalled } = result;
    // Other servers' clients that saw its Bot through a joint channel: drop and re-resolve it.
    emitAgentsInvalidatedToJointRooms(req.app.get("io"), jointInvalidations);
    // The tasks its Bot had claimed are unclaimed now. Not awaited: one read
    // each, and it never throws.
    void broadcastTasksUpdated(req.app.get("io"), releasedTaskIds, "app bot uninstalled");
    res.json(uninstalled);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to uninstall marketplace app", logPrefix: "Uninstall marketplace OAuth client error:", err });
  }
});

// ── App-owned Bot grant / revoke (design-v3 §identity) ────────────────────────
// Granting the bot capability to an installation creates the managed bot agent
// + binding atomically; revoking disables it. The Bot itself is created lazily
// at grant-time, not install-time, so existing installs can be retrofitted.
integrationRouter.post("/clients/:clientId/install/bot", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage the app bot" });
      return;
    }
    const action = typeof req.body?.action === "string" ? req.body.action : "grant";
    if (action !== "grant" && action !== "revoke") {
      refuse(res, 400, { code: "invalid_input", error: "action must be 'grant' or 'revoke'" });
      return;
    }
    // Adding the app's bot gives the app a bot identity here (its bot key);
    // removing it is never gated.
    const granting = action === "grant";
    if (granting && await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), "Confirm it's you with your second step before adding this app's bot.")) return;
    const result = await getDb().transaction(async (tx) => {
      // Source-owned apps are usable on their own server without a
      // marketplace-style install; materialize the source installation lazily
      // so the bot grant has a row to bind to.
      const { ensureLocalAppSourceInstallation } = await import("../services/appSourceInstallationService");
      await ensureLocalAppSourceInstallation(req.params.clientId, tx, { expectedServerId: req.serverId! });
      const [install] = await tx.select({
        id: oauthClientInstalls.id,
        clientId: oauthClientInstalls.clientId,
        serverId: oauthClientInstalls.serverId,
        status: oauthClientInstalls.status,
        botGrant: oauthClientInstalls.botGrant,
      }).from(oauthClientInstalls).where(and(
        eq(oauthClientInstalls.serverId, req.serverId!),
        eq(oauthClientInstalls.clientId, req.params.clientId),
        eq(oauthClientInstalls.status, "active"),
      )).limit(1).for("update");
      if (!install) return null;
      // Revoke on an install that never had a bot ("Don't add") only records
      // "revoked"; the marketplace install's `bot` option uses this same path.
      const { setInstallationBotGrant } = await import("../services/appBotIdentityService");
      return setInstallationBotGrant(tx, {
        install,
        action,
        actor: { type: "human", id: req.userId! },
        requestedPermissions: Array.isArray(req.body?.permissions) ? req.body.permissions : undefined,
      });
    });
    if (!result) {
      refuse(res, 404, { code: "installation_not_found", error: "Active app installation not found" });
      return;
    }
    const { listingChanged, ...body } = result;
    if (listingChanged) await broadcastManagedBotListingChanged(req, listingChanged);
    res.json(body);
  } catch (err: unknown) {
    const errName = err instanceof Error ? err.name : String(err);
    const errCode = (err as { code?: string })?.code;
    const errMsg = err instanceof Error ? err.message : String(err);
    if (errCode === "app_bot_handle_conflict" || errName === "AppBotHandleConflictError") {
      refuse(res, 409, { code: "app_bot_handle_conflict", error: errMsg });
      return;
    }
    if (errCode === "app_bot_agent_deleted" || errName === "AppBotAgentDeletedError") {
      refuse(res, 409, { code: "app_bot_agent_deleted", error: errMsg });
      return;
    }
    if (errCode === "app_bot_install_not_granted" || errName === "AppBotInstallNotGrantedError") {
      refuse(res, 403, { code: "app_bot_install_not_granted", error: errMsg });
      return;
    }
    if (errCode === "app_bot_already_bound" || errName === "AppBotAlreadyBoundError") {
      refuse(res, 409, { code: "app_bot_already_bound", error: errMsg });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to manage app bot", logPrefix: "App bot grant error:", err });
  }
});

integrationRouter.post("/clients/:clientId/logo", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const file = await runSingleLogoUpload(req);
    if (!file) {
      refuse(res, 400, { code: "invalid_input", error: "No logo file provided" });
      return;
    }
    // Rendered (and refused if bad or too slow) before the transaction, so no
    // image is decoded while the App's row is locked (#proj-apps:#164).
    const rendered = await renderIntegrationLogo(file.buffer, { decodeKey: imageDecodeKey({ uploaderType: "user", uploaderId: req.userId }) });
    // The logo IS every bound bot's avatar (all servers): one transaction, so
    // the logo and the bots never disagree; the bots re-read after commit.
    const written = await getDb().transaction(async (tx) => {
      const logo = await oauthService.updateOAuthClientLogo({
        serverId: req.serverId!,
        clientId: req.params.clientId,
        logo: rendered,
        actorUserId: req.userId!,
      }, { executor: tx });
      if (!logo) return null;
      const bots = await agentService.syncAppBotAvatarsToLogo(tx, { clientId: logo.client.id, logoUrl: logo.client.logoUrl });
      return { ...logo, bots };
    });
    if (!written) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    // Committed: only now is the replaced logo object unreferenced.
    oauthService.deleteStaleIntegrationLogo(written.staleLogoStorageKey);
    const updated = written.client;
    for (const bot of written.bots) broadcastAgentUpdated(req, bot.serverId, bot.agentId);
    // Respond with the install-joined editor row (same shape as GET /clients):
    // the bare update result drops botGrant/installationId, and the editor
    // replaces its row with the response — it would lose the grant state on
    // every unrelated save, and show a stale grant after a disable cascade.
    const editorRow = await oauthService.getOAuthClientWithInstallState(req.serverId!, updated.id);
    res.json(editorRow ?? updated);
  } catch (err) {
    if (handleLogoUploadError(err, res)) return;
    sendJsonServerError(req, res, { error: "Failed to upload OAuth client logo", logPrefix: "Upload OAuth client logo error:", err });
  }
});

integrationRouter.delete("/clients/:clientId/logo", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    // Clearing the logo clears every bound bot's avatar: same transaction and
    // refresh rule as the upload above.
    const written = await getDb().transaction(async (tx) => {
      const logo = await oauthService.clearOAuthClientLogo({
        serverId: req.serverId!,
        clientId: req.params.clientId,
        actorUserId: req.userId!,
      }, { executor: tx });
      if (!logo) return null;
      const bots = await agentService.syncAppBotAvatarsToLogo(tx, { clientId: logo.client.id, logoUrl: null });
      return { ...logo, bots };
    });
    if (!written) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    // Committed: only now is the removed logo object unreferenced.
    oauthService.deleteStaleIntegrationLogo(written.staleLogoStorageKey);
    const updated = written.client;
    for (const bot of written.bots) broadcastAgentUpdated(req, bot.serverId, bot.agentId);
    // Respond with the install-joined editor row (same shape as GET /clients):
    // the bare update result drops botGrant/installationId, and the editor
    // replaces its row with the response — it would lose the grant state on
    // every unrelated save, and show a stale grant after a disable cascade.
    const editorRow = await oauthService.getOAuthClientWithInstallState(req.serverId!, updated.id);
    res.json(editorRow ?? updated);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to clear OAuth client logo", logPrefix: "Clear OAuth client logo error:", err });
  }
});

// The App's monochrome rail icon (#proj-apps:#152): who may, and the audit,
// exactly as the logo above. It is no bot's avatar, so no bot changes with it.
integrationRouter.post("/clients/:clientId/monochrome-icon", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const file = await runSingleLogoUpload(req, "icon");
    if (!file) {
      refuse(res, 400, { code: "invalid_input", error: "No icon file provided" });
      return;
    }
    // Rendered before the transaction, as the logo above.
    const icon = await renderMonochromeIcon(file.buffer, { decodeKey: imageDecodeKey({ uploaderType: "user", uploaderId: req.userId }) });
    const written = await oauthService.updateOAuthClientMonochromeIcon({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      icon,
      actorUserId: req.userId!,
    });
    if (!written) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    // Committed: only now is the replaced icon object unreferenced.
    oauthService.deleteStaleIntegrationLogo(written.staleMonochromeIconStorageKey);
    const editorRow = await oauthService.getOAuthClientWithInstallState(req.serverId!, written.client.id);
    res.json(editorRow ?? written.client);
  } catch (err) {
    if (handleLogoUploadError(err, res, "icon")) return;
    sendJsonServerError(req, res, { error: "Failed to upload App monochrome icon", logPrefix: "Upload App monochrome icon error:", err });
  }
});

integrationRouter.delete("/clients/:clientId/monochrome-icon", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const written = await oauthService.clearOAuthClientMonochromeIcon({
      serverId: req.serverId!,
      clientId: req.params.clientId,
      actorUserId: req.userId!,
    });
    if (!written) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    // Committed: only now is the removed icon object unreferenced.
    oauthService.deleteStaleIntegrationLogo(written.staleMonochromeIconStorageKey);
    const editorRow = await oauthService.getOAuthClientWithInstallState(req.serverId!, written.client.id);
    res.json(editorRow ?? written.client);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to clear App monochrome icon", logPrefix: "Clear App monochrome icon error:", err });
  }
});

integrationRouter.delete("/clients/:clientId", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    // The App's bots (all servers) fall back to the generated avatar in the
    // same transaction, before the delete (the installation cascade unlinks
    // them), and re-read after commit; its logo object is deleted after commit.
    const written = await getDb().transaction(async (tx) => {
      const client = await oauthService.lockDeletableOAuthClient(tx, {
        serverId: req.serverId!,
        clientId: req.params.clientId,
      });
      if (!client) return null;
      const bots = await agentService.syncAppBotAvatarsToLogo(tx, { clientId: client.id, logoUrl: null });
      const deleted = await oauthService.deleteLockedOAuthClient(tx, client, {
        serverId: req.serverId!,
        deletedByUserId: req.userId!,
      });
      return { ...deleted, bots };
    });
    if (!written) {
      refuse(res, 404, { code: "APP_NOT_FOUND", error: "OAuth client not found" });
      return;
    }
    oauthService.deleteStaleIntegrationLogo(written.staleLogoStorageKey);
    oauthService.deleteStaleIntegrationLogo(written.staleMonochromeIconStorageKey);
    for (const bot of written.bots) broadcastAgentUpdated(req, bot.serverId, bot.agentId);
    await announceRemovedAppBots(req, written.removedBots);
    emitAgentsInvalidatedToJointRooms(req.app.get("io"), written.jointInvalidations);
    // The tasks its Bots had claimed are unclaimed now. Not awaited: one read
    // each, and it never throws.
    void broadcastTasksUpdated(req.app.get("io"), written.releasedTaskIds, "app bot uninstalled");
    res.json(written.client);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to delete OAuth client", logPrefix: "Delete OAuth client error:", err });
  }
});

/**
 * Agent access by an app is managed by server owners/admins and by the
 * agent's own creator.
 */
async function canManageAgentAccess(
  req: Request,
  agent: { creatorType: string | null; creatorId: string | null; assistantOwnerUserId: string | null } | null,
): Promise<boolean> {
  return (await agentAccessAuthority(req, agent)) !== null;
}

/**
 * canManageAgentAccess with who the person acts as (#proj-apps:#102): `admin`
 * with manageExternalAuth here, else `creator` (the agent's creator, or a
 * personal assistant's owner); null when they may not manage it. A creator
 * does not reopen an owner/admin's block (oauthService.AgentAccessBlockedByAdminError).
 * The rule (agentAppAccessActingAs) is the one `agentAccess.switchableAgentIds` reports.
 */
async function agentAccessAuthority(
  req: Request,
  agent: { creatorType: string | null; creatorId: string | null; assistantOwnerUserId: string | null } | null,
): Promise<{ actingAs: oauthService.AgentAppActingAs; role: ServerRole } | null> {
  // Role read fresh (not the request's cached one): a removed or demoted member
  // loses this at once, the same as for the capability path.
  const role = await getActorServerRoleInServer(req.serverId!, "user", req.userId!);
  if (!role) return null;
  const actingAs = agentAppAccessActingAs(role, req.userId!, agent ?? { creatorType: null, creatorId: null, assistantOwnerUserId: null });
  return actingAs ? { actingAs, role } : null;
}

/** 403 for a creator turning on an agent an owner/admin turned off; false for anything else. */
function sendAgentAccessBlockedByAdmin(res: Response, err: unknown): boolean {
  if (!(err instanceof oauthService.AgentAccessBlockedByAdminError)) return false;
  refuse(res, 403, { code: err.code, error: err.message });
  return true;
}

integrationRouter.post("/requests/:requestId/approve", async (req, res) => {
  try {
    const authority = await agentAccessAuthority(req, await oauthService.getAgentForAccessRequest(req.serverId!, req.params.requestId));
    if (!authority) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    if (await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), "Confirm it's you with your second step before approving this app's access.")) return;
    const remember = !!req.body?.remember;
    const result = await oauthService.approveAccessRequest({
      serverId: req.serverId!,
      requestId: req.params.requestId,
      resolvedByUserId: req.userId!,
      remember,
      actingAs: authority.actingAs,
      actorRole: authority.role,
    });
    res.json(result);
  } catch (err: any) {
    if (sendAgentAccessBlockedByAdmin(res, err)) return;
    if (err instanceof oauthService.AgentScopeNotApprovedError) {
      // refusal-ok: top-level unapprovedScopes lists the scopes the installation has not approved; refuse() writes no top-level fields
      res.status(409).json({ error: err.message, code: "scope_not_approved", unapprovedScopes: err.unapprovedScopes });
      return;
    }
    const message = err?.message || "Failed to approve request";
    if (message.includes("not found")) {
      refuse(res, 404, { code: "not_found", error: message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to approve integration request", logPrefix: "Approve integration request error:", err });
  }
});

integrationRouter.post("/requests/:requestId/deny", async (req, res) => {
  try {
    if (!await canManageAgentAccess(req, await oauthService.getAgentForAccessRequest(req.serverId!, req.params.requestId))) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const updated = await oauthService.denyAccessRequest({
      serverId: req.serverId!,
      requestId: req.params.requestId,
      resolvedByUserId: req.userId!,
    });
    if (!updated) {
      refuse(res, 404, { code: "not_found", error: "Access request not found" });
      return;
    }
    res.json(updated);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to deny integration request", logPrefix: "Deny integration request error:", err });
  }
});

integrationRouter.post("/grants/:grantId/revoke", async (req, res) => {
  try {
    const authority = await agentAccessAuthority(req, await oauthService.getAgentForGrant(req.serverId!, req.params.grantId));
    if (!authority) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage integrations" });
      return;
    }
    const updated = await oauthService.revokeGrant({
      serverId: req.serverId!,
      grantId: req.params.grantId,
      revokedByUserId: req.userId!,
      actingAs: authority.actingAs,
      actorRole: authority.role,
    });
    if (!updated) {
      refuse(res, 404, { code: "not_found", error: "Grant not found" });
      return;
    }
    res.json(updated);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to revoke integration grant", logPrefix: "Revoke integration grant error:", err });
  }
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The agent in the active server, or null after answering 404. */
async function loadAgentInServer(req: Request, res: Response) {
  const agentId = String(req.params.agentId);
  if (!UUID_RE.test(agentId)) {
    refuse(res, 404, { code: "agent_not_found", error: "Agent not found" });
    return null;
  }
  const [agent] = await getDb().select({
    id: agents.id,
    serverId: agents.serverId,
    creatorType: agents.creatorType,
    creatorId: agents.creatorId,
    assistantOwnerUserId: agents.assistantOwnerUserId,
  }).from(agents).where(and(eq(agents.id, agentId), isNull(agents.deletedAt))).limit(1);
  if (!agent || agent.serverId !== req.serverId) {
    refuse(res, 404, { code: "agent_not_found", error: "Agent not found" });
    return null;
  }
  return agent;
}

/**
 * The agent when the caller may see its private surfaces (its creator, or a
 * server owner/admin), else null after answering 404/403.
 */
async function loadInspectableAgent(req: Request, res: Response): Promise<{ id: string } | null> {
  const agent = await loadAgentInServer(req, res);
  if (!agent) return null;
  const role = await getActorServerRoleInServer(req.serverId!, "user", req.userId!);
  if (!role || !roleCanInspectAgentPrivateSurfaces(role, req.userId!, agent)) {
    refuse(res, 403, { code: "insufficient_role", error: "Only the agent's creator and server owners and admins can view its app events" });
    return null;
  }
  return agent;
}

// Events connected apps sent to this agent, newest first (Agent panel).
integrationRouter.get("/agents/:agentId/events", async (req, res) => {
  try {
    const agent = await loadInspectableAgent(req, res);
    if (!agent) return;
    const { clientId, before, limit } = req.query;
    if (clientId !== undefined && (typeof clientId !== "string" || !(UUID_RE.test(clientId) || clientId === SYSTEM_ASSISTANT_APP))) {
      refuse(res, 400, { code: "invalid_input", error: "clientId must be an app id" });
      return;
    }
    let cursor: { createdAt: Date; id: string } | undefined;
    if (before !== undefined) {
      cursor = typeof before === "string" ? decodeAgentAppEventCursor(before) ?? undefined : undefined;
      if (!cursor) {
        refuse(res, 400, { code: "invalid_input", error: "before must be a cursor returned by this endpoint" });
        return;
      }
    }
    let pageSize: number | undefined;
    if (limit !== undefined) {
      pageSize = typeof limit === "string" && /^\d+$/.test(limit) ? Number(limit) : Number.NaN;
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > AGENT_APP_EVENTS_MAX_LIMIT) {
        refuse(res, 400, { code: "invalid_input", error: `limit must be an integer from 1 to ${AGENT_APP_EVENTS_MAX_LIMIT}` });
        return;
      }
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await listAgentAppEvents({ agentId: agent.id, clientId, before: cursor, limit: pageSize }));
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to load agent app events", logPrefix: "List agent app events error:", err });
  }
});

integrationRouter.get("/agents/:agentId/events/:eventId", async (req, res) => {
  try {
    const agent = await loadInspectableAgent(req, res);
    if (!agent) return;
    const event = await getAgentAppEvent({ agentId: agent.id, eventId: req.params.eventId });
    if (!event) {
      refuse(res, 404, { code: "not_found", error: "Event not found" });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.json(event);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to load agent app event", logPrefix: "Read agent app event error:", err });
  }
});

// Apps the caller may grant to this agent (picker for the on-behalf grant).
integrationRouter.get("/agents/:agentId/grantable-apps", async (req, res) => {
  try {
    const agent = await loadAgentInServer(req, res);
    if (!agent) return;
    if (!await canManageAgentAccess(req, agent)) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the agent's creator and server owners and admins can grant app access" });
      return;
    }
    res.json({ apps: await oauthService.listGrantableAgentApps(req.serverId!) });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to load grantable apps", logPrefix: "List grantable agent apps error:", err });
  }
});

// A person grants an app access to this agent without the agent asking.
integrationRouter.post("/agents/:agentId/grants", async (req, res) => {
  try {
    const agent = await loadAgentInServer(req, res);
    if (!agent) return;
    const authority = await agentAccessAuthority(req, agent);
    if (!authority) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the agent's creator and server owners and admins can grant app access" });
      return;
    }
    const { clientId, scopes } = req.body ?? {};
    if (typeof clientId !== "string" || !UUID_RE.test(clientId)) {
      refuse(res, 400, { code: "invalid_input", error: "clientId must be an app id" });
      return;
    }
    const result = await oauthService.grantAgentAccessOnBehalf({
      serverId: req.serverId!,
      agentId: agent.id,
      clientId,
      scopes,
      grantedByUserId: req.userId!,
      actingAs: authority.actingAs,
      actorRole: authority.role,
    });
    res.status(result.created ? 201 : 200).json(result);
  } catch (err) {
    if (sendAgentAccessBlockedByAdmin(res, err)) return;
    if (err instanceof oauthService.AgentAccessGrantError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to grant app access", logPrefix: "Grant agent app access error:", err });
  }
});

// One agent's switch for one App (#proj-apps:#102): on grants it every scope
// the installation approved, off revokes its grants and tokens and keeps the
// App from granting itself again. Who may: as for granting and revoking
// (canManageAgentAccess); the agent's creator does not reopen what an owner or
// admin turned off.
integrationRouter.put("/agents/:agentId/apps/:clientId", async (req, res) => {
  try {
    const agent = await loadAgentInServer(req, res);
    if (!agent) return;
    const authority = await agentAccessAuthority(req, agent);
    if (!authority) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the agent's creator and server owners and admins can turn an app on or off for an agent" });
      return;
    }
    const enabled: unknown = req.body?.enabled;
    if (typeof enabled !== "boolean") {
      refuse(res, 400, { code: "invalid_input", error: "enabled must be a boolean" });
      return;
    }
    const result = await oauthService.setAgentAppAccess({
      serverId: req.serverId!,
      agentId: agent.id,
      clientId: req.params.clientId,
      enabled,
      actorUserId: req.userId!,
      actingAs: authority.actingAs,
      actorRole: authority.role,
    });
    res.json(result);
  } catch (err) {
    if (sendAgentAccessBlockedByAdmin(res, err)) return;
    if (err instanceof oauthService.AgentAccessGrantError) {
      refuse(res, err.status, { code: err.status === 404 ? "not_found" : "invalid_input", error: err.message });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to change the agent's app access", logPrefix: "Set agent app access error:", err });
  }
});

/** Changing an installation's range to `all` without the second step (as installing). */
const AGENT_ACCESS_ALL_SECOND_FACTOR_ERROR = "Confirm it's you with your second step before opening this app to every agent.";

/** The range change's answer: which agents turn off, stay on, turn on, stay off (agent ids). */
function installAgentAccessPreviewView(preview: oauthService.InstallAgentAccessPreview) {
  return {
    installationId: preview.installationId,
    clientId: preview.clientId,
    currentMode: preview.currentMode,
    mode: preview.mode,
    turningOff: preview.turningOff,
    stayingOn: preview.stayingOn,
    turningOn: preview.turningOn,
    stayingOff: preview.stayingOff,
  };
}

function parseAgentIdList(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string" || !UUID_RE.test(id))) return undefined;
  return (raw as string[]).map((id) => id.toLowerCase());
}

// Which agents an installation opens to (#proj-apps:#102). The same server
// permission as installing and uninstalling the App (manageIntegrations).
// GET previews a change (`?mode=all|selected`); PUT makes it, confirming the
// agents the preview listed: towards `selected` the ones that turn off and stay
// on, towards `all` the ones that turn on and stay off. A change in either set
// since then is a 409 with the fresh preview. A change writes no block.
integrationRouter.get("/installs/:installId/agent-access", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can change which agents an installed app reaches" });
      return;
    }
    const mode = req.query.mode;
    if (!isAppAgentAccessMode(mode)) {
      refuse(res, 400, { code: "invalid_input", error: `mode must be one of: ${APP_AGENT_ACCESS_MODES.join(", ")}` });
      return;
    }
    const preview = await oauthService.previewInstallAgentAccess({ serverId: req.serverId!, installId: req.params.installId, mode });
    if (!preview) {
      refuse(res, 404, { code: "installation_not_found", error: "Installation not found" });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.json(installAgentAccessPreviewView(preview));
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to preview the installation's agent access", logPrefix: "Preview install agent access error:", err });
  }
});

integrationRouter.put("/installs/:installId/agent-access", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "manageIntegrations")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can change which agents an installed app reaches" });
      return;
    }
    const mode: unknown = req.body?.mode;
    if (!isAppAgentAccessMode(mode)) {
      refuse(res, 400, { code: "invalid_input", error: `mode must be one of: ${APP_AGENT_ACCESS_MODES.join(", ")}` });
      return;
    }
    const rawExpected: unknown = req.body?.expected;
    const expectedBody = rawExpected && typeof rawExpected === "object" && !Array.isArray(rawExpected)
      ? rawExpected as Record<string, unknown>
      : null;
    const keys = mode === "selected" ? ["turningOff", "stayingOn"] as const : ["turningOn", "stayingOff"] as const;
    const expected: oauthService.InstallAgentAccessExpectation = {};
    for (const key of keys) {
      const ids = parseAgentIdList(expectedBody?.[key]);
      if (!ids) {
        refuse(res, 400, {
          code: "invalid_input",
          error: `expected.${keys[0]} and expected.${keys[1]} must list the agent ids the preview (GET with mode=${mode}) showed`,
        });
        return;
      }
      expected[key] = ids;
    }
    // Opening the App to every agent widens what it reaches, as an install
    // does: the same second step. Narrowing to selected agents does not.
    const widening = mode === "all";
    if (widening && await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), AGENT_ACCESS_ALL_SECOND_FACTOR_ERROR)) return;
    const role = await getActorServerRoleInServer(req.serverId!, "user", req.userId!);
    const result = await oauthService.setInstallAgentAccess({
      serverId: req.serverId!,
      installId: req.params.installId,
      mode,
      expected,
      actorUserId: req.userId!,
      actorRole: role,
    });
    if (!result) {
      refuse(res, 404, { code: "installation_not_found", error: "Installation not found" });
      return;
    }
    res.json({ ...installAgentAccessPreviewView(result.preview), changed: result.changed });
  } catch (err) {
    if (err instanceof oauthService.InstallAgentAccessChangedError) {
      // refusal-ok: top-level preview is the fresh set to confirm; refuse() writes no top-level fields
      res.status(409).json({ code: err.code, error: err.message, preview: installAgentAccessPreviewView(err.preview) });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to change the installation's agent access", logPrefix: "Set install agent access error:", err });
  }
});

integrationRouter.get("/agents/:agentId", async (req, res) => {
  try {
    if (!await currentUserHasServerCapability(req, "viewAgents")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can view agent integrations" });
      return;
    }

    const db = getDb();
    const [agent] = await db.select({ id: agents.id, serverId: agents.serverId }).from(agents).where(eq(agents.id, req.params.agentId)).limit(1);
    if (!agent || agent.serverId !== req.serverId) {
      refuse(res, 404, { code: "agent_not_found", error: "Agent not found" });
      return;
    }

    const items = await oauthService.getAgentIntegrationsOverview(req.params.agentId);
    res.json(items);
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to load agent integrations", logPrefix: "List agent integrations error:", err });
  }
});
