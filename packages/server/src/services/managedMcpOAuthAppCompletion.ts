/**
 * Desktop app MCP sign-in (#proj-desktop:#63; design "Managed MCP OAuth：桌面版系统浏览器 + 本机完成"
 * v3.1). The desktop page (`app://raft`) is cross-site to the API, so the start route's browser
 * binding cookie is never stored there and the callback would refuse the sign-in. Instead:
 *
 * 1. start: the desktop sends `appCompletion` (a PKCE S256 challenge and its loopback port). No
 *    binding cookie; the attempt records the challenge, the loopback URL the server builds, the
 *    starting session family and a launch token's hash. The desktop opens only the launch URL.
 * 2. launch (`GET /api/mcp/oauth/launch/:token`, public): a pending attempt's authorization URL,
 *    by the random token, never by the attempt id (which is not secret).
 * 3. callback: no cookie check. One conditional write claims a pending app attempt (exclusive
 *    with the browser path's `pending` → `consumed`), holds the provider's code and state encrypted
 *    WITHOUT exchanging them, and issues a one-time completion code, sent to the stored loopback.
 * 4. complete (`POST /api/mcp/oauth/attempts/:id/complete`): the same person in the same session
 *    family, with the completion code and the PKCE verifier. Only then does the unchanged browser
 *    completion run on the held code (permissions re-checked as of now, the sign-in fence, the
 *    configVersion lease), tokens included.
 *
 * Someone else who opens a forwarded link authorizes at the provider, but the completion code
 * lands on their own loopback, and they have neither the verifier nor the starter's session; the
 * starter has the verifier but never sees the code. Codes, verifiers and tokens are never logged.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNotNull } from "drizzle-orm";
import {
  currentDate,
  MANAGED_MCP_APP_CODE_CHALLENGE_PATTERN,
  MANAGED_MCP_APP_CODE_VERIFIER_PATTERN,
  MANAGED_MCP_APP_LOOPBACK_PATH,
  MCP_DESKTOP_APP_COMPLETION_FEATURE_FLAG_KEY,
  type ManagedMcpAppLoopbackError,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { UUID_RE } from "../lib/messageId";
import { managedMcpOAuthAttempts } from "../db/schema";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { evaluateFeatureFlag } from "./featureFlagService";
import { decryptManagedMcpSecret, encryptManagedMcpSecret, ManagedMcpCredentialError } from "./managedMcpCredentialService";
import { managedMcpOAuthFailureCategory } from "./managedMcpGateway";
import { completeManagedMcpOAuthCallback } from "./managedMcpConnectionService";
import { enqueueManagedMcpOAuthAppAttemptCleanup } from "./managedMcpOAuthAppAttemptCleanupTask";
import {
  failManagedMcpOAuthAppAttempt,
  hashManagedMcpOAuthSecret,
  MANAGED_MCP_APP_COMPLETION_TTL_MS,
  ManagedMcpOAuthError,
  type ManagedMcpOAuthAttemptRow,
} from "./managedMcpOAuthService";

/** `mcp_desktop_app_completion` for this Server. A missing flag or an evaluation failure is off. */
export async function mcpDesktopAppCompletionEnabled(serverId: string, executor: DatabaseExecutor = getDb()): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: MCP_DESKTOP_APP_COMPLETION_FEATURE_FLAG_KEY, serverId }, executor)).enabled === true;
  } catch (error) {
    console.error("[managed-mcp] mcp_desktop_app_completion evaluation failed; treating as off:", serializeErrorForLog(error));
    return false;
  }
}

export function managedMcpAppCompletionUnavailable(): ManagedMcpOAuthError {
  return new ManagedMcpOAuthError(
    "This server can't finish MCP sign-ins in the desktop app yet; open the sign-in in your browser instead.",
    "managed_mcp_app_completion_unavailable",
  );
}

function invalidAppCompletion(detail: string): ManagedMcpCredentialError {
  return new ManagedMcpCredentialError(`appCompletion is invalid: ${detail}`, "managed_mcp_credential_invalid");
}

/**
 * The start request's `appCompletion`, checked and turned into what the attempt stores: the
 * challenge and the loopback URL, built here from the port alone (the callback later redirects only
 * to this stored URL, never to anything a request names). Only from the desktop app
 * (`x-raft-client-platform: desktop_app`): that header is anyone's to send, so it keeps other
 * clients from using the field by mistake and is not a security boundary.
 */
export function parseManagedMcpOAuthAppCompletion(
  value: unknown,
  clientPlatform: string | undefined,
): { codeChallenge: string; loopbackUrl: string } {
  if (clientPlatform?.trim() !== "desktop_app") throw invalidAppCompletion("only the desktop app finishes sign-ins this way");
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidAppCompletion("expected an object");
  const input = value as Record<string, unknown>;
  if (input.codeChallengeMethod !== "S256") throw invalidAppCompletion("codeChallengeMethod must be S256");
  if (typeof input.codeChallenge !== "string" || !MANAGED_MCP_APP_CODE_CHALLENGE_PATTERN.test(input.codeChallenge)) {
    throw invalidAppCompletion("codeChallenge must be a base64url S256 challenge");
  }
  const loopback = input.loopback;
  if (typeof loopback !== "object" || loopback === null || Array.isArray(loopback)) throw invalidAppCompletion("loopback is required");
  const { host, port } = loopback as Record<string, unknown>;
  // The desktop's loopback listens on 127.0.0.1 only; ::1 is added when it listens there too.
  if (host !== "127.0.0.1") throw invalidAppCompletion("loopback.host must be 127.0.0.1");
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw invalidAppCompletion("loopback.port must be an integer from 1024 to 65535");
  }
  return { codeChallenge: input.codeChallenge, loopbackUrl: `http://127.0.0.1:${port}${MANAGED_MCP_APP_LOOPBACK_PATH}` };
}

/** The API's one-time redirect to a pending app sign-in's authorization URL. */
export function managedMcpOAuthLaunchUrl(origin: string, launchToken: string): string {
  return new URL(`/api/mcp/oauth/launch/${launchToken}`, origin).toString();
}

/**
 * The launch route's target: only a pending, unexpired app attempt's, found by the token's hash
 * (the lookup is bounded by the expires_at index), and only an `https:` URL: the URL comes from the
 * MCP App's own metadata, and the system browser must not be sent to another scheme. (start already
 * refuses anything but a public https URL; a local development provider is refused there too.)
 */
export async function resolveManagedMcpOAuthLaunch(launchToken: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(launchToken)) return null;
  const [attempt] = await getDb()
    .select({ authorizationUrlEnc: managedMcpOAuthAttempts.authorizationUrlEnc })
    .from(managedMcpOAuthAttempts)
    .where(and(
      eq(managedMcpOAuthAttempts.launchTokenHash, hashManagedMcpOAuthSecret(launchToken)),
      eq(managedMcpOAuthAttempts.status, "pending"),
      gt(managedMcpOAuthAttempts.expiresAt, currentDate()),
    ))
    .limit(1);
  if (!attempt?.authorizationUrlEnc) return null;
  let target: URL;
  try {
    const stored = decryptManagedMcpSecret(attempt.authorizationUrlEnc) as { authorizationUrl?: unknown } | null;
    if (typeof stored?.authorizationUrl !== "string") return null;
    target = new URL(stored.authorizationUrl);
  } catch {
    return null;
  }
  return target.protocol === "https:" ? target.toString() : null;
}

/** A desktop app attempt, by its callback's state; null for a browser sign-in (or no attempt). */
export async function findManagedMcpOAuthAppAttempt(state: string): Promise<{ id: string; loopbackUrl: string } | null> {
  if (!state) return null;
  const [attempt] = await getDb()
    .select({ id: managedMcpOAuthAttempts.id, loopbackUrl: managedMcpOAuthAttempts.appLoopbackUrl })
    .from(managedMcpOAuthAttempts)
    .where(and(
      eq(managedMcpOAuthAttempts.stateHash, hashManagedMcpOAuthSecret(state)),
      isNotNull(managedMcpOAuthAttempts.appCodeChallenge),
    ))
    .limit(1);
  return attempt?.loopbackUrl ? { id: attempt.id, loopbackUrl: attempt.loopbackUrl } : null;
}

/** What the callback puts on the loopback redirect. */
export function managedMcpOAuthAppLoopbackRedirect(
  loopbackUrl: string,
  attemptId: string,
  result: { code: string } | { error: ManagedMcpAppLoopbackError },
): string {
  const url = new URL(loopbackUrl);
  url.searchParams.set("attempt", attemptId);
  if ("code" in result) url.searchParams.set("code", result.code);
  else url.searchParams.set("error", result.error);
  return url.toString();
}

interface HeldProviderCode {
  authorizationCode: string;
  state: string;
}

/**
 * The callback of an app sign-in: claims it `pending` → `awaiting_app` (state, unexpired, an app
 * attempt; exclusive with consumeManagedMcpOAuthAttempt), holds the provider's code and state
 * encrypted, drops the launch target, and returns a one-time completion code (only its hash is
 * stored). No provider request and no Connection write: tokens are obtained only at completion.
 * The cleanup task is written in the same transaction. Null when the attempt cannot be claimed
 * (expired, already used, replaced).
 */
export async function holdManagedMcpOAuthAppCallback(input: {
  state: string;
  authorizationCode: string;
}): Promise<{ attemptId: string; loopbackUrl: string; completionCode: string } | null> {
  const now = currentDate();
  const completionCode = randomBytes(32).toString("base64url");
  const completionExpiresAt = new Date(now.getTime() + MANAGED_MCP_APP_COMPLETION_TTL_MS);
  return getDb().transaction(async (tx) => {
    const [held] = await tx
      .update(managedMcpOAuthAttempts)
      .set({
        status: "awaiting_app",
        heldProviderCode: encryptManagedMcpSecret({ authorizationCode: input.authorizationCode, state: input.state } satisfies HeldProviderCode),
        completionCodeHash: hashManagedMcpOAuthSecret(completionCode),
        completionExpiresAt,
        authorizationUrlEnc: null,
      })
      .where(and(
        eq(managedMcpOAuthAttempts.stateHash, hashManagedMcpOAuthSecret(input.state)),
        eq(managedMcpOAuthAttempts.status, "pending"),
        gt(managedMcpOAuthAttempts.expiresAt, now),
        isNotNull(managedMcpOAuthAttempts.appCodeChallenge),
      ))
      .returning({ id: managedMcpOAuthAttempts.id, loopbackUrl: managedMcpOAuthAttempts.appLoopbackUrl });
    if (!held?.loopbackUrl) return null;
    await enqueueManagedMcpOAuthAppAttemptCleanup(tx, held.id, now, completionExpiresAt);
    return { attemptId: held.id, loopbackUrl: held.loopbackUrl, completionCode };
  });
}

/** One answer for every completion that cannot go ahead, so a caller learns nothing about the attempt. */
function completionRefused(): ManagedMcpOAuthError {
  return new ManagedMcpOAuthError(
    "This sign-in can't be finished here; it may have expired. Connect the account again.",
    "managed_mcp_oauth_invalid_state",
  );
}

function s256(verifier: string): Buffer {
  return Buffer.from(createHash("sha256").update(verifier, "ascii").digest("base64url"), "ascii");
}

function sameChallenge(verifier: string, challenge: string): boolean {
  const expected = Buffer.from(challenge, "ascii");
  const actual = s256(verifier);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * `POST /api/mcp/oauth/attempts/:attemptId/complete`. The claim is one conditional write
 * (`awaiting_app` → `completing`): this Server, the person who started it, the session family that
 * started it, the completion code's hash and the window still open. A claimed attempt whose
 * verifier does not match is failed (code and verifier are good for one try). Then the browser
 * path's completion runs unchanged on the held code (completeManagedMcpOAuthCallback with the
 * claimed attempt), which re-checks permissions as of now. A provider code that expired in the
 * meantime (`invalid_grant`) asks to connect again; the Connection records the error either way.
 */
export async function completeManagedMcpOAuthFromApp(input: {
  serverId: string;
  userId: string;
  sessionFamilyId: string | null;
  attemptId: string;
  code: string;
  codeVerifier: string;
}, closedCards?: string[]): Promise<Awaited<ReturnType<typeof completeManagedMcpOAuthCallback>>> {
  // A malformed id would make the uuid comparison below throw (a 500); it reads as any unknown attempt.
  // (The router's guardUuidPathParams answers a malformed path id first; this holds for any caller.)
  if (!input.sessionFamilyId || !UUID_RE.test(input.attemptId)) throw completionRefused();
  if (!MANAGED_MCP_APP_CODE_VERIFIER_PATTERN.test(input.codeVerifier) || !/^[A-Za-z0-9_-]{43}$/.test(input.code)) {
    throw completionRefused();
  }
  const now = currentDate();
  const [claimed]: ManagedMcpOAuthAttemptRow[] = await getDb()
    .update(managedMcpOAuthAttempts)
    .set({ status: "completing" })
    .where(and(
      eq(managedMcpOAuthAttempts.id, input.attemptId),
      eq(managedMcpOAuthAttempts.serverId, input.serverId),
      eq(managedMcpOAuthAttempts.userId, input.userId),
      eq(managedMcpOAuthAttempts.status, "awaiting_app"),
      eq(managedMcpOAuthAttempts.startSessionFamilyId, input.sessionFamilyId),
      eq(managedMcpOAuthAttempts.completionCodeHash, hashManagedMcpOAuthSecret(input.code)),
      gt(managedMcpOAuthAttempts.completionExpiresAt, now),
    ))
    .returning();
  if (!claimed) throw completionRefused();
  let held: HeldProviderCode | null = null;
  try {
    const value = claimed.heldProviderCode ? decryptManagedMcpSecret(claimed.heldProviderCode) as Partial<HeldProviderCode> : null;
    if (typeof value?.authorizationCode === "string" && typeof value.state === "string") {
      held = { authorizationCode: value.authorizationCode, state: value.state };
    }
  } catch {
    held = null;
  }
  if (!claimed.appCodeChallenge || !sameChallenge(input.codeVerifier, claimed.appCodeChallenge) || !held) {
    await failManagedMcpOAuthAppAttempt(claimed.id, "completing");
    throw completionRefused();
  }
  try {
    return await completeManagedMcpOAuthCallback({ ...held, appAttempt: claimed }, closedCards);
  } catch (error) {
    // The provider no longer takes the held code (some keep one about a minute). The Connection
    // already says why (completeManagedMcpOAuthConnection); the person is asked to connect again.
    if (managedMcpOAuthFailureCategory(error) === "invalid_grant") {
      throw new ManagedMcpOAuthError(
        "The sign-in expired before Raft could finish it. Connect the account again.",
        "managed_mcp_oauth_invalid_state",
      );
    }
    throw error;
  }
}
