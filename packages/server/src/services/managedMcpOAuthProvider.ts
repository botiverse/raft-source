import { MANAGED_MCP_OAUTH_CLIENT_SCOPE_MAX, type ManagedMcpOAuthClientInput } from "@botiverse/raft-shared";
import { UnauthorizedError, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { raftManagedMcpOAuthClient, type ManagedMcpRaftOAuthClientKind } from "./managedMcpRaftOAuthClient";

export interface ManagedMcpOAuthStorage {
  redirectUrl: string;
  configuredClient?: ManagedMcpOAuthClientInput;
  /** Signs in with Raft's own client for this provider, resolved from the deployment at each use. */
  raftClient?: ManagedMcpRaftOAuthClientKind;
  /** The provider policy's scopes for Raft's client, recorded when it is chosen; without them it is not used. */
  raftClientScope?: string;
  /** The active sign-in, checked again after acquiring the credential lease. */
  authorizationState?: string;
  clientMetadataUrl?: string;
  codeVerifier?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  discoveryState?: OAuthDiscoveryState;
}

/**
 * The scope a sign-in with a dynamically registered or CIMD client asks for: the protected
 * resource's scopes_supported (what the SDK would request on its own), plus `offline_access` when
 * the authorization server advertises it. Some servers (Amplitude) list it only in their own
 * metadata and issue a refresh token only when it is requested, so without it every access token's
 * expiry means signing in again. Never added when the server does not advertise it (an unknown
 * scope can fail the sign-in), nor on its own: with no resource scopes the request carries none and
 * the server grants its default, which `offline_access` alone would narrow.
 */
export function managedMcpOAuthSignInScope(discovery: Pick<OAuthDiscoveryState, "resourceMetadata" | "authorizationServerMetadata">): string | undefined {
  const scopes = usableScopes(discovery.resourceMetadata?.scopes_supported);
  if (!scopes?.length) return undefined;
  const scope = scopes.join(" ");
  const serverScopes: unknown = discovery.authorizationServerMetadata?.scopes_supported;
  if (
    !scopes.includes(OFFLINE_ACCESS)
    && Array.isArray(serverScopes) && serverScopes.includes(OFFLINE_ACCESS)
    && scope.length + 1 + OFFLINE_ACCESS.length <= MANAGED_MCP_OAUTH_CLIENT_SCOPE_MAX
  ) {
    return `${scope} ${OFFLINE_ACCESS}`;
  }
  return scope;
}

const OFFLINE_ACCESS = "offline_access";

/** One RFC 6749 §3.3 scope-token: printable ASCII without space, `"` or `\\`. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/u;

/**
 * Why a resource's `scopes_supported` was treated as absent ({@link usableScopes}): `not_array`, an
 * entry that is not a string scope-token (`malformed_entry`), or entries that joined exceed
 * {@link MANAGED_MCP_OAUTH_CLIENT_SCOPE_MAX} (`oversized`), whichever is met first in list order.
 * `entryCount` is the list's length as served (empty entries included), absent when it is not an
 * array. Never the scopes themselves.
 */
export type ManagedMcpIgnoredResourceScopes =
  | { cause: "not_array" }
  | { cause: "malformed_entry" | "oversized"; entryCount: number };

type ScopesVerdict = { usable: string[] } | { ignored: ManagedMcpIgnoredResourceScopes };

/**
 * A resource's `scopes_supported` as scopes Raft may send, or why it is unusable: not an array, an
 * entry that is not a scope-token (empty entries are skipped, as before), or entries that joined
 * with spaces exceed the {@link MANAGED_MCP_OAUTH_CLIENT_SCOPE_MAX} characters a registered client's
 * scope may have. The list comes from a remote document and goes into the authorization URL and the
 * registration request, so an unusable one is treated as absent rather than cut: a cut list would
 * ask for an arbitrary subset of what the server named.
 */
function checkScopes(list: unknown): ScopesVerdict {
  if (!Array.isArray(list)) return { ignored: { cause: "not_array" } };
  const scopes: string[] = [];
  let length = -1;
  for (const item of list) {
    if (item === "") continue;
    if (typeof item !== "string" || !SCOPE_TOKEN.test(item)) return { ignored: { cause: "malformed_entry", entryCount: list.length } };
    length += item.length + 1;
    if (length > MANAGED_MCP_OAUTH_CLIENT_SCOPE_MAX) return { ignored: { cause: "oversized", entryCount: list.length } };
    scopes.push(item);
  }
  return { usable: scopes };
}

function usableScopes(list: unknown): string[] | undefined {
  const verdict = checkScopes(list);
  return "usable" in verdict ? verdict.usable : undefined;
}

/**
 * The discovery with the resource's `scopes_supported` removed when it is unusable
 * ({@link checkScopes}), and why. `auth()` falls back to that list when no scope is passed, so
 * leaving it in the saved discovery would send it anyway.
 */
function withUsableResourceScopes(discovery: OAuthDiscoveryState): { discovery: OAuthDiscoveryState; ignored?: ManagedMcpIgnoredResourceScopes } {
  const resourceMetadata = discovery.resourceMetadata;
  if (!resourceMetadata || resourceMetadata.scopes_supported === undefined) return { discovery };
  const verdict = checkScopes(resourceMetadata.scopes_supported);
  if ("usable" in verdict) return { discovery };
  const { scopes_supported: _unusable, ...rest } = resourceMetadata;
  return { discovery: { ...discovery, resourceMetadata: rest }, ignored: verdict.ignored };
}

export class ManagedMcpOAuthProvider implements OAuthClientProvider {
  authorizationUrl: string | undefined;

  constructor(
    private readonly storage: ManagedMcpOAuthStorage,
    private readonly persist: () => Promise<void>,
    private readonly fixedState?: string,
    /**
     * Told when a sign-in treats the resource's `scopes_supported` as absent, so the caller can
     * record why (no `offline_access` is then requested, so the Connection may get no refresh token).
     */
    private readonly onIgnoredResourceScopes?: (ignored: ManagedMcpIgnoredResourceScopes) => void,
  ) {}

  get redirectUrl(): string {
    return this.storage.redirectUrl;
  }

  /** The user's registered client, else Raft's own client when this Connection uses it. */
  private get registeredClient(): ManagedMcpOAuthClientInput | undefined {
    if (this.storage.configuredClient) return this.storage.configuredClient;
    if (!this.storage.raftClient || !this.storage.raftClientScope) return undefined;
    const raft = raftManagedMcpOAuthClient(this.storage.raftClient);
    return raft ? { ...raft, scope: this.storage.raftClientScope } : undefined;
  }

  /** On a registered or Raft client, never fall back to stored registration data or CIMD. */
  private get usesRegisteredClient(): boolean {
    return Boolean(this.storage.configuredClient || this.storage.raftClient);
  }

  get clientMetadata(): OAuthClientMetadata {
    const client = this.registeredClient;
    return {
      client_name: "Raft Managed MCP",
      redirect_uris: [this.storage.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: client?.tokenEndpointAuthMethod ?? "none",
      ...(client?.scope ? { scope: client.scope } : {}),
    };
  }

  /**
   * The scope to start a sign-in with, used for registration and the authorization request alike.
   * A registered or Raft client keeps its own (fixed, or the SDK's default) without any discovery
   * here. Otherwise discovery runs now, fresh, and is saved for `auth()` to reuse, so the scope
   * comes from the server's current metadata ({@link managedMcpOAuthSignInScope}).
   *
   * A stored dynamic registration that lists scopes but not every one this sign-in asks for is
   * dropped, so `auth()` registers again: an authorization server may refuse a scope the client was
   * not registered with. A registration that lists none (RFC 7591 returns every registered field,
   * so the server recorded no limit) and a CIMD client (its document names no scope) are kept.
   */
  async signInScope(discover: () => Promise<OAuthDiscoveryState>): Promise<string | undefined> {
    if (this.usesRegisteredClient) return this.registeredClient?.scope;
    const { discovery, ignored } = withUsableResourceScopes(await discover());
    if (ignored) this.onIgnoredResourceScopes?.(ignored);
    const scope = managedMcpOAuthSignInScope(discovery);
    const registeredScope = (this.storage.clientInformation as { scope?: unknown } | undefined)?.scope;
    if (scope && typeof registeredScope === "string") {
      const registered = new Set(registeredScope.split(" ").filter(Boolean));
      if (scope.split(" ").some((item) => !registered.has(item))) delete this.storage.clientInformation;
    }
    await this.saveDiscoveryState(discovery);
    return scope;
  }

  get clientMetadataUrl(): string | undefined {
    return this.usesRegisteredClient ? undefined : this.storage.clientMetadataUrl;
  }

  state(): string {
    if (!this.fixedState) {
      if (this.storage.tokens?.refresh_token) {
        throw new Error("Managed MCP OAuth token refresh is temporarily unavailable");
      }
      throw new UnauthorizedError("Managed MCP OAuth must be reconnected from Raft");
    }
    return this.fixedState;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const client = this.registeredClient;
    return client ? {
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
      token_endpoint_auth_method: client.tokenEndpointAuthMethod,
    } : this.usesRegisteredClient ? undefined : this.storage.clientInformation;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    // The SDK writes back the client it used after a token exchange. A registered or Raft client
    // is already known; storing it would copy its secret (Raft's comes from the deployment) here.
    if (this.usesRegisteredClient) delete this.storage.clientInformation;
    else this.storage.clientInformation = clientInformation;
    await this.persist();
  }

  tokens(): OAuthTokens | undefined {
    return this.storage.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.storage.tokens = tokens;
    delete this.storage.codeVerifier;
    await this.persist();
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    if (!this.fixedState) throw new UnauthorizedError("Managed MCP OAuth must be reconnected from Raft");
    // A client with fixed scopes (a provider policy) never asks for more: the SDK would otherwise
    // take a server's `insufficient_scope` challenge, or its full scopes_supported, as the request.
    const allowed = this.registeredClient?.scope?.split(" ").filter(Boolean);
    if (allowed?.length) {
      const requested = authorizationUrl.searchParams.get("scope")?.split(" ").filter(Boolean) ?? [];
      if (requested.length === 0 || requested.some((scope) => !allowed.includes(scope))) {
        throw new UnauthorizedError("The MCP server asked for scopes beyond this Connection's client");
      }
    }
    if (this.registeredClient?.requestOfflineAccess) {
      authorizationUrl.searchParams.set("access_type", "offline");
      authorizationUrl.searchParams.set("prompt", "consent");
    }
    this.authorizationUrl = authorizationUrl.toString();
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    this.storage.codeVerifier = codeVerifier;
    await this.persist();
  }

  codeVerifier(): string {
    if (!this.storage.codeVerifier) throw new Error("Managed MCP OAuth code verifier is unavailable");
    return this.storage.codeVerifier;
  }

  async saveDiscoveryState(discoveryState: OAuthDiscoveryState): Promise<void> {
    this.storage.discoveryState = discoveryState;
    await this.persist();
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.storage.discoveryState;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all" || scope === "client") delete this.storage.clientInformation;
    if (scope === "all" || scope === "tokens") delete this.storage.tokens;
    if (scope === "all" || scope === "verifier") delete this.storage.codeVerifier;
    if (scope === "all" || scope === "discovery") delete this.storage.discoveryState;
    await this.persist();
  }
}
