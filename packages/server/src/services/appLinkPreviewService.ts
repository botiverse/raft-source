import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql, type AnyColumn } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type DatabaseExecutor } from "../db";
import { agents, integrationAuditEvents, oauthClients, oauthClientInstalls, oauthAppLinkPreviews, oauthLinkPreviewDeclines, oauthUserConsents, servers, serverMembers, users, type AppLinkPreviewSuspendReason } from "../db/schema";
import { actionEndpointAllowState, isOwnServerOfLocalApp } from "./linkCardExecuteEligibility";
import { isApprovedOfficialAppClient } from "./officialAppAutoInstallService";
import { appHosts } from "../platform/links";
import { appLinkPreviewOrigins, appLinkPreviewRegistrationSchema, appLinkPreviewResponseSchema, appLinkReadUrls, matchesAppPreview, takeLinkCardObjectRef, DEFAULT_APP_LINK_PREVIEW_VERSIONS, type AppLinkPreview, type AppLinkPreviewPrompt, type AppLinkPreviewRevision, type AppLinkPreviewVersion, type LinkCardObjectKeySha256 } from "@botiverse/raft-shared/src/appLinkPreview";
import { linkCardObjectKeySha256, recordLinkCardReaders } from "./linkCardReaders";
import { previewHttp, type PreviewHttp } from "./appLinkPreviewHttp";
import { validateOAuthScopesForClient } from "./oauthService";
import { createAccountLoginGateChecker } from "./oauthAccountLogin";
import { marketplaceReviewApplies, nextActionEndpointState } from "./appActionEndpointPolicy";
import { hasOfficialAppRegistryEntry } from "./officialAppAutoInstallService";
import { oidcIssuer, signAppLinkPreviewAssertion } from "./oidcService";
import { currentDate } from "@botiverse/raft-shared";
import { recordIntegrationAuditEvent } from "./integrationAuditService";
import { announcePermissionUpdatesChanged, announcePermissionUpdatesForApp } from "./listChangedRealtime";
import { auditCardEncryptionKeyRemoved } from "./appCardEncryptionKeyService";
import { recordTraceEvent } from "../tracing/semanticTrace";
import { listOAuthClientKeys } from "./oauthClientKeys";
import { UUID_RE } from "../lib/messageId";

let http: PreviewHttp = previewHttp;
export function __setPreviewHttpForTests(value: PreviewHttp | null) {
  if (process.env.NODE_ENV !== "test") throw new Error("Preview transport hooks are test-only");
  http = value ?? previewHttp;
}
/** The preview transport (previewHttp, or the test substitute). */
export const previewTransport = (): PreviewHttp => http;
export class AppLinkPreviewConfigError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export type RegisteredAppLinkPreview = typeof oauthAppLinkPreviews.$inferSelect;

type RegisteringClient = Pick<typeof oauthClients.$inferSelect, "id" | "clientId" | "serverId">;

export { nextActionEndpointState };

// Domain proof freshness. A registration whose proof is older than
// SOFT_TTL is rechecked in the background when it is used, and by the sweep
// worker; past HARD_TTL without a successful proof it gets no assertions.
// RETRY spaces proof fetches for one registration across all instances.
export const LINK_PREVIEW_PROOF_SOFT_TTL_MS = 24 * 3600_000;
export const LINK_PREVIEW_PROOF_HARD_TTL_MS = 72 * 3600_000;
export const LINK_PREVIEW_PROOF_RETRY_MS = 10 * 60_000;
export type { AppLinkPreviewSuspendReason };

/** A registration took an App that had declared version 2 back to `[1]`. Only the App, never its URLs. */
export const LINK_PREVIEW_VERSION_2_DROPPED_EVENT = "server.link_preview.version_2_dropped";

export type OriginProof = "match" | "mismatch" | "unavailable";
/** What the domain file answered and, on a match, which of the App's ids it named. */
type ProvenOrigin = { proof: "match"; provedClientKey: string } | { proof: "mismatch" | "unavailable" };
/**
 * Fetches `${origin}/.well-known/raft-link-preview.json`. "mismatch": a JSON
 * reply that does not name this App (another client_id, or none). "unavailable":
 * no usable reply (DNS, TLS, status, content type, size, timeout, invalid JSON).
 * The file may name the App's current id or any alias (RFC 084 §4).
 */
export async function proveOrigin(origin: string, client: { id: string; clientId: string; serverId?: string | null }): Promise<ProvenOrigin> {
  let proof: unknown;
  try {
    proof = await http(`${origin}/.well-known/raft-link-preview.json`, undefined, undefined, { context: { appId: client.id, serverId: client.serverId ?? null } });
  } catch { return { proof: "unavailable" }; }
  if (!proof || typeof proof !== "object" || !("client_id" in proof) || typeof proof.client_id !== "string") return { proof: "mismatch" };
  const named = proof.client_id;
  return (await listOAuthClientKeys(client)).includes(named) ? { proof: "match", provedClientKey: named } : { proof: "mismatch" };
}

/**
 * The client id a Raft-started link-preview or card-action request names: the
 * one the App last proved in its domain file (RFC 084 §4), so a rename changes
 * nothing for the App until it updates that file.
 */
export function linkPreviewAudienceKey(entry: { config: { provedClientKey: string | null }; app: { key: string } }): string {
  return entry.config.provedClientKey ?? entry.app.key;
}

export async function registerAppLinkPreview(client: RegisteringClient, raw: unknown): Promise<RegisteredAppLinkPreview> {
  const parsed = appLinkPreviewRegistrationSchema.safeParse(raw);
  if (!parsed.success) throw new AppLinkPreviewConfigError("Invalid link preview registration");
  // Both URLs are compared and stored in their WHATWG form, so
  // `https://a.example:443/cb` and `https://a.example/cb` are one registration.
  // The declared preview versions are stored sorted. They apply at once, also
  // for a published App: unlike action_endpoint they never wait for
  // marketplace review (Tenny, #proj-apps), so they stay in `config` and never
  // go through nextActionEndpointState.
  // Additional origins are stored sorted (a set: their order means nothing).
  const { action_endpoint: rawActionEndpoint = null, preview_versions: previewVersions = DEFAULT_APP_LINK_PREVIEW_VERSIONS, additional_origins: additionalOrigins = [], ...rawConfig } = parsed.data;
  const config = {
    ...rawConfig, endpoint: canonicalUrl(rawConfig.endpoint), previewVersions: [...previewVersions].sort((a, b) => a - b), additionalOrigins: [...additionalOrigins].sort(),
  };
  const requestedActionEndpoint = rawActionEndpoint === null ? null : canonicalUrl(rawActionEndpoint);
  if (config.endpoint.length > 2000 || (requestedActionEndpoint?.length ?? 0) > 2000) throw new AppLinkPreviewConfigError("Invalid link preview registration");
  // An App cannot claim arbitrary URLs merely by changing its metadata. Every
  // origin is proven, and one that does not prove refuses the whole PUT (it
  // replaces the registration, so dropping an origin quietly would leave a
  // deploy script believing it registered); the message names an additional
  // origin that failed, the App's own.
  // fanout-ok: at most four origins (`origin` and up to three additional ones), each one proof fetch and one key read.
  const proofs = await Promise.all(appLinkPreviewOrigins(config).map((origin) => proveOrigin(origin, client)));
  const proven = proofs[0]!;
  if (proven.proof !== "match") throw new AppLinkPreviewConfigError(proofError(proven.proof));
  for (const [i, origin] of config.additionalOrigins.entries()) {
    const proof = proofs[i + 1]!;
    if (proof.proof !== "match") throw new AppLinkPreviewConfigError(`${proofError(proof.proof)}: ${origin}`);
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await saveRegistration(client, config, requestedActionEndpoint, proven.provedClientKey);
    } catch (error) {
      const code = (error as { cause?: { code?: string }; code?: string }).cause?.code ?? (error as { code?: string }).code;
      // Another registration of this origin committed while this one ran
      // (23505), or two Apps moving onto each other's origins deadlocked
      // (40P01): one fresh attempt sees the committed row and replaces it.
      if ((code === "23505" || code === "40P01") && attempt === 0) continue;
      // Never name the holder.
      if (code === "23505") throw new AppLinkPreviewConfigError("This origin is already registered", 409);
      throw error;
    }
  }
}

function proofError(proof: "mismatch" | "unavailable"): string {
  return proof === "mismatch" ? "Domain ownership proof did not match this App" : "Domain ownership proof could not be fetched";
}

type RegistrationConfig = Pick<RegisteredAppLinkPreview, "origin" | "additionalOrigins" | "endpoint" | "paths" | "previewVersions">;

async function saveRegistration(client: RegisteringClient, config: RegistrationConfig, requestedActionEndpoint: string | null, provedClientKey: string): Promise<RegisteredAppLinkPreview> {
  return getDb().transaction(async (tx) => {
    // The App's own row is locked FOR NO KEY UPDATE, which does two things.
    // Publish status is read here, not from the request's earlier read: a
    // publish approval (which locks this row FOR UPDATE) can land during the
    // proof fetch, and its review must then apply. And registrations from the
    // same App serialize, so two concurrent first registrations cannot both
    // insert and fail on the origin unique index. Foreign-key checks (KEY
    // SHARE) on the row are not blocked.
    const [app] = await tx.select({ appType: oauthClients.appType, publishStatus: oauthClients.publishStatus })
      .from(oauthClients).where(eq(oauthClients.id, client.id)).for("no key update");
    if (!app) throw new AppLinkPreviewConfigError("App not found", 404);
    // Reviewed when published, or once the App has an official registry
    // entry: official no longer needs the App published (#proj-apps:#71).
    const reviewed = marketplaceReviewApplies(app) || await hasOfficialAppRegistryEntry(client.id, tx);
    // An origin is held by one App, as `origin` or as an additional origin.
    // The unique index covers `origin` alone, so each origin this registration
    // names is locked (sorted, so two registrations never wait on each other
    // in a cycle) before the takeover below looks for its holder.
    const origins = appLinkPreviewOrigins(config);
    for (const origin of [...origins].sort()) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`link-preview-origin:${origin}`}, 0))`);
    let [existing] = await tx.select().from(oauthAppLinkPreviews).where(eq(oauthAppLinkPreviews.clientId, client.id)).for("update");
    const now = currentDate();
    // This request just proved every origin.
    const proven = { verifiedAt: now, lastCheckedAt: now, provedClientKey, proofFailedOrigin: null };
    const takeover = await takeOverOrigins(tx, client, origins);
    if (!existing) {
      // First registration. The lock above already serializes this App's
      // registrations; as a fallback, if a row for it appears anyway, the
      // insert waits for it and does nothing, and that row is then locked and
      // compared below like any repeat registration.
      const [inserted] = await tx.insert(oauthAppLinkPreviews)
        .values({ clientId: client.id, ...config, ...firstActionColumns(requestedActionEndpoint, config.origin, reviewed), ...proven })
        .onConflictDoNothing({ target: oauthAppLinkPreviews.clientId }).returning();
      if (inserted) {
        await auditRegistration(tx, client, inserted.pendingActionEndpoint !== null, { takeover });
        // An allow kept from an earlier registration may not match this endpoint (Approve update, RFC 076 §17).
        if (inserted.actionEndpoint !== null) await announcePermissionUpdatesForApp(tx, client.id);
        return inserted;
      }
      [existing] = await tx.select().from(oauthAppLinkPreviews).where(eq(oauthAppLinkPreviews.clientId, client.id)).for("update");
      if (!existing) throw new AppLinkPreviewConfigError("Link preview registration changed concurrently", 409);
    }
    const action = nextActionEndpointState({
      origin: config.origin,
      requested: requestedActionEndpoint,
      live: canonicalUrl(existing.actionEndpoint),
      pending: canonicalUrl(existing.pendingActionEndpoint),
      reviewed,
    });
    const actionColumns = {
      actionEndpoint: action.live,
      pendingActionEndpoint: action.pending,
      pendingActionEndpointRequestedAt: action.pending
        ? (action.requestedReview ? now : existing.pendingActionEndpointRequestedAt ?? now)
        : null,
      actionEndpointRejectReason: action.requestedReview ? null : existing.actionEndpointRejectReason,
    };
    // The revision voids every outstanding card handle, so only a change in
    // force moves it (Tenny 2108c37c): a repeat registration, from a deploy
    // script say, must be harmless. A pending endpoint is not in force.
    // Stored URLs are compared in canonical form too; one stored before
    // canonicalization is rewritten below without moving the revision.
    // Lifting a suspension is a change in force.
    // The declared preview versions are deliberately not in force (Tenny,
    // #proj-apps): they change which request version a read sends, not what
    // an outstanding handle can execute, so a change is stored and audited
    // under the same revision. To have it move the revision, add
    // `&& samePreviewVersions(existing.previewVersions, config.previewVersions)`
    // to sameInForce. So are the additional origins (#proj-apps:#159): a
    // handle's link is matched again live on every prepare, execute and
    // status, so one on an origin removed here stops there.
    const suspended = existing.suspendedAt !== null;
    const sameInForce = !suspended && existing.origin === config.origin && canonicalUrl(existing.endpoint) === config.endpoint
      && samePaths(existing.paths, config.paths) && canonicalUrl(existing.actionEndpoint) === actionColumns.actionEndpoint;
    if (sameInForce && samePreviewVersions(existing.previewVersions, config.previewVersions) && sameOrigins(existing.additionalOrigins, config.additionalOrigins)
      && existing.endpoint === config.endpoint && existing.actionEndpoint === actionColumns.actionEndpoint
      && existing.pendingActionEndpoint === actionColumns.pendingActionEndpoint
      && existing.pendingActionEndpointRequestedAt?.getTime() === actionColumns.pendingActionEndpointRequestedAt?.getTime()
      && existing.actionEndpointRejectReason === actionColumns.actionEndpointRejectReason) {
      // Only the proof time is refreshed: no revision move, no audit.
      const [refreshed] = await tx.update(oauthAppLinkPreviews).set(proven).where(eq(oauthAppLinkPreviews.clientId, client.id)).returning();
      return refreshed!;
    }
    const [saved] = await tx.update(oauthAppLinkPreviews).set({
      ...config, ...actionColumns, ...proven, suspendedAt: null, suspendedReason: null,
      revision: sameInForce ? existing.revision : randomUUID() as AppLinkPreviewRevision, updatedAt: now,
    }).where(eq(oauthAppLinkPreviews.clientId, client.id)).returning();
    await auditRegistration(tx, client, action.requestedReview, { takeover, resumed: suspended });
    // A Server that allowed the endpoint before now has it to approve again (RFC 076 §17).
    if (existing.actionEndpoint !== saved!.actionEndpoint) await announcePermissionUpdatesForApp(tx, client.id);
    // A PUT replaces the registration, so one that leaves preview_versions out
    // takes the App off version 2 without any error: later reads are read-only
    // version 1 cards, with no buttons or block placement (Tenny, #proj-apps:#47
    // 8e0fa8d8).
    if (existing.previewVersions.includes(2) && !config.previewVersions.includes(2)) recordTraceEvent(LINK_PREVIEW_VERSION_2_DROPPED_EVENT, { app_id: client.id });
    return saved!;
  });
}

/**
 * An origin is held by another App, but this request's proof names this App:
 * the well-known file holds one client_id, so the holder cannot prove it now.
 * A holder's `origin` takes its registration with it: deleted (that voids its
 * card handles; no revision move is needed) and audited `taken_over`. A
 * holder's additional origin is only removed from its list (`origin_taken_over`):
 * its own origin still proves, and the list is not in force. The audit events
 * share one correlation id; none names the other App. Returns that id, or null
 * when nothing was taken over. The caller holds each origin's advisory lock.
 */
async function takeOverOrigins(tx: DatabaseExecutor, client: RegisteringClient, origins: readonly string[]): Promise<string | null> {
  const correlationId = randomUUID();
  let took = false;
  for (const origin of origins) {
    const [holder] = await tx.select({ clientId: oauthAppLinkPreviews.clientId, serverId: oauthClients.serverId, clientKey: oauthClients.clientId })
      .from(oauthAppLinkPreviews)
      .innerJoin(oauthClients, eq(oauthClients.id, oauthAppLinkPreviews.clientId))
      .where(and(eq(oauthAppLinkPreviews.origin, origin), ne(oauthAppLinkPreviews.clientId, client.id)))
      .for("update", { of: oauthAppLinkPreviews });
    if (holder) {
      took = true;
      const [deleted] = await tx.delete(oauthAppLinkPreviews).where(eq(oauthAppLinkPreviews.clientId, holder.clientId)).returning({ kid: oauthAppLinkPreviews.cardEncryptionKid });
      // No endpoint left: nothing for Approve update to re-allow (RFC 076 §17).
      await announcePermissionUpdatesForApp(tx, holder.clientId);
      await auditLinkPreviewChange(tx, holder, "taken_over", { correlationId });
      // Its card encryption key (RFC 086 §5.2) went with the registration.
      if (deleted?.kid) {
        await auditCardEncryptionKeyRemoved(tx, { client: { id: holder.clientId, clientId: holder.clientKey, serverId: holder.serverId }, kid: deleted.kid, reason: "taken_over", byApp: false, correlationId });
      }
    }
    for (const holder of await removeAdditionalOrigin(tx, origin, { exceptClientId: client.id })) {
      took = true;
      await auditLinkPreviewChange(tx, holder, "origin_taken_over", { correlationId, metadata: { origin } });
    }
  }
  return took ? correlationId : null;
}

/**
 * Removes `origin` from the additional origins of every registration that
 * lists it (but `exceptClientId`'s), keeping their revision. Returns those Apps.
 */
async function removeAdditionalOrigin(tx: DatabaseExecutor, origin: string, options: { exceptClientId?: string; clientId?: string }) {
  const removed = await tx.update(oauthAppLinkPreviews)
    .set({ additionalOrigins: sql`array_remove(${oauthAppLinkPreviews.additionalOrigins}, ${origin}::text)`, updatedAt: currentDate() })
    .where(and(
      sql`${oauthAppLinkPreviews.additionalOrigins} @> ARRAY[${origin}::text]`,
      options.exceptClientId ? ne(oauthAppLinkPreviews.clientId, options.exceptClientId) : undefined,
      options.clientId ? eq(oauthAppLinkPreviews.clientId, options.clientId) : undefined,
    ))
    .returning({ clientId: oauthAppLinkPreviews.clientId });
  if (!removed.length) return [];
  return tx.select({ clientId: oauthClients.id, serverId: oauthClients.serverId, clientKey: oauthClients.clientId })
    .from(oauthClients).where(inArray(oauthClients.id, removed.map((row) => row.clientId)));
}

/** An `app.updated` audit of a change Raft made to an App's registration (not the App's own request). Never names an origin of another App. */
async function auditLinkPreviewChange(
  tx: DatabaseExecutor,
  app: { clientId: string; serverId: string; clientKey: string },
  linkPreview: "taken_over" | "origin_taken_over" | "origin_removed",
  options: { correlationId?: string; metadata?: Record<string, string> } = {},
) {
  await recordIntegrationAuditEvent({ serverId: app.serverId, clientId: app.clientId, eventType: "app.updated", outcome: "success", source: "api",
    actor: { type: "system" }, target: { type: "app", id: app.clientId }, correlationId: options.correlationId ?? null,
    metadata: { changedFields: ["linkPreview"], clientKey: app.clientKey, linkPreview, ...options.metadata } }, tx);
}

/** The WHATWG serialization (`new URL(x).href`): default port dropped, host lowercased. */
function canonicalUrl(url: string): string;
function canonicalUrl(url: string | null): string | null;
function canonicalUrl(url: string | null): string | null {
  return url === null ? null : new URL(url).href;
}

/** Both lists are stored sorted and without duplicates. */
function samePreviewVersions(a: readonly AppLinkPreviewVersion[], b: readonly AppLinkPreviewVersion[]): boolean {
  return a.length === b.length && a.every((version, i) => version === b[i]);
}

/** Additional origins are stored sorted and without duplicates. */
function sameOrigins(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((origin, i) => origin === b[i]);
}

/** Path lists compare as sets: matching does not depend on their order. */
function samePaths(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((path, i) => path === right[i]);
}

function firstActionColumns(requested: string | null, origin: string, reviewed: boolean) {
  const action = nextActionEndpointState({ origin, requested, live: null, pending: null, reviewed });
  return {
    actionEndpoint: action.live,
    pendingActionEndpoint: action.pending,
    pendingActionEndpointRequestedAt: action.pending ? currentDate() : null,
    actionEndpointRejectReason: null,
  };
}

async function auditRegistration(tx: DatabaseExecutor, client: RegisteringClient, requestedReview: boolean, change: { takeover?: string | null; resumed?: boolean } = {}) {
  await recordIntegrationAuditEvent({ serverId: client.serverId, clientId: client.id, eventType: "app.updated", outcome: "success", source: "api",
    actor: { type: "system" }, requester: { type: "app", id: client.id }, target: { type: "app", id: client.id }, correlationId: change.takeover ?? null,
    metadata: { changedFields: ["linkPreview"], clientKey: client.clientId, ...(change.takeover ? { takeover: true } : {}), ...(change.resumed ? { linkPreview: "resumed" } : {}) } }, tx);
  if (requestedReview) {
    await recordIntegrationAuditEvent({ serverId: client.serverId, clientId: client.id, eventType: "app.action_endpoint_requested", outcome: "success", source: "api",
      actor: { type: "system" }, requester: { type: "app", id: client.id }, subject: { type: "app", id: client.id }, target: { type: "app", id: client.id },
      metadata: { clientKey: client.clientId } }, tx);
  }
}

export async function deleteAppLinkPreview(client: Pick<typeof oauthClients.$inferSelect, "id" | "clientId" | "serverId">) {
  await getDb().transaction(async (tx) => {
    const [deleted] = await tx.delete(oauthAppLinkPreviews).where(eq(oauthAppLinkPreviews.clientId, client.id)).returning({ kid: oauthAppLinkPreviews.cardEncryptionKid });
    // No endpoint left: nothing for Approve update to re-allow (RFC 076 §17).
    if (deleted) await announcePermissionUpdatesForApp(tx, client.id);
    await recordIntegrationAuditEvent({ serverId: client.serverId, clientId: client.id, eventType: "app.updated", outcome: "success", source: "api",
      actor: { type: "system" }, requester: { type: "app", id: client.id }, target: { type: "app", id: client.id }, metadata: { changedFields: ["linkPreview"], clientKey: client.clientId } }, tx);
    // The card encryption key (RFC 086 §5.2) lives on the registration.
    if (deleted?.kid) await auditCardEncryptionKeyRemoved(tx, { client, kid: deleted.kid, reason: "registration_deleted", byApp: true });
  });
}

/**
 * The App's action endpoint as a Server's admins read it (RFC 076 §4, §17):
 * on the App's own Server, its review state too (the review itself is decided
 * in App Admin, through public.app_admin_decide_action_endpoint_review,
 * #proj-apps task #19); on a Server it is actively installed on, the endpoint
 * and that installation's card-button state. Null for an App with no
 * link-preview registration, or one neither from nor installed on `serverId`.
 */
export async function getActionEndpointState(clientId: string, serverId: string) {
  if (!UUID_RE.test(clientId) || !UUID_RE.test(serverId)) return null;
  const [row] = await getDb().select({
    preview: oauthAppLinkPreviews, appServerId: oauthClients.serverId, appType: oauthClients.appType, clientKey: oauthClients.clientId,
    installation: {
      id: oauthClientInstalls.id, allowedActionEndpoint: oauthClientInstalls.allowedActionEndpoint,
      actionsAllowedAt: oauthClientInstalls.actionsAllowedAt, actionsOffAt: oauthClientInstalls.actionsOffAt,
    },
  }).from(oauthAppLinkPreviews)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthAppLinkPreviews.clientId))
    .leftJoin(oauthClientInstalls, and(eq(oauthClientInstalls.clientId, oauthClients.id), eq(oauthClientInstalls.serverId, serverId),
      eq(oauthClientInstalls.status, "active")))
    .where(eq(oauthAppLinkPreviews.clientId, clientId));
  if (!row) return null;
  const source = row.appServerId.toLowerCase() === serverId.toLowerCase();
  if (!source && !row.installation) return null;
  const app = { serverId: row.appServerId, appType: row.appType };
  const ownServer = isOwnServerOfLocalApp(app, serverId);
  const lastSwitch = await latestCardButtonsChange(clientId, serverId,
    ownServer ? ["app.link_card_actions_on", "app.link_card_actions_off", "app.link_card_actions_confirmed"] : ["app.link_card_actions_allowed"]);
  return {
    source,
    appType: row.appType,
    official: await isApprovedOfficialAppClient(clientId),
    origin: row.preview.origin,
    /** The registration's other origins (sorted), whose links it previews too. */
    additionalOrigins: row.preview.additionalOrigins,
    /** The paths under `origin` the App previews, as it registered them (read-only: the App's registration sets them). */
    paths: row.preview.paths,
    live: row.preview.actionEndpoint,
    pending: row.preview.pendingActionEndpoint,
    requestedAt: row.preview.pendingActionEndpointRequestedAt,
    rejectReason: row.preview.actionEndpointRejectReason,
    suspended: row.preview.suspendedAt !== null,
    /** When the registration last changed (the default-on own-Server buttons' legacy `confirmed_at`, absent a switch). */
    updatedAt: row.preview.updatedAt,
    /** Which §17 rule decides here: a server_local App's own Server, or an allow on this Server's installation. */
    mode: ownServer ? "own_server" as const : "allow" as const,
    installation: row.installation,
    /** The latest switch (own Server: on, off, or the old confirmation) or allow (elsewhere) here, and who made it. */
    lastChange: lastSwitch,
  };
}

/** Who did something to an App's card buttons, as the admin read names them. */
export type CardButtonsPerson = { type: "human" | "agent"; id: string; name: string };
type CardButtonsEvent = "app.link_card_actions_confirmed" | "app.link_card_actions_allowed" | "app.link_card_actions_withdrawn" | "app.link_card_actions_on" | "app.link_card_actions_off";

/**
 * The latest of these card-button events for the App on this Server: the
 * audit is the record of who changed them, no column. `by` is null when the
 * person's or agent's account is gone.
 */
async function latestCardButtonsChange(clientId: string, serverId: string, eventTypes: CardButtonsEvent[]):
  Promise<{ eventType: CardButtonsEvent; at: Date; by: CardButtonsPerson | null } | null> {
  const [event] = await getDb().select({ eventType: integrationAuditEvents.eventType, at: integrationAuditEvents.createdAt, actorType: integrationAuditEvents.actorType, actorId: integrationAuditEvents.actorId })
    .from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, clientId), eq(integrationAuditEvents.serverId, serverId), inArray(integrationAuditEvents.eventType, eventTypes)))
    .orderBy(desc(integrationAuditEvents.createdAt))
    .limit(1);
  if (!event) return null;
  return { eventType: event.eventType as CardButtonsEvent, at: event.at, by: await cardButtonsPerson(event.actorType, event.actorId) };
}

async function cardButtonsPerson(actorType: string, actorId: string | null): Promise<CardButtonsPerson | null> {
  if (!actorId) return null;
  if (actorType === "human") {
    const [person] = await getDb().select({ name: users.name, displayName: users.displayName }).from(users).where(eq(users.id, actorId)).limit(1);
    return person ? { type: "human", id: actorId, name: person.displayName || person.name } : null;
  }
  if (actorType === "agent") {
    const [agent] = await getDb().select({ name: agents.name, displayName: agents.displayName }).from(agents)
      .where(and(eq(agents.id, actorId), isNull(agents.deletedAt))).limit(1);
    return agent ? { type: "agent", id: actorId, name: agent.displayName || agent.name } : null;
  }
  return null;
}

export type ActionEndpointState = NonNullable<Awaited<ReturnType<typeof getActionEndpointState>>>;

/**
 * An App's card buttons on the reading Server (RFC 076 §17), for the Card
 * buttons section of its page; null for an approved official App (§4 decides,
 * nothing to switch) or one with no active installation here. `state`, so a
 * screen draws one case without inferring it:
 * - `own_server` (a server_local App on its own Server; on by default):
 *   `no_endpoint`, `off` (switched off), `suspended` (on, but the
 *   registration is suspended: its domain proof failed or names another App),
 *   `on`;
 * - `allow` (any other Server it is installed on, or a shared or published
 *   App's own): `no_endpoint`, `pending_review` (its only endpoint waits for
 *   marketplace review: nothing to allow yet), `not_allowed`,
 *   `endpoint_changed` (the allowed endpoint is not the one in force:
 *   approved only in Approve update), `suspended`, `allowed`.
 * `changedAt` / `changedBy`: own_server, when and by whom it was last
 * switched (null: never, it is on by default); allow, when and by whom the
 * allow in place was made.
 */
export type CardButtonsView = {
  mode: "own_server" | "allow";
  state: "no_endpoint" | "off" | "suspended" | "on" | "pending_review" | "not_allowed" | "endpoint_changed" | "allowed";
  inForce: boolean;
  actionEndpoint: string | null;
  pendingActionEndpoint: string | null;
  allowedActionEndpoint: string | null;
  changedAt: Date | null;
  changedBy: CardButtonsPerson | null;
};

export function cardButtonsView(state: ActionEndpointState): CardButtonsView | null {
  const { installation, live, pending, suspended, lastChange } = state;
  if (state.official || !installation) return null;
  if (state.mode === "own_server") {
    const off = installation.actionsOffAt !== null;
    const view = live === null ? "no_endpoint" as const : off ? "off" as const : suspended ? "suspended" as const : "on" as const;
    const switched = lastChange && lastChange.eventType !== "app.link_card_actions_confirmed" ? lastChange : null;
    return {
      mode: "own_server", state: view, inForce: view === "on", actionEndpoint: live, pendingActionEndpoint: pending, allowedActionEndpoint: null,
      changedAt: off ? installation.actionsOffAt : switched?.at ?? null, changedBy: switched?.by ?? null,
    };
  }
  const allowed = installation.allowedActionEndpoint;
  const allowState = actionEndpointAllowState({ live, pending, allowed });
  const view = allowState === "allowed" && suspended ? "suspended" as const : allowState;
  return {
    mode: "allow", state: view, inForce: view === "allowed", actionEndpoint: live, pendingActionEndpoint: pending, allowedActionEndpoint: allowed,
    changedAt: allowed === null ? null : installation.actionsAllowedAt, changedBy: allowed === null ? null : lastChange?.by ?? null,
  };
}

/** Who changes a Server's card-button setting: a person or an agent the caller found to hold manageIntegrations there. */
export type CardButtonsActor = { type: "human" | "agent"; id: string };

export type CardButtonsChangeResult =
  | { kind: "changed"; mode: "own_server" | "allow" }
  | { kind: "not_found" }
  | { kind: "no_action_endpoint" }
  | { kind: "endpoint_changed"; actionEndpoint: string | null }
  /**
   * The App changed the endpoint this installation allowed
   * (`endpoint_changed`): that is approved only in Approve update, bound to the
   * endpoint shown there (RFC 076 §17, #wg-apps-ux:#35), never allowed again
   * here. Nothing written; withdrawing still works.
   */
  | { kind: "approve_update_required" }
  /**
   * An agent's allow of an endpoint other than the one last allowed on this
   * installation (kept through a withdraw, `last_allowed_action_endpoint`):
   * a person approves it (#wg-apps-ux:#36). Nothing written, no audit. A
   * person's allow, or an agent's of the endpoint last allowed, is unchanged.
   */
  | { kind: "person_approval_required" }
  /** The endpoint sent is a change still waiting for marketplace review: only the reviewed one in force can be allowed. */
  | { kind: "pending_review" }
  /**
   * An approved official App: §4 decides its buttons everywhere, so an allow
   * here would do nothing now and would start working, undecided, the day it
   * stopped being official. Refused, nothing written.
   */
  | { kind: "official" };

/**
 * Lets the App's card buttons act on `serverId` (RFC 076 §17), sending the
 * endpoint in force exactly as the caller was shown it: anything else is
 * `endpoint_changed` (or `pending_review`, for a change waiting for review),
 * nothing written, so what is allowed is what was seen.
 * - On a server_local App's own Server: switches them back on (clears
 *   `actions_off_at`); from then on they follow the App's endpoint.
 * - Anywhere else it is actively installed: binds this installation's allow
 *   to that endpoint, the first time only. An allow the App's endpoint change
 *   left behind (`endpoint_changed`) is `approve_update_required` whatever
 *   was sent: Approve update re-allows it (updateAppInstallationGrant).
 *   An agent's allow on an installation allowed before (withdrawn since) of
 *   an endpoint other than the one last allowed there is
 *   `person_approval_required`, whatever was sent: a person allows it.
 * The caller checks the actor holds manageIntegrations on `serverId`. One
 * transaction: the installation row FOR UPDATE (execute holds it FOR SHARE
 * while it decides), the change, the audit. Allowing what is allowed (or
 * switching on what is on) writes nothing.
 */
export async function allowCardButtons(input: { clientId: string; serverId: string; actor: CardButtonsActor; actionEndpoint: string }): Promise<CardButtonsChangeResult> {
  return getDb().transaction(async (tx) => {
    const row = await lockCardButtonsInstallation(tx, input.clientId, input.serverId);
    if (!row) return { kind: "not_found" } as const;
    if (await isApprovedOfficialAppClient(input.clientId, tx, { forShare: true })) return { kind: "official" } as const;
    const { live, pending } = row;
    if (row.mode === "allow" && actionEndpointAllowState({ live, pending, allowed: row.installation.allowedActionEndpoint }) === "endpoint_changed") {
      return { kind: "approve_update_required" } as const;
    }
    // Before the comparison with what was sent, as above: an old or stale URL
    // gets this answer too, never a hint to allow the new one.
    if (row.mode === "allow" && input.actor.type === "agent" && requiresPersonApproval(row.installation, live)) {
      return { kind: "person_approval_required" } as const;
    }
    if (live !== input.actionEndpoint) {
      if (pending !== null && pending === input.actionEndpoint) return { kind: "pending_review" } as const;
      return live === null ? { kind: "no_action_endpoint" } as const : { kind: "endpoint_changed", actionEndpoint: live } as const;
    }
    if (row.mode === "own_server") {
      if (row.installation.actionsOffAt !== null) {
        await tx.update(oauthClientInstalls).set({ actionsOffAt: null, updatedAt: sql`clock_timestamp()` }).where(eq(oauthClientInstalls.id, row.installation.id));
        await recordCardButtonsAudit(tx, row, input, "app.link_card_actions_on");
      }
      return { kind: "changed", mode: row.mode } as const;
    }
    // Only the first allow gets here (not_allowed): endpoint_changed was refused above.
    if (row.installation.allowedActionEndpoint === null) {
      await tx.update(oauthClientInstalls).set({
        allowedActionEndpoint: live, lastAllowedActionEndpoint: live, actionsAllowedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
      })
        .where(eq(oauthClientInstalls.id, row.installation.id));
      await recordCardButtonsAudit(tx, row, input, "app.link_card_actions_allowed", live);
      // Approve update shows the allow (action_endpoint.allowed).
      announcePermissionUpdatesChanged([input.serverId]);
    }
    return { kind: "changed", mode: row.mode } as const;
  });
}

/**
 * An agent may allow (with no allow in place) only what was allowed on this
 * installation last, or anything when nothing ever was: a changed endpoint is
 * a person's to approve (#wg-apps-ux:#36). No endpoint in force: nothing to
 * approve (the allow answers `no_action_endpoint`).
 */
function requiresPersonApproval(installation: { allowedActionEndpoint: string | null; lastAllowedActionEndpoint: string | null }, live: string | null) {
  const last = installation.lastAllowedActionEndpoint;
  return installation.allowedActionEndpoint === null && live !== null && last !== null && last !== live;
}

/**
 * The reverse (same caller rules, same lock, audited): on a server_local
 * App's own Server, switches its card buttons off (`actions_off_at`, a time,
 * never a URL); anywhere else, withdraws this installation's allow. Its
 * buttons only open links again, on cards already shown too. It records the
 * endpoint it withdraws as `last_allowed_action_endpoint`: an agent's later
 * allow of another one needs a person. Nothing to undo: writes nothing.
 */
export async function withdrawCardButtons(input: { clientId: string; serverId: string; actor: CardButtonsActor }): Promise<CardButtonsChangeResult> {
  return getDb().transaction(async (tx) => {
    const row = await lockCardButtonsInstallation(tx, input.clientId, input.serverId);
    if (!row) return { kind: "not_found" } as const;
    if (row.mode === "own_server") {
      if (row.installation.actionsOffAt === null) {
        await tx.update(oauthClientInstalls).set({ actionsOffAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` }).where(eq(oauthClientInstalls.id, row.installation.id));
        await recordCardButtonsAudit(tx, row, input, "app.link_card_actions_off");
      }
      return { kind: "changed", mode: row.mode } as const;
    }
    const allowed = row.installation.allowedActionEndpoint;
    if (allowed !== null) {
      // The withdraw records what it ends: an allow written by any writer
      // (an older image during a rolling deploy writes only the allow) is
      // the one an agent may allow back, and no other.
      await tx.update(oauthClientInstalls).set({
        allowedActionEndpoint: null, lastAllowedActionEndpoint: allowed, actionsAllowedAt: null, updatedAt: sql`clock_timestamp()`,
      }).where(eq(oauthClientInstalls.id, row.installation.id));
      await recordCardButtonsAudit(tx, row, input, "app.link_card_actions_withdrawn", allowed);
      // An endpoint_changed waiting in Approve update is gone with the allow.
      announcePermissionUpdatesChanged([input.serverId]);
    }
    return { kind: "changed", mode: row.mode } as const;
  });
}

/**
 * The App's active installation on `serverId` FOR UPDATE (its own Server's
 * row for a server_local App: the source installation), with the App and its
 * registration's endpoints. Null when the App has no link-preview
 * registration or no active installation there.
 */
async function lockCardButtonsInstallation(tx: DatabaseExecutor, clientId: string, serverId: string) {
  if (!UUID_RE.test(clientId) || !UUID_RE.test(serverId)) return null;
  const [installation] = await tx.select({
    id: oauthClientInstalls.id, allowedActionEndpoint: oauthClientInstalls.allowedActionEndpoint, actionsOffAt: oauthClientInstalls.actionsOffAt,
    lastAllowedActionEndpoint: oauthClientInstalls.lastAllowedActionEndpoint,
  }).from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.clientId, clientId), eq(oauthClientInstalls.serverId, serverId), eq(oauthClientInstalls.status, "active")))
    .for("update");
  if (!installation) return null;
  const [registration] = await tx.select({
    live: oauthAppLinkPreviews.actionEndpoint, pending: oauthAppLinkPreviews.pendingActionEndpoint,
    appServerId: oauthClients.serverId, appType: oauthClients.appType, clientKey: oauthClients.clientId,
  }).from(oauthAppLinkPreviews)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthAppLinkPreviews.clientId))
    .where(eq(oauthAppLinkPreviews.clientId, clientId))
    .for("share", { of: oauthAppLinkPreviews });
  if (!registration) return null;
  const mode = isOwnServerOfLocalApp({ serverId: registration.appServerId, appType: registration.appType }, serverId) ? "own_server" as const : "allow" as const;
  return { clientId, clientKey: registration.clientKey, live: registration.live, pending: registration.pending, mode, installation };
}

async function recordCardButtonsAudit(
  tx: DatabaseExecutor,
  row: { clientId: string; clientKey: string },
  input: { serverId: string; actor: CardButtonsActor },
  eventType: Exclude<CardButtonsEvent, "app.link_card_actions_confirmed">,
  actionEndpoint?: string,
) {
  await recordIntegrationAuditEvent({
    serverId: input.serverId, clientId: row.clientId, eventType, outcome: "success", source: input.actor.type === "agent" ? "cli" : "web",
    actor: input.actor, target: { type: "app", id: row.clientId },
    metadata: { clientKey: row.clientKey, ...(actionEndpoint === undefined ? {} : { actionEndpoint }) },
  }, tx);
}

/**
 * Stops a registration's callbacks until its origin proves again. In one
 * transaction: lock the row, mark it suspended, move the revision (which voids
 * outstanding card handles and pending action status) and audit. Consent and
 * grants are untouched. Already suspended: writes nothing and returns false.
 * `provenBefore`: the proof time the failed check saw; a newer successful
 * proof (a re-registration, say) wins over it. `failedOrigin`: the origin whose
 * proof failed, recorded (`proof_failed_origin`) and named in the audit.
 */
export async function suspendAppLinkPreview(clientId: string, reason: AppLinkPreviewSuspendReason, options: { provenBefore?: Date; failedOrigin?: string } = {}): Promise<boolean> {
  return changeSuspension(clientId, reason, options);
}

/** Lifts a suspension the same way (new revision, audit). Not suspended: writes nothing and returns false. */
export async function resumeAppLinkPreview(clientId: string): Promise<boolean> {
  return changeSuspension(clientId, null);
}

async function changeSuspension(clientId: string, reason: AppLinkPreviewSuspendReason | null, options: { provenBefore?: Date; failedOrigin?: string } = {}): Promise<boolean> {
  const { provenBefore, failedOrigin } = options;
  return getDb().transaction(async (tx) => {
    const [row] = await tx.select({
      suspendedAt: oauthAppLinkPreviews.suspendedAt, suspendedReason: oauthAppLinkPreviews.suspendedReason, verifiedAt: oauthAppLinkPreviews.verifiedAt,
      serverId: oauthClients.serverId, clientKey: oauthClients.clientId,
    }).from(oauthAppLinkPreviews)
      .innerJoin(oauthClients, eq(oauthClients.id, oauthAppLinkPreviews.clientId))
      .where(eq(oauthAppLinkPreviews.clientId, clientId))
      .for("update", { of: oauthAppLinkPreviews });
    if (!row || (row.suspendedAt !== null) === (reason !== null)) return false;
    if (reason && provenBefore && row.verifiedAt.getTime() > provenBefore.getTime()) return false;
    await tx.update(oauthAppLinkPreviews).set({
      suspendedAt: reason ? currentDate() : null, suspendedReason: reason, revision: randomUUID() as AppLinkPreviewRevision, updatedAt: currentDate(),
      proofFailedOrigin: failedOrigin ?? sql`${oauthAppLinkPreviews.proofFailedOrigin}`,
    }).where(eq(oauthAppLinkPreviews.clientId, clientId));
    await recordIntegrationAuditEvent({ serverId: row.serverId, clientId, eventType: "app.updated", outcome: "success", source: "system",
      actor: { type: "system" }, target: { type: "app", id: clientId },
      metadata: { changedFields: ["linkPreview"], clientKey: row.clientKey, linkPreview: reason ? "suspended" : "resumed", reason: reason ?? row.suspendedReason,
        ...(failedOrigin ? { origin: failedOrigin } : {}) } }, tx);
    return true;
  });
}

/**
 * Removes one of the App's additional origins whose proof says it is no
 * longer the App's (`proof_mismatch`), or that another registration holds as
 * its `origin` (`origin_elsewhere`: that one wins). The revision stays; audited
 * `origin_removed`, naming the App's own origin. Only while the list still has it.
 */
async function dropAdditionalOrigin(clientId: string, origin: string, reason: "proof_mismatch" | "origin_elsewhere"): Promise<void> {
  await getDb().transaction(async (tx) => {
    for (const app of await removeAdditionalOrigin(tx, origin, { clientId })) {
      await auditLinkPreviewChange(tx, app, "origin_removed", { metadata: { reason, origin } });
    }
  });
}

export type AppLinkPreviewRecheck = { proof: OriginProof; suspensionChanged: boolean };

/**
 * Rechecks one registration's domain proof, every origin of it. Only the
 * caller that claims the row (advances last_checked_at, at most once per
 * RETRY across instances) fetches; others get null.
 * - An additional origin another registration holds as its `origin` is
 *   dropped first, unfetched: that registration wins (a row an older replica
 *   wrote during a deploy, or a bug; matching already ignores it).
 * - An additional origin whose file names another App is dropped (Tenny,
 *   #proj-apps:#159): the rest keep serving.
 * - The primary origin naming another App: suspend now (`proof_mismatch`).
 * - Otherwise any origin with no usable reply: keep serving until HARD_TTL,
 *   then suspend (`proof_unavailable`); the first such origin is recorded
 *   (`proof_failed_origin`) for the App's readback.
 * - Every origin left matches: refresh verified_at, clear the failed origin
 *   and lift a suspension.
 */
export async function recheckAppLinkPreview(clientId: string): Promise<AppLinkPreviewRecheck | null> {
  const now = currentDate();
  const [claimed] = await getDb().update(oauthAppLinkPreviews).set({ lastCheckedAt: now })
    .where(and(eq(oauthAppLinkPreviews.clientId, clientId), or(isNull(oauthAppLinkPreviews.lastCheckedAt),
      lt(oauthAppLinkPreviews.lastCheckedAt, new Date(now.getTime() - LINK_PREVIEW_PROOF_RETRY_MS)))))
    .returning({ origin: oauthAppLinkPreviews.origin, additionalOrigins: oauthAppLinkPreviews.additionalOrigins, verifiedAt: oauthAppLinkPreviews.verifiedAt });
  if (!claimed) return null;
  const [app] = await getDb().select({ id: oauthClients.id, clientId: oauthClients.clientId, serverId: oauthClients.serverId }).from(oauthClients).where(eq(oauthClients.id, clientId));
  if (!app) return null;
  const elsewhere = await originsHeldAsPrimary(claimed.additionalOrigins);
  for (const origin of elsewhere) await dropAdditionalOrigin(clientId, origin, "origin_elsewhere");
  const additional = claimed.additionalOrigins.filter((origin) => !elsewhere.has(origin));
  // fanout-ok: at most four origins (`origin` and up to three additional ones), each one proof fetch and one key read.
  const [primary, ...others] = await Promise.all([claimed.origin, ...additional].map((origin) => proveOrigin(origin, app)));
  for (const [i, origin] of additional.entries()) if (others[i]!.proof === "mismatch") await dropAdditionalOrigin(clientId, origin, "proof_mismatch");
  const kept = additional.filter((_, i) => others[i]!.proof !== "mismatch");
  if (primary!.proof === "mismatch") {
    return { proof: "mismatch", suspensionChanged: await suspendAppLinkPreview(clientId, "proof_mismatch", { provenBefore: claimed.verifiedAt, failedOrigin: claimed.origin }) };
  }
  const unavailable = primary!.proof === "unavailable" ? claimed.origin : additional.find((_, i) => others[i]!.proof === "unavailable");
  if (primary!.proof === "match" && unavailable === undefined) {
    // Only the origins that were fetched count as proven: a registration
    // changed meanwhile to another origin, or to an additional one not
    // fetched here, waits for its own proof.
    const [proven] = await getDb().update(oauthAppLinkPreviews).set({ verifiedAt: currentDate(), provedClientKey: primary!.provedClientKey, proofFailedOrigin: null })
      .where(and(eq(oauthAppLinkPreviews.clientId, clientId), eq(oauthAppLinkPreviews.origin, claimed.origin), containedIn(oauthAppLinkPreviews.additionalOrigins, kept)))
      .returning({ suspendedAt: oauthAppLinkPreviews.suspendedAt });
    return { proof: "match", suspensionChanged: proven?.suspendedAt ? await resumeAppLinkPreview(clientId) : false };
  }
  const failedOrigin = unavailable ?? claimed.origin;
  if (!provenWithin(claimed.verifiedAt, LINK_PREVIEW_PROOF_HARD_TTL_MS, now)) {
    return { proof: "unavailable", suspensionChanged: await suspendAppLinkPreview(clientId, "proof_unavailable", { provenBefore: claimed.verifiedAt, failedOrigin }) };
  }
  // Still serving: the App's readback names the origin to fix or remove.
  await getDb().update(oauthAppLinkPreviews).set({ proofFailedOrigin: failedOrigin })
    .where(and(eq(oauthAppLinkPreviews.clientId, clientId), eq(oauthAppLinkPreviews.verifiedAt, claimed.verifiedAt)));
  return { proof: "unavailable", suspensionChanged: false };
}

/** Which of these origins some registration holds as its `origin`. */
async function originsHeldAsPrimary(origins: readonly string[]): Promise<Set<string>> {
  if (!origins.length) return new Set();
  const rows = await getDb().select({ origin: oauthAppLinkPreviews.origin }).from(oauthAppLinkPreviews).where(inArray(oauthAppLinkPreviews.origin, [...origins]));
  return new Set(rows.map((row) => row.origin));
}

/** `column <@ origins`: every element of the text[] column is one of `origins`. */
function containedIn(column: AnyColumn, origins: readonly string[]) {
  return sql`${column} <@ ${textArray(origins)}`;
}
function textArray(values: readonly string[]) {
  return values.length ? sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]` : sql`'{}'::text[]`;
}

/**
 * Registrations the sweep should recheck, oldest attempt first: suspended
 * ones (so they resume once the origin proves again) and active ones past
 * SOFT_TTL, not attempted within RETRY. A hint: the claim decides.
 */
export async function listDueAppLinkPreviewRechecks(limit: number): Promise<string[]> {
  const now = currentDate().getTime();
  const rows = await getDb().select({ clientId: oauthAppLinkPreviews.clientId }).from(oauthAppLinkPreviews)
    .where(and(
      or(isNotNull(oauthAppLinkPreviews.suspendedAt), lt(oauthAppLinkPreviews.verifiedAt, new Date(now - LINK_PREVIEW_PROOF_SOFT_TTL_MS))),
      or(isNull(oauthAppLinkPreviews.lastCheckedAt), lt(oauthAppLinkPreviews.lastCheckedAt, new Date(now - LINK_PREVIEW_PROOF_RETRY_MS))),
    ))
    .orderBy(sql`${oauthAppLinkPreviews.lastCheckedAt} ASC NULLS FIRST`, asc(oauthAppLinkPreviews.clientId))
    .limit(limit);
  return rows.map((row) => row.clientId);
}

export function provenWithin(verifiedAt: Date, ttlMs: number, now: Date): boolean {
  return now.getTime() - verifiedAt.getTime() < ttlMs;
}

// Read-path rechecks run in the background, so a viewer never waits on a
// proof fetch. Only the v1 resolve path starts them: the v2 read path must not
// write (RFC 076) and relies on the sweep, so keep this out of candidates(). One attempt per registration per RETRY from this process; the
// row claim keeps it to one fetch across instances.
const lastRecheckStarted = new Map<string, number>();
const pendingRechecks = new Set<Promise<unknown>>();
function startRecheck(clientId: string, now: Date) {
  const last = lastRecheckStarted.get(clientId);
  if (last !== undefined && now.getTime() - last < LINK_PREVIEW_PROOF_RETRY_MS) return;
  if (lastRecheckStarted.size >= 10_000) {
    for (const [id, at] of lastRecheckStarted) if (now.getTime() - at >= LINK_PREVIEW_PROOF_RETRY_MS) lastRecheckStarted.delete(id);
  }
  lastRecheckStarted.set(clientId, now.getTime());
  // Errors are swallowed and never logged: they can carry the origin.
  const run = recheckAppLinkPreview(clientId).catch(() => null).finally(() => { pendingRechecks.delete(run); });
  pendingRechecks.add(run);
}
export async function __settleAppLinkPreviewRechecksForTests() {
  if (process.env.NODE_ENV !== "test") throw new Error("Preview recheck hooks are test-only");
  while (pendingRechecks.size) await Promise.allSettled([...pendingRechecks]);
  lastRecheckStarted.clear();
}

/** This Server's Apps registered for link previews without version 2: their previews stay read-only version 1 cards. */
export async function appsOnLinkPreviewVersion1(serverId: string): Promise<Set<string>> {
  const rows = await getDb().select({ id: oauthClients.id }).from(oauthAppLinkPreviews)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthAppLinkPreviews.clientId))
    .where(and(eq(oauthClients.serverId, serverId), sql`NOT (2 = ANY(${oauthAppLinkPreviews.previewVersions}))`));
  return new Set(rows.map((row) => row.id));
}

export async function readAppLinkPreview(clientId: string): Promise<RegisteredAppLinkPreview | null> {
  const [value] = await getDb().select().from(oauthAppLinkPreviews).where(eq(oauthAppLinkPreviews.clientId, clientId));
  return value ?? null;
}

/**
 * `sourceInstallation` in the App's link-preview readback (GET and PUT
 * /api/oauth/link-preview, #proj-apps:#115): whether a server_local App's
 * previews and card buttons can show on its own Server, and if not, who must
 * act. They need an active installation there (registeredApps' join, which
 * this does not change); registration alone creates none
 * (docs/raft-app/server-local-installations.md), so without this readback an
 * App's registration looked healthy while nothing showed. `not_applicable`
 * for any other App type: a shared or published App is installed Server by
 * Server, and saving its permissions does not create the installation.
 */
export type LinkPreviewSourceInstallation = {
  state: "active" | "no_installation" | "installation_inactive" | "not_applicable";
  /** Null while `active` or `not_applicable`; otherwise the one sentence the App's developer can act on. */
  message: string | null;
};

type SourceInstallationClient = Pick<typeof oauthClients.$inferSelect, "id" | "serverId" | "appType" | "name">;

export async function readLinkPreviewSourceInstallation(client: SourceInstallationClient): Promise<LinkPreviewSourceInstallation> {
  if (client.appType !== "server_local") return { state: "not_applicable", message: null };
  // Any status: a suspended row says something different from no row.
  const [installation] = await getDb().select({ status: oauthClientInstalls.status }).from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.serverId, client.serverId), eq(oauthClientInstalls.clientId, client.id))).limit(1);
  if (!installation) {
    return { state: "no_installation", message: `Link previews and card buttons are off on this server until an owner or admin saves this App's permissions once (Apps → Yours → ${client.name}). Ask one of them.` };
  }
  if (installation.status !== "active") {
    return { state: "installation_inactive", message: `Link previews and card buttons are off on this server: an owner or admin turned this App off (Apps → Yours → ${client.name}). Ask one of them to turn it back on.` };
  }
  return { state: "active", message: null };
}

/** What a link preview tells an App about its viewer, and so what the viewer's consent must cover. */
export const LINK_PREVIEW_SCOPES = ["openid", "profile"] as const;

/** A consent row covers what a link preview tells the App (jsonb containment, as every preview check reads it). */
export const coversLinkPreviewScopes = (scopes: AnyColumn) => sql`${scopes}::jsonb @> ${JSON.stringify(LINK_PREVIEW_SCOPES)}::jsonb`;

/**
 * RFC 079 D17: a consent or decline row (its `server_id` column) that counts
 * on this Server: the Server's own, or one with no Server, which only an
 * account-mode App holds (oauth_login_row_mode_guard) and which counts on
 * every Server. For reads that find the row by id or with the App's mode in
 * hand; registeredApps reads the two separately.
 */
export const onServerOrEveryServer = (serverIdColumn: AnyColumn, serverId: string) => or(eq(serverIdColumn, serverId), isNull(serverIdColumn));

/**
 * RFC 079 D7: a guest cannot use an account-mode App on that Server (check 2
 * of §5.5), so an account-mode App neither previews nor prompts for a guest
 * viewer there, and a guest cannot answer its prompt: the App never gets a
 * guest's identity for that Server. Server-mode Apps are as before. Reads
 * oauthClients and serverMembers (the viewer's membership of this Server) as
 * joined by the caller.
 */
export const notGuestOfAccountModeApp = () => or(ne(oauthClients.loginMode, "account"), ne(serverMembers.role, "guest"));

// RFC 079 D17: an account-mode App's consent and decline with no Server (one
// per viewer and App) count on every Server. Read beside the per-Server rows.
const accountConsents = alias(oauthUserConsents, "account_consents");
const accountDeclines = alias(oauthLinkPreviewDeclines, "account_declines");

/**
 * The link-preview Apps for these origins that the viewer could see on this
 * Server: enabled, actively installed there, the viewer a member, the App
 * still allowed to ask for the preview scopes. Each row says whether the
 * viewer consented (an active consent covering the preview scopes) and
 * whether they declined.
 */
export type RegisteredApp = {
  config: RegisteredAppLinkPreview;
  /** `serverId` and `appType`: the App's own Server and distribution (RFC 076 §17), not the viewer's. */
  app: {
    id: OAuthClientRow["id"]; name: OAuthClientRow["name"]; key: OAuthClientRow["clientId"]; icon: OAuthClientRow["logoUrl"]; allowedScopes: OAuthClientRow["allowedScopes"];
    serverId: OAuthClientRow["serverId"]; appType: OAuthClientRow["appType"]; loginMode: OAuthClientRow["loginMode"];
  };
  installationId: (typeof oauthClientInstalls.$inferSelect)["id"];
  /** The installation's card-button state on this Server (RFC 076 §17; unreviewedActionsBasis). */
  installation: Pick<typeof oauthClientInstalls.$inferSelect, "allowedActionEndpoint" | "actionsOffAt">;
  serverSlug: (typeof servers.$inferSelect)["slug"];
  serverRole: (typeof serverMembers.$inferSelect)["role"];
  /**
   * The consent that lets previews run here: an account-mode App's consent
   * with no Server (only while the kill switch is on for the viewer), else
   * the consent on this Server (for an account-mode App, one given before it
   * switched, which keeps counting here only).
   */
  consentId: (typeof oauthUserConsents.$inferSelect)["id"] | null;
  /** The decline that stops them: an account-mode App's decline with no Server, else the one on this Server. */
  declineId: (typeof oauthLinkPreviewDeclines.$inferSelect)["id"] | null;
};
type OAuthClientRow = typeof oauthClients.$inferSelect;

export async function registeredApps(serverId: string, userId: string, origins: string[]): Promise<RegisteredApp[]> {
  if (!origins.length) return [];
  const rows = await getDb().select({
    config: oauthAppLinkPreviews,
    app: { id: oauthClients.id, name: oauthClients.name, key: oauthClients.clientId, icon: oauthClients.logoUrl, allowedScopes: oauthClients.allowedScopes,
      serverId: oauthClients.serverId, appType: oauthClients.appType, loginMode: oauthClients.loginMode },
    accountLoginSuspendedAt: oauthClients.accountLoginSuspendedAt,
    installationId: oauthClientInstalls.id,
    installation: { allowedActionEndpoint: oauthClientInstalls.allowedActionEndpoint, actionsOffAt: oauthClientInstalls.actionsOffAt },
    serverSlug: servers.slug, serverRole: serverMembers.role,
    serverConsentId: oauthUserConsents.id, accountConsentId: accountConsents.id,
    serverDeclineId: oauthLinkPreviewDeclines.id, accountDeclineId: accountDeclines.id,
  }).from(oauthAppLinkPreviews)
    .innerJoin(oauthClients, and(eq(oauthClients.id, oauthAppLinkPreviews.clientId), eq(oauthClients.enabled, true)))
    .innerJoin(oauthClientInstalls, and(eq(oauthClientInstalls.clientId, oauthClients.id), eq(oauthClientInstalls.serverId, serverId), eq(oauthClientInstalls.status, "active")))
    .innerJoin(servers, and(eq(servers.id, serverId), isNull(servers.deletedAt)))
    .innerJoin(serverMembers, and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)))
    .leftJoin(oauthUserConsents, and(eq(oauthUserConsents.userId, userId), eq(oauthUserConsents.serverId, serverId), eq(oauthUserConsents.clientId, oauthClients.id),
      isNull(oauthUserConsents.revokedAt), coversLinkPreviewScopes(oauthUserConsents.scopes)))
    .leftJoin(accountConsents, and(eq(oauthClients.loginMode, "account"), eq(accountConsents.userId, userId), isNull(accountConsents.serverId),
      eq(accountConsents.clientId, oauthClients.id), isNull(accountConsents.revokedAt), coversLinkPreviewScopes(accountConsents.scopes)))
    .leftJoin(oauthLinkPreviewDeclines, and(eq(oauthLinkPreviewDeclines.userId, userId), eq(oauthLinkPreviewDeclines.serverId, serverId),
      eq(oauthLinkPreviewDeclines.clientId, oauthClients.id)))
    .leftJoin(accountDeclines, and(eq(oauthClients.loginMode, "account"), eq(accountDeclines.userId, userId), isNull(accountDeclines.serverId),
      eq(accountDeclines.clientId, oauthClients.id)))
    .where(and(
      or(inArray(oauthAppLinkPreviews.origin, origins), sql`${oauthAppLinkPreviews.additionalOrigins} && ${textArray(origins)}`),
      isNull(oauthAppLinkPreviews.suspendedAt), notGuestOfAccountModeApp(),
    ));
  // An origin held as one registration's `origin` and another's additional
  // origin (a row an older replica wrote during a deploy, or a bug) is the
  // first one's (Tenny, #proj-apps:#159): never a coin flip between the two.
  // The recheck drops it from the list; until then matching ignores it.
  const elsewhere = await originsHeldAsPrimary(rows.flatMap((row) => row.config.additionalOrigins.filter((origin) => origins.includes(origin))));
  if (elsewhere.size) for (const row of rows) row.config = { ...row.config, additionalOrigins: row.config.additionalOrigins.filter((origin) => !elsewhere.has(origin)) };
  const allowed = rows.filter((row) => validateOAuthScopesForClient(LINK_PREVIEW_SCOPES, { clientId: row.app.key, allowedScopes: row.app.allowedScopes }).allowed);
  // Global + per-App kill switch gate, evaluated through one function with the
  // global flag memoized once per call across all account-mode Apps.
  const checkGate = createAccountLoginGateChecker(userId, "link_preview_read");
  const result: RegisteredApp[] = [];
  for (const { serverConsentId, accountConsentId, serverDeclineId, accountDeclineId, accountLoginSuspendedAt, ...row } of allowed) {
    if (row.app.loginMode !== "account") {
      result.push({ ...row, consentId: accountConsentId ?? serverConsentId, declineId: accountDeclineId ?? serverDeclineId });
      continue;
    }
    // Only evaluate the account-mode gate when account-mode state actually
    // affects the outcome (an account consent exists, or there is no
    // pre-switch Server consent/decline so a prompt would be offered). A
    // pre-switch Server consent or decline resolves locally without hitting
    // the gate or emitting a false-positive refusal trace/log.
    const needsAccountGate = accountConsentId !== null || (serverConsentId === null && serverDeclineId === null);
    if (!needsAccountGate) {
      result.push({ ...row, consentId: serverConsentId, declineId: accountDeclineId ?? serverDeclineId });
      continue;
    }
    if ((await checkGate({ id: row.app.id, accountLoginSuspendedAt })).allowed) {
      result.push({ ...row, consentId: accountConsentId ?? serverConsentId, declineId: accountDeclineId ?? serverDeclineId });
      continue;
    }
    // Kill switch off for this App or globally: the account consent does not
    // exist, and the App gets no prompt (it could not be answered). Only a
    // consent or decline given on this Server before the switch keeps the App
    // here, as before; a decline for every Server still stops it.
    if (serverConsentId === null && serverDeclineId === null) continue;
    result.push({ ...row, consentId: serverConsentId, declineId: accountDeclineId ?? serverDeclineId });
  }
  return result;
}

// The human must have consented to this App (Login with Raft or the preview
// prompt) on this Server, or once for every Server when the App is in
// account mode (RFC 079 D17) and account-mode login is open for it (neither
// globally off nor per-App suspended), not since revoked, and not declined previews from it. Token expiry does not matter: human tokens live an hour. Viewing a
// message never creates consent or sends identity to an unconnected App.
export const previewable = (row: RegisteredApp) => row.consentId !== null && row.declineId === null;
// A decline hides the prompt as well as the preview.
const promptable = (row: RegisteredApp) => row.consentId === null && row.declineId === null;

export async function candidates(serverId: string, userId: string, origins: string[]): Promise<RegisteredApp[]> {
  return (await registeredApps(serverId, userId, origins)).filter(previewable);
}

/**
 * First-view prompts: one per App the viewer has neither consented to nor
 * declined, on its first matching link, only for a registration proven within
 * HARD_TTL. Raft data only; never calls the App. Shared by the v1 GET and the
 * batched link-card read, so both answer the same prompts.
 */
export function linkPreviewPrompts(urls: readonly string[], apps: readonly RegisteredApp[], now: Date): AppLinkPreviewPrompt[] {
  const prompts: AppLinkPreviewPrompt[] = [];
  for (const url of urls) {
    const entry = apps.find((row) => promptable(row) && provenWithin(row.config.verifiedAt, LINK_PREVIEW_PROOF_HARD_TTL_MS, now) && matchesAppPreview(url, row.config));
    if (entry && !prompts.some((prompt) => prompt.app.id === entry.app.id)) prompts.push({ url, app: { id: entry.app.id, name: entry.app.name, icon: entry.app.icon } });
  }
  return prompts;
}
// Each callback can hold an outbound socket for up to 3 seconds. Bound how
// many one viewer holds at once (per process, like the route limiter); an
// over-budget URL keeps its plain-link fallback.
export const MAX_IN_FLIGHT_CALLBACKS_PER_USER = 6;
const inFlightCallbacks = new Map<string, number>();
/** Runs `run` in one of the viewer's callback slots; null (not run) when all are taken. */
export async function withCallbackSlot<T>(userId: string, run: () => Promise<T>): Promise<T | null> {
  const held = inFlightCallbacks.get(userId) ?? 0;
  if (held >= MAX_IN_FLIGHT_CALLBACKS_PER_USER) return null;
  inFlightCallbacks.set(userId, held + 1);
  try { return await run(); } finally {
    const left = (inFlightCallbacks.get(userId) ?? 1) - 1;
    if (left > 0) inFlightCallbacks.set(userId, left); else inFlightCallbacks.delete(userId);
  }
}
/**
 * The previews for a message's links, and a first-view prompt for each App
 * the viewer has neither consented to nor declined: one per App, on its first
 * matching link. A prompt never calls the App.
 *
 * `appIcons` maps each preview's `url` to the icon Raft stores for the App
 * that rendered it (its `logoUrl`, as in the App listings), or null. Never an
 * image the App sends in the preview. It is a top-level field, not one on each
 * preview, because deployed clients parse each preview strictly and would drop
 * them all over an unknown field. So is `objectKeys`: each preview `url` whose
 * App named its object (`object_ref`) -> that object's key, the
 * `object_key_sha256` a batched read item carries; the viewer is recorded as a
 * recent reader of those objects in the background (linkCardReaders.ts).
 */
export async function resolveAppLinkPreviews(input: { serverId: string; userId: string; content: string; stillVisible: () => Promise<boolean> }): Promise<{ previews: AppLinkPreview[]; prompts: AppLinkPreviewPrompt[]; appIcons: Record<string, string | null>; objectKeys: Record<string, LinkCardObjectKeySha256> }> {
  // Raft's own objects' links (an Artifact's) are not counted toward the three.
  const urls = appLinkReadUrls(input.content, appHosts());
  if (!urls.length) return { previews: [], prompts: [], appIcons: {}, objectKeys: {} };
  const now = currentDate();
  const apps = await registeredApps(input.serverId, input.userId, [...new Set(urls.map((url) => new URL(url).origin))]);
  const found = apps.filter(previewable);
  for (const entry of found) {
    if (!provenWithin(entry.config.verifiedAt, LINK_PREVIEW_PROOF_SOFT_TTL_MS, now)) startRecheck(entry.config.clientId, now);
  }
  // Past HARD_TTL a registration is unverified even before the recheck has
  // written the suspension. It gets no prompt either; only a consented
  // viewer's read starts a recheck, so a prompt never contacts the App.
  const proven = (entry: RegisteredApp) => provenWithin(entry.config.verifiedAt, LINK_PREVIEW_PROOF_HARD_TTL_MS, now);
  const available = found.filter(proven);
  const prompts = linkPreviewPrompts(urls, apps, now);
  // fanout-ok: appLinkReadUrls caps this list at three URLs; each has one callback and bounded authority reads.
  const results = await Promise.all(urls.map(async (url): Promise<{ preview: AppLinkPreview; icon: string | null; objectKey: LinkCardObjectKeySha256 | null } | null> => {
    const matched = available.filter((entry) => matchesAppPreview(url, entry.config));
    if (matched.length !== 1) return null;
    const entry = matched[0];
    try {
      const requestId = randomUUID();
      const assertion = signAppLinkPreviewAssertion({ issuer: oidcIssuer(undefined, entry.serverSlug), clientKey: linkPreviewAudienceKey(entry),
        userId: input.userId, serverId: input.serverId, serverRole: entry.serverRole, installationId: entry.installationId, url, requestId, now: currentDate() });
      const result = await withCallbackSlot(input.userId, () => http(entry.config.endpoint, JSON.stringify({ version: 1, url, request_id: requestId }), assertion,
        { response: "preview", context: { appId: entry.config.clientId, serverId: input.serverId } }));
      // The App's object_ref is taken out before the strict schema reads the answer.
      const { answer, objectRef } = takeLinkCardObjectRef(result);
      const parsed = appLinkPreviewResponseSchema.safeParse(answer);
      if (!parsed.success) return null;
      // A slow callback must not revive disabled/uninstalled/revoked/declined
      // authority or return an old message's preview after an edit/delete/access change.
      // Matched again by the link: an additional origin removed meanwhile keeps the revision.
      const current = await candidates(input.serverId, input.userId, [new URL(url).origin]);
      if (!current.some((v) => v.app.id === entry.app.id && v.installationId === entry.installationId && v.config.revision === entry.config.revision
        && matchesAppPreview(url, v.config) && provenWithin(v.config.verifiedAt, LINK_PREVIEW_PROOF_HARD_TTL_MS, currentDate()))
        || !await input.stillVisible()) return null;
      return { preview: { ...parsed.data, url, appName: entry.app.name }, icon: entry.app.icon, objectKey: objectRef ? linkCardObjectKeySha256(entry.app.id, objectRef) : null };
    } catch { return null; } // Never log callback URL, assertion, body or private response.
  }));
  const rendered = results.filter((value) => value !== null);
  const objectKeys = Object.fromEntries(rendered.flatMap((value) => value.objectKey ? [[value.preview.url, value.objectKey]] : []));
  recordLinkCardReaders({ serverId: input.serverId, viewerId: input.userId, objectKeys: Object.values(objectKeys) });
  return {
    previews: rendered.map((value) => value.preview),
    prompts,
    appIcons: Object.fromEntries(rendered.map((value) => [value.preview.url, value.icon])),
    objectKeys,
  };
}
