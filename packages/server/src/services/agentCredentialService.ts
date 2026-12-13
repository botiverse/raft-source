// Agent credential service — manages `sk_agent_*` runtime principals per
// `rfcs/034-slock-credential-rfc.zh.html#section-credential-model`.
//
// One row in `agent_credentials` per credential, bound to exactly one
// `agentId` for life. NEVER reassigned to a different agent — a fresh
// credential is issued instead. Rows are NEVER deleted; revoked rows stay
// for audit.
//
// Hot-path auth lookup: prefix-indexed (O(1) by `idx_agent_credentials_prefix_active`,
// the partial index that excludes revoked rows). Verify follows: a
// constant-time HMAC compare when the row has `api_key_hmac`; otherwise, or
// when that compare fails, argon2id (legacy rows, `AGENT_API_KEY_HMAC_SECRET`
// unset, or an HMAC from an older secret), and an argon2 success stores the
// current HMAC.
//
// This module owns:
//   - findAgentCredentialByApiKey(apiKey)   — middleware-side lookup
//   - recordAgentCredentialUse({...})       — best-effort observability triple
//   - mintAgentCredential(...) / revokeAgentCredential(...) live in step 3
//     when the mint endpoints land.
//
// Key isolation invariant (base RFC §1.4 runner key isolation): this module
// returns the raw key exactly once at mint time; subsequent reads return the
// row WITHOUT the raw key.

import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import argon2 from "argon2";
import { eq, and, isNull, isNotNull, desc, gt, inArray, like, lt, max, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { currentDate, isExternalAgentRuntime, makeIsMember } from "@botiverse/raft-shared";
import { getDb, type Database, type DatabaseExecutor } from "../db/index";
import { newAuditOperationId, recordIntegrationAuditEvent, recordIntegrationAuditEvents, recordRunnerCredentialRenewed } from "./integrationAuditService";
import { agentCredentials, agentBootstrapTokens, agents, servers, users, raftbenchServiceAgents, agentRuntimeProvisions, type AgentCredentialIssuedVia } from "../db/schema";
import { hasExactRaftbenchServiceScopes } from "../raftbench/credentialScopes";
import { assertAgentHumanCredentialCapacity } from "./agentCredentialMintLimits";
import { addTraceEvent, errorClassOf } from "../tracing/semanticTrace";
import { pgSqlState } from "../db/migrationPreflight";
import { apiKeyPrefixHashAttrs } from "../tracing/traceIdentity";
import { agentCredentialFirstUseClaimTotal, agentCredentialVerifyTotal } from "../metrics";
import { setAgentCredentialAuthCacheSecretSource } from "./agentCredentialAuthCache";

const API_KEY_PREFIX_LENGTH = 16;
const RAW_KEY_BYTES = 32;
const BOOTSTRAP_TOKEN_BYTES = 24;       // 24 random bytes → 32-char base64url body
const BOOTSTRAP_TOKEN_PREFIX_LENGTH = 12;
const DEFAULT_BOOTSTRAP_TTL_MS = 30 * 60 * 1000;  // 30 minutes (§7 default)

// Allowed scope values for `sk_agent_*` credentials (v0 active enum).
// Route allowlist in `routeAuthPolicy` is the actual enforcement; this
// list bounds what the mint endpoints will accept onto a credential row.
export const ALLOWED_AGENT_CAPABILITIES = [
  "send",
  "read",
  "mentions",
  "tasks",
  "reactions",
  "server",
  "channels",
  "knowledge",
  "mcp",
  "raftbench",
] as const;
export type AgentCapability = (typeof ALLOWED_AGENT_CAPABILITIES)[number];
const isAgentCapability = makeIsMember(ALLOWED_AGENT_CAPABILITIES);

/**
 * Least-privilege default for an external agent's `sk_agent_*` when the
 * minter does not name scopes: everything a normal member agent needs to
 * message, read, react, work its inbox / mentions / tasks, use channels and
 * threads, attach files, read knowledge and edit its own profile/avatar
 * (`send`). Excluded (must be requested explicitly by an authorized minter):
 *   - `server` — acting on the server: PATCH /server, POST /server/avatar,
 *     labs, and migrations (moving a managed agent between computers);
 *   - `mcp`    — calling managed MCP tools with server-held provider
 *     credentials.
 * A managed agent's runner credential (daemon `RUNNER_CREDENTIAL_SCOPES`)
 * carries this set plus `server` and `mcp`.
 */
export const DEFAULT_EXTERNAL_AGENT_CAPABILITIES: readonly AgentCapability[] = [
  "channels",
  "knowledge",
  "mentions",
  "reactions",
  "read",
  "send",
  "tasks",
];

/**
 * A hosted runtime's credential (Antiproton) carries what a managed agent's
 * runner credential carries: whatever an internal agent can do, a hosted one
 * can too (tygg, #raft-antiproton:9a4fe245). Role checks still run live on
 * every call, so `server` lets an admin agent edit the server, not a member.
 */
/**
 * Capability set for a managed app bot (`agents.managed_by_app_install_id
 * IS NOT NULL`). Narrower than `DEFAULT_EXTERNAL_AGENT_CAPABILITIES`: yezizp's
 * Phase-1 ask is DM people/agents, channelable, send/receive. Tasks, manual,
 * reactions, server/channel-management, knowledge, mcp are all withheld until
 * the product asks for them.
 */
export const MANAGED_APP_BOT_CAPABILITIES: readonly AgentCapability[] = [
  "send",
  "read",
  "mentions",
  "channels",
];

export const HOSTED_RUNTIME_AGENT_CAPABILITIES: readonly AgentCapability[] = [
  ...DEFAULT_EXTERNAL_AGENT_CAPABILITIES,
  "server",
  "mcp",
];

export type RequestedAgentCapabilities =
  | { ok: true; scopes: AgentCapability[] }
  | { ok: false; code: "scopes_invalid" | "scopes_empty"; error: string };

/**
 * Parse the optional `scopes` field of a mint/issue request body. Omitted →
 * `defaults`; otherwise a non-empty subset of `ALLOWED_AGENT_CAPABILITIES`.
 */
export function resolveRequestedAgentCapabilities(
  raw: unknown,
  defaults: readonly AgentCapability[],
): RequestedAgentCapabilities {
  if (raw === undefined) return { ok: true, scopes: [...defaults] };
  if (!Array.isArray(raw)) {
    return { ok: false, code: "scopes_invalid", error: "scopes must be an array of capability literals" };
  }
  let scopes: AgentCapability[];
  try {
    scopes = normalizeAgentCapabilities(raw as readonly string[]);
  } catch {
    return {
      ok: false,
      code: "scopes_invalid",
      error: `scopes must each be one of: ${ALLOWED_AGENT_CAPABILITIES.join(", ")}`,
    };
  }
  if (scopes.length === 0) {
    return { ok: false, code: "scopes_empty", error: "scopes must include at least one capability" };
  }
  return { ok: true, scopes };
}

export type RaftbenchScopeRefusal = {
  code: "raftbench_scope_not_allowed" | "raftbench_service_credential_scope_invalid";
  error: string;
};

/**
 * `raftbench` marks a RaftBench service agent's key (raftbench/controls.ts
 * registers the agent, then its provisioning mints read + raftbench). Only a
 * registered service agent may hold it, and its keys carry exactly those two.
 * The auth layer already confines any `raftbench` key, but a person could still
 * issue one for an ordinary agent, which then only gets refused (#o11y-alerts:#11).
 */
export async function raftbenchScopeRefusal(
  agentId: string,
  scopes: readonly string[],
  executor: DatabaseExecutor = getDb(),
): Promise<RaftbenchScopeRefusal | null> {
  const [service] = await executor.select({ agentId: raftbenchServiceAgents.agentId })
    .from(raftbenchServiceAgents).where(eq(raftbenchServiceAgents.agentId, agentId));
  if (service) {
    return hasExactRaftbenchServiceScopes(scopes) ? null : {
      code: "raftbench_service_credential_scope_invalid",
      error: "This is a RaftBench service agent: its key can have only the read and raftbench permissions. Ask for exactly those two.",
    };
  }
  return scopes.includes("raftbench") ? {
    code: "raftbench_scope_not_allowed",
    error: "The raftbench permission is only for a RaftBench service agent, whose key Raft issues itself. Leave raftbench out of the permissions and try again.",
  } : null;
}

// Exported so the device-code grant (task #30 PR-A2, deviceAuthService.ts)
// reuses the EXACT same pepper + lookup-hash, not a parallel one — per
// v0.8 contract v3 §5 "device-code lifecycle aligned with the existing
// bootstrap-token model" (no forked auth/pepper path).
export function getBootstrapTokenPepper(): Buffer {
  const raw = process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER || process.env.JWT_SECRET;
  if (!raw || raw.length < 32) {
    throw new Error(
      "AGENT_BOOTSTRAP_TOKEN_PEPPER or JWT_SECRET environment variable is required (>= 32 chars)",
    );
  }
  return Buffer.from(raw, "utf8");
}

export function computeTokenLookupHash(rawToken: string): Buffer {
  return createHmac("sha256", getBootstrapTokenPepper()).update(rawToken, "utf8").digest();
}

// Secret for `agent_credentials.api_key_hmac`. Deliberately separate from the
// bootstrap pepper and with no JWT_SECRET fallback: rotating it invalidates
// every stored HMAC, so it gets its own rotation boundary. Optional — when it
// is unset (or too short) mint stores no HMAC and verify stays on argon2.
export const AGENT_API_KEY_HMAC_SECRET_ENV = "AGENT_API_KEY_HMAC_SECRET";
let warnedMissingApiKeyHmacSecret = false;

function getAgentApiKeyHmacSecret(): Buffer | null {
  const raw = process.env[AGENT_API_KEY_HMAC_SECRET_ENV];
  if (!raw || raw.length < 32) {
    if (!warnedMissingApiKeyHmacSecret) {
      warnedMissingApiKeyHmacSecret = true;
      console.warn(
        `[AgentCredential] ${AGENT_API_KEY_HMAC_SECRET_ENV} unset or shorter than 32 chars — sk_agent_* keys verify with argon2 only`,
      );
    }
    return null;
  }
  return Buffer.from(raw, "utf8");
}

// The agent auth cache signs its entries with this secret, under its own label.
setAgentCredentialAuthCacheSecretSource(() => getAgentApiKeyHmacSecret());

/** HMAC-SHA-256 of a raw `sk_agent_*` key, or null when the secret is unset. */
export function computeAgentApiKeyHmac(apiKey: string): Buffer | null {
  const secret = getAgentApiKeyHmacSecret();
  return secret ? createHmac("sha256", secret).update(apiKey, "utf8").digest() : null;
}

export function extractApiKeyPrefix(apiKey: string): string {
  return apiKey.slice(0, API_KEY_PREFIX_LENGTH);
}

export function isAgentApiKey(token: string): boolean {
  return token.startsWith("sk_agent_");
}

export interface AgentCredentialLookupResult {
  credentialId: string;
  agentId: string;
  serverId: string;
  scopes: readonly string[];
  /** Who minted it; `app` only for a managed App Bot's key (appBotIdentityService). */
  issuedVia: AgentCredentialIssuedVia | null;
  /**
   * A Computer's key whose row had no `last_used_at` when it was read: this
   * request may be its first use, so the middleware claims it
   * (claimAgentCredentialFirstUse). Absent on every other key, so a key once
   * used costs nothing more.
   */
  firstUseUnclaimed?: true;
}

export interface LatestActiveAgentCredentialSummary {
  credentialId: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

export async function getLatestActiveAgentCredential(
  agentId: string,
): Promise<LatestActiveAgentCredentialSummary | null> {
  const db = getDb();
  const [row] = await db
    .select({
      credentialId: agentCredentials.id,
      createdAt: agentCredentials.createdAt,
      lastUsedAt: agentCredentials.lastUsedAt,
    })
    .from(agentCredentials)
    .where(and(eq(agentCredentials.agentId, agentId), isNull(agentCredentials.revokedAt)))
    .orderBy(desc(agentCredentials.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * Look up an agent credential by raw API key.
 *
 * Hot path: prefix lookup served by `idx_agent_credentials_prefix_active`
 * (partial index `WHERE revoked_at IS NULL`) → verify against matching rows:
 * constant-time HMAC compare when the row has `apiKeyHmac` and the secret is
 * configured; otherwise, or when the compare fails, argon2id, whose success
 * stores the current HMAC (best-effort).
 * Revoked rows are excluded by the query on every request — the middleware
 * never verifies against a revoked credential.
 *
 * Returns `null` for: unknown key, revoked credential, soft-deleted agent,
 * a runner credential whose agent is no longer on the Machine that minted it,
 * an expired credential (`authenticateAgentApiKey` tells that one apart).
 * The agent join ensures the credential's bound agent still exists.
 *
 * Uncached: every call reads the database. Only the agent-api middleware
 * caches accepted keys (agentCredentialAuthCache.ts); callers that must see a
 * revocation at once (the wake-hints stream's re-validation) call this.
 */
export async function findAgentCredentialByApiKey(
  apiKey: string,
): Promise<AgentCredentialLookupResult | null> {
  const outcome = await authenticateAgentApiKey(apiKey);
  return outcome.ok ? outcome.credential : null;
}

/** 401 code of a key that verified but whose `expires_at` has passed (#wg-rbac:#27). */
export const AGENT_CREDENTIAL_EXPIRED_CODE = "agent_credential_expired";

/** 401 code of a key that matches a revoked credential, or a deleted agent's, or a runner key off its Machine (#proj-o11y:#48). */
export const AGENT_CREDENTIAL_REVOKED_CODE = "agent_credential_revoked";
/** 401 code of a key that matches no credential at all (#proj-o11y:#48). */
export const AGENT_CREDENTIAL_UNKNOWN_CODE = "agent_credential_unknown";

export type AgentApiKeyAuthOutcome =
  /** `expiresAt`: the row's, for a caller that keeps the result (agentCredentialAuthCache.ts). */
  | { ok: true; credential: AgentCredentialLookupResult; expiresAt: Date | null }
  /**
   * `expired`: the key verified, it is not revoked and would otherwise
   * authenticate, but its `expires_at` has passed.
   * `revoked`: the key is one Raft issued but can no longer be used: its row
   * is revoked (told by HMAC only), its agent is deleted, or it is a runner
   * key whose agent left the Machine that minted it.
   * `unknown`: nothing else; no row this key verifies against.
   * `revoked` and `unknown` are terminal for that key; only `expired` renews.
   */
  | { ok: false; reason: "unknown" | "revoked" | "expired" };

/** Whether a credential's `expires_at` has passed at `now` (NULL never expires). */
export function isAgentCredentialExpired(expiresAt: Date | null, now: Date = currentDate()): boolean {
  return expiresAt !== null && expiresAt.getTime() <= now.getTime();
}

/**
 * `findAgentCredentialByApiKey` that also says why a key was refused, so the
 * agent-api middleware can answer an expired key with its own code: the
 * daemon renews on `agent_credential_expired` and never on anything else.
 * Expiry is checked only once the key has verified (by HMAC or argon2) and
 * every other condition holds, so the code reveals nothing about a key the
 * caller doesn't hold and never turns a terminal refusal into "renew me".
 * Every call reads the row. The agent-api middleware may reuse an accepted
 * result for up to 30 s (agentCredentialAuthCache.ts), but re-checks
 * `expires_at` on each reuse, so a key is still refused from the first
 * request after its `expires_at`.
 */
export async function authenticateAgentApiKey(apiKey: string): Promise<AgentApiKeyAuthOutcome> {
  const unknown = { ok: false, reason: "unknown" } as const;
  const revoked = { ok: false, reason: "revoked" } as const;
  if (!isAgentApiKey(apiKey)) return unknown;
  const db = getDb();
  const prefix = extractApiKeyPrefix(apiKey);

  // Partial index `idx_agent_credentials_prefix_active` requires the WHERE
  // clause to include `revoked_at IS NULL` for the planner to pick it up.
  const lookupStart = Date.now();
  const candidates = await db
    .select({
      id: agentCredentials.id,
      agentId: agentCredentials.agentId,
      apiKeyHash: agentCredentials.apiKeyHash,
      apiKeyHmac: agentCredentials.apiKeyHmac,
      scopes: agentCredentials.scopes,
      issuedVia: agentCredentials.issuedVia,
      issuedByMachineId: agentCredentials.issuedByMachineId,
      expiresAt: agentCredentials.expiresAt,
      lastUsedAt: agentCredentials.lastUsedAt,
    })
    .from(agentCredentials)
    .where(
      and(
        eq(agentCredentials.apiKeyPrefix, prefix),
        isNull(agentCredentials.revokedAt),
      ),
    );
  addTraceEvent("agent_credential_auth.credential_lookup.finished", {
    duration_ms: Date.now() - lookupStart,
    candidate_count: candidates.length,
    // A key nothing matches has no agent to name, and a caller without x-agent-id
    // claims none: this is all that tells one such caller from another.
    ...(candidates.length === 0 ? apiKeyPrefixHashAttrs(prefix) : {}),
  });

  const verifyStart = Date.now();
  const presentedHmac = candidates.length > 0 ? computeAgentApiKeyHmac(apiKey) : null;
  let verifiedCredential: typeof candidates[number] | null = null;
  let usedArgon2 = false;
  // The verified row carried an HMAC that did not match, but argon2 accepted
  // the key: that HMAC came from a different secret and is rewritten below.
  let staleHmac = false;
  for (const cred of candidates) {
    if (presentedHmac && cred.apiKeyHmac) {
      if (cred.apiKeyHmac.length === presentedHmac.length && timingSafeEqual(cred.apiKeyHmac, presentedHmac)) {
        verifiedCredential = cred;
        break;
      }
      // No match: a wrong key, or an HMAC stored under a secret that has since
      // changed. argon2 tells them apart, so a changed or re-created secret
      // degrades to argon2 and heals itself instead of 401ing every key.
    }
    usedArgon2 = true;
    try {
      if (!(await argon2.verify(cred.apiKeyHash, apiKey))) continue;
      verifiedCredential = cred;
      staleHmac = Boolean(presentedHmac && cred.apiKeyHmac);
      break;
    } catch {
      continue;
    }
  }
  // "none": no candidate had this prefix, so nothing was verified.
  // "argon2_rehmac": a stored HMAC was stale (secret changed); a burst of these
  // after a secret change is the signal that load went back to argon2.
  const verifyPath = candidates.length === 0
    ? "none"
    : staleHmac ? "argon2_rehmac" : usedArgon2 ? "argon2" : "hmac";
  const verifyOutcome = verifiedCredential ? "matched" : "not_matched";
  // Event name predates the HMAC path; kept for trace-query continuity.
  addTraceEvent("agent_credential_auth.argon2_verify.finished", {
    duration_ms: Date.now() - verifyStart,
    candidate_count: candidates.length,
    outcome: verifyOutcome,
    verify_path: verifyPath,
  });
  if (candidates.length > 0) agentCredentialVerifyTotal.inc({ path: verifyPath, outcome: verifyOutcome });
  if (!verifiedCredential) {
    return (await matchesRevokedAgentCredential(prefix, presentedHmac ?? computeAgentApiKeyHmac(apiKey))) ? revoked : unknown;
  }

  if (presentedHmac && (!verifiedCredential.apiKeyHmac || staleHmac)) {
    await storeAgentApiKeyHmac(verifiedCredential.id, verifiedCredential.apiKeyHash, presentedHmac);
  }

  // Resolve serverId via the bound agent. The credential row itself does
  // not carry serverId — it's derived from `agents.serverId` (FK chain).
  // Filtering on `agents.deletedAt IS NULL` keeps the contract that a
  // soft-deleted agent's credential is unusable.
  const agentLookupStart = Date.now();
  const [agentRow] = await db
    .select({ id: agents.id, serverId: agents.serverId, machineId: agents.machineId })
    .from(agents)
    .where(and(eq(agents.id, verifiedCredential.agentId), isNull(agents.deletedAt)));
  addTraceEvent("agent_credential_auth.agent_lookup.finished", {
    duration_ms: Date.now() - agentLookupStart,
    outcome: agentRow ? "found" : "missing",
  });
  if (!agentRow) return revoked;
  // A runner credential authenticates only while its agent is on the Machine
  // that minted it. Refused like an unknown key (the caller answers the same
  // 401); the event tells a leftover runner after a move apart in traces.
  if (isRunnerCredentialOffMachine(verifiedCredential, agentRow.machineId)) {
    addTraceEvent("agent_credential_auth.refused", {
      reason: RUNNER_CREDENTIAL_WRONG_MACHINE,
      credential_id: verifiedCredential.id,
      agent_id: verifiedCredential.agentId,
    });
    return revoked;
  }
  if (isAgentCredentialExpired(verifiedCredential.expiresAt)) {
    addTraceEvent("agent_credential_auth.refused", {
      reason: AGENT_CREDENTIAL_EXPIRED_CODE,
      credential_id: verifiedCredential.id,
      agent_id: verifiedCredential.agentId,
    });
    return { ok: false, reason: "expired" };
  }

  const result = {
    credentialId: verifiedCredential.id,
    agentId: verifiedCredential.agentId,
    serverId: agentRow.serverId,
    scopes: verifiedCredential.scopes,
    issuedVia: verifiedCredential.issuedVia,
    ...(verifiedCredential.issuedVia === "computer" && verifiedCredential.lastUsedAt === null ? { firstUseUnclaimed: true as const } : {}),
  } satisfies AgentCredentialLookupResult;
  return { ok: true, credential: result, expiresAt: verifiedCredential.expiresAt };
}

/**
 * Whether a key no live row verified is a revoked credential's: revoked rows
 * with its prefix (`idx_agent_credentials_prefix`), compared by HMAC only. No
 * argon2, so a row without an HMAC (or no secret) reads as unknown; only the
 * holder of the exact key can learn it was revoked. Runs on the refusal path
 * only, which the refusal guard bounds per key (agentCredentialRefusalGuard.ts).
 */
async function matchesRevokedAgentCredential(prefix: string, presentedHmac: Buffer | null): Promise<boolean> {
  if (!presentedHmac) return false;
  const lookupStart = Date.now();
  const rows = await getDb()
    .select({ apiKeyHmac: agentCredentials.apiKeyHmac })
    .from(agentCredentials)
    .where(and(eq(agentCredentials.apiKeyPrefix, prefix), isNotNull(agentCredentials.revokedAt), isNotNull(agentCredentials.apiKeyHmac)));
  const matched = rows.some(({ apiKeyHmac }) =>
    apiKeyHmac !== null && apiKeyHmac.length === presentedHmac.length && timingSafeEqual(apiKeyHmac, presentedHmac));
  addTraceEvent("agent_credential_auth.revoked_lookup.finished", {
    duration_ms: Date.now() - lookupStart,
    candidate_count: rows.length,
    outcome: matched ? "matched" : "not_matched",
  });
  return matched;
}

/** Trace label of a runner credential refused because its agent is on another Machine (or none). */
export const RUNNER_CREDENTIAL_WRONG_MACHINE = "runner_credential_wrong_machine";

/**
 * A Computer's runner credential (`issued_via = 'computer'`) is bound to the
 * Machine that minted it: once its agent is on another Machine, or on none, it
 * no longer authenticates. A computer row with no recorded Machine (minted
 * before the column, or not attributable by the backfill) is not bound.
 * Credentials of every other origin (human, provision, app) are never bound.
 *
 * Assumes a Machine uses a runner key only while it holds the agent. The mint
 * route (POST /internal/computer/runners/:agentId/credentials) answers 404
 * unless `agents.machine_id` is the caller, and a migration's target starts
 * the agent only after the flip (start-transfer, stage/commit the workspace,
 * flip-machine, arrived, start), so it mints and uses its key after
 * `agents.machine_id` moved. If a target ever minted or ran the agent before
 * the flip, this rule would refuse that key until the flip.
 */
function isRunnerCredentialOffMachine(
  credential: { issuedVia: AgentCredentialIssuedVia | null; issuedByMachineId: string | null },
  agentMachineId: string | null,
): boolean {
  return credential.issuedVia === "computer"
    && credential.issuedByMachineId !== null
    && credential.issuedByMachineId !== agentMachineId;
}

// Row verified by argon2: store its HMAC (filling a missing one, or replacing
// one from an older secret) so later requests take the fast path. Conditional
// on the hash just verified. Best-effort: auth already passed.
async function storeAgentApiKeyHmac(credentialId: string, apiKeyHash: string, apiKeyHmac: Buffer): Promise<void> {
  try {
    await getDb()
      .update(agentCredentials)
      .set({ apiKeyHmac })
      .where(and(eq(agentCredentials.id, credentialId), eq(agentCredentials.apiKeyHash, apiKeyHash)));
  } catch (err) {
    console.warn("[AgentCredential] api_key_hmac store failed", {
      credentialId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Minimum interval between two `last_used_at` writes for the same credential
 * in this process. `last_used_at` doubles as the external-agent presence
 * signal ("seen in the last 120 s" → online), so the window must stay well
 * under 120 s: 60 s (half of it) means a wake-hints stream ticking every 25 s
 * is written every 2-3 ticks, at most ~85 s apart, instead of every other
 * tick. The map is per process: with N replicas a credential is written at
 * most N times per window, which is fine. Cutting writes further needs
 * presence split from last_used_at (#proj-o11y task #6), not a longer window.
 */
export const AGENT_CREDENTIAL_USE_WRITE_THROTTLE_MS = 60_000;
const MAX_TRACKED_CREDENTIAL_WRITES = 10_000;
const lastCredentialUseWriteMs = new Map<string, number>();
let credentialUseWriteThrottleMs = AGENT_CREDENTIAL_USE_WRITE_THROTTLE_MS;

function claimCredentialUseWrite(credentialId: string, nowMs: number): boolean {
  const last = lastCredentialUseWriteMs.get(credentialId);
  if (last !== undefined && nowMs - last < credentialUseWriteThrottleMs) return false;
  if (last === undefined && lastCredentialUseWriteMs.size >= MAX_TRACKED_CREDENTIAL_WRITES) {
    // Bound memory: drop entries whose window already expired (they would
    // write on their next request anyway).
    for (const [id, at] of lastCredentialUseWriteMs) {
      if (nowMs - at >= credentialUseWriteThrottleMs) lastCredentialUseWriteMs.delete(id);
    }
  }
  lastCredentialUseWriteMs.set(credentialId, nowMs);
  return true;
}

/**
 * Test seam: override the throttle window (`null` restores the default) and
 * forget per-credential throttle state.
 */
export function __setAgentCredentialUseThrottleMsForTests(ms: number | null): void {
  credentialUseWriteThrottleMs = ms ?? AGENT_CREDENTIAL_USE_WRITE_THROTTLE_MS;
  lastCredentialUseWriteMs.clear();
}

/** How long the best-effort last-used write waits for its row before skipping. */
export const AGENT_CREDENTIAL_USE_LOCK_TIMEOUT = "100ms";

function isLockNotAvailable(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 4; depth += 1) {
    if (typeof current === "object" && (current as { code?: unknown }).code === "55P03") return true;
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/**
 * Record observability triple (last_used_at, last_used_ip, last_used_user_agent)
 * for a successful credential auth. Best-effort: failure does not affect the
 * request path. Always called via `void recordAgentCredentialUse(...)` after
 * `next()` resolves on the middleware.
 *
 * Throttled per credential (see `AGENT_CREDENTIAL_USE_WRITE_THROTTLE_MS`):
 * resolves `null` when the write was skipped (or failed), otherwise the
 * `last_used_at` value that was written.
 */
export async function recordAgentCredentialUse(input: {
  credentialId: string;
  ip: string | null;
  userAgent: string | null;
}): Promise<Date | null> {
  const now = new Date();
  if (!claimCredentialUseWrite(input.credentialId, now.getTime())) {
    addTraceEvent("agent_credential_auth.last_used.finished", {
      duration_ms: 0,
      outcome: "throttled",
    });
    return null;
  }
  const writeStart = Date.now();
  try {
    // A revoked credential is never "seen": an already-open stream or an
    // in-flight request must not refresh its presence after revocation.
    // A short lock_timeout: while something else holds the row (a revoke, a
    // bulk revocation, an account deletion's transaction), skip this window
    // rather than hold a pooled connection waiting (#proj-o11y:058cb07b,
    // 11 s behind a rolled-back deletion on 2026-11-05).
    const updated = await getDb().transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${AGENT_CREDENTIAL_USE_LOCK_TIMEOUT}'`));
      return tx
        .update(agentCredentials)
        .set({
          lastUsedAt: now,
          lastUsedIp: input.ip,
          lastUsedUserAgent: input.userAgent,
        })
        .where(and(eq(agentCredentials.id, input.credentialId), isNull(agentCredentials.revokedAt)))
        .returning({ id: agentCredentials.id });
    });
    const outcome = updated.length > 0 ? "updated" : "revoked";
    addTraceEvent("agent_credential_auth.last_used.finished", {
      duration_ms: Date.now() - writeStart,
      outcome,
    });
    return outcome === "updated" ? now : null;
  } catch (error) {
    if (isLockNotAvailable(error)) {
      // The row is busy: this window is skipped (the throttle stays claimed),
      // the next one writes.
      addTraceEvent("agent_credential_auth.last_used.finished", {
        duration_ms: Date.now() - writeStart,
        outcome: "lock_busy",
      });
      return null;
    }
    // Let the next request retry instead of waiting out the window.
    lastCredentialUseWriteMs.delete(input.credentialId);
    addTraceEvent("agent_credential_auth.last_used.finished", {
      duration_ms: Date.now() - writeStart,
      outcome: "error",
    });
    // Swallow — observability writes must not impact auth latency / success.
    return null;
  }
}

/** An error that the same statement raises again (SQLSTATE classes 22, 23, 42, XX), not a transient one. */
function isDeterministicSqlError(error: unknown): boolean {
  const state = pgSqlState(error);
  return state !== undefined && /^(22|23|42|XX)/.test(state);
}

/** What claimAgentCredentialFirstUse came to. */
export type AgentCredentialFirstUseClaim =
  /**
   * This call wrote the key's first `last_used_at` (`usedAt`), and in the
   * same transaction ran the reset revoke its first use completes
   * (`resetRevoke`; null when there was no reset to complete).
   * `revokeErrorClass`: that revoke failed (logged here), so the claim was written alone (the key is not
   * retried on every request) and the error is the caller's to report.
   */
  | { result: "won"; usedAt: Date; resetRevoke: ResetFirstUseRevoke | null; revokeErrorClass?: string }
  /**
   * `lost`: it had been used, or revoked, in between (another replica won).
   * `in_flight`: this replica is claiming it already. `lock_busy`: a row is
   * held; nothing is written and the next request (whose read still sees no
   * `last_used_at`) claims again. `error`: the write failed transiently;
   * likewise retried. After `in_flight`, `lock_busy` and `error` the caller
   * keeps the key unclaimed, so a stream's later heartbeat claims it too.
   */
  | { result: "lost" | "in_flight" | "lock_busy" | "error" };

const firstUseClaimsInFlight = new Set<string>();

/**
 * The first use of a Computer's key (#wg-rbac:#79): write its observability
 * triple only if it has none yet (`last_used_at IS NULL`), so of all the
 * replicas that see its first requests exactly one wins, and, in the same
 * transaction, revoke what a person's reset left for this first use
 * (revokeOnFirstUse). One transaction: a replica that dies before it commits
 * leaves the key unclaimed, and the next request claims it again; nothing
 * is lost between the claim and the revoke. The middleware calls this only
 * for a key its read found with no `last_used_at`
 * (`firstUseUnclaimed`); a key once used costs nothing more. Not throttled;
 * it takes the throttle window, as recordAgentCredentialUse does. No mint or
 * renewal writes `last_used_at`, so every new key has its first use; a key
 * used before this shipped has none to claim.
 */
export async function claimAgentCredentialFirstUse(input: {
  credentialId: string;
  ip: string | null;
  userAgent: string | null;
}): Promise<AgentCredentialFirstUseClaim> {
  // A process's first requests come in a burst: one claim per replica at a time.
  if (firstUseClaimsInFlight.has(input.credentialId)) {
    agentCredentialFirstUseClaimTotal.inc({ result: "in_flight" });
    return { result: "in_flight" };
  }
  firstUseClaimsInFlight.add(input.credentialId);
  const writeStart = Date.now();
  try {
    const claim = await claimFirstUse(input);
    agentCredentialFirstUseClaimTotal.inc({ result: claim.result });
    // The same auth phase event recordAgentCredentialUse writes, so a first
    // use still shows its last-used write on the request span.
    addTraceEvent("agent_credential_auth.last_used.finished", {
      duration_ms: Date.now() - writeStart,
      outcome: claim.result === "won" ? "updated" : claim.result,
      first_use: true,
    });
    return claim;
  } finally {
    firstUseClaimsInFlight.delete(input.credentialId);
  }
}

async function claimFirstUse(input: { credentialId: string; ip: string | null; userAgent: string | null }): Promise<AgentCredentialFirstUseClaim> {
  const now = new Date();
  lastCredentialUseWriteMs.set(input.credentialId, now.getTime());
  const claimRow = async (tx: DatabaseExecutor): Promise<boolean> => {
    const claimed = await tx
      .update(agentCredentials)
      .set({ lastUsedAt: now, lastUsedIp: input.ip, lastUsedUserAgent: input.userAgent })
      .where(and(eq(agentCredentials.id, input.credentialId), isNull(agentCredentials.lastUsedAt), isNull(agentCredentials.revokedAt)))
      .returning({ id: agentCredentials.id });
    return claimed.length > 0;
  };
  let revokeErrorClass: string;
  try {
    return await getDb().transaction(async (tx): Promise<AgentCredentialFirstUseClaim> => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${AGENT_CREDENTIAL_USE_LOCK_TIMEOUT}'`));
      const { claimed, revoke } = await revokeOnFirstUse(tx, input.credentialId, now, () => claimRow(tx));
      return claimed ? { result: "won", usedAt: now, resetRevoke: revoke } : { result: "lost" };
    });
  } catch (error) {
    if (isLockNotAvailable(error)) {
      lastCredentialUseWriteMs.delete(input.credentialId);
      return { result: "lock_busy" };
    }
    console.error(`[AgentCredential] the reset revoke on the first use of ${input.credentialId} failed:`, error);
    if (!isDeterministicSqlError(error)) {
      // A dropped connection, a restart, a timeout: nothing was claimed, and
      // the next request (still reading no `last_used_at`) tries both again.
      lastCredentialUseWriteMs.delete(input.credentialId);
      return { result: "error" };
    }
    revokeErrorClass = errorClassOf(error);
  }
  // The statement itself fails (data, constraint, syntax, internal): it
  // would fail again on every request, so claim alone; the caller reports
  // the error.
  try {
    const won = await getDb().transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${AGENT_CREDENTIAL_USE_LOCK_TIMEOUT}'`));
      return claimRow(tx);
    });
    return won ? { result: "won", usedAt: now, resetRevoke: null, revokeErrorClass } : { result: "lost" };
  } catch {
    lastCredentialUseWriteMs.delete(input.credentialId);
    return { result: "error" };
  }
}

/**
 * Re-validation for long-lived connections that authenticated once at open
 * (the wake-hint stream), keyed by credential id: `active` while the
 * credential is unrevoked and unexpired, its agent and server still exist, and
 * a runner credential's agent is still on the Machine that minted it (the
 * conditions of `authenticateAgentApiKey` plus the middleware's
 * server-liveness check). Otherwise `expired` when only its `expires_at` has
 * passed (its holder renews), `invalid` for everything else.
 */
export async function agentCredentialStreamState(credentialId: string): Promise<"active" | "expired" | "invalid"> {
  const [row] = await getDb()
    .select({
      id: agentCredentials.id,
      issuedVia: agentCredentials.issuedVia,
      issuedByMachineId: agentCredentials.issuedByMachineId,
      expiresAt: agentCredentials.expiresAt,
      agentMachineId: agents.machineId,
    })
    .from(agentCredentials)
    .innerJoin(agents, and(eq(agents.id, agentCredentials.agentId), isNull(agents.deletedAt)))
    .innerJoin(servers, and(eq(servers.id, agents.serverId), isNull(servers.deletedAt)))
    .where(and(eq(agentCredentials.id, credentialId), isNull(agentCredentials.revokedAt)))
    .limit(1);
  if (!row || isRunnerCredentialOffMachine(row, row.agentMachineId)) return "invalid";
  return isAgentCredentialExpired(row.expiresAt) ? "expired" : "active";
}

/**
 * Presence read for `GET /agents`: max(last_used_at) over each agent's
 * non-revoked credentials, one query for the whole page.
 */
export async function getAgentsLastSeenAt(agentIds: readonly string[]): Promise<Map<string, Date>> {
  const result = new Map<string, Date>();
  if (agentIds.length === 0) return result;
  const db = getDb();
  const rows = await db
    .select({
      agentId: agentCredentials.agentId,
      lastSeenAt: max(agentCredentials.lastUsedAt),
    })
    .from(agentCredentials)
    .where(and(inArray(agentCredentials.agentId, [...agentIds]), isNull(agentCredentials.revokedAt)))
    .groupBy(agentCredentials.agentId);
  for (const row of rows) {
    if (!row.lastSeenAt) continue;
    const at = row.lastSeenAt instanceof Date ? row.lastSeenAt : new Date(row.lastSeenAt);
    if (!Number.isNaN(at.getTime())) result.set(row.agentId, at);
  }
  return result;
}

/**
 * Helper for the step-3 mint endpoints. Generates a raw `sk_agent_*` key
 * + its argon2id hash + its HMAC (null when the secret is unset) + the prefix
 * used for indexed lookup. Returns the raw key ONLY to the caller; never
 * persists it in raw form.
 */
export async function generateAgentApiKeyMaterial(): Promise<{
  apiKey: string;
  apiKeyHash: string;
  apiKeyHmac: Buffer | null;
  apiKeyPrefix: string;
}> {
  const apiKey = `sk_agent_${randomBytes(RAW_KEY_BYTES).toString("hex")}`;
  const apiKeyHash = await argon2.hash(apiKey);
  return {
    apiKey,
    apiKeyHash,
    apiKeyHmac: computeAgentApiKeyHmac(apiKey),
    apiKeyPrefix: extractApiKeyPrefix(apiKey),
  };
}

// ============================================================================
// Mint primitives — write paths. Used by:
//   - POST /api/agent/login                       (bootstrap exchange, gated)
//   - POST /api/agents/:id/bootstrap-tokens       (web session mint, gated)
//   - POST /internal/computer/runners/:agentId/credentials  (sk_computer mint)
// ============================================================================

export const AGENT_BOOTSTRAP_SURFACE_ENABLED_ENV = "SLOCK_SELF_HOSTED_RUNNER_BOOTSTRAP_ENABLED";

export function isAgentBootstrapSurfaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[AGENT_BOOTSTRAP_SURFACE_ENABLED_ENV] ?? "").trim().toLowerCase() === "true";
}

/**
 * Validate a scopes array submitted by a caller. Returns the canonical list
 * (deduplicated, sorted) or throws if any value is outside the v0 enum.
 */
export function normalizeAgentCapabilities(input: readonly string[]): AgentCapability[] {
  const seen = new Set<AgentCapability>();
  for (const raw of input) {
    if (!isAgentCapability(raw)) {
      throw new Error(`unsupported agent capability: ${raw}`);
    }
    seen.add(raw);
  }
  return Array.from(seen).sort();
}

/** The origins a live write path can record; `unknown` is only for backfilled rows. */
export type LiveAgentCredentialIssuedVia = Exclude<AgentCredentialIssuedVia, "unknown">;

/**
 * Where the credential comes from (`agent_credentials.issued_via`). Only a
 * person's mint (directly, or by exchanging a bootstrap token they issued)
 * names an issuer; a cloud runtime's provider-held key, a Computer's runner
 * key and an App Bot's key have none.
 */
export type AgentCredentialIssuance =
  | {
      issuedVia: "human";
      createdByUserId: string;
      issuedByMachineId?: never;
      /** A device login's session family when that session mints (revoking the session revokes the credential). */
      issuedBySessionFamilyId?: string | null;
      /**
       * The person's web (full) session family when that session mints, or
       * issued the bootstrap token exchanged for it (a security revoke of the
       * session revokes the credential, webSessionIssuedKeys.ts).
       */
      issuedByWebSessionFamilyId?: string | null;
      /**
       * The agent the raw key is answered to, when it is not the person who
       * issued it (`agent_credentials.delivered_to_agent_id`): the proposing
       * agent's claim of an `agent:create_external` card's login
       * (externalAgentCardService.ts).
       */
      deliveredToAgentId?: string | null;
    }
  | {
      issuedVia: "computer";
      createdByUserId: null;
      issuedByMachineId?: string | null;
      /** The device login's family holding the minting Computer's key, if any (revoking that session revokes the credential). */
      issuedBySessionFamilyId?: string | null;
    }
  | { issuedVia: "provision" | "app"; createdByUserId: null; issuedByMachineId?: never };

export type MintAgentCredentialInput = AgentCredentialIssuance & {
  agentId: string;
  scopes: readonly AgentCapability[];
  name?: string | null;
  /**
   * Refuse (`agent_not_external`) unless the agent's runtime is external.
   * Set by every human-facing mint path (web session, bootstrap exchange):
   * a managed agent's credentials come only from its Computer
   * (`/internal/computer/runners/:agentId/credentials`), because a key for a
   * managed agent could drain and ack the daemon's delivery buffer.
   */
  requireExternalRuntime?: boolean;
  /**
   * Rotation: revoke this credential of the same agent in the same write
   * (the login flow passes the credential its local profile held). Throws
   * `replaces_credential_invalid` when it does not belong to the agent.
   * Callers that need atomicity pass a transaction executor.
   */
  replacesCredentialId?: string | null;
  /**
   * When the credential stops authenticating (`agent_credentials.expires_at`);
   * omitted or null never expires. Set only for a runner credential minted
   * for a daemon that renews (runnerCredentialExpiry).
   */
  expiresAt?: Date | null;
};

/**
 * Mint a fresh `sk_agent_*` credential bound to `agentId`. Returns the raw
 * API key exactly once — callers MUST return it to the user in the same
 * response and then forget it. The argon2 hash and HMAC are what persist.
 *
 * One row per credential. Other credentials for the same agent are NOT
 * revoked (each device/profile holds its own); only `replacesCredentialId`,
 * when given, is revoked in the same write.
 */
let mintBeforeLockHookForTests: ((agentId: string) => Promise<void>) | null = null;
/** Tests only: runs after the key is hashed, before the agent row is locked. */
export function __setMintBeforeLockHookForTests(hook: ((agentId: string) => Promise<void>) | null): void {
  mintBeforeLockHookForTests = hook;
}

export async function mintAgentCredential(
  input: MintAgentCredentialInput,
  options: { executor?: DatabaseExecutor } = {},
): Promise<{
  credentialId: string;
  apiKey: string;
  scopes: AgentCapability[];
  agentId: string;
  serverId: string;
  agentName: string;
  replacedCredentialId: string | null;
  issuedVia: LiveAgentCredentialIssuedVia;
  expiresAt: Date | null;
}> {
  const db = options.executor ?? getDb();

  // Resolve agent + soft-delete check + server liveness in one go.
  const [agentRow] = await db
    .select({
      id: agents.id,
      name: agents.name,
      serverId: agents.serverId,
      runtime: agents.runtime,
    })
    .from(agents)
    .innerJoin(servers, and(eq(servers.id, agents.serverId), isNull(servers.deletedAt)))
    .where(and(eq(agents.id, input.agentId), isNull(agents.deletedAt)));
  if (!agentRow) {
    throw new Error("agent_missing");
  }
  if (input.requireExternalRuntime && !isExternalAgentRuntime(agentRow.runtime)) {
    throw new Error("agent_not_external");
  }

  const scopes = normalizeAgentCapabilities(input.scopes);
  const raftbenchRefusal = await raftbenchScopeRefusal(input.agentId, scopes, db);
  if (raftbenchRefusal) throw new Error(raftbenchRefusal.code);

  // Hashing is slow (argon2): before the lock, never under it.
  const material = await generateAgentApiKeyMaterial();
  await mintBeforeLockHookForTests?.(input.agentId);

  // The agent row, FOR SHARE, decides against a concurrent deleteAgent
  // (#wg-rbac:#27): either this sees the deletion and refuses, or the deletion
  // waits for this commit and then revokes the new key with the rest. Checking
  // without the lock left a window across the hash: a Computer minted a runner
  // key 3 s after its agent was deleted (production 2026-11-05).
  const { replacedCredentialId, row } = await db.transaction(async (tx) => {
    const [live] = await tx.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, input.agentId), isNull(agents.deletedAt)))
      .for("share", { of: agents });
    if (!live) throw new Error("agent_missing");
    let replacedCredentialId: string | null = null;
    if (input.replacesCredentialId) {
      const [replaced] = await tx
        .select({ id: agentCredentials.id, revokedAt: agentCredentials.revokedAt })
        .from(agentCredentials)
        .where(and(eq(agentCredentials.id, input.replacesCredentialId), eq(agentCredentials.agentId, input.agentId)));
      if (!replaced) throw new Error("replaces_credential_invalid");
      if (!replaced.revokedAt) {
        await tx
          .update(agentCredentials)
          .set({
            revokedAt: new Date(),
            revokedReason: "rotated",
            ...(input.createdByUserId ? { revokedByUserId: input.createdByUserId } : {}),
          })
          .where(and(eq(agentCredentials.id, replaced.id), isNull(agentCredentials.revokedAt)));
        replacedCredentialId = replaced.id;
      }
    }

    // A person's keys are capped per agent (agentCredentialMintLimits.ts),
    // counted after a `replacesCredentialId` rotation's revoke above, so that rotation works at the cap. A device-grant re-login (`raft agent login`) mints without it and is refused at the cap; the existing key keeps working.
    if (input.issuedVia === "human") await assertAgentHumanCredentialCapacity(tx, input.agentId);

    const [row] = await tx
      .insert(agentCredentials)
      .values({
        agentId: input.agentId,
        apiKeyHash: material.apiKeyHash,
        apiKeyHmac: material.apiKeyHmac,
        apiKeyPrefix: material.apiKeyPrefix,
        name: input.name ?? null,
        scopes,
        createdByUserId: input.issuedVia === "human" ? input.createdByUserId : null,
        issuedVia: input.issuedVia,
        issuedByMachineId: input.issuedVia === "computer" ? input.issuedByMachineId ?? null : null,
        issuedBySessionFamilyId: input.issuedVia === "human" || input.issuedVia === "computer" ? input.issuedBySessionFamilyId ?? null : null,
        issuedByWebSessionFamilyId: input.issuedVia === "human" ? input.issuedByWebSessionFamilyId ?? null : null,
        deliveredToAgentId: input.issuedVia === "human" ? input.deliveredToAgentId ?? null : null,
        expiresAt: input.expiresAt ?? null,
      })
      .returning({ id: agentCredentials.id });
    return { replacedCredentialId, row };
  });

  return {
    credentialId: row.id,
    apiKey: material.apiKey,
    scopes,
    agentId: agentRow.id,
    serverId: agentRow.serverId,
    agentName: agentRow.name,
    replacedCredentialId,
    issuedVia: input.issuedVia,
    expiresAt: input.expiresAt ?? null,
  };
}

/** Public management metadata only; never return key material or usage IPs. */
/**
 * An agent's credentials for its page (GET /api/agents/:id/credentials), with
 * who issued each: `issuedVia` (`human`, `computer`, `provision`, `app`; null
 * on unclassified rows), `issuedByUserId` (the person, for `human`) and
 * `deliveredToAgentId`, the agent a person's key was handed to rather than
 * to the person (an `agent:create_external` card's login, claimed by the
 * proposing agent; #raft-architecture:#64, Warden ebd9838e item 3). Ids
 * only: the page names them from its own lists.
 */
export async function listAgentCredentials(agentId: string) {
  const rows = await getDb().select({
    id: agentCredentials.id,
    apiKeyPrefix: agentCredentials.apiKeyPrefix,
    name: agentCredentials.name,
    scopes: agentCredentials.scopes,
    createdAt: agentCredentials.createdAt,
    lastUsedAt: agentCredentials.lastUsedAt,
    revokedAt: agentCredentials.revokedAt,
    issuedVia: agentCredentials.issuedVia,
    issuedByUserId: agentCredentials.createdByUserId,
    deliveredToAgentId: agentCredentials.deliveredToAgentId,
  }).from(agentCredentials).where(eq(agentCredentials.agentId, agentId))
    .orderBy(desc(agentCredentials.createdAt), desc(agentCredentials.id));
  // Existing rows retain only a lookup prefix, not a recoverable secret/tail.
  return rows.map(({ apiKeyPrefix, ...metadata }) => ({
    ...metadata,
    maskedToken: `${apiKeyPrefix.slice(0, 14)}***`,
  }));
}

export interface RevokeAgentCredentialInput {
  credentialId: string;
  agentId?: string;
  serverId?: string;
  reason: string;
  revokedByUserId?: string;
  /**
   * A Computer revokes only what it issued: set to the calling Machine, a
   * credential not minted by it (`issued_via = 'computer'` and
   * `issued_by_machine_id` = this Machine) is refused with
   * `not_issued_by_machine` and stays valid.
   */
  issuedByMachineId?: string;
  /**
   * The holder revokes its own key (`self_revoked`): a credential that is not
   * self-revocable (isSelfRevocableAgentCredential) is refused with
   * `not_self_revocable` and stays valid.
   */
  selfRevocableOnly?: boolean;
}

/** `revoked_reason` of a credential its holder revoked with the key itself. */
export const SELF_REVOKED_REASON = "self_revoked";

/**
 * Whether the holder of a key may revoke it with the key alone
 * (POST /internal/agent-api/credentials/self/revoke): only one a person
 * minted (`issued_via = 'human'`: `raft agent login`, the web, a bootstrap
 * exchange). A runner key (`computer`) belongs to its daemon, a cloud
 * runtime's (`provision`) to its provider and an App Bot's (`app`) to its App:
 * each is minted, renewed and revoked by the system that holds it, so killing
 * it from inside would only break that system. Unclassified rows (NULL,
 * `unknown`) could be any of those, so they are refused too.
 */
export function isSelfRevocableAgentCredential(issuedVia: AgentCredentialIssuedVia | null): boolean {
  return issuedVia === "human";
}

export async function revokeAgentCredential(
  input: RevokeAgentCredentialInput,
  options: { executor?: DatabaseExecutor } = {},
): Promise<boolean> {
  const outcome = await revokeAgentCredentialWithOutcome(input, options);
  return outcome === "revoked" || outcome === "already_revoked";
}

/**
 * `revoked` when this call revoked it, `already_revoked` for an idempotent
 * repeat (or a concurrent revoke that got there first), `not_issued_by_machine`
 * when `issuedByMachineId` is set and the credential is not that Machine's,
 * `not_self_revocable` when `selfRevocableOnly` is set and it is not, null when
 * not found.
 */
export async function revokeAgentCredentialWithOutcome(
  input: RevokeAgentCredentialInput,
  options: { executor?: DatabaseExecutor } = {},
): Promise<"revoked" | "already_revoked" | "not_issued_by_machine" | "not_self_revocable" | null> {
  const db = options.executor ?? getDb();
  const [row] = await db
    .select({
      id: agentCredentials.id,
      agentId: agentCredentials.agentId,
      revokedAt: agentCredentials.revokedAt,
      issuedVia: agentCredentials.issuedVia,
      issuedByMachineId: agentCredentials.issuedByMachineId,
      serverId: agents.serverId,
    })
    .from(agentCredentials)
    .innerJoin(agents, eq(agents.id, agentCredentials.agentId))
    .where(eq(agentCredentials.id, input.credentialId));
  if (!row) return null;
  if (input.agentId && row.agentId !== input.agentId) return null;
  if (input.serverId && row.serverId !== input.serverId) return null;
  if (
    input.issuedByMachineId
    && (row.issuedVia !== "computer" || row.issuedByMachineId !== input.issuedByMachineId)
  ) {
    return "not_issued_by_machine";
  }
  if (input.selfRevocableOnly && !isSelfRevocableAgentCredential(row.issuedVia)) return "not_self_revocable";
  if (row.revokedAt) return "already_revoked";

  // Conditional on still being live: of two concurrent revokes only one
  // reports `revoked` (and so records the audit event).
  const updated = await db
    .update(agentCredentials)
    .set({
      revokedAt: new Date(),
      revokedReason: input.reason,
      ...(input.revokedByUserId ? { revokedByUserId: input.revokedByUserId } : {}),
    })
    .where(and(eq(agentCredentials.id, input.credentialId), isNull(agentCredentials.revokedAt)))
    .returning({ id: agentCredentials.id });
  return updated.length > 0 ? "revoked" : "already_revoked";
}

export const RUNNER_MACHINE_CHANGED_REVOKE_REASON = "runner_machine_changed";

/**
 * An agent moved to `machineId` (null: to no Machine, e.g. unbound or hosted):
 * revoke its runner credentials minted by any other Machine, which no longer
 * authenticate anyway (isRunnerCredentialOffMachine) and which the old Machine
 * can no longer revoke itself (its DELETE needs the agent on it). Keys the new
 * Machine minted stay (it can mint only while it holds the agent, so after the
 * move; excluding them costs nothing), as do human, provision and app
 * credentials and computer rows with no recorded Machine. Run in the transaction that writes `agents.machine_id`;
 * open streams of a revoked credential close at their next re-validation, or
 * sooner where the caller broadcasts the revocation after commit.
 */
export async function revokeRunnerCredentialsOffMachine(
  executor: DatabaseExecutor,
  input: { agentIds: readonly string[]; machineId: string | null; now: Date },
): Promise<void> {
  if (input.agentIds.length === 0) return;
  await executor
    .update(agentCredentials)
    .set({ revokedAt: input.now, revokedReason: RUNNER_MACHINE_CHANGED_REVOKE_REASON })
    .where(and(
      inArray(agentCredentials.agentId, [...input.agentIds]),
      eq(agentCredentials.issuedVia, "computer"),
      isNotNull(agentCredentials.issuedByMachineId),
      input.machineId ? ne(agentCredentials.issuedByMachineId, input.machineId) : undefined,
      isNull(agentCredentials.revokedAt),
    ));
}

// ============================================================================
// Runner credential expiry and renewal (#wg-rbac:#27). A daemon that declares
// `runner-credential-renew:v1` gets runner credentials that expire
// RUNNER_CREDENTIAL_TTL_MS after they are issued, and renews them with its
// Machine's own key (POST /internal/computer/runners/:agentId/credentials/renew)
// before then, or after a 401 `agent_credential_expired`.
// ============================================================================

/** How long a runner credential minted or renewed for a renewing daemon lives. */
export const RUNNER_CREDENTIAL_TTL_MS = 7 * 24 * 60 * 60_000;
/**
 * After a renewal the old key keeps working at most this long (its
 * `expires_at` is pulled in, never pushed out): in-flight requests and a
 * second process sharing the key finish instead of failing at once.
 */
export const RUNNER_CREDENTIAL_RENEW_OVERLAP_MS = 5 * 60_000;
/** An expired runner credential may still be renewed this long after it expired; later, the daemon mints afresh. */
export const RUNNER_CREDENTIAL_RENEW_AFTER_EXPIRY_MS = 7 * 24 * 60 * 60_000;

/** `expires_at` for a runner credential issued at `now`: 7 days out for a renewing daemon, never otherwise. */
export function runnerCredentialExpiresAt(daemonRenews: boolean, now: Date = currentDate()): Date | null {
  return daemonRenews ? new Date(now.getTime() + RUNNER_CREDENTIAL_TTL_MS) : null;
}

export type RunnerCredentialRenewRefusal =
  /** The agent is gone, on another server, or not on the calling Machine. */
  | "agent_missing"
  /** No such credential of this agent. */
  | "credential_missing"
  /** Not a Computer's runner credential (`issued_via = 'computer'`, name `runner:*`). */
  | "credential_not_runner"
  /** A runner credential another Machine (or none on record) minted. */
  | "credential_not_issued_by_this_computer"
  /** Revoked: never renewed. */
  | "credential_revoked"
  /** Expired more than RUNNER_CREDENTIAL_RENEW_AFTER_EXPIRY_MS ago. */
  | "renew_window_passed"
  /** Already renewed once; nothing new is issued. */
  | "already_renewed";

export type RunnerCredentialRenewal =
  | {
      ok: true;
      credentialId: string;
      apiKey: string;
      expiresAt: Date;
      scopes: AgentCapability[];
      replacedCredentialId: string;
      /** The old key's `expires_at` after the renewal. */
      replacedExpiresAt: Date;
    }
  | { ok: false; refusal: RunnerCredentialRenewRefusal };

const RUNNER_CREDENTIAL_NAME_PREFIX = "runner:";

function runnerCredentialRenewRefusal(
  row: {
    agentId: string;
    issuedVia: AgentCredentialIssuedVia | null;
    name: string | null;
    createdByUserId: string | null;
    issuedByMachineId: string | null;
    revokedAt: Date | null;
    expiresAt: Date | null;
    replacedByCredentialId: string | null;
  } | undefined,
  input: { agentId: string; machineId: string },
  now: Date,
): RunnerCredentialRenewRefusal | null {
  if (!row || row.agentId !== input.agentId) return "credential_missing";
  if (row.issuedVia !== "computer" || !row.name?.startsWith(RUNNER_CREDENTIAL_NAME_PREFIX) || row.createdByUserId !== null) {
    return "credential_not_runner";
  }
  if (row.issuedByMachineId !== input.machineId) return "credential_not_issued_by_this_computer";
  if (row.revokedAt) return "credential_revoked";
  if (row.replacedByCredentialId) return "already_renewed";
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime() - RUNNER_CREDENTIAL_RENEW_AFTER_EXPIRY_MS) {
    return "renew_window_passed";
  }
  return null;
}

const runnerCredentialRenewColumns = {
  id: agentCredentials.id,
  agentId: agentCredentials.agentId,
  name: agentCredentials.name,
  scopes: agentCredentials.scopes,
  issuedVia: agentCredentials.issuedVia,
  createdByUserId: agentCredentials.createdByUserId,
  issuedByMachineId: agentCredentials.issuedByMachineId,
  revokedAt: agentCredentials.revokedAt,
  expiresAt: agentCredentials.expiresAt,
  replacedByCredentialId: agentCredentials.replacedByCredentialId,
};

let renewBeforeLockHookForTests: (() => Promise<void>) | null = null;
/** Tests only: runs after the new key is hashed, before the rows are locked. */
export function __setRenewBeforeLockHookForTests(hook: (() => Promise<void>) | null): void {
  renewBeforeLockHookForTests = hook;
}

/**
 * Renew a Computer's runner credential: issue a new one in its place (same
 * agent, Machine, name and scopes, a fresh RUNNER_CREDENTIAL_TTL_MS, HMAC from
 * the start) and pull the old key's `expires_at` in to at most
 * RUNNER_CREDENTIAL_RENEW_OVERLAP_MS out. The old key is not revoked: it keeps
 * working through the overlap. One transaction: the agent row FOR SHARE (as
 * mintAgentCredential: a concurrent delete either sees the new key or waits
 * and revokes it), the old credential FOR UPDATE (two renewals of it
 * serialize; the second sees `replaced_by_credential_id` and is refused
 * `already_renewed` without issuing anything), the insert, the old row's
 * update and the audit event.
 *
 * The caller has authenticated `machineId` (the Machine's own key, never the
 * old agent key) and checked that its daemon declared
 * `runner-credential-renew:v1`. `issuedBySessionFamilyId`: the device login's
 * family holding the Computer's key now, as for a mint.
 */
export async function renewRunnerCredential(
  input: {
    agentId: string;
    serverId: string;
    machineId: string;
    credentialId: string;
    issuedBySessionFamilyId?: string | null;
  },
  options: { executor?: DatabaseExecutor } = {},
): Promise<RunnerCredentialRenewal> {
  if (!CREDENTIAL_ID_PATTERN.test(input.credentialId)) return { ok: false, refusal: "credential_missing" };
  const db = options.executor ?? getDb();

  // Refuse what can be refused before paying for argon2; re-checked under the locks.
  const [unlocked] = await db.select(runnerCredentialRenewColumns).from(agentCredentials)
    .where(eq(agentCredentials.id, input.credentialId));
  const early = runnerCredentialRenewRefusal(unlocked, input, currentDate());
  if (early) return { ok: false, refusal: early };

  const material = await generateAgentApiKeyMaterial();
  await renewBeforeLockHookForTests?.();

  return db.transaction(async (tx): Promise<RunnerCredentialRenewal> => {
    const [agent] = await tx.select({ id: agents.id, serverId: agents.serverId, machineId: agents.machineId })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), isNull(agents.deletedAt)))
      .for("share", { of: agents });
    if (!agent || agent.serverId !== input.serverId || agent.machineId !== input.machineId) {
      return { ok: false, refusal: "agent_missing" };
    }
    const [old] = await tx.select(runnerCredentialRenewColumns).from(agentCredentials)
      .where(eq(agentCredentials.id, input.credentialId))
      .for("update");
    const now = currentDate();
    const refusal = runnerCredentialRenewRefusal(old, input, now);
    if (refusal || !old) return { ok: false, refusal: refusal ?? "credential_missing" };

    const expiresAt = new Date(now.getTime() + RUNNER_CREDENTIAL_TTL_MS);
    const overlapEnd = new Date(now.getTime() + RUNNER_CREDENTIAL_RENEW_OVERLAP_MS);
    const replacedExpiresAt = old.expiresAt && old.expiresAt.getTime() < overlapEnd.getTime() ? old.expiresAt : overlapEnd;
    const scopes = normalizeAgentCapabilities(old.scopes);
    const [row] = await tx.insert(agentCredentials).values({
      agentId: input.agentId,
      apiKeyHash: material.apiKeyHash,
      apiKeyHmac: material.apiKeyHmac,
      apiKeyPrefix: material.apiKeyPrefix,
      name: old.name,
      scopes,
      createdByUserId: null,
      issuedVia: "computer",
      issuedByMachineId: input.machineId,
      issuedBySessionFamilyId: input.issuedBySessionFamilyId ?? null,
      expiresAt,
    }).returning({ id: agentCredentials.id });
    await tx.update(agentCredentials)
      .set({ expiresAt: replacedExpiresAt, replacedByCredentialId: row!.id })
      .where(eq(agentCredentials.id, old.id));
    await recordRunnerCredentialRenewed({
      serverId: agent.serverId,
      agentId: input.agentId,
      credentialId: row!.id,
      replacedCredentialId: old.id,
      machineId: input.machineId,
      scopes,
      expiresAt,
    }, tx);
    return {
      ok: true,
      credentialId: row!.id,
      apiKey: material.apiKey,
      expiresAt,
      scopes,
      replacedCredentialId: old.id,
      replacedExpiresAt,
    };
  });
}

export const RUNNER_NOT_HELD_REVOKE_REASON = "runner_not_held";
/** A mint issued this long before a `ready` may still be on its way to the daemon. */
export const RUNNER_CREDENTIAL_RECONCILE_GRACE_MS = 5 * 60_000;
/** More held ids than this is not a believable claim (one per launch): reconcile nothing. */
export const RUNNER_CREDENTIAL_RECONCILE_MAX_HELD = 4096;
/**
 * The first rule (#wg-rbac:#27): a key used this recently is spared whatever
 * the list says. No longer what the revoke uses (RUNNER_CREDENTIAL_RECONCILE_UNUSED_MS);
 * still counted while the switch is off, so the count-only telemetry stays
 * comparable with what it logged before.
 */
export const RUNNER_CREDENTIAL_RECONCILE_RECENT_USE_MS = 15 * 60_000;
/**
 * The revoke takes only a key unused this long (or, never used, minted this
 * long ago). Production's count-only telemetry (#wg-rbac:#80) showed the held
 * list cannot be trusted on its own: keys used 15 minutes to 24 hours before
 * the ready were missing from it on 688 Machines, mostly orphans of lost
 * launch-end DELETEs but indistinguishable from a live background user. A key
 * nobody has used for a week costs nothing to revoke even if the list was
 * wrong; one used yesterday might be a running process.
 */
export const RUNNER_CREDENTIAL_RECONCILE_UNUSED_MS = 7 * 24 * 60 * 60_000;
/** Revoked per `ready` at most; a machine's older backlog goes on its next connection. */
export const RUNNER_CREDENTIAL_RECONCILE_BATCH = 200;
/** Ids kept per ready for the follow-up recount (captureRunnerCredentialsNotHeld). */
export const RUNNER_CREDENTIAL_RECONCILE_FOLLOWUP_MAX_IDS = 4096;
const CREDENTIAL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RunnerCredentialReconcileInput = { machineId: string; heldIds: readonly string[]; issuedBefore: Date; now: Date };

export type RunnerCredentialReconcileResult =
  | { outcome: "ok"; revoked: number; revokedIds: string[] }
  /** More ids than RUNNER_CREDENTIAL_RECONCILE_MAX_HELD. */
  | { outcome: "refused_too_many" }
  /** No credential id listed: a daemon's first ready after a start legitimately holds nothing. */
  | { outcome: "skipped_empty_held" };

/**
 * #wg-rbac:#27 reconcile: the daemon on `machineId` says (first `ready` of a
 * connection, `runner-credential-reconcile:v1`) it holds `heldIds` and no
 * other runner credential. Revoke this Machine's live runner credentials
 * (issued_via 'computer', name `runner:*`, no person, not a cloud runtime's)
 * that are not listed, were issued before `issuedBefore` (the ready's
 * arrival minus RUNNER_CREDENTIAL_RECONCILE_GRACE_MS: a mint whose response
 * had not reached the daemon when it built the frame is never listed), and
 * were not used for RUNNER_CREDENTIAL_RECONCILE_UNUSED_MS (never used: minted
 * that long ago). A list with no credential id in it revokes nothing
 * (#wg-rbac:#80: empty on most Machines, as a just-started daemon holds
 * nothing). Ids the daemon lists that are not this Machine's, or not ids at
 * all, change nothing. No broadcast and no audit row, like the launch-end
 * DELETE whose loss this cleans up: no process holds these keys.
 */
export async function revokeRunnerCredentialsNotHeld(
  input: RunnerCredentialReconcileInput & { limit?: number },
  executor: DatabaseExecutor = getDb(),
): Promise<RunnerCredentialReconcileResult> {
  const notHeldWhere = runnerCredentialsNotHeldWhere(input, executor);
  if (notHeldWhere === "refused_too_many") return { outcome: "refused_too_many" };
  if (notHeldWhere.held.length === 0) return { outcome: "skipped_empty_held" };
  const notHeld = executor
    .select({ id: agentCredentials.id })
    .from(agentCredentials)
    .where(and(notHeldWhere.where, runnerCredentialUnusedWhere(input.now)))
    .limit(input.limit ?? RUNNER_CREDENTIAL_RECONCILE_BATCH);
  const revoked = await executor
    .update(agentCredentials)
    .set({ revokedAt: input.now, revokedReason: RUNNER_NOT_HELD_REVOKE_REASON })
    .where(and(inArray(agentCredentials.id, notHeld), isNull(agentCredentials.revokedAt)))
    .returning({ id: agentCredentials.id });
  return { outcome: "ok", revoked: revoked.length, revokedIds: revoked.map((row) => row.id) };
}

/**
 * Count-only twin of revokeRunnerCredentialsNotHeld (run while
 * runner_credential_reconcile is off). Writes nothing; null when the claim is
 * refused as too large.
 * - `wouldRevoke`: what the revoke would take, uncapped (0 for a list with no
 *   id, which it skips).
 * - `wouldRevoke15mRule` / `usedLast24h`: under the first rule (spare only a
 *   key used in the last 15 minutes, act on an empty list too), how many it
 *   would take and how many of those were used in the last 24 hours. The
 *   same numbers the count logged before the 7-day rule, kept so the series
 *   continue; under the 7-day rule a 24-hour count is 0 by construction.
 */
export async function countRunnerCredentialsNotHeld(
  input: RunnerCredentialReconcileInput,
  executor: DatabaseExecutor = getDb(),
): Promise<{ wouldRevoke: number; wouldRevoke15mRule: number; usedLast24h: number } | null> {
  const notHeldWhere = runnerCredentialsNotHeldWhere(input, executor);
  if (notHeldWhere === "refused_too_many") return null;
  const dayAgo = new Date(input.now.getTime() - 24 * 60 * 60_000);
  const recentUseCutoff = new Date(input.now.getTime() - RUNNER_CREDENTIAL_RECONCILE_RECENT_USE_MS);
  const oldRule = sql`(${agentCredentials.lastUsedAt} IS NULL OR ${agentCredentials.lastUsedAt} < ${recentUseCutoff})`;
  const newRule = notHeldWhere.held.length > 0 ? sql`(${runnerCredentialUnusedWhere(input.now)})` : sql`false`;
  const [row] = await executor
    .select({
      wouldRevoke: sql<number>`(count(*) filter (where ${newRule}))::int`,
      wouldRevoke15mRule: sql<number>`(count(*) filter (where ${oldRule}))::int`,
      usedLast24h: sql<number>`(count(*) filter (where ${oldRule} AND ${agentCredentials.lastUsedAt} >= ${dayAgo}))::int`,
    })
    .from(agentCredentials)
    .where(notHeldWhere.where);
  return {
    wouldRevoke: Number(row?.wouldRevoke ?? 0),
    wouldRevoke15mRule: Number(row?.wouldRevoke15mRule ?? 0),
    usedLast24h: Number(row?.usedLast24h ?? 0),
  };
}

/**
 * #wg-rbac:#80 measurement: at the ready, the ids of this Machine's live
 * runner credentials the daemon did not list (grace applied, any last use),
 * each marked when the revoke would take it, and their `last_used_at` as of
 * now. A later recount (countRunnerCredentialsUsedSince) of which were used
 * after the ready tells a live process the list missed from an orphan. At
 * most RUNNER_CREDENTIAL_RECONCILE_FOLLOWUP_MAX_IDS ids (`truncated` past it).
 * Null when the claim is refused as too large.
 */
export async function captureRunnerCredentialsNotHeld(
  input: RunnerCredentialReconcileInput,
  executor: DatabaseExecutor = getDb(),
): Promise<{ ids: string[]; wouldRevokeIds: string[]; truncated: boolean } | null> {
  const notHeldWhere = runnerCredentialsNotHeldWhere(input, executor);
  if (notHeldWhere === "refused_too_many") return null;
  const newRule = notHeldWhere.held.length > 0 ? sql`(${runnerCredentialUnusedWhere(input.now)})` : sql`false`;
  const rows = await executor
    .select({ id: agentCredentials.id, wouldRevoke: sql<boolean>`${newRule}` })
    .from(agentCredentials)
    .where(notHeldWhere.where)
    .orderBy(agentCredentials.id)
    .limit(RUNNER_CREDENTIAL_RECONCILE_FOLLOWUP_MAX_IDS + 1);
  const kept = rows.slice(0, RUNNER_CREDENTIAL_RECONCILE_FOLLOWUP_MAX_IDS);
  return {
    ids: kept.map((row) => row.id),
    wouldRevokeIds: kept.filter((row) => row.wouldRevoke === true).map((row) => row.id),
    truncated: rows.length > RUNNER_CREDENTIAL_RECONCILE_FOLLOWUP_MAX_IDS,
  };
}

/** Of `ids` (and of `wouldRevokeIds` among them), how many were used after `since`. One query. */
export async function countRunnerCredentialsUsedSince(
  input: { ids: readonly string[]; wouldRevokeIds: readonly string[]; since: Date },
  executor: DatabaseExecutor = getDb(),
): Promise<{ usedSince: number; wouldRevokeUsedSince: number }> {
  if (input.ids.length === 0) return { usedSince: 0, wouldRevokeUsedSince: 0 };
  const wouldRevoke = input.wouldRevokeIds.length > 0
    ? inArray(agentCredentials.id, [...input.wouldRevokeIds])
    : sql`false`;
  const [row] = await executor
    .select({
      usedSince: sql<number>`count(*)::int`,
      wouldRevokeUsedSince: sql<number>`(count(*) filter (where ${wouldRevoke}))::int`,
    })
    .from(agentCredentials)
    .where(and(inArray(agentCredentials.id, [...input.ids]), gt(agentCredentials.lastUsedAt, input.since)));
  return { usedSince: Number(row?.usedSince ?? 0), wouldRevokeUsedSince: Number(row?.wouldRevokeUsedSince ?? 0) };
}

/** Unused for RUNNER_CREDENTIAL_RECONCILE_UNUSED_MS; never used and minted that long ago. */
function runnerCredentialUnusedWhere(now: Date): SQL {
  const cutoff = new Date(now.getTime() - RUNNER_CREDENTIAL_RECONCILE_UNUSED_MS);
  return or(
    and(isNull(agentCredentials.lastUsedAt), lt(agentCredentials.createdAt, cutoff)),
    lt(agentCredentials.lastUsedAt, cutoff),
  )!;
}

/** The Machine's live runner credentials not listed and past the grace, whatever their last use. */
function runnerCredentialsNotHeldWhere(
  input: RunnerCredentialReconcileInput,
  executor: DatabaseExecutor,
): { where: SQL; held: string[] } | "refused_too_many" {
  if (input.heldIds.length > RUNNER_CREDENTIAL_RECONCILE_MAX_HELD) return "refused_too_many";
  const held = input.heldIds.filter((id) => CREDENTIAL_ID_PATTERN.test(id));
  const providerHeld = executor
    .select({ id: agentRuntimeProvisions.credentialId })
    .from(agentRuntimeProvisions)
    .where(isNotNull(agentRuntimeProvisions.credentialId));
  return {
    held,
    where: and(
      eq(agentCredentials.issuedByMachineId, input.machineId),
      eq(agentCredentials.issuedVia, "computer"),
      like(agentCredentials.name, "runner:%"),
      isNull(agentCredentials.createdByUserId),
      isNull(agentCredentials.revokedAt),
      lt(agentCredentials.createdAt, input.issuedBefore),
      held.length > 0 ? notInArray(agentCredentials.id, held) : undefined,
      notInArray(agentCredentials.id, providerHeld),
    )!,
  };
}

export const ISSUER_LEFT_SERVER_REVOKE_REASON = "issuer_left_server";

/**
 * A person's departure from a server takes back the Agent credentials they
 * issued there (#wg-rbac B12): those whose issuer (`created_by_user_id`) they
 * are and those exchanged from a bootstrap token they issued (rows exchanged
 * before the exchange recorded the token's issuer carry none). Their
 * unconsumed bootstrap tokens are revoked too. Left alone: credentials a
 * Computer minted for its runner (no human issuer; the Machine's own
 * revocation path) and a cloud runtime's credential held by its provider (no
 * person ever saw that key) -- including one an older server build minted
 * during rollout, which the insert trigger classed as 'human' with an issuer.
 *
 * Deliberately not keyed on `issued_via` yet: until the backfill
 * (scripts/backfill-agent-credential-issued-via.ts) has run and the contract
 * migration has set NOT NULL, existing rows may be NULL or misclassified. The
 * contract PR simplifies this to
 * `issued_via = 'human' AND created_by_user_id = <leaver>`.
 *
 * Runs on the caller's executor so it commits with the membership delete.
 * Returns the revoked credentials; the caller audits them and broadcasts the
 * revocation per agent after commit so open streams close.
 */
export async function revokeAgentCredentialsIssuedBy(input: {
  serverId: string;
  userId: string;
  revokedAt: Date;
}, executor: DatabaseExecutor): Promise<Array<{ credentialId: string; agentId: string }>> {
  const viaToken = executor
    .select({ id: agentBootstrapTokens.consumedCredentialId })
    .from(agentBootstrapTokens)
    .where(and(
      eq(agentBootstrapTokens.serverId, input.serverId),
      eq(agentBootstrapTokens.issuedByUserId, input.userId),
      isNotNull(agentBootstrapTokens.consumedCredentialId),
    ));
  const serverAgents = executor
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.serverId, input.serverId));
  // A cloud runtime's credential is minted under its creator's authority but
  // handed, encrypted, to the provider: no person ever saw the key, so a
  // departure takes nothing back by revoking it and would only stop the agent.
  const providerHeld = executor
    .select({ id: agentRuntimeProvisions.credentialId })
    .from(agentRuntimeProvisions)
    .where(and(
      eq(agentRuntimeProvisions.serverId, input.serverId),
      isNotNull(agentRuntimeProvisions.credentialId),
    ));
  // Two statements, not one with `issuer OR via token`: under that OR the
  // planner gave up both the agent index and the primary key and scanned all of
  // agent_credentials, which timed out a large server's removal (#wg-rbac:#18).
  // Same transaction, so the revoke still commits or rolls back with the
  // membership delete. A row both statements match is revoked by the first and
  // skipped by the second's `revoked_at IS NULL`, so none is returned twice.
  const revokeWhere = (issuedBy: SQL) => executor
    .update(agentCredentials)
    .set({ revokedAt: input.revokedAt, revokedReason: ISSUER_LEFT_SERVER_REVOKE_REASON })
    .where(and(
      isNull(agentCredentials.revokedAt),
      inArray(agentCredentials.agentId, serverAgents),
      issuedBy,
      notInArray(agentCredentials.id, providerHeld),
    ))
    .returning({ credentialId: agentCredentials.id, agentId: agentCredentials.agentId });
  const revoked = [
    ...await revokeWhere(eq(agentCredentials.createdByUserId, input.userId)),
    ...await revokeWhere(inArray(agentCredentials.id, viaToken)),
  ];

  await executor
    .update(agentBootstrapTokens)
    .set({ revokedAt: input.revokedAt })
    .where(and(
      eq(agentBootstrapTokens.serverId, input.serverId),
      eq(agentBootstrapTokens.issuedByUserId, input.userId),
      isNull(agentBootstrapTokens.consumedAt),
      isNull(agentBootstrapTokens.revokedAt),
    ));

  return revoked;
}

export const AGENT_RESET_REVOKE_REASON = "agent_reset";

/**
 * The database's clock (`now()`, as text, to the microsecond): what
 * `agent_credentials.created_at` defaults to, so a bound read here orders
 * keys with no replica clock skew. For `createdBefore` below.
 */
export async function readDatabaseNow(db: Database = getDb()): Promise<string> {
  const result = await db.execute(sql`select now()::text as now`);
  const now = (result as unknown as { rows: Array<{ now: string }> }).rows[0]?.now;
  if (!now) throw new Error("select now() returned no row");
  return now;
}

/**
 * A person's Restart / Reset of an agent (POST /api/agents/:id/reset, run by
 * agentOrchestrator.applyResetPlan once the stopped launch is gone): revoke
 * every live runner credential of that agent created before the reset began
 * (`createdBefore`, the database's `now()` read before the stop), so a launch's key whose
 * stop-time DELETE from the daemon was lost (fire-and-forget; a runner key
 * of a daemon that does not renew never expires) stops working, and the
 * renewals of those keys with them (their `replaced_by_credential_id`
 * chain, whenever renewed: a renewal is the old key's holder's). Runner
 * credentials are what the reconcile revokes (runnerCredentialsNotHeldWhere):
 * issued_via 'computer', name `runner:*`, no person issued it, not a cloud
 * runtime's (agent_runtime_provisions.credential_id). The agent's human, app
 * and provision credentials stay. The new launch's key is minted by its
 * daemon only after the reset's start, so after `createdBefore`, and is a
 * new root, no renewal of an old key: the revoke may run after that start
 * and never touches it.
 *
 * One transaction: the revoke and one `agent_credential.revoked` per key
 * (actor: the person who reset; `via: "reset"`). Lock order: users (KEY
 * SHARE), servers (KEY SHARE), then the credential rows. Returns the revoked
 * ids; the caller broadcasts the revocation after commit.
 */
export async function revokeAgentRunnerCredentialsForReset(input: {
  agentId: string;
  serverId: string;
  actorUserId: string | null;
  /** The database's `now()` when the reset began (readDatabaseNow): only keys created before it go. */
  createdBefore: string;
  now?: Date;
}, db: Database = getDb()): Promise<string[]> {
  return db.transaction(async (tx) => {
    const actorUserId = await lockResetActorAndServer(tx, input.actorUserId, input.serverId);
    return revokeResetRunnerLineage(tx, { ...input, actorUserId, machineId: null, via: "reset" });
  });
}

/**
 * The reset's person (KEY SHARE; null once they are gone: then no actor)
 * and the server (KEY SHARE), the first locks of a reset revoke.
 */
async function lockResetActorAndServer(tx: DatabaseExecutor, actorUserId: string | null, serverId: string): Promise<string | null> {
  const [actor] = actorUserId
    ? await tx.select({ id: users.id }).from(users).where(eq(users.id, actorUserId)).for("key share")
    : [];
  await tx.select({ id: servers.id }).from(servers).where(eq(servers.id, serverId)).for("key share");
  return actor?.id ?? null;
}

/**
 * The runner keys of `agentId` (on `serverId`) created before
 * `createdBefore`, and every renewal of them since, revoked as a reset's
 * (`agent_reset`), each audited. `machineId`: only the keys that Machine
 * minted (a first use names its Computer); null, all of them. `exceptId`
 * is never revoked. Runs in the caller's transaction, after
 * lockResetActorAndServer (`actorUserId` is what it returned).
 */
async function revokeResetRunnerLineage(tx: DatabaseExecutor, input: {
  agentId: string;
  serverId: string;
  actorUserId: string | null;
  createdBefore: string;
  machineId: string | null;
  exceptId?: string;
  via: "reset" | "reset_first_use" | "reset_idle";
  /**
   * reset_idle only: revoke nothing unless every key of the walk (the
   * targets and the keys they were renewed from) was last used, or if never
   * used created, before this instant. Checked in the revoking statement, so
   * a use committed before it makes the whole walk stay.
   */
  idleBefore?: string;
  now?: Date;
}): Promise<string[]> {
  const now = input.now ?? currentDate();
  const { actorUserId } = input;
  const runner = (t: string) => sql.raw(`${t}.issued_via = 'computer' AND ${t}.name LIKE 'runner:%' AND ${t}.created_by_user_id IS NULL`);
  const onMachine = (t: string) => input.machineId === null ? sql`TRUE` : sql`${sql.raw(t)}.issued_by_machine_id = ${input.machineId}`;
  // Roots: the agent's runner keys created before the bound, revoked or not
  // (a renewal outlives the key it replaced); then forward through
  // replaced_by_credential_id (primary-key lookups). UNION ends a cycle. A
  // renewal that commits after this statement's snapshot is not in the
  // walk and stays live (the key it replaced is revoked): accepted; its
  // holder is the process being cut off, and it expires with its TTL.
  const result = await tx.execute(sql`
    WITH RECURSIVE lineage(id) AS (
      SELECT c.id FROM agent_credentials c
      WHERE c.agent_id = ${input.agentId} AND ${runner("c")} AND ${onMachine("c")}
        AND c.created_at < ${input.createdBefore}::timestamptz
      UNION
      SELECT c.replaced_by_credential_id FROM agent_credentials c JOIN lineage l ON c.id = l.id
      WHERE c.replaced_by_credential_id IS NOT NULL
    )
    , targets AS (
      SELECT k.id FROM agent_credentials k
      WHERE k.id IN (SELECT id FROM lineage)
        AND k.agent_id IN (SELECT a.id FROM agents a WHERE a.id = ${input.agentId} AND a.server_id = ${input.serverId})
        AND ${runner("k")} AND ${onMachine("k")}
        AND k.revoked_at IS NULL
        AND ${input.exceptId ? sql`k.id <> ${input.exceptId}` : sql`TRUE`}
        AND k.id NOT IN (SELECT p.credential_id FROM agent_runtime_provisions p WHERE p.agent_id = ${input.agentId} AND p.credential_id IS NOT NULL)
        AND ${input.idleBefore === undefined ? sql`TRUE` : sql`NOT EXISTS (
          SELECT 1 FROM agent_credentials u WHERE u.id IN (SELECT id FROM lineage)
            AND COALESCE(u.last_used_at, u.created_at) >= ${input.idleBefore}::timestamptz)`}
      -- Locked in id order: the exit path's revoke and a first use's may overlap.
      ORDER BY k.id
      FOR UPDATE OF k
    )
    UPDATE agent_credentials k
    SET revoked_at = ${now.toISOString()}::timestamptz, revoked_reason = ${AGENT_RESET_REVOKE_REASON}, revoked_by_user_id = ${actorUserId}
    WHERE k.id IN (SELECT id FROM targets) AND k.revoked_at IS NULL
    RETURNING k.id`);
  const revoked = (result as unknown as { rows: Array<{ id: string }> }).rows;
  if (revoked.length === 0) return [];
  const operationId = newAuditOperationId();
  await recordIntegrationAuditEvents(revoked.map(({ id }) => ({
    serverId: input.serverId,
    eventType: "agent_credential.revoked" as const,
    outcome: "success" as const,
    source: actorUserId ? "web" as const : "system" as const,
    actor: actorUserId ? { type: "human" as const, id: actorUserId } : { type: "system" as const },
    subject: { type: "agent" as const, id: input.agentId },
    target: { type: "agent_credential", id },
    metadata: { agentId: input.agentId, credentialId: id, reason: AGENT_RESET_REVOKE_REASON, via: input.via, operationId },
  })), tx);
  return revoked.map(({ id }) => id);
}

/** How far back a reset still counts for a first use: runner keys live about 7 days. */
export const RESET_FIRST_USE_LOOKBACK = "8 days";

export type ResetFirstUseRevoke = {
  agentId: string;
  serverId: string;
  /** The reset's agent_operator_events row. */
  resetId: string;
  /** From the reset's start to this key's creation. */
  boundAgeMs: number;
  revoked: string[];
};

/**
 * #wg-rbac:#79 step 2. A person's reset whose stopped launch's exit the
 * server did not see (`launch_unknown`, `exit_not_seen`) revokes nothing at
 * the time. The first use of a runner key `credentialId` (claimed once,
 * claimAgentCredentialFirstUse) created after such a reset began shows the
 * agent's process on that Computer is no longer on a key from before it: a
 * start that rebinds onto a running process mints no key (the daemon mints
 * only when it holds no process of the agent), and a minted key is first
 * used only by the process it was minted for. So the reset's revoke runs
 * now: the agent's runner keys that Computer minted before the reset began,
 * and their renewals.
 *
 * Caveat (accepted, #wg-rbac:#79): two daemon paths mint a fresh root key,
 * with no lineage the server sees, for a process that is still running:
 * the fallback mint near expiry (daemon runnerCredentialRenewal.ts,
 * `fallback_mint`) and the one re-mint after a 401 revoked or unknown
 * (#16579). Its first use comes from the old process, so it does not prove
 * the reset's stop took effect. It still proves what the revoke needs:
 * that process has moved every sender to the new key, so none of the keys
 * revoked here is in use.
 *
 * Triggers only for a key that is: live, of the runner class, minted by a
 * Machine, not a provider's, and not a renewal (no row's
 * `replaced_by_credential_id` names it: a rebound process renewing its old
 * key, or a holder of a leaked key, never revokes anything by renewing).
 * The reset: the latest one by a person (`actor_kind = 'user'`; automatic
 * resets write no row, an App's is `app`) with `resetStartedAt` before the
 * key's creation, within RESET_FIRST_USE_LOOKBACK. None: null, nothing
 * done. Idempotent: a reset whose keys are gone revokes nothing again.
 */
// Test seam: the request path runs this inside claimAgentCredentialFirstUse.
export async function revokeAgentRunnerCredentialsOnFirstUse(input: {
  credentialId: string;
  now?: Date;
}, db: Database = getDb()): Promise<ResetFirstUseRevoke | null> {
  return db.transaction(async (tx) => (await revokeOnFirstUse(tx, input.credentialId, input.now)).revoke);
}

/**
 * revokeAgentRunnerCredentialsOnFirstUse in the caller's transaction. With
 * `claim` (the first-use claim's write, claimAgentCredentialFirstUse): run
 * after the reset's person and server are locked and before the revoke, in
 * the revoke's lock order; it lost, nothing is revoked.
 */
async function revokeOnFirstUse(
  tx: DatabaseExecutor,
  credentialId: string,
  now?: Date,
  claim?: () => Promise<boolean>,
): Promise<{ claimed: boolean; revoke: ResetFirstUseRevoke | null }> {
  if (!CREDENTIAL_ID_PATTERN.test(credentialId)) return { claimed: claim ? await claim() : true, revoke: null };
  const found = await tx.execute(sql`
    SELECT c.agent_id, c.issued_by_machine_id, a.server_id, e.id AS reset_id, e.actor_user_id, e.started,
      floor(extract(epoch FROM (c.created_at - e.started::timestamptz)) * 1000)::bigint::text AS bound_age_ms
    FROM agent_credentials c
    JOIN agents a ON a.id = c.agent_id AND a.deleted_at IS NULL
    CROSS JOIN LATERAL (
      SELECT o.id, o.actor_user_id, o.details->>'resetStartedAt' AS started
      FROM agent_operator_events o
      WHERE o.agent_id = c.agent_id AND o.actor_kind = 'user' AND o.kind IN ('restart', 'reset_session', 'reset_full')
        AND o.occurred_at > now() - ${RESET_FIRST_USE_LOOKBACK}::interval
        AND o.details->>'resetStartedAt' IS NOT NULL
        AND (o.details->>'resetStartedAt')::timestamptz < c.created_at
      ORDER BY (o.details->>'resetStartedAt')::timestamptz DESC
      LIMIT 1
    ) e
    WHERE c.id = ${credentialId} AND c.revoked_at IS NULL
      AND c.issued_via = 'computer' AND c.name LIKE 'runner:%' AND c.created_by_user_id IS NULL
      AND c.issued_by_machine_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM agent_credentials r WHERE r.agent_id = c.agent_id AND r.replaced_by_credential_id = c.id)
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_provisions p WHERE p.agent_id = c.agent_id AND p.credential_id = c.id)
    LIMIT 1`);
  const [row] = (found as unknown as { rows: Array<{
    agent_id: string; issued_by_machine_id: string; server_id: string; reset_id: string; actor_user_id: string | null; started: string; bound_age_ms: string;
  }> }).rows;
  if (!row) return { claimed: claim ? await claim() : true, revoke: null };
  const actorUserId = await lockResetActorAndServer(tx, row.actor_user_id, row.server_id);
  if (claim && !(await claim())) return { claimed: false, revoke: null };
  const revoked = await revokeResetRunnerLineage(tx, {
    agentId: row.agent_id,
    serverId: row.server_id,
    actorUserId,
    createdBefore: row.started,
    machineId: row.issued_by_machine_id,
    exceptId: credentialId,
    via: "reset_first_use",
    now,
  });
  return { claimed: true, revoke: { agentId: row.agent_id, serverId: row.server_id, resetId: row.reset_id, boundAgeMs: Number(row.bound_age_ms), revoked } };
}

/** How long a replaced launch's keys must go unused before the idle sweep revokes them. */
export const RESET_IDLE_REVOKE_AFTER = "24 hours";

export type ResetIdleRevoke = {
  agentId: string;
  serverId: string;
  machineId: string;
  /** The reset's agent_operator_events row. */
  resetId: string;
  revoked: string[];
};

/**
 * #wg-rbac:#79 step 3, the hourly sweep (resetIdleRevoke.ts). A person's
 * reset whose stopped launch's exit the server did not see revokes nothing
 * at the time, and a first use of the new launch's key completes it
 * (revokeAgentRunnerCredentialsOnFirstUse). When that key is never used
 * (its Computer went offline right after minting it), nothing did, and a
 * runner root key has no expiry: the old key stayed live for good.
 *
 * Driven from the resets, not the keys (live idle runner keys number in the
 * hundreds of thousands; person resets a few hundred a day): every person's
 * reset (`actor_kind = 'user'`) that occurred before `now - 24 h` and, when
 * `resetsSince` is given, at or after it; for each, that agent's live
 * Computer-issued keys (idx_agent_credentials_live_computer_by_agent). A pair
 * (agent, Machine) is completed as the latest of those resets for which all
 * of these hold (so a later reset that minted no key does not hide an
 * earlier one that did):
 * - the reset began (`resetStartedAt`) more than RESET_IDLE_REVOKE_AFTER
 *   ago. Not bound by a first use's 8-day lookback: the caller picks the
 *   window (`resetsSince`; the sweep passes 14 days, null passes every reset);
 * - a runner key of the agent on that Machine, created before the reset
 *   began, is live, went unused (never used: created) for
 *   RESET_IDLE_REVOKE_AFTER, isn't a provision's, and the key it was renewed
 *   into, if any, is revoked or idle too (a lineage in use is not picked
 *   again every hour);
 * - the reset replaced the launch on that Machine: a runner root key (no
 *   row's `replaced_by_credential_id` names it) of the agent was minted
 *   there after the reset began. A start that rebinds onto a running
 *   process mints no key, so where the old process kept running on its key
 *   (by design) no newer root exists and nothing is revoked.
 * The revoke itself (revokeResetRunnerLineage `idleBefore`) re-checks the
 * whole old lineage for use within RESET_IDLE_REVOKE_AFTER in the revoking
 * statement. The new key and anything minted after the reset began are
 * never touched.
 *
 * One replica per run: the whole sweep holds a transaction advisory lock,
 * taken with try (a replica that doesn't get it returns []). Each pair is
 * revoked in its own savepoint. At most `limit` pairs per call.
 */
export async function revokeIdleResetRunnerCredentials(input: {
  /** Only resets that occurred at or after this; null, every reset. */
  resetsSince?: Date | null;
  now?: Date;
  limit?: number;
} = {}, db: Database = getDb()): Promise<ResetIdleRevoke[]> {
  const limit = input.limit ?? 200;
  const since = input.resetsSince ?? null;
  return db.transaction(async (tx) => {
    const lock = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${RESET_IDLE_REVOKE_LOCK}, 0)) AS acquired`);
    if (!(lock as unknown as { rows: Array<{ acquired: boolean }> }).rows[0]?.acquired) return [];
    // A cold run read about 15 s on the prod replica (#wg-rbac:#79): bounded, so it can't hold the primary longer.
    await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
    const found = await tx.execute(resetIdleRevokeCandidatesSql(since, limit));
    const rows = (found as unknown as { rows: Array<{
      agent_id: string; issued_by_machine_id: string; server_id: string; reset_id: string; actor_user_id: string | null; started: string;
    }> }).rows;
    const results: ResetIdleRevoke[] = [];
    for (const row of rows) {
      const revoked = await tx.transaction(async (sp) => {
        const actorUserId = await lockResetActorAndServer(sp, row.actor_user_id, row.server_id);
        const idleBefore = await sp.execute(sql`SELECT (now() - ${RESET_IDLE_REVOKE_AFTER}::interval)::text AS bound`);
        return revokeResetRunnerLineage(sp, {
          agentId: row.agent_id,
          serverId: row.server_id,
          actorUserId,
          createdBefore: row.started,
          machineId: row.issued_by_machine_id,
          via: "reset_idle",
          idleBefore: (idleBefore as unknown as { rows: Array<{ bound: string }> }).rows[0]!.bound,
          now: input.now,
        });
      });
      results.push({ agentId: row.agent_id, serverId: row.server_id, machineId: row.issued_by_machine_id, resetId: row.reset_id, revoked });
    }
    return results;
  });
}

const RESET_IDLE_REVOKE_LOCK = "agent-reset-idle-revoke";

/** The sweep's candidate SELECT (exported for the EXPLAIN in the PR). */
export function resetIdleRevokeCandidatesSql(resetsSince: Date | null, limit: number) {
  const idle = sql`now() - ${RESET_IDLE_REVOKE_AFTER}::interval`;
  const runner = (t: string) => sql.raw(`${t}.issued_via = 'computer' AND ${t}.name LIKE 'runner:%' AND ${t}.created_by_user_id IS NULL`);
  return sql`
    WITH resets AS (
      -- Every person's reset in the window, not only the latest per agent: a later
      -- reset that minted no key (Restart pressed again while the Computer is
      -- silent) must not hide an earlier one that did. The outer DISTINCT ON
      -- takes the latest that qualifies.
      SELECT o.id, o.agent_id, o.actor_user_id, (o.details->>'resetStartedAt')::timestamptz AS started
      FROM agent_operator_events o
      WHERE o.actor_kind = 'user' AND o.kind IN ('restart', 'reset_session', 'reset_full')
        AND o.occurred_at < ${idle}
        AND ${resetsSince === null ? sql`TRUE` : sql`o.occurred_at >= ${resetsSince.toISOString()}::timestamptz`}
        AND o.details->>'resetStartedAt' IS NOT NULL
    )
    SELECT DISTINCT ON (r.agent_id, c.issued_by_machine_id)
      r.agent_id, c.issued_by_machine_id, a.server_id, r.id AS reset_id, r.actor_user_id, r.started::text AS started
    FROM resets r
    JOIN agents a ON a.id = r.agent_id AND a.deleted_at IS NULL
    JOIN agent_credentials c ON c.agent_id = r.agent_id
    LEFT JOIN agent_credentials nx ON nx.id = c.replaced_by_credential_id
    WHERE r.started < ${idle}
      AND c.revoked_at IS NULL AND ${runner("c")} AND c.issued_by_machine_id IS NOT NULL
      AND c.created_at < r.started
      AND COALESCE(c.last_used_at, c.created_at) < ${idle}
      AND (nx.id IS NULL OR nx.revoked_at IS NOT NULL OR COALESCE(nx.last_used_at, nx.created_at) < ${idle})
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_provisions p WHERE p.agent_id = c.agent_id AND p.credential_id = c.id)
      AND EXISTS (
        SELECT 1 FROM agent_credentials n
        WHERE n.agent_id = c.agent_id AND n.issued_by_machine_id = c.issued_by_machine_id AND ${runner("n")}
          AND n.created_at > r.started
          AND NOT EXISTS (SELECT 1 FROM agent_credentials m WHERE m.agent_id = n.agent_id AND m.replaced_by_credential_id = n.id)
      )
    ORDER BY r.agent_id, c.issued_by_machine_id, r.started DESC
    LIMIT ${limit}`;
}

// ----------------------------------------------------------------------------
// Bootstrap token mint + exchange (RFC v0.8 invariants).
// ----------------------------------------------------------------------------

export interface IssueAgentBootstrapTokenInput {
  agentId: string;
  serverId: string;
  issuedByUserId: string;
  /** The issuer's web (full) session family: copied onto the credential at exchange (webSessionIssuedKeys.ts). */
  issuedByWebSessionFamilyId?: string | null;
  scopes: readonly AgentCapability[];
  ttlMs?: number;
}

export async function issueAgentBootstrapToken(
  input: IssueAgentBootstrapTokenInput,
  options: { executor?: DatabaseExecutor } = {},
): Promise<{
  tokenId: string;
  rawToken: string;
  tokenPrefix: string;
  ttlExpiresAt: Date;
  scopes: AgentCapability[];
}> {
  const db = options.executor ?? getDb();

  // Resolve agent + check it belongs to the issuer's server (callers MUST
  // pre-verify this; we re-check here for defense-in-depth).
  const [agentRow] = await db
    .select({ id: agents.id, serverId: agents.serverId, runtime: agents.runtime })
    .from(agents)
    .where(and(eq(agents.id, input.agentId), isNull(agents.deletedAt)));
  if (!agentRow) {
    throw new Error("agent_missing");
  }
  if (agentRow.serverId !== input.serverId) {
    throw new Error("agent_server_mismatch");
  }
  // The token exchanges for an `sk_agent_*`; same external-only rule as
  // `mintAgentCredential({ requireExternalRuntime: true })`.
  if (!isExternalAgentRuntime(agentRow.runtime)) {
    throw new Error("agent_not_external");
  }

  const scopes = normalizeAgentCapabilities(input.scopes);
  // Refused now rather than when the token is exchanged (mintAgentCredential).
  const raftbenchRefusal = await raftbenchScopeRefusal(input.agentId, scopes, db);
  if (raftbenchRefusal) throw new Error(raftbenchRefusal.code);

  // Generate the raw token. The "abtk_" prefix is human-recognizable so
  // accidental paste into other contexts is identifiable as an agent
  // bootstrap token.
  const rawToken = `abtk_${randomBytes(BOOTSTRAP_TOKEN_BYTES).toString("base64url")}`;
  const tokenLookupHash = computeTokenLookupHash(rawToken);
  const tokenHash = await argon2.hash(rawToken);
  const tokenPrefix = rawToken.slice(0, BOOTSTRAP_TOKEN_PREFIX_LENGTH);
  const ttlMs = input.ttlMs ?? DEFAULT_BOOTSTRAP_TTL_MS;
  const ttlExpiresAt = new Date(Date.now() + ttlMs);

  // Same lock as mintAgentCredential: no token for an agent being deleted.
  const row = await db.transaction(async (tx) => {
    const [live] = await tx.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, input.agentId), isNull(agents.deletedAt)))
      .for("share", { of: agents });
    if (!live) throw new Error("agent_missing");
    const [inserted] = await tx
      .insert(agentBootstrapTokens)
      .values({
        tokenLookupHash,
        tokenHash,
        tokenPrefix,
        targetAgentId: input.agentId,
        serverId: input.serverId,
        issuedByUserId: input.issuedByUserId,
        issuedByWebSessionFamilyId: input.issuedByWebSessionFamilyId ?? null,
        scopes,
        ttlExpiresAt,
      })
      .returning({ id: agentBootstrapTokens.id });
    return inserted;
  });

  return {
    tokenId: row.id,
    rawToken,
    tokenPrefix,
    ttlExpiresAt,
    scopes,
  };
}

export type ConsumeAgentBootstrapTokenError =
  | "token_invalid"
  | "token_consumed"
  | "token_revoked"
  | "token_expired"
  | "agent_missing"
  | "agent_not_external"
  | "server_missing";

export type ConsumeAgentBootstrapTokenResult =
  | {
      ok: true;
      apiKey: string;
      credentialId: string;
      agentId: string;
      agentName: string;
      serverId: string;
      scopes: AgentCapability[];
    }
  | { ok: false; error: ConsumeAgentBootstrapTokenError };

/**
 * Single-use exchange of a raw bootstrap token for a fresh `sk_agent_*`
 * credential. Concurrent racers contract (RFC §7): exactly one caller gets
 * 200 + apiKey; all others get 410 token_consumed. Implementation:
 *
 *   1. SELECT by HMAC lookup hash (filters revoked / consumed / expired)
 *   2. argon2id verify the raw token against token_hash
 *   3. mint the credential
 *   4. CAS-style UPDATE setting consumed_at + consumed_credential_id
 *      WHERE id = ? AND consumed_at IS NULL — if 0 rows updated, another
 *      racer won; revoke the just-minted credential and return token_consumed.
 *
 * NOTE: step 4 is the actual race-defense. The partial index in step 1 is a
 * fast-path filter, not a serialization point.
 */
export async function consumeAgentBootstrapToken(
  rawToken: string,
  observe: { ip?: string | null; userAgent?: string | null } = {},
): Promise<ConsumeAgentBootstrapTokenResult> {
  if (!rawToken || typeof rawToken !== "string") {
    return { ok: false, error: "token_invalid" };
  }
  const db = getDb();
  const tokenLookupHash = computeTokenLookupHash(rawToken);

  // Step 1 — locate the row. Don't filter on consumed/revoked/expired here:
  // we want distinct error codes so the CLI can render the right message.
  const [row] = await db
    .select({
      id: agentBootstrapTokens.id,
      tokenHash: agentBootstrapTokens.tokenHash,
      targetAgentId: agentBootstrapTokens.targetAgentId,
      serverId: agentBootstrapTokens.serverId,
      scopes: agentBootstrapTokens.scopes,
      ttlExpiresAt: agentBootstrapTokens.ttlExpiresAt,
      consumedAt: agentBootstrapTokens.consumedAt,
      revokedAt: agentBootstrapTokens.revokedAt,
      issuedByUserId: agentBootstrapTokens.issuedByUserId,
      issuedByWebSessionFamilyId: agentBootstrapTokens.issuedByWebSessionFamilyId,
    })
    .from(agentBootstrapTokens)
    .where(eq(agentBootstrapTokens.tokenLookupHash, tokenLookupHash));
  if (!row) {
    return { ok: false, error: "token_invalid" };
  }

  // Constant-time verify against argon2 hash. A row with a matching lookup
  // hash but failing argon2 verify means a (near-impossible) HMAC collision
  // — treat as token_invalid, not 500.
  let argonOk = false;
  try {
    argonOk = await argon2.verify(row.tokenHash, rawToken);
  } catch {
    argonOk = false;
  }
  if (!argonOk) {
    return { ok: false, error: "token_invalid" };
  }

  if (row.revokedAt) return { ok: false, error: "token_revoked" };
  if (row.consumedAt) return { ok: false, error: "token_consumed" };
  if (row.ttlExpiresAt.getTime() <= Date.now()) {
    return { ok: false, error: "token_expired" };
  }

  // Steps 2–4 run in one transaction: mint, claim, and the audit event of the
  // credential commit together (or the race-lost revoke commits instead).
  // Step 2 — mint a fresh credential carrying the token's scopes. If the
  // bound agent has been soft-deleted between issue and exchange,
  // mintAgentCredential throws agent_missing and we map back to the public
  // error code.
  type Exchange =
    | { ok: true; minted: Awaited<ReturnType<typeof mintAgentCredential>> }
    | { ok: false; error: "agent_missing" | "agent_not_external" | "token_consumed" | "token_revoked" };
  const exchange = await db.transaction(async (tx): Promise<Exchange> => {
    let minted: Awaited<ReturnType<typeof mintAgentCredential>>;
    try {
      minted = await mintAgentCredential({
        agentId: row.targetAgentId,
        scopes: row.scopes as AgentCapability[],
        // A person's mint: the token's issuer is the credential's issuer.
        issuedVia: "human",
        createdByUserId: row.issuedByUserId,
        // The web session that issued the token: a security revoke of it
        // revokes this credential (webSessionIssuedKeys.ts).
        issuedByWebSessionFamilyId: row.issuedByWebSessionFamilyId,
        name: null,
        requireExternalRuntime: true,
      }, { executor: tx });
    } catch (err) {
      if (err instanceof Error && err.message === "agent_missing") {
        return { ok: false, error: "agent_missing" };
      }
      if (err instanceof Error && err.message === "agent_not_external") {
        return { ok: false, error: "agent_not_external" };
      }
      throw err;
    }

    // Step 3 — CAS-style claim. If another racer beat us, this returns 0
    // rows; revoke the just-minted credential (otherwise we'd leak it) and
    // surface token_consumed to the caller. A revoke that landed since the
    // read above wins too (token_revoked): a security revoke of the issuing
    // web session revokes the token first and then the credentials minted
    // from it, so an exchange either commits first (its credential is then
    // found) or finds the token revoked here (webSessionIssuedKeys.ts).
    const claimResult = await tx
      .update(agentBootstrapTokens)
      .set({
        consumedAt: new Date(),
        consumedCredentialId: minted.credentialId,
        consumedIp: observe.ip ?? null,
        consumedUserAgent: observe.userAgent ?? null,
      })
      .where(
        and(
          eq(agentBootstrapTokens.id, row.id),
          isNull(agentBootstrapTokens.consumedAt),
          isNull(agentBootstrapTokens.revokedAt),
        ),
      )
      .returning({ id: agentBootstrapTokens.id });

    if (claimResult.length === 0) {
      // Race lost. Revoke the just-minted credential so it can't be used.
      await tx
        .update(agentCredentials)
        .set({
          revokedAt: new Date(),
          revokedReason: "bootstrap_exchange_race_lost",
        })
        .where(eq(agentCredentials.id, minted.credentialId));
      const [lost] = await tx
        .select({ revokedAt: agentBootstrapTokens.revokedAt, consumedAt: agentBootstrapTokens.consumedAt })
        .from(agentBootstrapTokens)
        .where(eq(agentBootstrapTokens.id, row.id));
      return { ok: false, error: lost?.revokedAt && !lost.consumedAt ? "token_revoked" : "token_consumed" };
    }

    // Step 4 — the credential's audit event, in the claim's commit. The person
    // who issued the token authorized it; ids and scopes only, never the key.
    await recordIntegrationAuditEvent({
      serverId: minted.serverId,
      eventType: "agent_credential.issued",
      outcome: "success",
      source: "system",
      actor: { type: "system" },
      requester: { type: "human", id: row.issuedByUserId },
      subject: { type: "agent", id: minted.agentId },
      target: { type: "agent_credential", id: minted.credentialId },
      metadata: {
        agentId: minted.agentId,
        credentialId: minted.credentialId,
        scopes: minted.scopes,
        issuedVia: minted.issuedVia,
        viaBootstrapToken: true,
        bootstrapTokenId: row.id,
      },
    }, tx);
    return { ok: true, minted };
  });
  if (!exchange.ok) return { ok: false, error: exchange.error };
  const { minted } = exchange;

  return {
    ok: true,
    apiKey: minted.apiKey,
    credentialId: minted.credentialId,
    agentId: minted.agentId,
    agentName: minted.agentName,
    serverId: minted.serverId,
    scopes: minted.scopes,
  };
}

/**
 * Where an external agent's setup stands (#wg-external-agent-ux:#2), from its
 * credentials and login tokens, in this order:
 * - `connected`: any credential not revoked has been used;
 * - `credential_minted`: one not revoked exists but none has been used yet;
 * - `disconnected`: none left, and one that was revoked had been used;
 * - `login_token_expired`: never connected, and its newest login token expired unused;
 * - `waiting_for_login`: nothing yet (or a login token still waiting to be used).
 * `credentialLastUsedAt` is the newest use of a credential not revoked.
 */
export type ExternalAgentSetupState = "waiting_for_login" | "credential_minted" | "login_token_expired" | "connected" | "disconnected";

export async function externalAgentSetupState(agentId: string, now: Date = new Date()): Promise<{ setupState: ExternalAgentSetupState; credentialLastUsedAt: Date | null }> {
  const db = getDb();
  const [credentials, [latestToken]] = await Promise.all([
    db.select({ lastUsedAt: agentCredentials.lastUsedAt, revokedAt: agentCredentials.revokedAt })
      .from(agentCredentials)
      .where(eq(agentCredentials.agentId, agentId)),
    db.select({ ttlExpiresAt: agentBootstrapTokens.ttlExpiresAt, consumedAt: agentBootstrapTokens.consumedAt, revokedAt: agentBootstrapTokens.revokedAt })
      .from(agentBootstrapTokens)
      .where(eq(agentBootstrapTokens.targetAgentId, agentId))
      .orderBy(desc(agentBootstrapTokens.createdAt))
      .limit(1),
  ]);
  const active = credentials.filter((credential) => credential.revokedAt === null);
  const usedTimes = active.flatMap((credential) => (credential.lastUsedAt ? [credential.lastUsedAt.getTime()] : []));
  const credentialLastUsedAt = usedTimes.length > 0 ? new Date(Math.max(...usedTimes)) : null;
  if (credentialLastUsedAt) return { setupState: "connected", credentialLastUsedAt };
  if (active.length > 0) return { setupState: "credential_minted", credentialLastUsedAt: null };
  if (credentials.some((credential) => credential.lastUsedAt !== null)) return { setupState: "disconnected", credentialLastUsedAt: null };
  if (latestToken && !latestToken.consumedAt && !latestToken.revokedAt && latestToken.ttlExpiresAt.getTime() <= now.getTime()) {
    return { setupState: "login_token_expired", credentialLastUsedAt: null };
  }
  return { setupState: "waiting_for_login", credentialLastUsedAt: null };
}
