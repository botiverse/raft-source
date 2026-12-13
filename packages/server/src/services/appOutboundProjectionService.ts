import { createHmac } from "node:crypto";
import { projectCoarseServerPlan } from "./serverPlanProjection";
import { APP_SERVER_ADMINS_GROUP, currentTimeMs } from "@botiverse/raft-shared";
import { and, desc, eq, exists, gte, inArray, isNotNull, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  agents,
  channels,
  computers,
  machines,
  oauthAccessTokens,
  oauthAgentAutoGrantBlocks,
  oauthClients,
  oauthGrants,
  oauthUserConsents,
  serverAgentMembers,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import type { VerifiedAppInstallationCredential } from "./appInstallationCredentialService";
import { accountModeServerInfoInScope, type AppOutboundGroup } from "./appOutboundPermissionService";
import { activeAppBotOrOrdinaryAgent, agentFindableBy, listedServerAgent } from "./agentMemberListPolicy";
import { userCanActOnAgentResource } from "../lib/actorPermissions";
import { evaluateAccountLoginGate } from "./oauthAccountLogin";
import { appCardExecutorKnownNow } from "./appCardExecutors";
import { appSubjectForUser, type AppSubject } from "./appSubjectService";
import type { LiveActivityReading, LiveActivityTarget } from "./agentOrchestrator";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MEMBER_REF_KEY_ENV = "RAFT_APP_MEMBER_REF_KEY";
const MEMBER_REF_KEY_VERSION_ENV = "RAFT_APP_MEMBER_REF_KEY_VERSION";

let testMemberRefKey: Buffer | null = null;

export class AppOutboundProjectionError extends Error {}

export function __setAppMemberRefKeyForTests(key: Buffer | null) {
  testMemberRefKey = key;
}

function memberRefKey(): Buffer {
  if (testMemberRefKey) return testMemberRefKey;
  const raw = process.env[MEMBER_REF_KEY_ENV]?.trim();
  if (!raw) throw new AppOutboundProjectionError(`${MEMBER_REF_KEY_ENV} is required`);
  const key = /^[0-9a-f]{64,}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length < 32) throw new AppOutboundProjectionError(`${MEMBER_REF_KEY_ENV} must decode to at least 32 bytes`);
  return key;
}

function memberRefKeyVersion(): number {
  const version = Number(process.env[MEMBER_REF_KEY_VERSION_ENV] ?? "1");
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new AppOutboundProjectionError(`${MEMBER_REF_KEY_VERSION_ENV} must be a positive integer`);
  }
  return version;
}

function lengthPrefixed(parts: readonly string[]): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const value = Buffer.from(part, "utf8");
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(value.length);
    chunks.push(length, value);
  }
  return Buffer.concat(chunks);
}

export function deriveAppMemberRef(input: {
  clientId: string;
  installationId: string;
  principalId: string;
}): { member_ref: string; key_version: number } {
  const keyVersion = memberRefKeyVersion();
  const memberRef = createHmac("sha256", memberRefKey())
    .update(lengthPrefixed([String(keyVersion), input.clientId, input.installationId, input.principalId]))
    .digest("base64url");
  return { member_ref: memberRef, key_version: keyVersion };
}

/**
 * A `member_ref` as an App hands it back to Raft (`dm:member:<member_ref>`,
 * #proj-apps:#139). Opaque to the App; minted only by
 * {@link parseAppMemberRef}, and it names someone only by matching
 * {@link deriveAppMemberRef} for the same App and installation.
 */
export type AppMemberRef = string & { readonly __appMemberRef: unique symbol };

/** 43 base64url characters: the HMAC-SHA256 deriveAppMemberRef gives. */
const APP_MEMBER_REF_RE = /^[A-Za-z0-9_-]{43}$/;

/** Accept a string as a `member_ref`; anything not shaped like one names no one. */
export function parseAppMemberRef(raw: string): AppMemberRef | null {
  return APP_MEMBER_REF_RE.test(raw) ? raw as AppMemberRef : null;
}

function requireGroup(credential: VerifiedAppInstallationCredential, group: AppOutboundGroup) {
  if (!credential.groups.includes(group)) {
    throw new AppOutboundProjectionError(`Installation credential lacks ${group} read authority`);
  }
}

const planProjection = projectCoarseServerPlan;

// How many of the most recent signers' kill switch decisions one check reads.
const SERVER_INFO_SIGNERS_CHECKED = 20;

/**
 * Whether an installation without `server` may see its Server's own basic
 * info (GET /server's whitelisted fields, ACCOUNT_MODE_SERVER_INFO_EVENTS):
 * #proj-apps:#98 (Tenny 0530a2c3, Warden 7600ffe0 and e47da53c). The App is
 * in account mode and in scope on this Server (accountModeServerInfoInScope),
 * and someone here signed in to it for every Server: a current non-guest,
 * non-retired member with an active account-mode consent and a non-revoked
 * account-mode login record (expired is fine, as for the own-role read), for
 * whom the kill switch is on. The switch is bucketed per person, so it is read
 * for the most recent signers by login, at most SERVER_INFO_SIGNERS_CHECKED,
 * stopping at the first allowed. Computed live on every read and delivery and
 * stored nowhere: once the last such person leaves or revokes, the next read
 * is refused and the next delivery suppressed. The caller has checked that the
 * credential or installation lacks `server`.
 */
export async function accountModeServerInfoEligible(
  installation: { clientId: string; serverId: string },
  executor: DatabaseExecutor = getDb(),
): Promise<boolean> {
  const [client] = await executor.select({
    loginMode: oauthClients.loginMode,
    appType: oauthClients.appType,
    serverId: oauthClients.serverId,
    accountLoginSuspendedAt: oauthClients.accountLoginSuspendedAt,
  }).from(oauthClients).where(eq(oauthClients.id, installation.clientId)).limit(1);
  if (!client || !accountModeServerInfoInScope(client, installation.serverId)) return false;
  const consent = executor.select({ one: sql`1` }).from(oauthUserConsents).where(and(
    eq(oauthUserConsents.clientId, installation.clientId),
    eq(oauthUserConsents.userId, serverMembers.userId),
    isNull(oauthUserConsents.serverId),
    isNull(oauthUserConsents.revokedAt),
  ));
  const lastLogin = sql`max(${oauthAccessTokens.createdAt})`;
  const signers = await executor.select({ userId: serverMembers.userId })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .innerJoin(servers, eq(servers.id, serverMembers.serverId))
    .innerJoin(oauthAccessTokens, and(
      eq(oauthAccessTokens.clientId, installation.clientId),
      eq(oauthAccessTokens.userId, serverMembers.userId),
      eq(oauthAccessTokens.principalType, "human"),
      isNull(oauthAccessTokens.serverId),
      isNull(oauthAccessTokens.revokedAt),
    ))
    .where(and(
      eq(serverMembers.serverId, installation.serverId),
      ne(serverMembers.role, "guest"),
      isNull(users.retiredAt),
      isNull(servers.deletedAt),
      ne(servers.kind, "joint_storage"),
      exists(consent),
    ))
    .groupBy(serverMembers.userId)
    .orderBy(desc(lastLogin), serverMembers.userId)
    .limit(SERVER_INFO_SIGNERS_CHECKED);
  for (const signer of signers) {
    const decision = await evaluateAccountLoginGate({
      userId: signer.userId,
      clientRecordId: installation.clientId,
      accountLoginSuspendedAt: client.accountLoginSuspendedAt,
      surface: "installation_server_info",
    }, executor);
    if (decision.allowed) return true;
    // The App's own suspension refuses everyone alike.
    if (decision.reason === "app_suspended") return false;
  }
  return false;
}

// What GET /server shows an installation without `server` that is
// accountModeServerInfoEligible: only what the App could already see at
// sign-in (/api/oauth/servers: id, name, slug; /api/oauth/serverinfo:
// avatar_url, coarse plan), never its members. A whitelist on purpose: a field
// added to /server is NOT shown this way until it is added here, in review
// (#proj-apps:#98, Tenny 53bc0962: created_at and config were dropped).
const SERVER_INFO_KEYS = ["id", "name", "slug", "avatar_url", "is_paid", "plan_tier"] as const;

function pick<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<T, K>;
}

export async function getAppServerProjection(
  credential: VerifiedAppInstallationCredential,
  dbOrTx: ReturnType<typeof getDb> = getDb(),
) {
  // Without `server`, only an eligible account-mode App reads the basic info;
  // any other gets today's refusal, byte for byte.
  const viaServerGroup = credential.groups.includes("server");
  if (!viaServerGroup && !await accountModeServerInfoEligible(credential, dbOrTx)) requireGroup(credential, "server");
  const [server] = await dbOrTx.select({
    id: servers.id,
    name: servers.name,
    slug: servers.slug,
    avatarUrl: servers.avatarUrl,
    createdAt: servers.createdAt,
    plan: servers.plan,
    translationEnabled: servers.translationEnabled,
    agentAllChannelGreetingEnabled: servers.agentAllChannelGreetingEnabled,
  }).from(servers).where(and(
    eq(servers.id, credential.serverId),
    isNull(servers.deletedAt),
  )).limit(1);
  if (!server) return null;
  const info = {
    id: server.id,
    name: server.name,
    slug: server.slug,
    avatar_url: server.avatarUrl,
    created_at: server.createdAt,
    config: {
      translation_enabled: server.translationEnabled,
      agent_all_channel_greeting_enabled: server.agentAllChannelGreetingEnabled,
    },
    ...planProjection(server.plan),
  };
  if (!viaServerGroup) return pick(info, SERVER_INFO_KEYS);

  const [humanMembers, agentMembers] = await Promise.all([
    // A retired (deleted) account keeps its membership row for history; to an
    // app it is gone, as the server.member_removed it was sent says.
    dbOrTx.select({ principalId: serverMembers.userId, role: serverMembers.role })
      .from(serverMembers)
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .where(and(eq(serverMembers.serverId, credential.serverId), isNull(users.retiredAt))),
    // Not a personal assistant: an App never finds one (agentFindableBy with no
    // finder), as the server.member_* events never name one.
    dbOrTx.select({ principalId: serverAgentMembers.agentId, role: serverAgentMembers.role })
      .from(serverAgentMembers)
      .innerJoin(agents, eq(agents.id, serverAgentMembers.agentId))
      .where(and(eq(serverAgentMembers.serverId, credential.serverId), agentFindableBy({}))),
  ]);
  const members = [
    ...humanMembers.map((member) => ({ principal_type: "human" as const, ...member })),
    ...agentMembers.map((member) => ({ principal_type: "agent" as const, ...member })),
  ].map((member) => ({
    ...deriveAppMemberRef({
      clientId: credential.clientId,
      installationId: credential.installationId,
      principalId: member.principalId,
    }),
    principal_type: member.principal_type,
    role: member.role,
    membership_state: "active" as const,
  }));
  return { ...info, members };
}

// A human's role for an installation, only after a real Login with Raft to
// this App. A preview-only consent is not a login. Expired login tokens still
// witness that login; explicit revocation marks every token revoked and also
// revokes consent. Account-mode login has no Server, but only reaches a live
// non-guest member on this installation's Server, and only while the kill
// switch (oauth_account_login) is on for the person: off, the answer is the
// one for no login at all, so it never says the person signed in. A login
// bound to this Server is preferred and never reads the switch. The
// transaction passed by the route also checked the installation and that the
// credential's groups are still within its effective groups.
export async function getAppHumanMemberRole(
  credential: VerifiedAppInstallationCredential,
  sub: string,
  dbOrTx: ReturnType<typeof getDb> = getDb(),
): Promise<{ role: "owner" | "admin" | "member" | "guest" } | null> {
  // RFC 079, #proj-apps:#98 (Tenny, #proj-stamp:#127 3b7ae5b7): an App in
  // account mode may read, without the `server` group, the role of a person
  // who signed in to it for every Server: their consent at login already
  // showed it their Servers and roles. Everyone else, guests included, gets
  // the refusal an installation without `server` gets today, so the read never
  // tells the App whether someone is a member.
  const viaServerGroup = credential.groups.includes("server");
  if (!viaServerGroup && !await isAccountModeApp(credential.clientId, dbOrTx)) requireGroup(credential, "server");
  const miss = () => {
    if (viaServerGroup) return null;
    throw new AppOutboundProjectionError("Installation credential lacks server read authority");
  };
  if (!UUID_RE.test(sub)) return miss();
  const accountLogin = and(isNull(oauthUserConsents.serverId), isNull(oauthAccessTokens.serverId), ne(serverMembers.role, "guest"));
  const login = dbOrTx.select({ one: sql`1` }).from(oauthAccessTokens).where(and(
    eq(oauthAccessTokens.clientId, credential.clientId),
    eq(oauthAccessTokens.userId, serverMembers.userId),
    eq(oauthAccessTokens.principalType, "human"),
    isNull(oauthAccessTokens.revokedAt),
    viaServerGroup
      ? or(and(eq(oauthUserConsents.serverId, credential.serverId), eq(oauthAccessTokens.serverId, credential.serverId)), accountLogin)
      : accountLogin,
  ));
  const [member] = await dbOrTx.select({
    userId: serverMembers.userId,
    role: serverMembers.role,
    consentServerId: oauthUserConsents.serverId,
    accountLoginSuspendedAt: oauthClients.accountLoginSuspendedAt,
  })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .innerJoin(servers, eq(servers.id, serverMembers.serverId))
    .innerJoin(oauthUserConsents, and(
      eq(oauthUserConsents.userId, serverMembers.userId),
      eq(oauthUserConsents.clientId, credential.clientId),
      isNull(oauthUserConsents.revokedAt),
    ))
    .innerJoin(oauthClients, eq(oauthClients.id, oauthUserConsents.clientId))
    .where(and(
      eq(serverMembers.serverId, credential.serverId),
      eq(serverMembers.userId, sub),
      isNull(users.retiredAt),
      isNull(servers.deletedAt),
      ne(servers.kind, "joint_storage"),
      exists(login),
    ))
    // The login bound to this Server first: only when none applies does the
    // one for every Server answer, and the kill switch gate is read.
    .orderBy(sql`${oauthUserConsents.serverId} ASC NULLS LAST`)
    .limit(1);
  if (member && (member.consentServerId !== null || (await evaluateAccountLoginGate({
    userId: member.userId,
    clientRecordId: credential.clientId,
    accountLoginSuspendedAt: member.accountLoginSuspendedAt,
    surface: "installation_member_role",
  }, dbOrTx)).allowed)) return { role: member.role };
  // #proj-apps:#130: a person this App knows through a successful card
  // execute on this installation (appCardExecutors.ts), not ended. With
  // `server` it counts as a Server-bound sign-in does: whatever their role,
  // no switch. Without `server` (account mode; Warden), only for a non-guest
  // and only while the account-login switches allow them, as for an
  // account-mode sign-in: the execute JWT already named this Server and their
  // role to the App. Everyone else keeps the one refusal, byte for byte.
  const [known] = await dbOrTx.select({ role: serverMembers.role, accountLoginSuspendedAt: oauthClients.accountLoginSuspendedAt })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .innerJoin(servers, eq(servers.id, serverMembers.serverId))
    .innerJoin(oauthClients, eq(oauthClients.id, credential.clientId))
    .where(and(
      eq(serverMembers.serverId, credential.serverId),
      eq(serverMembers.userId, sub),
      isNull(users.retiredAt),
      isNull(servers.deletedAt),
      ne(servers.kind, "joint_storage"),
      viaServerGroup ? undefined : ne(serverMembers.role, "guest"),
      appCardExecutorKnownNow(dbOrTx, { installationId: credential.installationId, userId: serverMembers.userId }),
    ))
    .limit(1);
  if (!known) return miss();
  if (!viaServerGroup && !(await evaluateAccountLoginGate({
    userId: sub,
    clientRecordId: credential.clientId,
    accountLoginSuspendedAt: known.accountLoginSuspendedAt,
    surface: "installation_member_role",
  }, dbOrTx)).allowed) return miss();
  return { role: known.role };
}

/**
 * The roles `GET /api/app-installation/members?role=` lists (#proj-apps:#137,
 * Tenny 5b15d531): owners and admins and nothing else. Listing ordinary
 * members is a different decision; do not widen this list.
 */
export const APP_SERVER_ADMIN_ROLES = ["owner", "admin"] as const;
export type AppServerAdminRole = (typeof APP_SERVER_ADMIN_ROLES)[number];

/** A refusal of the owners/admins list the route sends as is (status, code, text). */
export class AppServerAdminListError extends Error {
  constructor(readonly status: 400 | 403, readonly code: string, message: string) {
    super(message);
  }
}

/** The 403 an installation gets until an admin of its Server approved `server_admins`. */
export const SERVER_ADMINS_NOT_GRANTED_CODE = "server_admins_not_granted";
/** The 400 for a missing or unsupported `role`. */
export const INVALID_ROLE_FILTER_CODE = "invalid_role";

/**
 * `role` as the route received it: `owner`, `admin` or both, comma-separated
 * and/or repeated, each once. Anything else (missing, empty, another role,
 * a nested query object) is null.
 */
export function parseAppServerAdminRoles(raw: unknown): AppServerAdminRole[] | null {
  const values = typeof raw === "string" ? [raw] : Array.isArray(raw) && raw.every((value) => typeof value === "string") ? raw as string[] : null;
  if (!values) return null;
  const roles = new Set<AppServerAdminRole>();
  for (const part of values.flatMap((value) => value.split(","))) {
    const role = part.trim();
    if (!(APP_SERVER_ADMIN_ROLES as readonly string[]).includes(role)) return null;
    roles.add(role as AppServerAdminRole);
  }
  return roles.size > 0 ? APP_SERVER_ADMIN_ROLES.filter((role) => roles.has(role)) : null;
}

/** One owner or admin as the list shows them: `sub` once they signed in to the App, else `member_ref`. */
export type AppServerAdminEntry =
  | { sub: AppSubject; role: AppServerAdminRole }
  | { member_ref: string; role: AppServerAdminRole };

/**
 * Everyone who holds one of `roles` on the installation's one Server, whether
 * or not they ever signed in to this App (#proj-apps:#137, Tenny 5b15d531 and
 * 51edd2d5): people only (Agents are in server_agent_members and never
 * listed), no retired account, and nothing but an id and `role`: no name,
 * handle, email or avatar. Needs the installer-approved `server_admins`
 * group on the credential; nothing else stands in for it, `server` included.
 *
 * The id keeps the rule the rest of the design keeps: an App learns a
 * person's `sub` (today their global user id) only when that person signs in
 * to it. So `sub` only for someone the per-person read
 * (getAppHumanMemberRole) answers for with this same credential, by the same
 * rules. With `server`: a login bound to this Server, a card execute on this
 * installation not ended, or an account-mode login while the account-login
 * gate allows the person. Without `server`, only for an App in account mode:
 * an account-mode login or a card execute, either only while the gate allows
 * the person (Warden, #17620); any other App gets no `sub` at all, as its
 * per-person read refuses everyone. Everyone else gets the pairwise
 * `member_ref` GET /server uses (deriveAppMemberRef), which means nothing
 * outside this installation. The list is for routing a request: an App still
 * checks the approver's role at that moment with GET /members/:sub/role.
 */
export async function listAppServerAdmins(
  credential: VerifiedAppInstallationCredential,
  rawRoles: unknown,
  dbOrTx: ReturnType<typeof getDb> = getDb(),
): Promise<AppServerAdminEntry[]> {
  if (!credential.groups.includes(APP_SERVER_ADMINS_GROUP)) {
    throw new AppServerAdminListError(403, SERVER_ADMINS_NOT_GRANTED_CODE,
      `This installation has not been granted ${APP_SERVER_ADMINS_GROUP}: declare it, and an admin of this Server approves it (at install, or Approve update in Settings > Apps); then mint a new installation token`);
  }
  const roles = parseAppServerAdminRoles(rawRoles);
  if (!roles) {
    throw new AppServerAdminListError(400, INVALID_ROLE_FILTER_CODE, "role must be owner, admin, or owner,admin");
  }
  const consent = (serverId: string | null) => dbOrTx.select({ one: sql`1` }).from(oauthUserConsents).where(and(
    eq(oauthUserConsents.clientId, credential.clientId),
    eq(oauthUserConsents.userId, serverMembers.userId),
    serverId === null ? isNull(oauthUserConsents.serverId) : eq(oauthUserConsents.serverId, serverId),
    isNull(oauthUserConsents.revokedAt),
  ));
  // Expired tokens still witness the login; revocation does not (as the per-person read).
  const login = (serverId: string | null) => dbOrTx.select({ one: sql`1` }).from(oauthAccessTokens).where(and(
    eq(oauthAccessTokens.clientId, credential.clientId),
    eq(oauthAccessTokens.userId, serverMembers.userId),
    eq(oauthAccessTokens.principalType, "human"),
    serverId === null ? isNull(oauthAccessTokens.serverId) : eq(oauthAccessTokens.serverId, serverId),
    isNull(oauthAccessTokens.revokedAt),
  ));
  const viaServerGroup = credential.groups.includes("server");
  // Without `server`, the per-person read answers only an account-mode App.
  const subsReadable = viaServerGroup || await isAccountModeApp(credential.clientId, dbOrTx);
  const rows = await dbOrTx.select({
    userId: serverMembers.userId,
    role: serverMembers.role,
    boundLogin: sql<boolean>`${and(exists(consent(credential.serverId)), exists(login(credential.serverId)))}`,
    accountLogin: sql<boolean>`${and(exists(consent(null)), exists(login(null)))}`,
    cardExecutor: sql<boolean>`${appCardExecutorKnownNow(dbOrTx, { installationId: credential.installationId, userId: serverMembers.userId })}`,
  })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .innerJoin(servers, eq(servers.id, serverMembers.serverId))
    .where(and(
      eq(serverMembers.serverId, credential.serverId),
      inArray(serverMembers.role, roles),
      isNull(users.retiredAt),
      isNull(servers.deletedAt),
      ne(servers.kind, "joint_storage"),
    ))
    // Owners first, then admins; a stable order within each.
    .orderBy(desc(serverMembers.role), serverMembers.userId);
  let accountLoginSuspendedAt: Date | null | undefined;
  const entries: AppServerAdminEntry[] = [];
  for (const row of rows) {
    const role = row.role as AppServerAdminRole;
    // With `server`, a login bound to this Server and a card execute need no
    // gate; without it neither counts ungated (getAppHumanMemberRole).
    let signedIn = subsReadable && viaServerGroup && (row.boundLogin || row.cardExecutor);
    const gated = subsReadable && !signedIn && (row.accountLogin || (!viaServerGroup && row.cardExecutor));
    if (gated) {
      if (accountLoginSuspendedAt === undefined) {
        const [client] = await dbOrTx.select({ suspendedAt: oauthClients.accountLoginSuspendedAt })
          .from(oauthClients).where(eq(oauthClients.id, credential.clientId)).limit(1);
        accountLoginSuspendedAt = client?.suspendedAt ?? null;
      }
      signedIn = (await evaluateAccountLoginGate({
        userId: row.userId,
        clientRecordId: credential.clientId,
        accountLoginSuspendedAt,
        surface: "installation_server_admins",
      }, dbOrTx)).allowed;
    }
    entries.push(signedIn
      ? { sub: appSubjectForUser({ clientId: credential.clientId, userId: row.userId }), role }
      : {
        member_ref: deriveAppMemberRef({ clientId: credential.clientId, installationId: credential.installationId, principalId: row.userId }).member_ref,
        role,
      });
  }
  return entries;
}

/** The App is in account mode now, in the request's snapshot. */
async function isAccountModeApp(clientId: string, dbOrTx: ReturnType<typeof getDb>): Promise<boolean> {
  const [client] = await dbOrTx.select({ loginMode: oauthClients.loginMode }).from(oauthClients).where(eq(oauthClients.id, clientId)).limit(1);
  return client?.loginMode === "account";
}

// This exposes only a yes/no decision for directory-visible Agents, not their
// creator or assistant owner. Use the same editAgents decision as Raft's agent
// settings routes, and the same snapshot as the human's role/consent lookup.
export async function canAppHumanManageAgent(
  credential: VerifiedAppInstallationCredential,
  sub: string,
  agentId: string,
  dbOrTx: ReturnType<typeof getDb> = getDb(),
): Promise<boolean> {
  requireGroup(credential, "agent");
  const member = await getAppHumanMemberRole(credential, sub, dbOrTx);
  if (!member || member.role === "guest") return false;
  if (!UUID_RE.test(agentId)) return false;
  const [agent] = await dbOrTx.select({
    creatorType: agents.creatorType,
    creatorId: agents.creatorId,
    assistantOwnerUserId: agents.assistantOwnerUserId,
  }).from(agents).where(and(
    eq(agents.id, agentId),
    eq(agents.serverId, credential.serverId),
    isNull(agents.deletedAt),
    listedServerAgent(),
  )).limit(1);
  return !!agent && userCanActOnAgentResource(member.role, sub.toLowerCase(), agent, "editAgents");
}

// Liveness of a specific Agent on this installation's Server, witnessed by a
// non-revoked login/grant to THIS App on THIS Server (#proj-stamp:#133).
// Unlike GET /api/app-installation/agents, this covers personal assistants that
// have signed in to this App (via Agent Audience JWT -> oauth_grants, or via
// OAuth code exchange -> oauth_access_tokens; expired unrevoked tokens still
// witness the login, and only explicit revocation clears it). Every miss
// (unknown ID, foreign Server, deleted Agent, disabled App Bot, revoked access,
// or a personal assistant that never signed in to this App) executes the same
// single query shape for valid UUIDs and returns { active: false }, so this
// endpoint never acts as a personal-assistant existence oracle.
export async function getAppAgentLivenessStatus(
  credential: VerifiedAppInstallationCredential,
  agentId: string,
  dbOrTx: ReturnType<typeof getDb> = getDb(),
): Promise<{ active: boolean }> {
  requireGroup(credential, "agent");
  if (!UUID_RE.test(agentId)) return { active: false };
  const grantWitness = dbOrTx.select({ one: sql`1` }).from(oauthGrants).where(and(
    eq(oauthGrants.serverId, credential.serverId),
    eq(oauthGrants.clientId, credential.clientId),
    eq(oauthGrants.agentId, agents.id),
    isNull(oauthGrants.revokedAt),
  ));
  // Explicit grant revocation writes an auto-grant block without updating
  // earlier one-time (grant_id IS NULL) tokens. Exclude any token issued on
  // or before a standing revocation block so revoking access clears the
  // witness while still honoring a fresh one-time approval made afterward.
  const revocationBlock = dbOrTx.select({ one: sql`1` }).from(oauthAgentAutoGrantBlocks).where(and(
    eq(oauthAgentAutoGrantBlocks.serverId, credential.serverId),
    eq(oauthAgentAutoGrantBlocks.clientId, credential.clientId),
    eq(oauthAgentAutoGrantBlocks.agentId, agents.id),
    gte(oauthAgentAutoGrantBlocks.createdAt, oauthAccessTokens.createdAt),
  ));
  const tokenWitness = dbOrTx.select({ one: sql`1` }).from(oauthAccessTokens)
    .leftJoin(oauthGrants, eq(oauthGrants.id, oauthAccessTokens.grantId))
    .where(and(
      eq(oauthAccessTokens.serverId, credential.serverId),
      eq(oauthAccessTokens.clientId, credential.clientId),
      eq(oauthAccessTokens.agentId, agents.id),
      eq(oauthAccessTokens.principalType, "agent"),
      isNull(oauthAccessTokens.revokedAt),
      isNull(oauthGrants.revokedAt),
      notExists(revocationBlock),
    ));
  const [agent] = await dbOrTx.select({ id: agents.id })
    .from(agents)
    .innerJoin(servers, eq(servers.id, agents.serverId))
    .leftJoin(serverAgentMembers, and(
      eq(serverAgentMembers.serverId, agents.serverId),
      eq(serverAgentMembers.agentId, agents.id),
    ))
    .leftJoin(users, eq(users.id, agents.assistantOwnerUserId))
    .leftJoin(serverMembers, and(
      eq(serverMembers.serverId, agents.serverId),
      eq(serverMembers.userId, agents.assistantOwnerUserId),
    ))
    .where(and(
      eq(agents.id, agentId),
      eq(agents.serverId, credential.serverId),
      isNull(agents.deletedAt),
      isNull(servers.deletedAt),
      ne(servers.kind, "joint_storage"),
      // Managed App Bots intentionally have no server_agent_members row
      // (appBotIdentityService.createManagedAppBot) and are gated by
      // activeAppBotOrOrdinaryAgent; ordinary agents and personal assistants
      // require a live server_agent_members row.
      or(isNotNull(agents.managedByAppInstallId), isNotNull(serverAgentMembers.agentId)),
      activeAppBotOrOrdinaryAgent(agents),
      or(
        isNull(agents.assistantOwnerUserId),
        and(isNotNull(users.id), isNull(users.retiredAt), isNotNull(serverMembers.userId)),
      ),
      or(exists(grantWitness), exists(tokenWitness)),
    ))
    .limit(1);
  return { active: Boolean(agent) };
}

// One Agent directory entry: the same columns for the list and the single read.
const appAgentProjectionColumns = {
  id: agents.id,
  handle: agents.name,
  display_name: agents.displayName,
  avatar_url: agents.avatarUrl,
  description: agents.description,
  status: agents.status,
  runtime: agents.runtime,
  model: agents.model,
  execution_mode: agents.executionMode,
  // Coarse classification only: never expose the managing installation id.
  is_app_bot: sql<boolean>`${agents.managedByAppInstallId} IS NOT NULL`,
  created_at: agents.createdAt,
  updated_at: agents.updatedAt,
};

// What the live activity read needs from a directory row; never rendered
// (withAppAgentActivity drops it).
const appAgentLiveColumns = {
  liveMachineId: agents.machineId,
  liveRuntimeError: agents.lastRuntimeError,
};

/**
 * A directory entry's `activity` (#proj-runtime:#129): a best-effort live
 * reading while `status` is `active`, `null` otherwise. `unknown` = running,
 * but no trustworthy live reading this time (a failed read is only ever
 * `unknown`). Read-only: it never changes `status`.
 */
export type AppAgentActivity = LiveActivityReading | null;

/** Where the live readings come from: AgentOrchestrator.readLiveActivities. */
export type AppAgentActivityReader = {
  readLiveActivities(targets: readonly LiveActivityTarget[]): Promise<Map<string, LiveActivityReading>>;
};

type AppAgentLiveRow = {
  id: string;
  status: string;
  liveMachineId: string | null;
  liveRuntimeError: LiveActivityTarget["lastRuntimeError"];
};

/**
 * Directory rows with `activity` added and the live-read columns dropped. Runs
 * after the projection's transaction (it reads Redis). Only `active` agents
 * are read, in one batch; with no reader, or when the read throws, every
 * active agent is `unknown` and the directory read still succeeds.
 */
export async function withAppAgentActivity<T extends AppAgentLiveRow>(
  rows: readonly T[],
  reader: AppAgentActivityReader | null,
): Promise<Array<Omit<T, keyof typeof appAgentLiveColumns> & { activity: AppAgentActivity }>> {
  const running = rows.filter((row) => row.status === "active");
  let readings = new Map<string, LiveActivityReading>();
  if (reader && running.length > 0) {
    try {
      readings = await reader.readLiveActivities(running.map((row) => ({
        id: row.id,
        machineId: row.liveMachineId,
        lastRuntimeError: row.liveRuntimeError,
      })));
    } catch (err) {
      console.warn("[AppOutboundProjection] Agent activity read failed; active agents read unknown:", err instanceof Error ? err.message : err);
    }
  }
  return rows.map(({ liveMachineId: _machineId, liveRuntimeError: _runtimeError, ...entry }) => ({
    ...entry,
    activity: entry.status === "active" ? readings.get(entry.id) ?? "unknown" : null,
  }));
}

/**
 * Which agents this installation reaches (#proj-apps:#102), as Raft's own App
 * pages read it (oauthService.oauthAppAgentAccess, the one place): the range
 * (`all` for an App without one) and the agents that are on. On `all` an agent
 * is on unless a person turned the App off for it; on `selected`, only while
 * it has an active grant.
 */
async function appInstallationAgentAccess(credential: VerifiedAppInstallationCredential, dbOrTx: DatabaseExecutor) {
  // Imported here: oauthService reaches this module through appBotIdentityService.
  const { oauthAppAgentAccess } = await import("./oauthService");
  const access = (await oauthAppAgentAccess(credential.serverId, [credential.clientId], { executor: dbOrTx })).get(credential.clientId);
  return { mode: access?.mode ?? ("all" as const), on: new Set(access?.agentIds ?? []) };
}

/** GET /api/app-installation/agents: the directory, each agent with `app_access`, and the installation's `agent_access`. */
export async function listAppAgentDirectory(
  credential: VerifiedAppInstallationCredential,
  dbOrTx: ReturnType<typeof getDb> = getDb(),
) {
  requireGroup(credential, "agent");
  const [rows, access] = await Promise.all([
    dbOrTx.select({ ...appAgentProjectionColumns, ...appAgentLiveColumns }).from(agents).where(and(
      eq(agents.serverId, credential.serverId),
      isNull(agents.deletedAt),
      // The agents a member list shows: an App never finds a personal assistant.
      listedServerAgent(),
    )),
    appInstallationAgentAccess(credential, dbOrTx),
  ]);
  return {
    agent_access: access.mode,
    agents: rows.map((row) => ({ ...row, app_access: access.on.has(row.id) })),
  };
}


/**
 * An Agent in its own Server's Agent directory: what
 * `GET /api/app-installation/agents/:agentId` answers 200 for on that Server.
 * Live, listed (listedServerAgent: no personal assistant, no disabled or
 * uninstalled App Bot), and either a managed App Bot (which has no
 * server_agent_members row, appBotIdentityService.createManagedAppBot) or an
 * Agent with a live server_agent_members row. The one predicate for that read
 * and for `agent.removed`, which announces an Agent leaving it.
 */
export function inAppAgentDirectory() {
  return and(
    isNull(agents.deletedAt),
    listedServerAgent(),
    or(
      isNotNull(agents.managedByAppInstallId),
      sql`exists (select 1 from ${serverAgentMembers} where ${serverAgentMembers.serverId} = ${agents.serverId} and ${serverAgentMembers.agentId} = ${agents.id})`,
    ),
  )!;
}

/** Of these Agents, the ones in their Server's Agent directory now (inAppAgentDirectory). */
export async function appAgentDirectoryIdsAmong(agentIds: readonly string[], executor: DatabaseExecutor): Promise<string[]> {
  if (agentIds.length === 0) return [];
  const rows = await executor.select({ id: agents.id }).from(agents)
    .where(and(inArray(agents.id, [...agentIds]), inAppAgentDirectory()));
  return rows.map((row) => row.id);
}

// One directory Agent plus its live role on this installation's Server
// (#proj-stamp:#150, Tenny 0b8ddb41 and f36edac3): the `agent` group includes
// an Agent's own role, read from server_agent_members on every call and
// nothing else about the membership. A listed App Bot answers role null: not
// a member of this Server, so no role. An ordinary Agent without a live row
// has left the Server and is a miss, like every id the directory doesn't
// list: all misses return null.
export async function getAppAgentProjection(
  credential: VerifiedAppInstallationCredential,
  agentId: string,
  dbOrTx: ReturnType<typeof getDb> = getDb(),
) {
  requireGroup(credential, "agent");
  if (!UUID_RE.test(agentId)) return null;
  const [agent] = await dbOrTx.select({ ...appAgentProjectionColumns, ...appAgentLiveColumns, role: serverAgentMembers.role })
    .from(agents)
    .leftJoin(serverAgentMembers, and(
      eq(serverAgentMembers.serverId, credential.serverId),
      eq(serverAgentMembers.agentId, agents.id),
    ))
    .where(and(
      eq(agents.id, agentId),
      eq(agents.serverId, credential.serverId),
      inAppAgentDirectory(),
    ))
    .limit(1);
  if (!agent) return null;
  const access = await appInstallationAgentAccess(credential, dbOrTx);
  return { ...agent, app_access: access.on.has(agent.id) };
}

export async function listAppPublicChannelProjections(
  credential: VerifiedAppInstallationCredential,
  dbOrTx: ReturnType<typeof getDb> = getDb(),
) {
  requireGroup(credential, "channel");
  return dbOrTx.select({
    id: channels.id,
    name: channels.name,
    type: channels.type,
    description: channels.description,
    archived_at: channels.archivedAt,
    created_at: channels.createdAt,
  }).from(channels).where(and(
    eq(channels.serverId, credential.serverId),
    eq(channels.type, "channel"),
    isNull(channels.deletedAt),
  ));
}

export async function listAppComputerProjections(
  credential: VerifiedAppInstallationCredential,
  dbOrTx: ReturnType<typeof getDb> = getDb(),
) {
  requireGroup(credential, "computer");
  const rows = await dbOrTx.select({
    id: computers.id,
    name: computers.name,
    machineId: computers.machineId,
    os: machines.os,
    daemonVersion: machines.daemonVersion,
    lastHeartbeat: machines.lastHeartbeat,
  }).from(computers)
    .leftJoin(machines, eq(machines.id, computers.machineId))
    .where(and(
      eq(computers.serverId, credential.serverId),
      isNull(computers.revokedAt),
    ));
  const machineIds = rows.flatMap((row) => row.machineId ? [row.machineId] : []);
  const hostedAgents = machineIds.length === 0
    ? []
    : await dbOrTx.select({ id: agents.id, machineId: agents.machineId })
      .from(agents).where(and(
        eq(agents.serverId, credential.serverId),
        inArray(agents.machineId, machineIds),
        isNull(agents.deletedAt),
        // Not a personal assistant, in the ids or the count: an App never finds
        // one (agentFindableBy with no finder, as countActiveAgentsByMachine).
        agentFindableBy({}),
      ));
  const includeAgentIdentities = credential.groups.includes("agent");
  const onlineAfter = currentTimeMs() - 90_000;
  return rows.map((row) => {
    const hosted = hostedAgents.filter((agent) => agent.machineId === row.machineId);
    return {
      id: row.id,
      name: row.name,
      os: row.os,
      status: row.lastHeartbeat && row.lastHeartbeat.getTime() >= onlineAfter ? "online" : "offline",
      daemon_version: row.daemonVersion,
      hosted_agent_count: hosted.length,
      ...(includeAgentIdentities ? { hosted_agent_ids: hosted.map((agent) => agent.id) } : {}),
    };
  });
}
