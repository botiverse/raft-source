export const RAFT_OAUTH_SCOPE_CATALOG = {
  openid: {
    phase: "identity",
    defaultAllowed: true,
    publicDiscovery: true,
    requiresResource: false,
    label: "OpenID identity",
  },
  profile: {
    phase: "identity",
    defaultAllowed: true,
    publicDiscovery: true,
    requiresResource: false,
    label: "Basic profile",
  },
  email: {
    phase: "identity",
    defaultAllowed: false,
    publicDiscovery: true,
    requiresResource: false,
    label: "Email address",
  },
  identity: {
    phase: "identity",
    defaultAllowed: true,
    publicDiscovery: true,
    requiresResource: false,
    label: "Raft identity card",
  },
  "agent:read": {
    phase: "agent_directory",
    defaultAllowed: false,
    publicDiscovery: true,
    requiresResource: false,
    label: "Read the Server agent directory",
  },
  // Which Computer each agent of `agent:read`'s directory runs on, and the
  // people who own or attached it (#proj-vault-app:#20; oauth.ts `/agents`,
  // oauthAgentDirectoryComputers.ts). Its own consent: people's ids and
  // names were never part of `agent:read`. Not in discovery yet.
  "agent_computer:read": {
    phase: "agent_directory",
    defaultAllowed: false,
    publicDiscovery: false,
    requiresResource: false,
    label: "See which Computer each agent runs on and the people who own or attached it",
  },
  "app:read": {
    phase: "app_directory",
    defaultAllowed: false,
    publicDiscovery: true,
    requiresResource: false,
    label: "See which Apps the Server has installed",
  },
  // Raft voice (#wg-runtime-form:#22): ask an agent what it is doing now, or
  // ask it one question, as the signed-in person and only where that person
  // may (oauth.ts `/agents/:agentId/voice/*`). People only; flag agent_voice_v1.
  "agent:voice": {
    phase: "agent_voice",
    defaultAllowed: false,
    publicDiscovery: false,
    requiresResource: false,
    label: "Ask agents what they are doing and ask them questions",
  },
  "agent:event:write": {
    phase: "agent_inbound",
    defaultAllowed: false,
    publicDiscovery: true,
    requiresResource: true,
    label: "Send structured events to an agent",
  },
  "agent:notification:write": {
    phase: "agent_inbound",
    defaultAllowed: false,
    publicDiscovery: true,
    requiresResource: true,
    label: "Send notifications to an agent",
  },
  "agent:action_request:write": {
    phase: "agent_inbound",
    defaultAllowed: false,
    publicDiscovery: false,
    requiresResource: true,
    label: "Request agent action",
  },
} as const;

export type RaftOAuthScope = keyof typeof RAFT_OAUTH_SCOPE_CATALOG;

export const RAFT_OAUTH_SCOPES_SUPPORTED = Object.keys(RAFT_OAUTH_SCOPE_CATALOG) as RaftOAuthScope[];

export const RAFT_OAUTH_DEFAULT_ALLOWED_SCOPES = RAFT_OAUTH_SCOPES_SUPPORTED
  .filter((scope) => RAFT_OAUTH_SCOPE_CATALOG[scope].defaultAllowed);

/**
 * The scopes an app may request: its explicit allowed scopes, or the defaults
 * when it declares none. An installation records this set as what its
 * installer approved (`oauth_client_installs.approved_scopes`).
 */
export function effectiveAllowedOAuthScopes(allowedScopes: readonly string[] | null | undefined): string[] {
  return [...(allowedScopes?.length ? allowedScopes : RAFT_OAUTH_DEFAULT_ALLOWED_SCOPES)];
}

export const RAFT_OAUTH_PUBLIC_DISCOVERY_SCOPES = RAFT_OAUTH_SCOPES_SUPPORTED
  .filter((scope) => RAFT_OAUTH_SCOPE_CATALOG[scope].publicDiscovery);

export function isRaftOAuthScope(scope: string): scope is RaftOAuthScope {
  return Object.prototype.hasOwnProperty.call(RAFT_OAUTH_SCOPE_CATALOG, scope);
}

export function raftOAuthScopeRequiresResource(scope: string): boolean {
  return isRaftOAuthScope(scope) && RAFT_OAUTH_SCOPE_CATALOG[scope].requiresResource === true;
}
