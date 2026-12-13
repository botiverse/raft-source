/**
 * The account label of an MCP Connection (`managed_mcp_credentials.account_label`): who the signed-in
 * account is, as the provider names it (`team@acme.com`, "Bob Lee", a Notion workspace), shown on
 * the account's row. Set at each OAuth sign-in, the first of:
 *
 *   1. the id_token's claims (`email`, else `name`, else `preferred_username`), when the token
 *      response carried one from the authorization server the sign-in discovered;
 *   2. the OIDC userinfo answer's same claims, when that server advertises `userinfo_endpoint` and the
 *      sign-in was granted `openid`: one bounded request (fetchManagedMcpOAuthUserinfo);
 *   3. a provider field of the token response (Notion's `workspace_name`);
 *   4. none: null, and the web shows the App's or the Connection's name.
 *
 * The claims are display text only: the id_token's signature is not checked and nothing here
 * authenticates anyone or decides access. A label is third-party text Raft prints, so it follows the
 * one-line name rule (sanitizeOneLineName, 120 characters) and never contains a token.
 */
import type { ManagedMcpOAuthStorage } from "./managedMcpOAuthProvider";
import type { ManagedMcpOAuthTokenResponseFields } from "./managedMcpGateway";
import { sanitizeOneLineName } from "./oneLineName";

export const MANAGED_MCP_ACCOUNT_LABEL_MAX_LENGTH = 120;

/** An id_token longer than this is not decoded for a label. */
const MAX_ID_TOKEN_LENGTH = 16 * 1024;

/** The identity claims a label is taken from, in order. */
const LABEL_CLAIMS = ["email", "name", "preferred_username"] as const;

type Tokens = NonNullable<ManagedMcpOAuthStorage["tokens"]>;

/** The secrets a label must never repeat: the tokens this sign-in holds. */
function tokenSecrets(tokens: Tokens | undefined): string[] {
  if (!tokens) return [];
  return [tokens.access_token, tokens.refresh_token, tokens.id_token].filter(
    (value): value is string => typeof value === "string" && value.length >= 8,
  );
}

/** A provider value made into a label, or null when nothing usable (or a token) is left. */
export function managedMcpAccountLabel(raw: unknown, secrets: readonly string[] = []): string | null {
  if (typeof raw !== "string") return null;
  const label = sanitizeOneLineName(raw, MANAGED_MCP_ACCOUNT_LABEL_MAX_LENGTH);
  if (!label) return null;
  if (secrets.some((secret) => raw.includes(secret) || label.includes(secret))) return null;
  return label;
}

/** The first identity claim usable as a label: `email`, else `name`, else `preferred_username`. */
export function accountLabelFromClaims(claims: Record<string, unknown>, secrets: readonly string[] = []): string | null {
  for (const claim of LABEL_CLAIMS) {
    const label = managedMcpAccountLabel(claims[claim], secrets);
    if (label) return label;
  }
  return null;
}

function sameIssuer(left: string, right: string): boolean {
  return left.replace(/\/+$/u, "") === right.replace(/\/+$/u, "");
}

/**
 * The id_token's payload claims, decoded WITHOUT checking its signature (a label only), or null when
 * it is not a readable JWT or names an issuer other than `expectedIssuer`, the authorization server
 * the sign-in discovered.
 */
export function idTokenClaims(idToken: string | undefined, expectedIssuer: string | undefined): Record<string, unknown> | null {
  if (!idToken || idToken.length > MAX_ID_TOKEN_LENGTH || !expectedIssuer) return null;
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const claims = payload as Record<string, unknown>;
    if (typeof claims.iss !== "string" || !sameIssuer(claims.iss, expectedIssuer)) return null;
    return claims;
  } catch {
    return null;
  }
}

/** The issuer the authorization server's metadata names, else the URL discovery used. */
function expectedIssuerOf(storage: ManagedMcpOAuthStorage): string | undefined {
  const metadataIssuer = storage.discoveryState?.authorizationServerMetadata?.issuer;
  if (typeof metadataIssuer === "string" && metadataIssuer) return metadataIssuer;
  return storage.discoveryState?.authorizationServerUrl || undefined;
}

/**
 * The userinfo endpoint to ask, or null: only when the authorization server advertises one and the
 * sign-in was granted `openid` (the token response's `scope` says so, or it carried an id_token).
 */
export function userinfoEndpointFor(storage: ManagedMcpOAuthStorage, tokens: Tokens | undefined): string | null {
  if (!tokens?.access_token) return null;
  const endpoint = (storage.discoveryState?.authorizationServerMetadata as Record<string, unknown> | undefined)?.userinfo_endpoint;
  if (typeof endpoint !== "string" || !endpoint.startsWith("https://")) return null;
  const grantedOpenid = tokens.scope?.split(" ").includes("openid") ?? false;
  return grantedOpenid || Boolean(tokens.id_token) ? endpoint : null;
}

export type ManagedMcpUserinfoFetcher = (endpoint: string, accessToken: string) => Promise<Record<string, unknown> | null>;

/**
 * The label for a sign-in that just completed (the order above). Never throws: a failed userinfo
 * request, or anything unreadable, falls through to the next source.
 */
export async function resolveManagedMcpAccountLabel(input: {
  storage: ManagedMcpOAuthStorage;
  /** The tokens the code exchange stored (read before the first tool call could refresh them). */
  tokens: Tokens | undefined;
  tokenResponse: ManagedMcpOAuthTokenResponseFields | void | undefined;
  fetchUserinfo: ManagedMcpUserinfoFetcher;
}): Promise<string | null> {
  const secrets = tokenSecrets(input.tokens);
  try {
    const claims = idTokenClaims(input.tokens?.id_token, expectedIssuerOf(input.storage));
    const fromIdToken = claims ? accountLabelFromClaims(claims, secrets) : null;
    if (fromIdToken) return fromIdToken;
  } catch {
    // Falls through to the next source.
  }
  const endpoint = userinfoEndpointFor(input.storage, input.tokens);
  if (endpoint && input.tokens) {
    try {
      const userinfo = await input.fetchUserinfo(endpoint, input.tokens.access_token);
      const fromUserinfo = userinfo ? accountLabelFromClaims(userinfo, secrets) : null;
      if (fromUserinfo) return fromUserinfo;
    } catch {
      // A userinfo failure never fails the sign-in.
    }
  }
  return managedMcpAccountLabel(input.tokenResponse?.workspaceName, secrets);
}

/**
 * The account label a viewer may see on a row they can already see (#wg-apps-ux:#59, @Tenny's
 * ruling). A label is usually the signer's email, so:
 *
 *   - a shared Connection's label is shown to everyone who sees the row;
 *   - a personal Connection's only to its owner and server managers. Everyone else gets null and
 *     names the account by its owner ("Bob's account", from `ownerDisplayName`).
 *
 * Every view that returns `label` for a Connection goes through this.
 */
export function visibleManagedMcpAccountLabel(
  connection: { ownerKind: "shared" | "personal"; ownerUserId: string | null; accountLabel: string | null },
  viewer: { userId: string; isServerManager: boolean },
): string | null {
  if (connection.ownerKind === "shared") return connection.accountLabel;
  const ownsIt = connection.ownerUserId !== null && connection.ownerUserId === viewer.userId;
  return viewer.isServerManager || ownsIt ? connection.accountLabel : null;
}
