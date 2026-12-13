import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  applyManagedMcpOAuthClientPolicy,
  clearClockTimeout,
  currentDate,
  managedMcpOAuthClientPolicy,
  setClockTimeout,
  type ManagedMcpToolCatalogEntry,
  type ManagedMcpOAuthClientInput,
  type ManagedMcpOAuthClientMode,
  type ManagedMcpOAuthClientPolicy,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { recordTraceEvent } from "../tracing/semanticTrace";
import { actorHasServerCapabilityInServer } from "../lib/actorPermissions";
import {
  managedMcpAppAccounts,
  managedMcpAssignments,
  managedMcpCredentials,
  managedMcpOAuthAttempts,
  managedMcpPersonalGrants,
  managedMcpServers,
} from "../db/schema";
import { PERSONAL_ACCOUNT_REFUSAL_MESSAGES, personalSignInRefusal } from "./managedMcpPersonalAccounts";
import {
  decryptManagedMcpSecret,
  encryptManagedMcpSecret,
  ManagedMcpCredentialError,
} from "./managedMcpCredentialService";
import {
  completeManagedMcpOAuth as gatewayCompleteManagedMcpOAuth,
  fetchManagedMcpOAuthUserinfo as gatewayFetchManagedMcpOAuthUserinfo,
  listManagedMcpOAuthTools as gatewayListManagedMcpOAuthTools,
  ManagedMcpGatewayError,
  managedMcpFailureTraceAttrs,
  managedMcpOAuthFailureCategory,
  managedMcpOAuthFailureDetail,
  managedMcpOAuthRefreshRefusedStatus,
  isRefreshTokenRequest,
  networkErrorCode,
  refreshErrorCode,
  startManagedMcpOAuth as gatewayStartManagedMcpOAuth,
  validateManagedMcpEndpoint,
} from "./managedMcpGateway";
import type { McpStoredServerInfo } from "./managedMcpServerSuggestion";
import { nameMcpAppAfterSignIn } from "./managedMcpAppServerName";
import { resolveManagedMcpAccountLabel } from "./managedMcpAccountLabel";
import { normalizeManagedMcpOAuthClient } from "./managedMcpOAuthClient";
import { availableRaftOAuthClientKind, type ManagedMcpRaftOAuthClientKind } from "./managedMcpRaftOAuthClient";
import { requireManagedMcpOAuthClientModeForApp } from "./managedMcpOAuthClientMode";
import { notifyMcpConnectionNeedsSignIn } from "./managedMcpSignInNotice";
import { connectionAudienceMatches } from "./managedMcpConnectionAudience";
import type { McpAccountGrantSummary } from "./managedMcpAccountGrantSummary";
import {
  adoptNewDefaultAsMcpSharedAccount,
  isMcpPersonalAccountTaken,
  linkMcpPersonalAccount,
  mcpAccountModelEnabled,
  MCP_LEGACY_WRITE_MESSAGES,
  type McpLegacyWrite,
} from "./managedMcpAccountModel";
import {
  ManagedMcpOAuthProvider,
  type ManagedMcpIgnoredResourceScopes,
  type ManagedMcpOAuthStorage,
} from "./managedMcpOAuthProvider";
import { OAuthTokensSchema, type OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

const OAUTH_ATTEMPT_TTL_MS = 10 * 60_000;
/** How long a sign-in's browser binding cookie lives: as long as its attempt. */
export const MANAGED_MCP_OAUTH_ATTEMPT_TTL_SECONDS = OAUTH_ATTEMPT_TTL_MS / 1000;
const OAUTH_LEASE_TTL_MS = 60_000;
/**
 * A desktop app sign-in (#proj-desktop:#63) the callback held for the app: the app finishes it
 * within seconds without anyone acting, and some providers' codes live about a minute, so the window
 * is short; it also leaves little time to talk someone into handing over the loopback URL.
 */
export const MANAGED_MCP_APP_COMPLETION_TTL_MS = 2 * 60_000;
/**
 * A `completing` app attempt is given up this long after its window: a completion that claimed it
 * runs at most one credential lease (the token exchange and first tool list happen under it).
 */
export const MANAGED_MCP_APP_COMPLETING_GRACE_MS = OAUTH_LEASE_TTL_MS;
const OAUTH_LEASE_ATTEMPTS = 20;
const OAUTH_LEASE_RETRY_MS = 100;

type CredentialRow = typeof managedMcpCredentials.$inferSelect;
type ServerRow = typeof managedMcpServers.$inferSelect;
const managedMcpServerUpdate = () => getDb().update(managedMcpServers);
type ManagedMcpServerUpdateValues = Parameters<
  ReturnType<typeof managedMcpServerUpdate>["set"]
>[0];

/**
 * Test seam for the provider round-trips of a sign-in (authorization start, code exchange, the
 * first tool listing), matching this package's `__set*ForTests` convention. The real calls need a
 * public HTTPS endpoint; everything around them (rows, attempts, leases, status) is what tests pin.
 */
type ManagedMcpOAuthGateway = {
  start: typeof gatewayStartManagedMcpOAuth;
  complete: typeof gatewayCompleteManagedMcpOAuth;
  listTools: typeof gatewayListManagedMcpOAuthTools;
  userinfo: typeof gatewayFetchManagedMcpOAuthUserinfo;
};
let oauthGatewayOverride: Partial<ManagedMcpOAuthGateway> | null = null;

export function __setManagedMcpOAuthGatewayForTests(gateway: Partial<ManagedMcpOAuthGateway> | null): void {
  oauthGatewayOverride = gateway;
}

const startManagedMcpOAuth: ManagedMcpOAuthGateway["start"] = (...args) =>
  (oauthGatewayOverride?.start ?? gatewayStartManagedMcpOAuth)(...args);
const completeManagedMcpOAuth: ManagedMcpOAuthGateway["complete"] = (...args) =>
  (oauthGatewayOverride?.complete ?? gatewayCompleteManagedMcpOAuth)(...args);
const listManagedMcpOAuthTools: ManagedMcpOAuthGateway["listTools"] = (...args) =>
  (oauthGatewayOverride?.listTools ?? gatewayListManagedMcpOAuthTools)(...args);
const fetchManagedMcpOAuthUserinfo: ManagedMcpOAuthGateway["userinfo"] = (...args) =>
  (oauthGatewayOverride?.userinfo ?? gatewayFetchManagedMcpOAuthUserinfo)(...args);

export class ManagedMcpOAuthError extends Error {
  constructor(
    message: string,
    readonly code:
      | "managed_mcp_oauth_required"
      | "managed_mcp_oauth_invalid_state"
      | "managed_mcp_oauth_busy"
      | "managed_mcp_oauth_persist_failed"
      | "managed_mcp_oauth_connection_not_found"
      | "managed_mcp_oauth_attempt_not_found"
      | "managed_mcp_app_completion_unavailable"
      // An old shared sign-in that would add a shared Connection, make one the default or pin agents,
      // while the Server reads the account model (#wg-apps-ux:#61; 409, MCP_LEGACY_WRITE_MESSAGES).
      | "managed_mcp_legacy_write_retired"
      // A new personal Connection while the person already has their own account on the App (account
      // model: the unique index on managed_mcp_app_accounts; 409).
      | "managed_mcp_account_exists",
  ) {
    super(message);
    this.name = "ManagedMcpOAuthError";
  }
}

function hashState(state: string): string {
  return createHash("sha256").update(state, "utf8").digest("hex");
}

/** SHA-256 hex of a one-time secret (state, launch token, completion code); only hashes are stored. */
export const hashManagedMcpOAuthSecret = hashState;

/**
 * Attempts a new sign-in, a disconnect or an endpoint change cancels: one still at the provider
 * (`pending`) and one whose callback holds the provider's code for the desktop app (`awaiting_app`,
 * #proj-desktop:#63), so the replaced sign-in can no longer be finished. A `completing` one already
 * holds the lease or waits for it; the fresh sign-in fence (`authorizationState`) refuses it there.
 */
export const LIVE_MANAGED_MCP_OAUTH_ATTEMPT_STATUSES = ["pending", "awaiting_app"] as const;

/** What a cancelled or failed attempt keeps: nothing that could still finish or launch it. */
export const VOIDED_MANAGED_MCP_OAUTH_ATTEMPT = {
  status: "failed",
  heldProviderCode: null,
  authorizationUrlEnc: null,
} as const;

function sleep(durationMs: number): Promise<void> {
  return new Promise((resolve) => setClockTimeout(resolve, durationMs));
}

export type ManagedMcpOAuthIntent = NonNullable<typeof managedMcpOAuthAttempts.$inferSelect["intent"]>;
export type ManagedMcpOAuthAttemptRow = typeof managedMcpOAuthAttempts.$inferSelect;

/** What a desktop app sign-in's attempt records at its start (#proj-desktop:#63). */
export interface ManagedMcpOAuthAppAttempt {
  codeChallenge: string;
  /** Built by the server from the requested port; the callback redirects only here. */
  loopbackUrl: string;
  sessionFamilyId: string;
  launchTokenHash: string;
}

/**
 * Records a new pending sign-in and fails the older pending ones it replaces.
 *
 * With a `connectionId` only that Connection's attempts are replaced, so two people authorizing two
 * Connections of one App do not cancel each other. Old-shape attempts (connection_id NULL) are
 * replaced too when they would land on the same row, i.e. when the Connection is the App's default.
 */
export async function replacePendingManagedMcpOAuthAttempt(input: {
  serverId: string;
  userId: string;
  mcpServerId: string;
  configVersion: number;
  state: string;
  connectionId?: string;
  replacesLegacyAttempts?: boolean;
  intent?: ManagedMcpOAuthIntent | null;
  /** A desktop app sign-in (#proj-desktop:#63): what completion must prove, and the launch token's hash. */
  app?: ManagedMcpOAuthAppAttempt | null;
}): Promise<{ attemptId: string }> {
  const now = currentDate();
  return getDb().transaction(async (tx) => {
    const sameApp = and(
      eq(managedMcpOAuthAttempts.serverId, input.serverId),
      eq(managedMcpOAuthAttempts.mcpServerId, input.mcpServerId),
      inArray(managedMcpOAuthAttempts.status, LIVE_MANAGED_MCP_OAUTH_ATTEMPT_STATUSES),
    );
    await tx
      .update(managedMcpOAuthAttempts)
      .set(VOIDED_MANAGED_MCP_OAUTH_ATTEMPT)
      .where(and(
        sameApp,
        input.connectionId === undefined
          ? isNull(managedMcpOAuthAttempts.connectionId)
          : input.replacesLegacyAttempts
            ? or(eq(managedMcpOAuthAttempts.connectionId, input.connectionId), isNull(managedMcpOAuthAttempts.connectionId))
            : eq(managedMcpOAuthAttempts.connectionId, input.connectionId),
      ));
    const [attempt] = await tx.insert(managedMcpOAuthAttempts).values({
      serverId: input.serverId,
      mcpServerId: input.mcpServerId,
      userId: input.userId,
      configVersion: input.configVersion,
      stateHash: hashState(input.state),
      expiresAt: new Date(now.getTime() + OAUTH_ATTEMPT_TTL_MS),
      connectionId: input.connectionId ?? null,
      intent: input.intent ?? null,
      ...(input.app ? {
        appCodeChallenge: input.app.codeChallenge,
        appLoopbackUrl: input.app.loopbackUrl,
        startSessionFamilyId: input.app.sessionFamilyId,
        launchTokenHash: input.app.launchTokenHash,
      } : {}),
    }).returning({ id: managedMcpOAuthAttempts.id });
    return { attemptId: attempt.id };
  });
}

function parseStorage(
  payload: string | null,
  redirectUrl?: string,
): ManagedMcpOAuthStorage {
  if (!payload) {
    return {
      redirectUrl:
        redirectUrl ?? "https://invalid.invalid/api/mcp/oauth/callback",
    };
  }
  const value = decryptManagedMcpSecret(payload);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManagedMcpCredentialError(
      "Stored managed MCP OAuth state is invalid",
      "managed_mcp_credential_invalid",
    );
  }
  const storage = value as Partial<ManagedMcpOAuthStorage>;
  if (typeof storage.redirectUrl !== "string" || !storage.redirectUrl) {
    throw new ManagedMcpCredentialError(
      "Stored managed MCP OAuth redirect is invalid",
      "managed_mcp_credential_invalid",
    );
  }
  if (storage.configuredClient !== undefined) {
    storage.configuredClient = normalizeManagedMcpOAuthClient(storage.configuredClient) ?? undefined;
  }
  if (storage.raftClient !== undefined && storage.raftClient !== "google") delete storage.raftClient;
  if (storage.raftClientScope !== undefined && (typeof storage.raftClientScope !== "string" || !storage.raftClientScope.trim())) delete storage.raftClientScope;
  return storage as ManagedMcpOAuthStorage;
}

/**
 * The stored sign-in can't be read: written under another `SLOCK_MCP_CREDENTIAL_KEY`, or corrupt
 * (parseStorage's `managed_mcp_credential_invalid`). Not a missing key (`..._key_missing`): that is
 * this deployment's configuration, and the stored data may be fine.
 */
function isUnreadableStoredSignIn(error: unknown): boolean {
  return error instanceof ManagedMcpCredentialError && error.code === "managed_mcp_credential_invalid";
}

/** The Connection's status line when its stored sign-in can't be read. */
const UNREADABLE_SIGN_IN_MESSAGE = "The saved sign-in can no longer be read; sign in again";

async function loadServer(
  serverId: string,
  mcpServerId: string,
): Promise<ServerRow> {
  const [server] = await getDb()
    .select()
    .from(managedMcpServers)
    .where(
      and(
        eq(managedMcpServers.serverId, serverId),
        eq(managedMcpServers.id, mcpServerId),
      ),
    )
    .limit(1);
  if (!server || server.authMode !== "oauth") {
    throw new ManagedMcpOAuthError(
      "MCP server does not use OAuth",
      "managed_mcp_oauth_required",
    );
  }
  return server;
}


/**
 * The Connection an OAuth operation runs on. `null` is the App's server default: what the
 * App-level flows (catalogue refresh, the original start/disconnect routes) and old-shape sign-in
 * attempts mean.
 */
function connectionScope(serverId: string, mcpServerId: string, connectionId: string | null) {
  return and(
    eq(managedMcpCredentials.serverId, serverId),
    eq(managedMcpCredentials.mcpServerId, mcpServerId),
    connectionId === null
      ? eq(managedMcpCredentials.isServerDefault, true)
      : eq(managedMcpCredentials.id, connectionId),
  );
}

async function acquireCredentialLease(
  serverId: string,
  mcpServerId: string,
  connectionId: string | null,
  attempts = OAUTH_LEASE_ATTEMPTS,
): Promise<{ credential: CredentialRow; owner: string }> {
  const owner = randomUUID();
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const now = currentDate();
    // The lease is per Connection: two Connections of one App refresh and call independently.
    const [credential] = await getDb()
      .update(managedMcpCredentials)
      .set({
        leaseOwner: owner,
        leaseExpiresAt: new Date(now.getTime() + OAUTH_LEASE_TTL_MS),
        updatedAt: now,
      })
      .where(
        and(
          connectionScope(serverId, mcpServerId, connectionId),
          or(
            isNull(managedMcpCredentials.leaseOwner),
            isNull(managedMcpCredentials.leaseExpiresAt),
            lt(managedMcpCredentials.leaseExpiresAt, now),
          ),
        ),
      )
      .returning();
    if (credential) return { credential, owner };
    const [exists] = await getDb()
      .select({ id: managedMcpCredentials.id })
      .from(managedMcpCredentials)
      .where(connectionScope(serverId, mcpServerId, connectionId))
      .limit(1);
    if (!exists) {
      throw new ManagedMcpOAuthError(
        "MCP OAuth connection not found",
        "managed_mcp_oauth_connection_not_found",
      );
    }
    await sleep(OAUTH_LEASE_RETRY_MS);
  }
  throw new ManagedMcpOAuthError(
    "MCP OAuth credentials are busy; retry shortly",
    "managed_mcp_oauth_busy",
  );
}

async function releaseCredentialLease(
  credentialId: string,
  owner: string,
): Promise<void> {
  await getDb()
    .update(managedMcpCredentials)
    .set({
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: currentDate(),
    })
    .where(
      and(
        eq(managedMcpCredentials.id, credentialId),
        eq(managedMcpCredentials.leaseOwner, owner),
      ),
    );
}

function sameConnectionIdentity(left: ServerRow, right: ServerRow): boolean {
  return left.id === right.id
    && left.serverId === right.serverId
    && left.configVersion === right.configVersion
    && left.provider === right.provider
    && left.authMode === right.authMode
    && left.endpointUrl === right.endpointUrl;
}

function serverConnectionFence(server: ServerRow) {
  return and(
    eq(managedMcpServers.id, server.id),
    eq(managedMcpServers.serverId, server.serverId),
    eq(managedMcpServers.configVersion, server.configVersion),
    eq(managedMcpServers.provider, server.provider),
    eq(managedMcpServers.authMode, server.authMode),
    eq(managedMcpServers.endpointUrl, server.endpointUrl),
  );
}

function credentialConnectionExists(server: ServerRow) {
  return sql`exists (
    select 1 from ${managedMcpServers}
    where ${managedMcpServers.id} = ${server.id}
      and ${managedMcpServers.serverId} = ${server.serverId}
      and ${managedMcpServers.configVersion} = ${server.configVersion}
      and ${managedMcpServers.provider} = ${server.provider}
      and ${managedMcpServers.authMode} = ${server.authMode}
      and ${managedMcpServers.endpointUrl} = ${server.endpointUrl}
  )`;
}

type ConnectionAuthStatus = CredentialRow["authStatus"];

/**
 * `managed_mcp_servers.oauth_status` mirrors the App's DEFAULT Connection. Older binaries read it
 * during a rolling deploy, and the App-level views describe the App by its default. Same mapping as
 * the 0409 backfill, read the other way.
 */
export const APP_OAUTH_STATUS_FOR_CONNECTION = {
  ready: "connected",
  pending: "pending",
  expired: "error",
  error: "error",
  needs_auth: "disconnected",
} as const satisfies Record<ConnectionAuthStatus, ServerRow["oauthStatus"]>;

/**
 * Writes one Connection's OAuth status, fenced on the App's configuration so a result from before
 * an endpoint change cannot land after it.
 *
 * `appValues` describe the App and are written whichever Connection this is. `defaultValues`, and
 * the `oauth_status` mirror, describe the default Connection and are written only when this
 * Connection is the default, so a sign-in or an expiry on another Connection leaves them alone.
 */
async function recordConnectionOAuthStatus(
  server: ServerRow,
  connectionId: string | null,
  input: {
    status: ConnectionAuthStatus;
    lastError?: string | null;
    accountLabel?: string | null;
    /** The endpoint this sign-in is now valid for (`authorized_endpoint_url`); written with `ready`. */
    authorizedEndpointUrl?: string;
    /** Whose account a completed sign-in acts as (`signed_in_by_user_id`); written with `ready`. */
    signedInByUserId?: string;
    appValues?: ManagedMcpServerUpdateValues;
    defaultValues?: ManagedMcpServerUpdateValues;
    /** A personal account's own tool list (`managed_mcp_credentials.tool_catalog`); never on a shared one. */
    connectionToolCatalog?: ManagedMcpToolCatalogEntry[];
    /**
     * Write only while the Connection's stored credentials are still at this `credential_version`:
     * a stale tool call's verdict must not overwrite a newer grant, sign-in or disconnect.
     * The Connection row is locked, so credential and status changes cannot race this check.
     */
    expectedCredentialVersion?: number;
    /**
     * Write only while the Connection is still expired as unreadable (`UNREADABLE_SIGN_IN_MESSAGE`):
     * a recovery must not overwrite an expiry, sign-in or disconnect recorded since it looked.
     */
    onlyIfUnreadable?: boolean;
  },
): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    // ⚠️ Lock the App row BEFORE asking which Connection is the default, in the same order
    // `setServerDefaultConnection` locks. Read unlocked, "A is the default" could be decided just
    // before a concurrent switch to B commits, and A's failure would then overwrite B's status in
    // the mirror, refusing every Agent that follows the default (@Huarong).
    const [locked] = await tx
      .select({ id: managedMcpServers.id })
      .from(managedMcpServers)
      .where(serverConnectionFence(server))
      .for("update");
    if (!locked) return false;
    const connectionQuery = tx
      .select({
        id: managedMcpCredentials.id,
        isServerDefault: managedMcpCredentials.isServerDefault,
        credentialVersion: managedMcpCredentials.credentialVersion,
        authStatus: managedMcpCredentials.authStatus,
        lastError: managedMcpCredentials.lastError,
      })
      .from(managedMcpCredentials)
      .where(connectionScope(server.serverId, server.id, connectionId))
      .limit(1);
    const [connection] = input.expectedCredentialVersion === undefined && !input.onlyIfUnreadable
      ? await connectionQuery
      : await connectionQuery.for("update");
    if (
      input.expectedCredentialVersion !== undefined
      && connection?.credentialVersion !== input.expectedCredentialVersion
    ) return false;
    if (
      input.onlyIfUnreadable
      && (connection?.authStatus !== "expired" || connection.lastError !== UNREADABLE_SIGN_IN_MESSAGE)
    ) return false;
    const isDefault = connection?.isServerDefault === true;
    const rows = await tx
      .update(managedMcpServers)
      .set({
        ...(input.appValues ?? {}),
        ...(isDefault
          ? { oauthStatus: APP_OAUTH_STATUS_FOR_CONNECTION[input.status], ...(input.defaultValues ?? {}) }
          : {}),
        updatedAt: currentDate(),
      })
      .where(serverConnectionFence(server))
      .returning({ id: managedMcpServers.id });
    if (rows.length !== 1) return false;
    if (connection) {
      await tx
        .update(managedMcpCredentials)
        .set({
          authStatus: input.status,
          lastCheckedAt: currentDate(),
          lastError: input.lastError ?? null,
          ...(input.accountLabel !== undefined ? { accountLabel: input.accountLabel } : {}),
          ...(input.authorizedEndpointUrl !== undefined ? { authorizedEndpointUrl: input.authorizedEndpointUrl } : {}),
          ...(input.signedInByUserId !== undefined ? { signedInByUserId: input.signedInByUserId } : {}),
          ...(input.connectionToolCatalog !== undefined ? { toolCatalog: input.connectionToolCatalog } : {}),
          updatedAt: currentDate(),
        })
        .where(eq(managedMcpCredentials.id, connection.id));
    }
    return true;
  });
}

export const __recordConnectionOAuthStatusForTests = recordConnectionOAuthStatus;

async function withOAuthLease<T>(
  serverId: string,
  mcpServerId: string,
  connectionId: string | null,
  redirectUrl: string | undefined,
  fixedState: string | undefined,
  expectedConfigVersion: number | undefined,
  operation: (
    server: ServerRow,
    provider: ManagedMcpOAuthProvider,
    storage: ManagedMcpOAuthStorage,
    lease: { credentialId: string; owner: string; isServerDefault: boolean; credential: CredentialRow },
  ) => Promise<T>,
  /**
   * A person signing the Connection in again or signing it out: a stored sign-in that can't be read
   * (isUnreadableStoredSignIn) is started over from nothing instead of refusing, so the step that
   * fixes it is not the one that fails. The operation writes over it. Never for a completion, a
   * cleanup or a tool call.
   */
  options: { restartUnreadable?: boolean } = {},
): Promise<T> {
  const initialServer = await loadServer(serverId, mcpServerId);
  if (
    expectedConfigVersion !== undefined
    && initialServer.configVersion !== expectedConfigVersion
  ) {
    throw new ManagedMcpOAuthError(
      "MCP OAuth connection changed before the operation began",
      "managed_mcp_oauth_invalid_state",
    );
  }
  const { credential, owner } = await acquireCredentialLease(
    serverId,
    mcpServerId,
    connectionId,
  );
  try {
    const server = await loadServer(serverId, mcpServerId);
    if (!sameConnectionIdentity(initialServer, server)) {
      throw new ManagedMcpOAuthError(
        "MCP OAuth connection changed while acquiring credentials",
        "managed_mcp_oauth_invalid_state",
      );
    }
    let storage: ManagedMcpOAuthStorage;
    try {
      storage = parseStorage(credential.encryptedOAuth, redirectUrl);
    } catch (error) {
      if (!options.restartUnreadable || !isUnreadableStoredSignIn(error)) throw error;
      // Names the Connection only; nothing from the stored payload.
      console.warn("mcp.oauth.unreadable_sign_in_restarted", {
        serverId: server.serverId,
        mcpServerId: server.id,
        connectionId: credential.id,
      });
      storage = parseStorage(null, redirectUrl);
    }
    const persist = async () => {
      const [updated] = await getDb()
        .update(managedMcpCredentials)
        .set({
          encryptedOAuth: encryptManagedMcpSecret(storage),
          credentialVersion: sql`${managedMcpCredentials.credentialVersion} + 1`,
          updatedAt: currentDate(),
        })
        .where(
          and(
            eq(managedMcpCredentials.id, credential.id),
            eq(managedMcpCredentials.leaseOwner, owner),
            credentialConnectionExists(server),
          ),
        )
        .returning({ id: managedMcpCredentials.id });
      if (!updated) {
        throw new ManagedMcpOAuthError(
          "MCP OAuth connection changed before credentials were saved",
          "managed_mcp_oauth_persist_failed",
        );
      }
    };
    const provider = new ManagedMcpOAuthProvider(storage, persist, fixedState, (ignored) => reportResourceScopesIgnored({
      serverId: server.serverId,
      mcpServerId: server.id,
      connectionId: credential.id,
      ...ignored,
    }));
    return await operation(server, provider, storage, {
      credentialId: credential.id,
      owner,
      isServerDefault: credential.isServerDefault,
      credential,
    });
  } finally {
    await releaseCredentialLease(credential.id, owner);
  }
}

async function updateCatalog(
  server: ServerRow,
  connectionId: string,
  toolCatalog: ManagedMcpToolCatalogEntry[],
  accountLabel: string | null,
  signedInByUserId: string,
  /**
   * Where this sign-in's tool list goes. A shared Connection's becomes the App's catalogue, which every
   * viewer and Agent reads. A member's own account's stays with that account
   * (`managed_mcp_credentials.tool_catalog`): shown only to its owner, and used for Agents on that
   * account only while the App has no catalogue (#wg-apps-ux:#61, Tenny dfd0b785).
   */
  ownerKind: "shared" | "personal",
  /** What the server said about itself in this handshake; stored with the catalogue (list-02's pre-fill). */
  serverInfo?: McpStoredServerInfo,
): Promise<void> {
  const updated = await recordConnectionOAuthStatus(server, connectionId, {
    status: "ready",
    accountLabel,
    // Fenced on the App's configuration in the same transaction, so this is the server signed in to.
    authorizedEndpointUrl: server.endpointUrl,
    // The person whose sign-in this is: the tokens act as their account.
    signedInByUserId,
    ...(ownerKind === "shared" ? {
      appValues: {
        toolCatalog,
        catalogVersion: sql`${managedMcpServers.catalogVersion} + 1`,
        ...(serverInfo ? { serverInfo } : {}),
      },
    } : { connectionToolCatalog: toolCatalog }),
    defaultValues: {
      lastCheckedAt: currentDate(),
      lastCheckError: null,
    },
  });
  if (!updated) {
    throw new ManagedMcpOAuthError(
      "MCP OAuth connection changed before its catalog was saved",
      "managed_mcp_oauth_persist_failed",
    );
  }
}

/**
 * Which Connection a sign-in starts on.
 *
 * Omitted means the App's server default, created when the App has none: the original
 * single-credential start route keeps meaning "authorize this App". A new Connection's name is
 * optional (null): it is then the App's name, and the account's row reads who signed in
 * (`account_label`, managedMcpAccountLabel.ts).
 */
export type ManagedMcpOAuthStartTarget =
  | { connectionId: string }
  | { newConnectionName: string | null };

/** A start target with a new Connection's name settled. */
type ResolvedStartTarget = { connectionId: string } | { newConnectionName: string };

function resolveNewConnectionName(server: ServerRow, target: ManagedMcpOAuthStartTarget | undefined): ResolvedStartTarget | undefined {
  if (!target || !("newConnectionName" in target)) return target;
  return { newConnectionName: target.newConnectionName ?? server.name };
}

/**
 * A "new Connection" sign-in writes its row before the provider is contacted. If the popup is
 * closed, or the attempt simply expires, nothing ever completes it, and without this every retry
 * would add another unusable row. Before a new one is written:
 *
 *   - a retry by the same person under the same name reuses their abandoned row (the new attempt
 *     replaces the old one), so retries do not accumulate;
 *   - abandoned rows whose sign-ins can no longer complete are deleted.
 *
 * "Abandoned" is narrow on purpose: never the default, OAuth, still `pending`/`error`, never
 * completed (no consumed attempt: a completed sign-in consumes its attempt and a failed one is
 * marked failed), and not pinned by any Agent. Deletion additionally needs no live attempt and an
 * age past the attempt TTL, so a row whose first attempt is being written right now is safe.
 * Returns the reused Connection id, if any.
 */
async function reclaimAbandonedOAuthConnections(server: ServerRow, userId: string, name: string, personal: boolean): Promise<string | null> {
  const now = currentDate();
  const abandoned = and(
    eq(managedMcpCredentials.serverId, server.serverId),
    eq(managedMcpCredentials.mcpServerId, server.id),
    eq(managedMcpCredentials.isServerDefault, false),
    eq(managedMcpCredentials.authKind, "oauth"),
    inArray(managedMcpCredentials.authStatus, ["pending", "error"]),
    sql`not exists (select 1 from ${managedMcpOAuthAttempts} where ${managedMcpOAuthAttempts.connectionId} = ${managedMcpCredentials.id} and ${managedMcpOAuthAttempts.status} = 'consumed')`,
    sql`not exists (select 1 from ${managedMcpAssignments} where ${managedMcpAssignments.boundConnectionId} = ${managedMcpCredentials.id})`,
    sql`not exists (select 1 from ${managedMcpPersonalGrants} where ${managedMcpPersonalGrants.connectionId} = ${managedMcpCredentials.id})`,
    // Never an account's Connection (#wg-apps-ux:#61): a personal start's pending account is reused
    // through its own row (linkMcpPersonalAccount), and the shared account is never "abandoned".
    sql`not exists (select 1 from ${managedMcpAppAccounts} where ${managedMcpAppAccounts.connectionId} = ${managedMcpCredentials.id} and ${managedMcpAppAccounts.kind} = 'shared')`,
    // A personal start reclaims only the starter's own abandoned rows, a shared start only shared
    // ones: a member's sign-in never deletes an admin's pending Connection or another member's.
    personal
      ? and(eq(managedMcpCredentials.ownerKind, "personal"), eq(managedMcpCredentials.ownerUserId, userId))
      : eq(managedMcpCredentials.ownerKind, "shared"),
  );
  await getDb().delete(managedMcpCredentials).where(and(
    abandoned,
    lt(managedMcpCredentials.createdAt, new Date(now.getTime() - OAUTH_ATTEMPT_TTL_MS)),
    // A desktop app sign-in past its callback is still live until its completion window ends
    // (#proj-desktop:#63): deleting the row would cascade its attempt away under the app. A claimed
    // (`completing`) one gets the deadline the cleanup task gives it: its window plus one lease.
    sql`not exists (select 1 from ${managedMcpOAuthAttempts} where ${managedMcpOAuthAttempts.connectionId} = ${managedMcpCredentials.id} and (
      (${managedMcpOAuthAttempts.status} = 'pending' and ${managedMcpOAuthAttempts.expiresAt} > ${now})
      or (${managedMcpOAuthAttempts.status} = 'awaiting_app' and ${managedMcpOAuthAttempts.completionExpiresAt} > ${now})
      or (${managedMcpOAuthAttempts.status} = 'completing' and ${managedMcpOAuthAttempts.completionExpiresAt} > ${new Date(now.getTime() - MANAGED_MCP_APP_COMPLETING_GRACE_MS)})
    ))`,
  ));
  const [mine] = await getDb()
    .select({ id: managedMcpCredentials.id })
    .from(managedMcpCredentials)
    .where(and(
      abandoned,
      eq(managedMcpCredentials.createdByUserId, userId),
      eq(managedMcpCredentials.name, name),
    ))
    .limit(1);
  return mine?.id ?? null;
}

/**
 * #proj-apps:#143: a shared account's replacement signs in with the account's own OAuth client (a
 * registered client or Raft's), as signing the account in again would; never its tokens. The new
 * Connection holds no tokens yet, so this is its whole stored sign-in state.
 */
async function seedReplacementOAuthClient(connectionId: string, fromConnectionId: string): Promise<void> {
  const [from] = await getDb().select({ encryptedOAuth: managedMcpCredentials.encryptedOAuth })
    .from(managedMcpCredentials).where(eq(managedMcpCredentials.id, fromConnectionId)).limit(1);
  if (!from?.encryptedOAuth) return;
  const storage = parseStorage(from.encryptedOAuth);
  await getDb().update(managedMcpCredentials).set({
    encryptedOAuth: encryptManagedMcpSecret({
      redirectUrl: storage.redirectUrl,
      ...(storage.configuredClient ? { configuredClient: storage.configuredClient } : {}),
      ...(storage.raftClient ? { raftClient: storage.raftClient } : {}),
      ...(storage.raftClientScope ? { raftClientScope: storage.raftClientScope } : {}),
      authorizationState: randomBytes(32).toString("base64url"),
    } satisfies ManagedMcpOAuthStorage),
    updatedAt: currentDate(),
  }).where(and(eq(managedMcpCredentials.id, connectionId), eq(managedMcpCredentials.authStatus, "pending")));
}

/**
 * `personal`: the sign-in is for the starter's own Connection (RFC 087 §7.1). A new one is written
 * as theirs (`owner_kind` personal, `owner_user_id` the starter; fixed at insert), and an existing one
 * must already be theirs. A shared sign-in never lands on a personal Connection: nobody signs in
 * someone else's own account, an admin included. Either mismatch answers as an unknown Connection.
 */
async function resolveStartTarget(
  server: ServerRow,
  userId: string,
  target: ResolvedStartTarget | undefined,
  personal = false,
): Promise<{ connectionId: string; created: boolean; isServerDefault: boolean }> {
  if (target && "newConnectionName" in target) {
    // A new personal Connection is the person's own account (account model, #wg-apps-ux:#61): its
    // managed_mcp_app_accounts row goes with it, and the index refuses a second one per person and
    // App, two starts racing included (409 managed_mcp_account_exists).
    const account = (connectionId: string) => ({ serverId: server.serverId, mcpServerId: server.id, ownerUserId: userId, connectionId });
    try {
      const reused = await reclaimAbandonedOAuthConnections(server, userId, target.newConnectionName, personal);
      if (reused) {
        if (personal) await linkMcpPersonalAccount(getDb(), account(reused), "refuse");
        return { connectionId: reused, created: true, isServerDefault: false };
      }
      // A new Connection is never the default when it is created: it has no tokens yet. Becoming the
      // default is a separate, admin-only decision applied after a successful sign-in.
      const connectionId = await getDb().transaction(async (tx) => {
        const [row] = await tx.insert(managedMcpCredentials).values({
          serverId: server.serverId,
          mcpServerId: server.id,
          isServerDefault: false,
          name: target.newConnectionName,
          authKind: "oauth",
          authStatus: "pending",
          createdByUserId: userId,
          ...(personal ? { ownerKind: "personal" as const, ownerUserId: userId } : {}),
        }).returning({ id: managedMcpCredentials.id });
        if (personal) await linkMcpPersonalAccount(tx, account(row!.id), "refuse");
        return row!.id;
      });
      return { connectionId, created: true, isServerDefault: false };
    } catch (error) {
      if (isMcpPersonalAccountTaken(error)) {
        throw new ManagedMcpOAuthError("You already have your own account on this App; sign it in again instead.", "managed_mcp_account_exists");
      }
      throw error;
    }
  }
  // A personal sign-in always names its Connection (new or the person's own); never the default.
  if (personal && !target) {
    throw new ManagedMcpOAuthError("MCP OAuth connection not found", "managed_mcp_oauth_connection_not_found");
  }
  const connectionId = target?.connectionId ?? null;
  const select = () => getDb()
    .select({
      id: managedMcpCredentials.id,
      isServerDefault: managedMcpCredentials.isServerDefault,
      authKind: managedMcpCredentials.authKind,
      ownerKind: managedMcpCredentials.ownerKind,
      ownerUserId: managedMcpCredentials.ownerUserId,
    })
    .from(managedMcpCredentials)
    .where(connectionScope(server.serverId, server.id, connectionId))
    .limit(1);
  let [row] = await select();
  if (!row && connectionId === null) {
    // "Authorize this App" with no default yet: the new default is the App's shared account under
    // the account model, written with it (#wg-apps-ux:#61); refused if the App has one already.
    await getDb().transaction(async (tx) => {
      const [created] = await tx.insert(managedMcpCredentials).values({
        serverId: server.serverId,
        mcpServerId: server.id,
        isServerDefault: true,
        name: server.name,
        authKind: "oauth",
        authStatus: "needs_auth",
        createdByUserId: userId,
      }).onConflictDoNothing().returning({ id: managedMcpCredentials.id });
      if (created && await adoptNewDefaultAsMcpSharedAccount(tx, { serverId: server.serverId, mcpServerId: server.id, connectionId: created.id, userId }) === "has_shared_account") {
        throw new ManagedMcpOAuthError(MCP_LEGACY_WRITE_MESSAGES.shared_connection, "managed_mcp_legacy_write_retired");
      }
    });
    [row] = await select();
  }
  const sameOwner = personal
    ? row?.ownerKind === "personal" && row.ownerUserId === userId
    : row?.ownerKind === "shared";
  if (!row || row.authKind === "headers" || !sameOwner) {
    throw new ManagedMcpOAuthError(
      "MCP OAuth connection not found",
      "managed_mcp_oauth_connection_not_found",
    );
  }
  // Signing in the person's own Connection again (an abandoned start reused included): it keeps its
  // account row, or gets one if it has none and the person has no other (account model).
  if (personal) {
    await linkMcpPersonalAccount(getDb(), { serverId: server.serverId, mcpServerId: server.id, ownerUserId: userId, connectionId: row.id }, "keep");
  }
  return { connectionId: row.id, created: false, isServerDefault: row.isServerDefault };
}

/**
 * Raft fixes the provider's client settings (see managedMcpOAuthClientPolicy), whatever was sent;
 * the user supplies only the Client ID and secret. Such providers cannot register a client
 * automatically, so removing the client is refused before any network request.
 */
function enforceOAuthClientPolicy(
  policy: ManagedMcpOAuthClientPolicy | null,
  client: ManagedMcpOAuthClientInput | null | undefined,
  raftClient: ManagedMcpRaftOAuthClientKind | null,
): ManagedMcpOAuthClientInput | null | undefined {
  if (!policy) return client;
  // With Raft's own client on this deployment, removing the user's client means signing in with Raft's.
  if (client === null && !raftClient) {
    throw new ManagedMcpGatewayError(
      "This MCP server does not support automatic client registration; register an OAuth client with the provider and enter it",
      "managed_mcp_oauth_client_registration_unsupported",
    );
  }
  if (client && !client.clientSecret) {
    throw new ManagedMcpCredentialError("This provider's OAuth client needs its client secret", "managed_mcp_credential_invalid");
  }
  return applyManagedMcpOAuthClientPolicy(policy, client);
}

/**
 * The template's client mode, on what was submitted: an `automatic`-only App takes no registered
 * client, and a `registered`-only App cannot drop to automatic registration (unless Raft's own
 * client stands in). Method, scope and secret stay the user's choice; only a provider policy fixes them.
 */
function enforceOAuthClientMode(
  mode: ManagedMcpOAuthClientMode,
  client: ManagedMcpOAuthClientInput | null | undefined,
  raftClient: ManagedMcpRaftOAuthClientKind | null,
): void {
  if (mode === "automatic" && client) {
    throw new ManagedMcpCredentialError("This App signs in with automatic client registration only", "managed_mcp_credential_invalid");
  }
  if (mode === "registered" && client === null && !raftClient) {
    throw new ManagedMcpGatewayError(
      "This MCP server does not support automatic client registration; register an OAuth client with the provider and enter it",
      "managed_mcp_oauth_client_registration_unsupported",
    );
  }
}

/**
 * MCP servers whose authorization server advertises client metadata documents but rejects Raft's
 * at authorization ("invalid client_id or mismatched redirect_uri"), while accepting dynamic
 * registration. Without a metadata URL the SDK registers a client instead.
 */
const CLIENT_METADATA_DOCUMENT_REJECTED_HOSTS = new Set(["mcp.airtable.com"]);

function rejectsClientMetadataDocument(endpointUrl: string): boolean {
  try {
    return CLIENT_METADATA_DOCUMENT_REJECTED_HOSTS.has(new URL(endpointUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export async function startManagedMcpOAuthConnection(input: {
  serverId: string;
  userId: string;
  mcpServerId: string;
  redirectUrl: string;
  connection?: ManagedMcpOAuthStartTarget;
  /** Per-Connection, write-only. Omit to keep, null for automatic, object to replace. */
  oauthClient?: ManagedMcpOAuthClientInput | null;
  intent?: ManagedMcpOAuthIntent | null;
  /** A sign-in the desktop app finishes (#proj-desktop:#63), validated by the route. */
  app?: Omit<ManagedMcpOAuthAppAttempt, "launchTokenHash"> | null;
  /**
   * #proj-apps:#143: the App's shared account (its Connection id) this sign-in replaces. The start
   * signs in a new shared Connection, seeded with the account's OAuth client, and the callback swaps
   * it in. Set only by the account routes, after their admin check under the membership lock.
   */
  replacesAccountConnectionId?: string;
}): Promise<{ authorizationUrl: string; attemptId: string; connectionId: string; state: string; launchToken: string | null }> {
  const initialServer = await loadServer(input.serverId, input.mcpServerId);
  const policy = managedMcpOAuthClientPolicy(initialServer.endpointUrl);
  const raftClient = availableRaftOAuthClientKind(policy);
  const clientMode = await requireManagedMcpOAuthClientModeForApp(initialServer);
  const submittedClient = normalizeManagedMcpOAuthClient(input.oauthClient);
  enforceOAuthClientMode(clientMode, submittedClient, raftClient);
  const oauthClient = enforceOAuthClientPolicy(policy, submittedClient, raftClient);
  const connection = resolveNewConnectionName(initialServer, input.connection);
  // An old shared sign-in may still sign an existing shared Connection in again; adding one, making
  // one the default or pinning agents is refused while the account model is read (#wg-apps-ux:#61).
  const replacing = input.replacesAccountConnectionId !== undefined && input.intent?.kind !== "personal";
  if (input.intent?.kind !== "personal") {
    // A replacement's new Connection is no second shared account: it becomes the account or goes.
    const write: McpLegacyWrite | null = connection && "newConnectionName" in connection && !replacing
      ? "shared_connection"
      : input.intent?.makeDefault === true
        ? "server_default"
        : (input.intent?.agentIds?.length ?? 0) > 0 ? "pin" : null;
    if (write && await mcpAccountModelEnabled(input.serverId)) {
      throw new ManagedMcpOAuthError(MCP_LEGACY_WRITE_MESSAGES[write], "managed_mcp_legacy_write_retired");
    }
  }
  const target = await resolveStartTarget(initialServer, input.userId, connection, input.intent?.kind === "personal");
  if (replacing && target.created) await seedReplacementOAuthClient(target.connectionId, input.replacesAccountConnectionId!);
  // The callback audits `mcp_connection.created` for a Connection this sign-in made (`name`).
  const replacedRow = replacing && target.created
    ? (await getDb().select({ id: managedMcpAppAccounts.id }).from(managedMcpAppAccounts)
      .where(eq(managedMcpAppAccounts.connectionId, input.replacesAccountConnectionId!)).limit(1))[0]
    : undefined;
  const withReplaced: ManagedMcpOAuthIntent | null = replacing && target.created
    ? { ...input.intent, replacesAccountConnectionId: input.replacesAccountConnectionId, ...(replacedRow ? { replacesAccountRowId: replacedRow.id } : {}) }
    : input.intent ?? null;
  const intent: ManagedMcpOAuthIntent | null = target.created && connection && "newConnectionName" in connection
    ? { ...withReplaced, name: connection.newConnectionName }
    : withReplaced;
  const state = randomBytes(32).toString("base64url");
  // The app opens the authorization URL through this token, not the attempt id: the id is in
  // polling paths, bodies and logs, and whoever opens the URL can sign the attempt in.
  const launchToken = input.app ? randomBytes(32).toString("base64url") : null;
  let attemptId: string | null = null;
  try {
    const authorizationUrl = await withOAuthLease(
      input.serverId,
      input.mcpServerId,
      target.connectionId,
      input.redirectUrl,
      state,
      initialServer.configVersion,
      async (server, provider, storage) => {
        ({ attemptId } = await replacePendingManagedMcpOAuthAttempt({
          serverId: input.serverId,
          userId: input.userId,
          mcpServerId: input.mcpServerId,
          configVersion: server.configVersion,
          state,
          connectionId: target.connectionId,
          replacesLegacyAttempts: target.isServerDefault,
          intent,
          app: input.app && launchToken ? { ...input.app, launchTokenHash: hashState(launchToken) } : null,
        }));
        // The lease and the replaced pending attempt fence this Connection only. Never change
        // another Connection's client or the App's assignment/default selection.
        // A Connection without its own client signs in with Raft's client when this deployment
        // has one for the provider: on removal, and on a first sign-in that sends nothing.
        const usesRaftClient = raftClient !== null && (
          oauthClient === null || (oauthClient === undefined && !storage.configuredClient && !storage.raftClient)
        );
        const clientChanged = oauthClient !== undefined || usesRaftClient;
        if (oauthClient) {
          storage.configuredClient = oauthClient;
          delete storage.raftClient;
          delete storage.raftClientScope;
        } else if (oauthClient === null) {
          delete storage.configuredClient;
          delete storage.raftClient;
          delete storage.raftClientScope;
        }
        if (usesRaftClient) storage.raftClient = raftClient;
        // Raft's client always requests the current policy's scopes, never the server's full list.
        if (storage.raftClient && policy) storage.raftClientScope = policy.scopes.join(" ");
        // The client this sign-in will use, including one kept from before: under a policy it must
        // be the user's client with its secret (given the fixed settings) or Raft's client while this
        // deployment still has it, before any network request.
        if (policy) {
          if (storage.configuredClient) storage.configuredClient = enforceOAuthClientPolicy(policy, storage.configuredClient, raftClient) ?? undefined;
          else if (!(storage.raftClient && raftClient)) enforceOAuthClientPolicy(policy, null, null);
        }
        // A registered-only App needs a client to sign in with: the user's, or Raft's own.
        else if (clientMode === "registered" && !storage.configuredClient && !(storage.raftClient && raftClient)) {
          enforceOAuthClientMode(clientMode, null, null);
        }
        storage.authorizationState = state;
        // Persist before any network request: even a failed reconnect must not retain the old
        // token beside a newly selected client. Full replacement also drops DCR/discovery state.
        await provider.invalidateCredentials(clientChanged ? "all" : "tokens");
        delete storage.codeVerifier;
        storage.redirectUrl = input.redirectUrl;
        const metadataUrl = new URL(
          "client-metadata",
          input.redirectUrl,
        ).toString();
        storage.clientMetadataUrl = metadataUrl.startsWith("https://") && !rejectsClientMetadataDocument(server.endpointUrl)
          ? metadataUrl
          : undefined;
        if (
          storage.clientInformation?.client_id.startsWith("https://")
          && storage.clientInformation.client_id !== storage.clientMetadataUrl
        ) {
          delete storage.clientInformation;
        }
        const result = await startManagedMcpOAuth(server.endpointUrl, provider);
        if (result !== "REDIRECT" || !provider.authorizationUrl) {
          throw new ManagedMcpOAuthError(
            "MCP OAuth did not provide an authorization URL",
            "managed_mcp_oauth_required",
          );
        }
        if (!(await recordConnectionOAuthStatus(server, target.connectionId, {
          status: "pending",
          defaultValues: { lastCheckError: null },
        }))) {
          throw new ManagedMcpOAuthError(
            "MCP OAuth connection changed before authorization was saved",
            "managed_mcp_oauth_persist_failed",
          );
        }
        const authorizationUrl = validateManagedMcpEndpoint(provider.authorizationUrl).toString();
        if (input.app) {
          // The launch route's target. Encrypted: the URL carries the state.
          await getDb()
            .update(managedMcpOAuthAttempts)
            .set({ authorizationUrlEnc: encryptManagedMcpSecret({ authorizationUrl }) })
            .where(and(eq(managedMcpOAuthAttempts.id, attemptId!), eq(managedMcpOAuthAttempts.status, "pending")));
        }
        return authorizationUrl;
      },
      { restartUnreadable: true },
    );
    // `state` is for the route's browser binding cookie only; it never goes into a response body.
    return { authorizationUrl, attemptId: attemptId!, connectionId: target.connectionId, state, launchToken };
  } catch (error) {
    if (error instanceof ManagedMcpGatewayError) {
      // Fixed vocabulary only (step, upstream host and status, OAuth error code, error class).
      console.warn("mcp.oauth.start_failed", {
        serverId: input.serverId,
        mcpServerId: input.mcpServerId,
        connectionId: target.connectionId,
        code: error.code,
        ...managedMcpFailureTraceAttrs(error),
      });
    }
    await getDb()
      .update(managedMcpOAuthAttempts)
      .set(VOIDED_MANAGED_MCP_OAUTH_ATTEMPT)
      .where(eq(managedMcpOAuthAttempts.stateHash, hashState(state)));
    if (target.created) {
      // Nothing was ever authorized on it; leaving it would show an unusable Connection.
      await getDb().delete(managedMcpCredentials).where(eq(managedMcpCredentials.id, target.connectionId));
    } else {
      await recordConnectionOAuthStatus(initialServer, target.connectionId, {
        status: "error",
        lastError: "OAuth authorization could not be started",
      });
    }
    throw error;
  }
}

export interface ManagedMcpOAuthCompletion {
  serverId: string;
  mcpServerId: string;
  attemptId: string;
  connectionId: string;
  userId: string;
  intent: ManagedMcpOAuthIntent | null;
  /** Finished by the desktop app (#proj-desktop:#63) rather than by the callback; for the audit. */
  completedVia?: "app";
}

export async function completeManagedMcpOAuthConnection(input: {
  state: string;
  authorizationCode: string;
  /**
   * A desktop app sign-in (#proj-desktop:#63) its completion already claimed (`awaiting_app` →
   * `completing`, completeManagedMcpOAuthFromApp), with the state and code its callback held.
   * Claiming is the one step the two paths do differently: the callback's browser path claims here
   * (`pending` → `consumed`); the two claims are exclusive, so neither consumes the other's attempt.
   * Everything after it is the same: the permission re-check, the sign-in fence on the original
   * state, the configVersion lease, the exchange and the first tool list.
   */
  appAttempt?: ManagedMcpOAuthAttemptRow;
}): Promise<ManagedMcpOAuthCompletion> {
  if (input.appAttempt && (input.appAttempt.status !== "completing" || input.appAttempt.stateHash !== hashState(input.state))) {
    throw new ManagedMcpOAuthError("MCP OAuth state is invalid, expired, or already used", "managed_mcp_oauth_invalid_state");
  }
  const attempt = input.appAttempt ?? await consumeManagedMcpOAuthAttempt(input.state);
  // An old-shape attempt (connection_id NULL, started by an older binary) completes on the App's
  // default Connection, the single row that binary assumed.
  let connectionId: string | null = attempt.connectionId;
  let superseded = false;
  // Which step failed, so the Connection says why: no tokens, or tokens the MCP server refused.
  let stage: "token" | "tools" | null = null;
  // RFC 087 §7.1: a personal sign-in (old rows have no kind: shared).
  const personal = attempt.intent?.kind === "personal";
  // A personal sign-in refused at the callback: nothing is stored on it.
  let refusedPersonal = false;
  // The App as this sign-in saw it, and what its server said about itself (mcp-09's rename).
  let signedIn: { app: ServerRow; serverInfo: McpStoredServerInfo | undefined } | null = null;

  try {
    // Re-checked now, not trusted from the start: a shared sign-in needs manageExternalAuth still; a
    // personal one needs the flag, the App's members_can_connect and the starter still a member who
    // is not a guest (the toggle or the person may have changed while they were at the provider).
    if (personal) {
      // A sign-in that made its Connection records its `name`; without one it signs in again an
      // existing personal Connection, which the kill switch does not refuse (personalSignInRefusal).
      const refusal = await personalSignInRefusal(getDb(), {
        serverId: attempt.serverId,
        appId: attempt.mcpServerId,
        userId: attempt.userId,
        existing: attempt.intent?.name === undefined,
      });
      if (refusal) {
        refusedPersonal = true;
        throw new ManagedMcpOAuthError(PERSONAL_ACCOUNT_REFUSAL_MESSAGES[refusal], "managed_mcp_oauth_invalid_state");
      }
    } else if (
      !(await actorHasServerCapabilityInServer(
        attempt.serverId,
        "user",
        attempt.userId,
        "manageExternalAuth",
      ))
    ) {
      throw new ManagedMcpOAuthError(
        "MCP OAuth authorization is no longer permitted",
        "managed_mcp_oauth_invalid_state",
      );
    }
    await withOAuthLease(
      attempt.serverId,
      attempt.mcpServerId,
      connectionId,
      undefined,
      input.state,
      attempt.configVersion,
      async (server, provider, storage, lease) => {
        connectionId = lease.credentialId;
        // The Connection is the kind the sign-in was started for: the starter's own for a personal
        // one, a shared one otherwise (resolveStartTarget held it; owner columns never change).
        const ownerMatches = personal
          ? lease.credential.ownerKind === "personal" && lease.credential.ownerUserId === attempt.userId
          : lease.credential.ownerKind === "shared";
        if (!ownerMatches) {
          refusedPersonal = personal;
          throw new ManagedMcpOAuthError("MCP OAuth authorization is no longer permitted", "managed_mcp_oauth_invalid_state");
        }
        if (storage.authorizationState !== undefined && storage.authorizationState !== input.state) {
          superseded = true;
          throw new ManagedMcpOAuthError("MCP OAuth sign-in was replaced", "managed_mcp_oauth_invalid_state");
        }
        // A desktop app attempt the cleanup task ended before this lease was ours (its window and
        // lease ran out while waiting): nothing is exchanged, and the Connection keeps what the
        // cleanup recorded. From here on the cleanup needs this lease, so it cannot end it meanwhile.
        if (input.appAttempt) {
          const [current] = await getDb()
            .select({ status: managedMcpOAuthAttempts.status })
            .from(managedMcpOAuthAttempts)
            .where(eq(managedMcpOAuthAttempts.id, attempt.id))
            .limit(1);
          if (current?.status !== "completing") {
            superseded = true;
            throw new ManagedMcpOAuthError("MCP OAuth state is invalid, expired, or already used", "managed_mcp_oauth_invalid_state");
          }
        }
        stage = "token";
        const tokenResponse = await completeManagedMcpOAuth(
          server.endpointUrl,
          provider,
          input.authorizationCode,
        );
        // The exchange's tokens, before the tool listing could refresh them (a refresh answer
        // carries no id_token).
        const exchangedTokens = storage.tokens;
        stage = "tools";
        let serverInfo: McpStoredServerInfo | undefined;
        const toolCatalog = await listManagedMcpOAuthTools(
          server.endpointUrl,
          provider,
          (info) => { serverInfo = info; },
        );
        // Who signed in (managedMcpAccountLabel.ts). Never throws: a userinfo failure leaves the
        // label to the next source, and the sign-in stands.
        const accountLabel = await resolveManagedMcpAccountLabel({
          storage,
          tokens: exchangedTokens,
          tokenResponse,
          fetchUserinfo: fetchManagedMcpOAuthUserinfo,
        });
        // Network steps are done; a failure from here on is Raft's own, not the provider's.
        stage = null;
        await updateCatalog(server, lease.credentialId, toolCatalog, accountLabel, attempt.userId, lease.credential.ownerKind, serverInfo);
        signedIn = { app: server, serverInfo };
        if (input.appAttempt) {
          // Under the lease, so the cleanup task (which needs it too) can never mark a completion
          // that got this far `failed` (@Bohan). One write: consumed (the status route reads the
          // Connection from here on) and the held provider code gone.
          await getDb()
            .update(managedMcpOAuthAttempts)
            .set({ status: "consumed", consumedAt: currentDate(), heldProviderCode: null })
            .where(and(eq(managedMcpOAuthAttempts.id, attempt.id), eq(managedMcpOAuthAttempts.status, "completing")));
        }
      },
    );
    // An App added by its URL and still named after its host takes its server's own name
    // (managedMcpAppServerName.ts). After the lease: best effort, it never fails the sign-in.
    const completed = signedIn as { app: ServerRow; serverInfo: McpStoredServerInfo | undefined } | null;
    if (completed) await nameMcpAppAfterSignIn({ app: completed.app, serverInfo: completed.serverInfo, signedInByUserId: attempt.userId });
    return {
      serverId: attempt.serverId,
      mcpServerId: attempt.mcpServerId,
      attemptId: attempt.id,
      connectionId: connectionId!,
      userId: attempt.userId,
      intent: attempt.intent ?? null,
      ...(input.appAttempt ? { completedVia: "app" as const } : {}),
    };
  } catch (error) {
    // A desktop app attempt's held provider code goes in the same write (@Bohan).
    await getDb()
      .update(managedMcpOAuthAttempts)
      .set(VOIDED_MANAGED_MCP_OAUTH_ATTEMPT)
      .where(eq(managedMcpOAuthAttempts.id, attempt.id));
    const [frozenServer] = await getDb()
      .select()
      .from(managedMcpServers)
      .where(
        and(
          eq(managedMcpServers.id, attempt.mcpServerId),
          eq(managedMcpServers.serverId, attempt.serverId),
          eq(managedMcpServers.configVersion, attempt.configVersion),
        ),
      )
      .limit(1);
    // A personal Connection this sign-in made, refused at the callback, is not created: its pending
    // row goes (never signed in, so it holds no tokens and no grants). One that existed stays.
    if (refusedPersonal && attempt.intent?.name !== undefined && connectionId !== null) {
      await getDb().delete(managedMcpCredentials).where(and(
        eq(managedMcpCredentials.id, connectionId),
        eq(managedMcpCredentials.ownerKind, "personal"),
        eq(managedMcpCredentials.ownerUserId, attempt.userId),
        sql`${managedMcpCredentials.authStatus} <> 'ready'`,
      ));
      throw error;
    }
    // A shared account's replacement this sign-in made (#proj-apps:#143) goes when its callback fails:
    // the account keeps its own sign-in, untouched, and no second shared Connection is left behind.
    // Not when a newer start took the Connection over (superseded): that sign-in is still live on it.
    if (endsReplacement(attempt.intent) && connectionId !== null && !superseded) {
      await deleteUnusedReplacementConnection(attempt.serverId, connectionId);
      throw error;
    }
    const lastError = managedMcpOAuthCompletionError(stage, error);
    if (frozenServer && !superseded) await recordConnectionOAuthStatus(frozenServer, connectionId, {
      status: "error",
      lastError,
      defaultValues: {
        lastCheckedAt: currentDate(),
        lastCheckError: lastError,
      },
    });
    throw error;
  }
}

/**
 * #proj-apps:#143: deletes a shared account's replacement that never became the account (a failed,
 * refused or abandoned sign-in). Never the account's own Connection, never a default, never one a
 * newer sign-in is still live on (the same admin's retry reuses the row). Its attempts are detached
 * first and read `failed` (the cascade would otherwise delete them, and the starter's status poll
 * would find nothing); a detached attempt can never be finished or launched.
 */
export async function deleteUnusedReplacementConnection(serverId: string, connectionId: string): Promise<void> {
  const now = currentDate();
  await getDb().transaction(async (tx) => {
    const [row] = await tx.select({ id: managedMcpCredentials.id }).from(managedMcpCredentials)
      .where(and(
        eq(managedMcpCredentials.id, connectionId),
        eq(managedMcpCredentials.serverId, serverId),
        eq(managedMcpCredentials.ownerKind, "shared"),
        eq(managedMcpCredentials.isServerDefault, false),
        sql`not exists (select 1 from ${managedMcpAppAccounts} where ${managedMcpAppAccounts.connectionId} = ${managedMcpCredentials.id})`,
        sql`not exists (select 1 from ${managedMcpOAuthAttempts} where ${managedMcpOAuthAttempts.connectionId} = ${managedMcpCredentials.id} and (
          (${managedMcpOAuthAttempts.status} = 'pending' and ${managedMcpOAuthAttempts.expiresAt} > ${now})
          or ${managedMcpOAuthAttempts.status} in ('awaiting_app', 'completing')
        ))`,
      ))
      .for("update");
    if (!row) return;
    await tx.update(managedMcpOAuthAttempts)
      .set({ ...VOIDED_MANAGED_MCP_OAUTH_ATTEMPT, connectionId: null })
      .where(eq(managedMcpOAuthAttempts.connectionId, row.id));
    await tx.delete(managedMcpCredentials).where(eq(managedMcpCredentials.id, row.id));
  });
}

/** A replacement's sign-in (#proj-apps:#143) made the Connection it ran on: its failure deletes it. */
function endsReplacement(intent: ManagedMcpOAuthAttemptRow["intent"] | null | undefined): boolean {
  return intent?.replacesAccountConnectionId !== undefined && intent.name !== undefined && intent.kind !== "personal";
}

/** The Connection's status line after a failed callback: the step and the provider's reason. */
export function managedMcpOAuthCompletionError(stage: "token" | "tools" | null, error: unknown): string {
  if (stage === null) return "OAuth connection failed";
  const detail = managedMcpOAuthFailureDetail(error);
  const step = stage === "token" ? "OAuth token exchange failed" : "Signed in, but the MCP server refused the request";
  return detail ? `${step}: ${detail}` : step;
}

/**
 * A Connection was just marked expired and needs a new sign-in: the log line it always had, plus
 * the `server.managed_mcp.oauth_<kind>` trace event, so it reaches ScopeDB (`raft.trace_events_v2`
 * inside a request span, else `otel.logs`) and can be counted per App and cause. Ids and fixed
 * vocabulary only; never a token or the provider's text.
 */
function reportSignInNeedsReconnect(
  kind: "reconnect_required" | "unreadable_sign_in",
  fields: {
    serverId: string;
    mcpServerId: string;
    connectionId: string;
    cause?: string;
    category?: string | null;
    hadRefreshToken?: boolean;
    /** The refused refresh's OAuth `error` code, `unparsed` or `absent` (`ManagedMcpOAuthRefreshOutcome.errorCode`). */
    refreshError?: string;
  },
): void {
  console.warn(`mcp.oauth.${kind}`, fields);
  recordTraceEvent(`server.managed_mcp.oauth_${kind}`, {
    server_id: fields.serverId,
    mcp_server_id: fields.mcpServerId,
    connection_id: fields.connectionId,
    ...(fields.cause !== undefined ? { cause: fields.cause } : {}),
    ...(fields.category ? { category: fields.category } : {}),
    ...(fields.hadRefreshToken !== undefined ? { had_refresh_token: fields.hadRefreshToken } : {}),
    ...(fields.refreshError !== undefined ? { refresh_error: fields.refreshError } : {}),
  });
}

/**
 * A sign-in treated the MCP server's resource `scopes_supported` as absent (#proj-apps:#145): it
 * was not an array, had an entry that is not a scope-token, or was over the length limit
 * (`ManagedMcpIgnoredResourceScopes`). No `offline_access` is then requested, so the Connection may
 * get no refresh token and need signing in again at each expiry; this event is how such a report is
 * traced. A log line plus the `server.managed_mcp.oauth_scopes_supported_ignored` trace event:
 * ids, the cause and the entry count only, never a scope.
 */
function reportResourceScopesIgnored(
  fields: { serverId: string; mcpServerId: string; connectionId: string } & ManagedMcpIgnoredResourceScopes,
): void {
  console.warn("mcp.oauth.scopes_supported_ignored", fields);
  recordTraceEvent("server.managed_mcp.oauth_scopes_supported_ignored", {
    server_id: fields.serverId,
    mcp_server_id: fields.mcpServerId,
    connection_id: fields.connectionId,
    metadata: "resource",
    cause: fields.cause,
    ...("entryCount" in fields ? { entry_count: fields.entryCount } : {}),
  });
}

/**
 * Why a tool call's Connection must be reconnected, for its status line and the log. Only what the
 * call observed: whether the Connection had a refresh token stored, which renewal refusal the SDK
 * acted on, the HTTP status of a refresh the provider refused without a standard OAuth error (which
 * the SDK does not act on), and the provider's failure as a fixed category
 * (`managedMcpOAuthFailureCategory`: an OAuth error code or HTTP status, never provider text, so
 * nothing it sent reaches either).
 */
export function managedMcpOAuthReconnectReason(
  hadRefreshToken: boolean,
  refusedRenewal: "tokens" | "client" | null,
  error: unknown,
): { cause: "no_refresh_token" | "refresh_refused" | "client_refused" | "rejected"; category: string | null; message: string } {
  const category = managedMcpOAuthFailureCategory(error);
  if (refusedRenewal === "tokens") {
    return { cause: "refresh_refused", category: "invalid_grant", message: "OAuth renewal refused by the provider (invalid_grant); reconnect required" };
  }
  if (refusedRenewal === "client") {
    return { cause: "client_refused", category: null, message: "OAuth renewal refused by the provider (OAuth client rejected); reconnect required" };
  }
  if (category) return { cause: "rejected", category, message: `OAuth authorization rejected (${category}); reconnect required` };
  // Only after the categories: a refusal with a standard OAuth error is named by its code above.
  const refusedStatus = error instanceof ManagedMcpGatewayError ? managedMcpOAuthRefreshRefusedStatus(error.oauthRefresh) : null;
  if (refusedStatus !== null) {
    return { cause: "refresh_refused", category: `HTTP ${refusedStatus}`, message: `OAuth renewal refused by the provider (HTTP ${refusedStatus}); reconnect required` };
  }
  if (!hadRefreshToken) {
    return { cause: "no_refresh_token", category: null, message: "OAuth authorization expired and this Connection has no refresh token stored; reconnect required" };
  }
  return { cause: "rejected", category: null, message: "OAuth authorization expired; reconnect required" };
}

export async function consumeManagedMcpOAuthAttempt(
  state: string,
): Promise<typeof managedMcpOAuthAttempts.$inferSelect> {
  const now = currentDate();
  const [attempt] = await getDb()
    .update(managedMcpOAuthAttempts)
    .set({
      status: "consumed",
      consumedAt: now,
    })
    .where(
      and(
        eq(managedMcpOAuthAttempts.stateHash, hashState(state)),
        eq(managedMcpOAuthAttempts.status, "pending"),
        gt(managedMcpOAuthAttempts.expiresAt, now),
        // A desktop app sign-in (#proj-desktop:#63) is claimed only by its own path
        // (holdManagedMcpOAuthAppCallback), never consumed by the browser one, and the reverse.
        isNull(managedMcpOAuthAttempts.appCodeChallenge),
      ),
    )
    .returning();
  if (!attempt) {
    throw new ManagedMcpOAuthError(
      "MCP OAuth state is invalid, expired, or already used",
      "managed_mcp_oauth_invalid_state",
    );
  }
  return attempt;
}

export async function failManagedMcpOAuthAttempt(state: string): Promise<void> {
  if (!state) return;
  const [attempt] = await getDb()
    .update(managedMcpOAuthAttempts)
    .set(VOIDED_MANAGED_MCP_OAUTH_ATTEMPT)
    .where(
      and(
        eq(managedMcpOAuthAttempts.stateHash, hashState(state)),
        eq(managedMcpOAuthAttempts.status, "pending"),
      ),
    )
    .returning({
      serverId: managedMcpOAuthAttempts.serverId,
      mcpServerId: managedMcpOAuthAttempts.mcpServerId,
      configVersion: managedMcpOAuthAttempts.configVersion,
      connectionId: managedMcpOAuthAttempts.connectionId,
      intent: managedMcpOAuthAttempts.intent,
    });
  if (!attempt) return;
  // A shared account's replacement (#proj-apps:#143): the account keeps its sign-in; the new
  // Connection goes rather than staying behind as a second shared one in `error`.
  if (endsReplacement(attempt.intent) && attempt.connectionId !== null) {
    await deleteUnusedReplacementConnection(attempt.serverId, attempt.connectionId);
    return;
  }
  const [server] = await getDb()
    .select()
    .from(managedMcpServers)
    .where(
      and(
        eq(managedMcpServers.id, attempt.mcpServerId),
        eq(managedMcpServers.serverId, attempt.serverId),
        eq(managedMcpServers.configVersion, attempt.configVersion),
      ),
    )
    .limit(1);
  if (server) await recordConnectionOAuthStatus(server, attempt.connectionId, {
    status: "error",
    lastError: "OAuth authorization was not completed",
    defaultValues: {
      lastCheckedAt: currentDate(),
      lastCheckError: "OAuth authorization was not completed",
    },
  });
}

/**
 * Ends a desktop app sign-in (#proj-desktop:#63) that will not be finished: `failed`, the held
 * provider code and launch target cleared, in one conditional write. Which attempts it may end:
 *
 * - `due`: the cleanup task's (managedMcpOAuthAppAttemptCleanup.ts). `awaiting_app` past its
 *   completion window, or `completing` past it plus one lease (a completion that claimed it and
 *   died). A completion still inside its window is never cut off.
 * - `completing`: the completion's own, when the verifier did not match: code and verifier are
 *   each good for one try.
 *
 * Like a browser sign-in that was not completed (failManagedMcpOAuthAttempt), the Connection is
 * then marked `error`, not returned to `ready`: its old tokens went at the start. Only while it is
 * still `pending` on this very sign-in (its fence is this attempt's state): one a newer sign-in or a
 * disconnect took over, or this sign-in finished, is left alone. Under the Connection's lease, so a
 * concurrent start or completion is not overwritten; a busy lease throws before anything is
 * written, and the task runs again.
 */
export async function failManagedMcpOAuthAppAttempt(
  attemptId: string,
  which: "due" | "completing",
  now: Date = currentDate(),
): Promise<"failed" | "skipped"> {
  const fail = async () => {
    const [failed] = await getDb()
      .update(managedMcpOAuthAttempts)
      .set(VOIDED_MANAGED_MCP_OAUTH_ATTEMPT)
      .where(and(
        eq(managedMcpOAuthAttempts.id, attemptId),
        which === "completing"
          ? eq(managedMcpOAuthAttempts.status, "completing")
          : or(
            and(eq(managedMcpOAuthAttempts.status, "awaiting_app"), lte(managedMcpOAuthAttempts.completionExpiresAt, now)),
            and(
              eq(managedMcpOAuthAttempts.status, "completing"),
              lte(managedMcpOAuthAttempts.completionExpiresAt, new Date(now.getTime() - MANAGED_MCP_APP_COMPLETING_GRACE_MS)),
            ),
          ),
      ))
      .returning();
    return failed ?? null;
  };
  const [attempt] = await getDb()
    .select()
    .from(managedMcpOAuthAttempts)
    .where(eq(managedMcpOAuthAttempts.id, attemptId))
    .limit(1);
  if (!attempt || attempt.appCodeChallenge === null || (attempt.status !== "awaiting_app" && attempt.status !== "completing")) return "skipped";
  let failed: ManagedMcpOAuthAttemptRow | null = null;
  // A shared account's replacement (#proj-apps:#143) still on this sign-in: deleted once the lease is
  // released, instead of marked `error`; the account keeps its own sign-in.
  let replacement: string | null = null;
  try {
    await withOAuthLease(
      attempt.serverId,
      attempt.mcpServerId,
      attempt.connectionId,
      undefined,
      undefined,
      attempt.configVersion,
      async (server, _provider, storage, lease) => {
        failed = await fail();
        if (!failed) return;
        const stillThisSignIn = storage.authorizationState !== undefined
          && hashState(storage.authorizationState) === failed.stateHash
          && lease.credential.authStatus === "pending";
        if (!stillThisSignIn) return;
        if (endsReplacement(failed.intent)) {
          replacement = lease.credentialId;
          return;
        }
        await recordConnectionOAuthStatus(server, lease.credentialId, {
          status: "error",
          lastError: "OAuth authorization was not completed",
          defaultValues: {
            lastCheckedAt: currentDate(),
            lastCheckError: "OAuth authorization was not completed",
          },
        });
      },
    );
  } catch (error) {
    // The App's configuration changed or the Connection is gone: an endpoint change already reset
    // it, and nothing is left to mark. The attempt still goes.
    if (!(error instanceof ManagedMcpOAuthError) || error.code === "managed_mcp_oauth_busy") throw error;
    failed ??= await fail();
  }
  if (replacement !== null) await deleteUnusedReplacementConnection(attempt.serverId, replacement);
  return failed ? "failed" : "skipped";
}

export type ManagedMcpOAuthAttemptStatus = "pending" | "connected" | "failed" | "expired";

/**
 * What became of a sign-in, for the browser that started it (the popup's fallback when the
 * BroadcastChannel message does not arrive). Only the user who started the attempt can see it;
 * anyone else gets the same answer as for an id that does not exist.
 */
/** What a personal sign-in gave whom (managedMcpAccountGrantSummary.ts), on the attempt's intent. */
export async function recordMcpSignInGrantResult(attemptId: string, result: McpAccountGrantSummary): Promise<void> {
  await getDb().update(managedMcpOAuthAttempts)
    .set({ intent: sql`coalesce(${managedMcpOAuthAttempts.intent}, '{}'::jsonb) || jsonb_build_object('result', ${JSON.stringify(result)}::jsonb)` })
    .where(eq(managedMcpOAuthAttempts.id, attemptId));
}

export async function getManagedMcpOAuthAttemptStatus(input: {
  serverId: string;
  userId: string;
  attemptId: string;
}): Promise<{ attemptId: string; status: ManagedMcpOAuthAttemptStatus; connectionId: string | null; result?: McpAccountGrantSummary | null }> {
  const [attempt] = await getDb()
    .select()
    .from(managedMcpOAuthAttempts)
    .where(and(
      eq(managedMcpOAuthAttempts.id, input.attemptId),
      eq(managedMcpOAuthAttempts.serverId, input.serverId),
      eq(managedMcpOAuthAttempts.userId, input.userId),
    ))
    .limit(1);
  if (!attempt) {
    throw new ManagedMcpOAuthError("MCP OAuth attempt not found", "managed_mcp_oauth_attempt_not_found");
  }
  const view = (status: ManagedMcpOAuthAttemptStatus) => ({
    attemptId: attempt.id,
    status,
    connectionId: attempt.connectionId,
    // A personal sign-in that chose Agents (#wg-apps-ux:#61): what it gave whom, once its callback ran.
    // Only the starter reads an attempt (anyone else: not found).
    ...(attempt.intent?.kind === "personal" ? { result: (attempt.intent.result ?? null) as McpAccountGrantSummary | null } : {}),
  });
  if (attempt.status === "failed") return view("failed");
  if (attempt.status === "pending") return view(attempt.expiresAt > currentDate() ? "pending" : "expired");
  // A desktop app sign-in between its callback and its completion (#proj-desktop:#63): still under
  // way. Completion moves it to `consumed` (below) in the write that drops the held code; the
  // cleanup task moves an abandoned one to `failed`.
  if (attempt.status === "awaiting_app" || attempt.status === "completing") return view("pending");
  // Consumed: the callback ran. The Connection's status says whether the exchange finished.
  const [connection] = await getDb()
    .select({ authStatus: managedMcpCredentials.authStatus })
    .from(managedMcpCredentials)
    .where(connectionScope(attempt.serverId, attempt.mcpServerId, attempt.connectionId))
    .limit(1);
  if (connection?.authStatus === "ready") return view("connected");
  return view(connection?.authStatus === "pending" ? "pending" : "failed");
}

export async function disconnectManagedMcpOAuthConnection(
  serverId: string,
  mcpServerId: string,
  connectionId: string | null = null,
): Promise<void> {
  await loadServer(serverId, mcpServerId);
  await withOAuthLease(
    serverId,
    mcpServerId,
    connectionId,
    undefined,
    undefined,
    undefined,
    async (server, _provider, storage, lease) => {
      // Including a desktop app sign-in waiting for the app (#proj-desktop:#63): its held code must
      // not be completed onto the Connection just signed out.
      await getDb()
        .update(managedMcpOAuthAttempts)
        .set(VOIDED_MANAGED_MCP_OAUTH_ATTEMPT)
        .where(
          and(
            eq(managedMcpOAuthAttempts.serverId, serverId),
            eq(managedMcpOAuthAttempts.mcpServerId, mcpServerId),
            inArray(managedMcpOAuthAttempts.status, LIVE_MANAGED_MCP_OAUTH_ATTEMPT_STATUSES),
            lease.isServerDefault
              ? or(eq(managedMcpOAuthAttempts.connectionId, lease.credentialId), isNull(managedMcpOAuthAttempts.connectionId))
              : eq(managedMcpOAuthAttempts.connectionId, lease.credentialId),
          ),
        );
      const [cleared] = await getDb()
        .update(managedMcpCredentials)
        .set({
          // Keep only the client choice (registered or Raft's) and a fresh sign-in fence. A callback
          // already consumed before waiting for this lease must not resurrect a signed-out grant.
          encryptedOAuth: encryptManagedMcpSecret({
            redirectUrl: storage.redirectUrl,
            ...(storage.configuredClient ? { configuredClient: storage.configuredClient } : {}),
            ...(storage.raftClient ? { raftClient: storage.raftClient } : {}),
            ...(storage.raftClientScope ? { raftClientScope: storage.raftClientScope } : {}),
            authorizationState: randomBytes(32).toString("base64url"),
          } satisfies ManagedMcpOAuthStorage),
          // No sign-in is held any more, so it acts as nobody and is authorized for no endpoint.
          // Clearing authorizedEndpointUrl keeps an intentional sign-out from looking like an
          // endpoint-change `needs_auth` to the expired-sign-in notice (managedMcpSignInNotice.ts).
          signedInByUserId: null,
          authorizedEndpointUrl: null,
          // A personal account's own tool list goes with its sign-in (#wg-apps-ux:#61, Tenny dfd0b785).
          toolCatalog: null,
          credentialVersion: sql`${managedMcpCredentials.credentialVersion} + 1`,
          updatedAt: currentDate(),
        })
        .where(
          and(
            eq(managedMcpCredentials.id, lease.credentialId),
            eq(managedMcpCredentials.leaseOwner, lease.owner),
            credentialConnectionExists(server),
          ),
        )
        .returning({ id: managedMcpCredentials.id });
      if (!cleared) {
        throw new ManagedMcpOAuthError(
          "MCP OAuth lease was lost before credentials were disconnected",
          "managed_mcp_oauth_persist_failed",
        );
      }
      if (!(await recordConnectionOAuthStatus(server, lease.credentialId, {
        status: "needs_auth",
        defaultValues: {
          toolCatalog: [],
          catalogVersion: sql`${managedMcpServers.catalogVersion} + 1`,
          lastCheckedAt: null,
          lastCheckError: null,
        },
      }))) {
        throw new ManagedMcpOAuthError(
          "MCP OAuth connection changed before disconnect completed",
          "managed_mcp_oauth_persist_failed",
        );
      }
    },
    { restartUnreadable: true },
  );
}

/**
 * The provider a tool call runs with. Every write still goes through the
 * credential lease (`persistToolCallStorage`), so it records which kind of
 * write the SDK is making: a token save from a refresh it just won, an
 * invalidation after a refresh it lost, or bookkeeping (discovery, client
 * information, verifier).
 */
class ToolCallOAuthProvider extends ManagedMcpOAuthProvider {
  writeKind: "tokens" | "invalidate" | "other" = "other";
  /**
   * The access token of a grant the refresh gate could not save (`gateRefreshFetch`): it is kept
   * for this instance (`unsavedRotations`), so a failed save of the same grant by the SDK does not
   * fail the call that holds the only working copy.
   */
  unsavedAccessToken: string | null = null;
  /**
   * The access token of the grant the refresh gate answered with and that is stored (a refresh it
   * saved, or another call's grant it reused). The SDK then saves it again: that save writes nothing
   * (`persistToolCallStorage`), so it can never put back a grant a later refresh already replaced.
   */
  storedGateAccessToken: string | null = null;
  /** Set once the call is built: the refresh gate of this call's Connection. */
  refreshGate: ((send: typeof globalThis.fetch, input: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => Promise<Response>) | null = null;

  /** `ManagedMcpRefreshGatedProvider`: every refresh-token request of this call goes through the gate. */
  gateRefreshFetch(fetchFn: typeof globalThis.fetch): typeof globalThis.fetch {
    return (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      if (!this.refreshGate || !init || !isRefreshTokenRequest(init)) return fetchFn(input, init);
      return this.refreshGate(fetchFn, input, init);
    }) as typeof globalThis.fetch;
  }
  /**
   * The SDK invalidates tokens only after the provider refused a refresh (`invalid_grant`), and
   * everything after `invalid_client` / `unauthorized_client`, then ends in a plain sign-in-required
   * error; this keeps which of the two it was.
   */
  refusedRenewal: "tokens" | "client" | null = null;

  override async saveTokens(...args: Parameters<ManagedMcpOAuthProvider["saveTokens"]>): Promise<void> {
    this.writeKind = "tokens";
    try {
      await super.saveTokens(...args);
    } catch (error) {
      // Already reported by the gate, and kept for this instance: carry on with the only copy.
      if (this.unsavedAccessToken === null || args[0].access_token !== this.unsavedAccessToken) throw error;
    } finally {
      this.writeKind = "other";
    }
  }

  override async invalidateCredentials(
    ...args: Parameters<ManagedMcpOAuthProvider["invalidateCredentials"]>
  ): Promise<void> {
    this.writeKind = "invalidate";
    if (args[0] === "tokens") this.refusedRenewal = "tokens";
    else if (args[0] === "all") this.refusedRenewal = "client";
    try {
      await super.invalidateCredentials(...args);
    } finally {
      this.writeKind = "other";
    }
  }
}

/** What one tool call read, and whether another call saved newer credentials under it. */
interface ToolCallSnapshot {
  credentialId: string;
  version: number;
  supersededByConcurrentSave: boolean;
}

/** The Connection's stored row, read without the lease. `connectionId` null is the App's server default. */
async function loadCredentialSnapshot(
  serverId: string,
  mcpServerId: string,
  connectionId: string | null,
): Promise<CredentialRow> {
  const [credential] = await getDb()
    .select()
    .from(managedMcpCredentials)
    .where(connectionScope(serverId, mcpServerId, connectionId))
    .limit(1);
  if (!credential) {
    throw new ManagedMcpOAuthError(
      "MCP OAuth is not connected",
      "managed_mcp_oauth_required",
    );
  }
  return credential;
}

/**
 * A tool call's write-back: the only part of a tool call that holds the
 * credential lease (of the Connection the call runs on). When another call
 * saved credentials since this one read them (`credential_version` moved):
 * - an invalidation is dropped: the refresh it lost was raced by one that
 *   won, and wiping the winner's tokens would force a needless reconnect;
 * - a token save is written: it is the newest grant the provider issued;
 * - bookkeeping keeps the newer stored tokens instead of this call's stale ones.
 */
async function persistToolCallStorage(
  server: ServerRow,
  storage: ManagedMcpOAuthStorage,
  snapshot: ToolCallSnapshot,
  writeKind: ToolCallOAuthProvider["writeKind"],
  storedGateAccessToken: string | null = null,
): Promise<void> {
  const { credential, owner } = await acquireCredentialLease(
    server.serverId,
    server.id,
    snapshot.credentialId,
  );
  try {
    if (credential.id !== snapshot.credentialId) {
      throw new ManagedMcpOAuthError(
        "MCP OAuth connection changed before credentials were saved",
        "managed_mcp_oauth_persist_failed",
      );
    }
    if (refreshSaveFailureForTests?.()) throw new Error("synthetic credential save failure");
    // The SDK saving the grant the refresh gate answered with, which is already stored (#18267
    // review, Tenny): never written again. A refresh that landed since replaced it with a newer
    // grant, whose refresh token this one's is spent against; keep that one.
    if (writeKind === "tokens" && storedGateAccessToken !== null && storage.tokens?.access_token === storedGateAccessToken) {
      if (credential.credentialVersion !== snapshot.version) {
        snapshot.supersededByConcurrentSave = true;
        const stored = parseStorage(credential.encryptedOAuth, storage.redirectUrl);
        if (stored.authorizationState !== storage.authorizationState) {
          throw new ManagedMcpOAuthError("MCP OAuth sign-in changed during the tool call", "managed_mcp_oauth_invalid_state");
        }
        if (stored.tokens) storage.tokens = stored.tokens;
        else delete storage.tokens;
        snapshot.version = credential.credentialVersion;
        return;
      }
      await recordConnectionOAuthStatus(server, snapshot.credentialId, {
        status: "ready",
        lastError: null,
        defaultValues: { lastCheckError: null },
        expectedCredentialVersion: snapshot.version,
      });
      return;
    }
    if (credential.credentialVersion !== snapshot.version) {
      snapshot.supersededByConcurrentSave = true;
      const stored = parseStorage(credential.encryptedOAuth, storage.redirectUrl);
      if (stored.authorizationState !== storage.authorizationState) {
        throw new ManagedMcpOAuthError("MCP OAuth sign-in changed during the tool call", "managed_mcp_oauth_invalid_state");
      }
      if (writeKind === "invalidate") {
        Object.assign(storage, stored);
        if (!stored.tokens) delete storage.tokens;
        snapshot.version = credential.credentialVersion;
        return;
      }
      if (writeKind === "other") {
        if (stored.tokens) storage.tokens = stored.tokens;
        else delete storage.tokens;
      }
    }
    const [updated] = await getDb()
      .update(managedMcpCredentials)
      .set({
        encryptedOAuth: encryptManagedMcpSecret(storage),
        credentialVersion: sql`${managedMcpCredentials.credentialVersion} + 1`,
        updatedAt: currentDate(),
      })
      .where(
        and(
          eq(managedMcpCredentials.id, credential.id),
          eq(managedMcpCredentials.leaseOwner, owner),
          credentialConnectionExists(server),
        ),
      )
      .returning({ credentialVersion: managedMcpCredentials.credentialVersion });
    if (!updated) {
      throw new ManagedMcpOAuthError(
        "MCP OAuth connection changed before credentials were saved",
        "managed_mcp_oauth_persist_failed",
      );
    }
    snapshot.version = updated.credentialVersion;
    if (writeKind === "tokens") {
      // A newly issued grant proves the Connection works. A concurrent call
      // that lost the same refresh may already have marked it expired (its
      // invalidation landed first); undo that so a good grant never sits
      // behind an error status. Only this Connection (and, when it is the
      // default, the App's mirror) is touched.
      await recordConnectionOAuthStatus(server, snapshot.credentialId, {
        status: "ready",
        lastError: null,
        defaultValues: { lastCheckError: null },
      });
    }
  } finally {
    await releaseCredentialLease(credential.id, owner);
  }
}

/** How long a refresh waits for another refresh of the same Connection to finish (the credential lease). */
let refreshLockWaitMs = 12_000;
/**
 * The longest a refresh request to the provider may take. The credential lease is held meanwhile,
 * so this stays well under `OAUTH_LEASE_TTL_MS`: the lease cannot lapse while the request is out.
 */
let refreshRequestTimeoutMs = 10_000;
/** A refreshed grant's save is tried this many times, under the same lease, before it is reported unsaved. */
const REFRESH_SAVE_ATTEMPTS = 3;
/** Saves under the refresh's lease end this long before the lease would lapse. */
let refreshSaveLeaseMarginMs = 5_000;

export function __setManagedMcpRefreshTimingForTests(timing: { lockWaitMs: number; requestTimeoutMs: number; saveLeaseMarginMs?: number } | null): void {
  refreshLockWaitMs = timing?.lockWaitMs ?? 12_000;
  refreshRequestTimeoutMs = timing?.requestTimeoutMs ?? 10_000;
  refreshSaveLeaseMarginMs = timing?.saveLeaseMarginMs ?? 5_000;
}

/**
 * A refreshed grant that could not be saved, by Connection, in this process only: `from` is the
 * refresh token it replaced, which a rotating provider no longer accepts (and may answer by revoking
 * the whole grant). A later refresh of that Connection here that would send `from` saves and uses
 * this grant instead. Another instance cannot see it; the gate's event says the save failed.
 */
const unsavedRotations = new Map<string, { from: string; tokens: OAuthTokens }>();

export function __clearUnsavedManagedMcpRotationsForTests(): void {
  unsavedRotations.clear();
}

let refreshSaveFailureForTests: (() => boolean) | null = null;
let refreshSaveHangForTests = false;

/** Test seam: while set, the refresh gate's save never answers, as a hung database would not. */
export function __hangManagedMcpRefreshSaveForTests(hang: boolean): void {
  refreshSaveHangForTests = hang;
}

/**
 * Test seam: while `fail()` returns true, the refresh gate's saves and every tool-call write-back
 * fail as a database error would.
 */
export function __failManagedMcpTokenSavesForTests(fail: (() => boolean) | null): void {
  refreshSaveFailureForTests = fail;
}

type RefreshOutcome =
  /** Sent to the provider, which issued a new grant. */
  | "refreshed"
  /** Not sent: another call refreshed while this one waited; its stored grant is used. */
  | "reused_fresh_token"
  /** Sent, and the provider refused the grant (`managedMcpOAuthRefreshRefusedStatus`). */
  | "refused"
  /** No verdict on the grant: the wait timed out, the request failed or timed out, a 5xx or transient 4xx. */
  | "error"
  /** Not sent: the Connection was signed out or signed in again while this call waited. */
  | "superseded";

/**
 * Every refresh a tool call's gate handles, whatever came of it: a log line plus the
 * `server.managed_mcp.oauth_refresh` trace event (ScopeDB, like `reportSignInNeedsReconnect`). Ids,
 * fixed vocabulary, numbers and the provider's short OAuth `error` code only; never a token, a scope
 * or provider text.
 */
function reportRefreshOutcome(fields: {
  serverId: string;
  mcpServerId: string;
  connectionId: string;
  outcome: RefreshOutcome;
  waitedMs: number;
  credentialVersionBefore: number;
  credentialVersionAfter?: number;
  httpStatus?: number;
  refreshError?: string;
  error?: "lock_timeout" | "timeout" | "network" | "http" | "invalid_response";
  networkCode?: string;
  expiresIn?: number;
  refreshTokenRotated?: boolean;
  tokenSaved?: boolean;
  recoveredUnsaved?: boolean;
}): void {
  const log = fields.outcome === "refreshed" || fields.outcome === "reused_fresh_token"
    ? fields.tokenSaved === false ? console.error : console.info
    : console.warn;
  log("mcp.oauth.refresh", fields);
  recordTraceEvent("server.managed_mcp.oauth_refresh", {
    server_id: fields.serverId,
    mcp_server_id: fields.mcpServerId,
    connection_id: fields.connectionId,
    outcome: fields.outcome,
    waited_ms: fields.waitedMs,
    credential_version_before: fields.credentialVersionBefore,
    ...(fields.credentialVersionAfter !== undefined ? { credential_version_after: fields.credentialVersionAfter } : {}),
    ...(fields.httpStatus !== undefined ? { http_status: fields.httpStatus } : {}),
    ...(fields.refreshError !== undefined ? { refresh_error: fields.refreshError } : {}),
    ...(fields.error !== undefined ? { error: fields.error } : {}),
    ...(fields.networkCode !== undefined ? { network_code: fields.networkCode } : {}),
    ...(fields.expiresIn !== undefined ? { expires_in: fields.expiresIn } : {}),
    ...(fields.refreshTokenRotated !== undefined ? { refresh_token_rotated: fields.refreshTokenRotated } : {}),
    ...(fields.tokenSaved !== undefined ? { token_saved: fields.tokenSaved } : {}),
    ...(fields.recoveredUnsaved !== undefined ? { recovered_unsaved: fields.recoveredUnsaved } : {}),
  });
}

/** A token endpoint's success answer carrying `tokens`, as the SDK reads one (`OAuthTokensSchema`). */
function tokenResponse(tokens: OAuthTokens): Response {
  const { issuer: _issuer, ...wire } = tokens;
  return new Response(JSON.stringify(wire), { status: 200, headers: { "Content-Type": "application/json" } });
}

/**
 * The grant a refresh answer carries, as the SDK will store it: the parsed tokens, the refresh
 * token sent when the answer has none (the SDK's `refreshAuthorization`), and the authorization
 * server the refreshed tokens were bound to. Null when the answer is not a token response.
 */
async function refreshedGrant(response: Response, sent: string, previous: OAuthTokens, authorizationServerUrl: string | undefined): Promise<OAuthTokens | null> {
  try {
    const parsed = OAuthTokensSchema.safeParse(await response.clone().json());
    if (!parsed.success) return null;
    const { issuer: _issuer, ...tokens } = parsed.data;
    // Stamped as the SDK stamps it (`auth()`: the authorization server discovery used), since the
    // SDK's own save of this grant writes nothing (`storedGateAccessToken`).
    const issuer = previous.issuer ?? authorizationServerUrl;
    return { refresh_token: sent, ...tokens, ...(issuer ? { issuer } : {}) };
  } catch {
    return null;
  }
}

/**
 * Writes a refreshed grant under the lease the refresh holds, over the stored sign-in it read under
 * that lease. Retried a few times on an error; null when it could not be saved (the lease was lost,
 * the Connection is gone, or the database kept failing).
 */
async function saveRefreshedGrant(
  server: ServerRow,
  credentialId: string,
  owner: string,
  stored: ManagedMcpOAuthStorage,
  tokens: OAuthTokens,
  deadline: number,
): Promise<number | null> {
  for (let attempt = 0; attempt < REFRESH_SAVE_ATTEMPTS; attempt += 1) {
    const remaining = deadline - currentDate().getTime();
    if (remaining <= 0) break;
    let timer: unknown;
    try {
      const outOfTime = new Promise<never>((_resolve, reject) => {
        timer = setClockTimeout(() => reject(new Error("refresh save ran out of lease time")), remaining);
      });
      if (refreshSaveFailureForTests?.()) throw new Error("synthetic refresh save failure");
      const [updated] = await Promise.race([outOfTime, (refreshSaveHangForTests ? new Promise<never>(() => undefined) : getDb()
        .update(managedMcpCredentials)
        .set({
          encryptedOAuth: encryptManagedMcpSecret({ ...stored, tokens }),
          credentialVersion: sql`${managedMcpCredentials.credentialVersion} + 1`,
          updatedAt: currentDate(),
        })
        .where(
          and(
            eq(managedMcpCredentials.id, credentialId),
            eq(managedMcpCredentials.leaseOwner, owner),
            credentialConnectionExists(server),
          ),
        )
        .returning({ credentialVersion: managedMcpCredentials.credentialVersion }))]);
      return updated?.credentialVersion ?? null;
    } catch (error) {
      console.error("mcp.oauth.refresh_save_retry", {
        serverId: server.serverId,
        mcpServerId: server.id,
        connectionId: credentialId,
        attempt: attempt + 1,
        error: error instanceof Error ? error.name : "unknown",
      });
      if (attempt + 1 < REFRESH_SAVE_ATTEMPTS) await sleep(OAUTH_LEASE_RETRY_MS * (attempt + 1));
    } finally {
      clearClockTimeout(timer);
    }
  }
  return null;
}

/**
 * A tool call's refresh-token request, one per Connection at a time across every server instance.
 *
 * The lock is the Connection's credential lease (a row lease in `managed_mcp_credentials`, the one
 * every credential write already takes), held only around the refresh: no transaction or pooled
 * connection stays open during the provider's request. A caller that finds it held waits (bounded,
 * `refreshLockWaitMs`), then reads the stored sign-in again under the lease:
 * - another call refreshed meanwhile (the stored refresh or access token is no longer the one this
 *   call holds): its grant is answered as this refresh's result, and nothing is sent, so a refresh
 *   token is never spent twice;
 * - signed out or signed in again meanwhile: nothing is sent; the call fails as a retryable refresh;
 * - otherwise the request is sent (bounded, `refreshRequestTimeoutMs`) and a new grant is saved
 *   before the lease is released, so the rotated refresh token is stored before anyone else can
 *   refresh. The SDK then saves the same grant through the provider as before.
 * Whatever grant it answers with becomes this call's tokens at once, so no later write of this call
 * (the SDK's bookkeeping, its own save of the grant) can store the spent refresh token again.
 * A grant whose save fails is kept for this instance (`unsavedRotations`) and the call goes on with it.
 * Every outcome is reported (`reportRefreshOutcome`).
 */
async function gateToolCallRefresh(
  server: ServerRow,
  storage: ManagedMcpOAuthStorage,
  snapshot: ToolCallSnapshot,
  provider: ToolCallOAuthProvider,
  send: typeof globalThis.fetch,
  input: Parameters<typeof globalThis.fetch>[0],
  init: RequestInit,
): Promise<Response> {
  const sent = (init.body as URLSearchParams).get("refresh_token") ?? "";
  const ids = { serverId: server.serverId, mcpServerId: server.id, connectionId: snapshot.credentialId };
  const callVersion = snapshot.version;
  const startedAt = currentDate().getTime();
  let lease: { credential: CredentialRow; owner: string };
  try {
    lease = await acquireCredentialLease(
      server.serverId,
      server.id,
      snapshot.credentialId,
      Math.max(1, Math.ceil(refreshLockWaitMs / OAUTH_LEASE_RETRY_MS)),
    );
  } catch (error) {
    reportRefreshOutcome({
      ...ids,
      outcome: error instanceof ManagedMcpOAuthError && error.code === "managed_mcp_oauth_busy" ? "error" : "superseded",
      ...(error instanceof ManagedMcpOAuthError && error.code === "managed_mcp_oauth_busy" ? { error: "lock_timeout" as const } : {}),
      waitedMs: currentDate().getTime() - startedAt,
      credentialVersionBefore: callVersion,
    });
    // Not an OAuth error: the SDK goes on to Raft's "refresh is temporarily unavailable" (retryable).
    throw new Error("Managed MCP OAuth refresh did not run", { cause: error });
  }
  const { credential, owner } = lease;
  const waitedMs = currentDate().getTime() - startedAt;
  // Saves stop before the lease can lapse (#18267 review, Tenny): past it, another caller may already
  // hold the lease and read the stored (spent) refresh token, so a save would come too late anyway.
  const leaseDeadline = (credential.leaseExpiresAt?.getTime() ?? currentDate().getTime() + OAUTH_LEASE_TTL_MS) - refreshSaveLeaseMarginMs;
  try {
    const stored = parseStorage(credential.encryptedOAuth, storage.redirectUrl);
    const storedTokens = stored.tokens;
    if (stored.authorizationState !== storage.authorizationState || !storedTokens?.refresh_token) {
      unsavedRotations.delete(credential.id);
      reportRefreshOutcome({ ...ids, outcome: "superseded", waitedMs, credentialVersionBefore: callVersion, credentialVersionAfter: credential.credentialVersion });
      throw new Error("Managed MCP OAuth sign-in changed while the refresh waited");
    }
    const unsaved = unsavedRotations.get(credential.id);
    if (unsaved && unsaved.from !== storedTokens.refresh_token) unsavedRotations.delete(credential.id);
    if (unsaved && unsaved.from === storedTokens.refresh_token) {
      // This instance refreshed earlier and could not save the grant; the stored refresh token is spent.
      const version = await saveRefreshedGrant(server, credential.id, owner, stored, unsaved.tokens, leaseDeadline);
      if (version !== null) {
        unsavedRotations.delete(credential.id);
        snapshot.version = version;
        provider.storedGateAccessToken = unsaved.tokens.access_token;
      } else {
        provider.unsavedAccessToken = unsaved.tokens.access_token;
      }
      storage.tokens = unsaved.tokens;
      reportRefreshOutcome({
        ...ids,
        outcome: "reused_fresh_token",
        waitedMs,
        credentialVersionBefore: callVersion,
        credentialVersionAfter: version ?? credential.credentialVersion,
        tokenSaved: version !== null,
        recoveredUnsaved: true,
      });
      return tokenResponse(unsaved.tokens);
    }
    if (storedTokens.refresh_token !== sent || storedTokens.access_token !== storage.tokens?.access_token) {
      snapshot.version = credential.credentialVersion;
      provider.storedGateAccessToken = storedTokens.access_token;
      storage.tokens = storedTokens;
      reportRefreshOutcome({ ...ids, outcome: "reused_fresh_token", waitedMs, credentialVersionBefore: callVersion, credentialVersionAfter: credential.credentialVersion });
      return tokenResponse(storedTokens);
    }

    const controller = new AbortController();
    const timeout = setClockTimeout(() => controller.abort(), refreshRequestTimeoutMs);
    let response: Response;
    try {
      response = await send(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal });
    } catch (error) {
      const networkCode = networkErrorCode(error);
      reportRefreshOutcome({
        ...ids,
        outcome: "error",
        error: controller.signal.aborted ? "timeout" : "network",
        ...(networkCode ? { networkCode } : {}),
        waitedMs,
        credentialVersionBefore: callVersion,
        credentialVersionAfter: credential.credentialVersion,
      });
      throw error;
    } finally {
      clearClockTimeout(timeout);
    }

    if (!response.ok) {
      // The same verdict the refresh observer gives (managedMcpGateway.ts observeOAuthRefresh).
      const errorCode = response.status >= 400 && response.status <= 499 ? await refreshErrorCode(response) : undefined;
      const transientError = errorCode === "temporarily_unavailable" || errorCode === "server_error";
      const refused = managedMcpOAuthRefreshRefusedStatus({
        status: response.status,
        ...(transientError ? { transientError: true as const } : {}),
      }) !== null;
      reportRefreshOutcome({
        ...ids,
        outcome: refused ? "refused" : "error",
        ...(refused ? {} : { error: "http" as const }),
        httpStatus: response.status,
        ...(errorCode !== undefined ? { refreshError: errorCode } : {}),
        waitedMs,
        credentialVersionBefore: callVersion,
        credentialVersionAfter: credential.credentialVersion,
      });
      return response;
    }

    const grant = await refreshedGrant(response, sent, storedTokens, stored.discoveryState?.authorizationServerUrl ?? storage.discoveryState?.authorizationServerUrl);
    if (!grant) {
      reportRefreshOutcome({ ...ids, outcome: "error", error: "invalid_response", httpStatus: response.status, waitedMs, credentialVersionBefore: callVersion, credentialVersionAfter: credential.credentialVersion });
      return response;
    }
    const version = await saveRefreshedGrant(server, credential.id, owner, stored, grant, leaseDeadline);
    // This call holds the grant from now on. The SDK writes bookkeeping (its client's `issuer`) before
    // it saves the tokens; that write must carry this grant, never the spent one it replaced.
    storage.tokens = grant;
    if (version !== null) {
      snapshot.version = version;
      provider.storedGateAccessToken = grant.access_token;
    } else {
      unsavedRotations.set(credential.id, { from: sent, tokens: grant });
      provider.unsavedAccessToken = grant.access_token;
    }
    reportRefreshOutcome({
      ...ids,
      outcome: "refreshed",
      httpStatus: response.status,
      ...(grant.expires_in !== undefined ? { expiresIn: grant.expires_in } : {}),
      refreshTokenRotated: grant.refresh_token !== sent,
      tokenSaved: version !== null,
      waitedMs,
      credentialVersionBefore: callVersion,
      credentialVersionAfter: version ?? credential.credentialVersion,
    });
    return response;
  } finally {
    await releaseCredentialLease(credential.id, owner);
  }
}

function requiresReconnect(error: unknown): boolean {
  return error instanceof ManagedMcpGatewayError
    && error.code === "managed_mcp_oauth_required";
}

/**
 * Gives back the sign-ins that were marked expired only because they could not be read
 * (`UNREADABLE_SIGN_IN_MESSAGE`) and now can: a deployment that ran with a wrong
 * SLOCK_MCP_CREDENTIAL_KEY expires every Connection it touched, and the stored tokens are intact once
 * the right key is back. Run by the App's check, for all of the App's Connections (an expired pinned
 * Connection is refused at admission, so no tool call would reach it).
 *
 * Each is written back fenced on the `credential_version` read and on still being expired as
 * unreadable, so a sign-in, disconnect or another expiry recorded meanwhile wins. Tokens stored: `ready`
 * (the call that uses them applies the usual audience and expiry rules); none: `needs_auth`. A payload
 * that still cannot be read, for whatever reason, is left as it is.
 */
export async function restoreReadableManagedMcpSignIns(serverId: string, mcpServerId: string): Promise<void> {
  const unreadable = await getDb()
    .select({
      id: managedMcpCredentials.id,
      credentialVersion: managedMcpCredentials.credentialVersion,
      encryptedOAuth: managedMcpCredentials.encryptedOAuth,
    })
    .from(managedMcpCredentials)
    .where(and(
      eq(managedMcpCredentials.serverId, serverId),
      eq(managedMcpCredentials.mcpServerId, mcpServerId),
      eq(managedMcpCredentials.authStatus, "expired"),
      eq(managedMcpCredentials.lastError, UNREADABLE_SIGN_IN_MESSAGE),
    ));
  if (unreadable.length === 0) return;
  const server = await loadServer(serverId, mcpServerId);
  for (const credential of unreadable) {
    let storage: ManagedMcpOAuthStorage;
    try {
      storage = parseStorage(credential.encryptedOAuth);
    } catch {
      continue;
    }
    if (await recordConnectionOAuthStatus(server, credential.id, {
      status: storage.tokens ? "ready" : "needs_auth",
      lastError: null,
      defaultValues: { lastCheckError: null },
      expectedCredentialVersion: credential.credentialVersion,
      onlyIfUnreadable: true,
    })) {
      console.warn("mcp.oauth.unreadable_sign_in_restored", {
        serverId: server.serverId,
        mcpServerId: server.id,
        connectionId: credential.id,
      });
    }
  }
}

/**
 * Runs `operation` with one Connection's OAuth credentials. `connectionId` null is the App's server
 * default.
 *
 * The call itself runs on a snapshot of the stored credentials, outside the credential lease, so
 * calls on one Connection run concurrently; only a write-back the SDK makes mid-call (a refresh,
 * discovery) takes that Connection's lease (`persistToolCallStorage`). A call that needed
 * reconnecting only because a concurrent call refreshed a rotating refresh token first is run once
 * more on the newer credentials of the SAME Connection instead of marking it expired. A call that
 * failed any other way is not repeated: it may have reached the tool.
 *
 * A reactive token refresh happens inside `operation` (the SDK's refresh grant, saved through the
 * provider). When it fails for good the Connection is marked `expired`, which admission refuses
 * with `login_required` until someone signs in again; other Connections of the App are untouched.
 */
export async function withManagedMcpOAuth<T>(
  serverId: string,
  mcpServerId: string,
  operation: (
    server: ServerRow,
    provider: ManagedMcpOAuthProvider,
  ) => Promise<T>,
  expectedConfigVersion?: number,
  connectionId: string | null = null,
): Promise<T> {
  const server = await loadServer(serverId, mcpServerId);
  if (
    expectedConfigVersion !== undefined
    && server.configVersion !== expectedConfigVersion
  ) {
    throw new ManagedMcpOAuthError(
      "MCP OAuth connection changed before the operation began",
      "managed_mcp_oauth_invalid_state",
    );
  }
  // The Connection is fixed by the first read: a retry never moves to another one (for example a
  // server default switched in between).
  let target = connectionId;
  for (let attempt = 0; ; attempt += 1) {
    const credential = await loadCredentialSnapshot(serverId, mcpServerId, target);
    target = credential.id;
    let storage: ManagedMcpOAuthStorage;
    try {
      storage = parseStorage(credential.encryptedOAuth);
    } catch (error) {
      if (!isUnreadableStoredSignIn(error)) throw error;
      // A sign-in nobody can use any more: say so as an expired sign-in (the App reads
      // `sign_in_expired`, with Sign in again), not as an unreachable server. Fenced on the version
      // read, so a sign-in saved meanwhile is left alone.
      // Once: a Connection already marked expired is not written or announced again on every check.
      if (credential.authStatus !== "expired" && await recordConnectionOAuthStatus(server, credential.id, {
        status: "expired",
        lastError: UNREADABLE_SIGN_IN_MESSAGE,
        defaultValues: { lastCheckedAt: currentDate(), lastCheckError: UNREADABLE_SIGN_IN_MESSAGE },
        expectedCredentialVersion: credential.credentialVersion,
      })) {
        reportSignInNeedsReconnect("unreadable_sign_in", {
          serverId: server.serverId,
          mcpServerId: server.id,
          connectionId: credential.id,
        });
        await notifyMcpConnectionNeedsSignIn({
          trigger: "oauth_write",
          serverId: server.serverId,
          mcpServerId: server.id,
          connection: { ...credential, authStatus: "expired" },
        });
      }
      throw new ManagedMcpOAuthError(UNREADABLE_SIGN_IN_MESSAGE, "managed_mcp_oauth_required");
    }
    // Tokens recorded for another server are never sent, and never refreshed: the refresh grant
    // would go to whichever authorization server the CURRENT endpoint declares.
    if (storage.tokens && !connectionAudienceMatches(credential, server)) {
      if (await recordConnectionOAuthStatus(server, credential.id, {
        status: "needs_auth",
        lastError: "The MCP server address changed; sign in again",
      })) {
        await notifyMcpConnectionNeedsSignIn({
          trigger: "oauth_write",
          serverId: server.serverId,
          mcpServerId: server.id,
          connection: { ...credential, authStatus: "needs_auth" },
        });
      }
      throw new ManagedMcpOAuthError(
        "MCP OAuth sign-in belongs to a different server address",
        "managed_mcp_oauth_required",
      );
    }
    if (!storage.tokens)
      throw new ManagedMcpOAuthError(
        "MCP OAuth is not connected",
        "managed_mcp_oauth_required",
      );
    const hadRefreshToken = Boolean(storage.tokens.refresh_token);
    const snapshot: ToolCallSnapshot = {
      credentialId: credential.id,
      version: credential.credentialVersion,
      supersededByConcurrentSave: false,
    };
    const provider: ToolCallOAuthProvider = new ToolCallOAuthProvider(storage, () =>
      persistToolCallStorage(server, storage, snapshot, provider.writeKind, provider.storedGateAccessToken));
    provider.refreshGate = (send, input, init) =>
      gateToolCallRefresh(server, storage, snapshot, provider, send, input, init);
    try {
      return await operation(server, provider);
    } catch (error) {
      if (attempt === 0 && requiresReconnect(error)) {
        const latest = await loadCredentialSnapshot(serverId, mcpServerId, credential.id);
        // Our own write-backs move `snapshot.version`; only someone else's save
        // makes the stored version differ from it.
        if (snapshot.supersededByConcurrentSave || latest.credentialVersion !== snapshot.version) {
          continue;
        }
      }
      const reconnectRequired = requiresReconnect(error);
      const reason = reconnectRequired ? managedMcpOAuthReconnectReason(hadRefreshToken, provider.refusedRenewal, error) : null;
      const message = reason?.message ?? "MCP request failed; retry without reconnecting";
      const recorded = await recordConnectionOAuthStatus(server, snapshot.credentialId, {
        status: reconnectRequired ? "expired" : "ready",
        lastError: message,
        defaultValues: {
          lastCheckedAt: currentDate(),
          lastCheckError: message,
        },
        // Only while the stored credentials are still the ones this call last
        // saw. A late refresh or request failure must not mark a replaced or
        // disconnected Connection ready, nor expire a newer grant.
        expectedCredentialVersion: snapshot.version,
      });
      // Only once the expiry is recorded: a verdict the fence rejected came from credentials that are
      // no longer the stored ones, so it says nothing about the Connection as it is now.
      if (reason && recorded) {
        const refreshError = error instanceof ManagedMcpGatewayError ? error.oauthRefresh?.errorCode : undefined;
        reportSignInNeedsReconnect("reconnect_required", {
          serverId: server.serverId,
          mcpServerId: server.id,
          connectionId: snapshot.credentialId,
          cause: reason.cause,
          category: reason.category,
          hadRefreshToken,
          ...(refreshError !== undefined ? { refreshError } : {}),
        });
        // Whoever can sign it in again hears of it now, not when an Agent next asks (#proj-apps:#70).
        await notifyMcpConnectionNeedsSignIn({
          trigger: "oauth_write",
          serverId: server.serverId,
          mcpServerId: server.id,
          connection: { ...credential, authStatus: "expired", credentialVersion: snapshot.version },
        });
      }
      throw error;
    }
  }
}
