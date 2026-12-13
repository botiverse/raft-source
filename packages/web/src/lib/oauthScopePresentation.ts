import type { MessageId } from "../i18n/messages";

export type RaftOAuthScopeId =
  | "openid"
  | "profile"
  | "email"
  | "agent:read"
  | "agent_computer:read"
  | "app:read"
  | "identity"
  | "agent:event:write"
  | "agent:notification:write"
  | "agent:voice";

export type OAuthScopeTier = "identity" | "agent_directory" | "app_directory" | "agent_messaging" | "agent_voice";

/** The tiers in the order every scope list shows them. */
export const OAUTH_SCOPE_TIERS: readonly OAuthScopeTier[] = ["identity", "agent_directory", "app_directory", "agent_messaging", "agent_voice"];

export type OAuthScopePresentation = {
  scope: RaftOAuthScopeId;
  tier: OAuthScopeTier;
  /**
   * A MessageId, not text. This table is imported by three surfaces — the OAuth
   * consent screen, Connected Apps in Settings, and ActionCard — so an English
   * string here renders English on all three while every one of them scans
   * clean, because the sentence lives in this module and not at the call site.
   *
   * The old `label` field was DELETED rather than migrated: nothing rendered it
   * on any of the three surfaces, so minting five catalog ids for it would have
   * created translation work for text no user can see. If a surface ever needs
   * a short label, mint it then.
   */
  copyId: MessageId;
  requiresResource: boolean;
};

export const IDENTITY_OAUTH_SCOPES: RaftOAuthScopeId[] = ["openid", "profile", "identity"];
export const OPTIONAL_IDENTITY_OAUTH_SCOPES: RaftOAuthScopeId[] = ["email"];
export const AGENT_DIRECTORY_OAUTH_SCOPES: RaftOAuthScopeId[] = ["agent:read"];
export const APP_DIRECTORY_OAUTH_SCOPES: RaftOAuthScopeId[] = ["app:read"];
export const AGENT_INBOUND_OAUTH_SCOPES: RaftOAuthScopeId[] = ["agent:event:write", "agent:notification:write"];
export const DEFAULT_DECLARED_OAUTH_SCOPES: RaftOAuthScopeId[] = [...IDENTITY_OAUTH_SCOPES];

/**
 * The declared scopes after one is checked or unchecked: the identity scopes
 * always, then each tier's checked scopes in their order. Shared by the
 * editor dialog's DeclaredScopesPicker and an App built here's Permissions checklist.
 */
export function nextDeclaredScopes(value: readonly RaftOAuthScopeId[], scope: RaftOAuthScopeId, checked: boolean): RaftOAuthScopeId[] | null {
  if (IDENTITY_OAUTH_SCOPES.includes(scope)) return null;
  const next = new Set<RaftOAuthScopeId>([...IDENTITY_OAUTH_SCOPES, ...value]);
  if (checked) next.add(scope);
  else next.delete(scope);
  return [
    ...IDENTITY_OAUTH_SCOPES,
    ...OPTIONAL_IDENTITY_OAUTH_SCOPES.filter((item) => next.has(item)),
    ...AGENT_DIRECTORY_OAUTH_SCOPES.filter((item) => next.has(item)),
    ...APP_DIRECTORY_OAUTH_SCOPES.filter((item) => next.has(item)),
    ...AGENT_INBOUND_OAUTH_SCOPES.filter((item) => next.has(item)),
  ];
}

// These two are the NEGATIVE-capability copy: the sentences telling a user what
// an app cannot do. On a consent screen that is the load-bearing text — it is
// what someone reads before granting access — so leaving it English meant a
// zh user approving permissions from a description they could not read.
export const AGENT_INBOUND_NEGATIVE_CAPABILITY_ID: MessageId = "oauth.agentInbound.negativeCapability";
export const AGENT_INBOUND_CANNOT_SUMMARY_ID: MessageId = "oauth.agentInbound.cannotSummary";
export const IDENTITY_SCOPE_GROUP_SUMMARY_ID: MessageId = "oauth.scopeGroup.identitySummary";

export const OAUTH_SCOPE_PRESENTATION: Record<RaftOAuthScopeId, OAuthScopePresentation> = {
  openid: {
    scope: "openid",
    tier: "identity",
    copyId: "oauth.scope.openid.copy",
    requiresResource: false,
  },
  profile: {
    scope: "profile",
    tier: "identity",
    copyId: "oauth.scope.profile.copy",
    requiresResource: false,
  },
  email: {
    scope: "email",
    tier: "identity",
    copyId: "oauth.scope.email.copy",
    requiresResource: false,
  },
  identity: {
    scope: "identity",
    tier: "identity",
    copyId: "oauth.scope.identity.copy",
    requiresResource: false,
  },
  "agent:read": {
    scope: "agent:read",
    tier: "agent_directory",
    copyId: "oauth.scope.agentRead.copy",
    requiresResource: false,
  },
  "agent_computer:read": {
    scope: "agent_computer:read",
    tier: "agent_directory",
    copyId: "oauth.scope.agentComputerRead.copy",
    requiresResource: false,
  },
  "app:read": {
    scope: "app:read",
    tier: "app_directory",
    copyId: "oauth.scope.appRead.copy",
    requiresResource: false,
  },
  "agent:event:write": {
    scope: "agent:event:write",
    tier: "agent_messaging",
    copyId: "oauth.scope.agentEventWrite.copy",
    requiresResource: true,
  },
  "agent:notification:write": {
    scope: "agent:notification:write",
    tier: "agent_messaging",
    copyId: "oauth.scope.agentNotificationWrite.copy",
    requiresResource: true,
  },
  "agent:voice": {
    scope: "agent:voice",
    tier: "agent_voice",
    copyId: "oauth.scope.agentVoice.copy",
    requiresResource: false,
  },
};

const VISIBLE_SCOPE_SET = new Set<string>(Object.keys(OAUTH_SCOPE_PRESENTATION));

export function isVisibleOAuthScope(scope: string): scope is RaftOAuthScopeId {
  return VISIBLE_SCOPE_SET.has(scope);
}

export function normalizeVisibleOAuthScopes(scopes: readonly string[] | null | undefined): RaftOAuthScopeId[] {
  if (!Array.isArray(scopes)) return [];
  const seen = new Set<RaftOAuthScopeId>();
  const result: RaftOAuthScopeId[] = [];
  for (const scope of scopes) {
    if (isVisibleOAuthScope(scope) && !seen.has(scope)) {
      seen.add(scope);
      result.push(scope);
    }
  }
  return result;
}

export function normalizeDeclaredOAuthScopes(scopes: readonly string[] | null | undefined): RaftOAuthScopeId[] {
  const visible = normalizeVisibleOAuthScopes(scopes);
  return visible.length > 0 ? visible : [...DEFAULT_DECLARED_OAUTH_SCOPES];
}

/** The scopes the App editor has a control for (DeclaredScopesPicker rebuilds its value from these alone). */
const EDITOR_CONTROLLED_SCOPES: ReadonlySet<string> = new Set<string>([
  ...IDENTITY_OAUTH_SCOPES,
  ...OPTIONAL_IDENTITY_OAUTH_SCOPES,
  ...AGENT_DIRECTORY_OAUTH_SCOPES,
  ...APP_DIRECTORY_OAUTH_SCOPES,
  ...AGENT_INBOUND_OAUTH_SCOPES,
]);

/**
 * The allowed scopes a save of the App editor sends: what the editor holds, plus each scope the App already had
 * that the editor has no control for (`agent:voice`, `agent:action_request:write`, `agent_computer:read`: not public; any scope this web
 * doesn't know yet). The editor shows those nowhere, so a save must never drop them (#proj-apps:#118). `original`
 * null or empty (the defaults): nothing to keep.
 */
export function editorAllowedScopesToSave(edited: readonly string[], original: readonly string[] | null | undefined): string[] {
  const result = [...edited];
  const sent = new Set(edited);
  for (const scope of original ?? []) {
    if (EDITOR_CONTROLLED_SCOPES.has(scope) || sent.has(scope)) continue;
    sent.add(scope);
    result.push(scope);
  }
  return result;
}

export function hasAgentInboundOAuthScope(scopes: readonly string[]): boolean {
  // Stryker disable next-line MethodExpression: covered by helper tests; generated mutants hang tsx.
  return scopes.some((scope) => AGENT_INBOUND_OAUTH_SCOPES.includes(scope as RaftOAuthScopeId));
}

export function scopeGroupLabelId(tier: OAuthScopeTier): MessageId {
  return tier === "identity" ? "oauth.scopeGroup.identity"
    : tier === "agent_directory" ? "oauth.scopeGroup.agentDirectory"
    : tier === "app_directory" ? "oauth.scopeGroup.appDirectory"
    : tier === "agent_voice" ? "oauth.scopeGroup.agentVoice" : "oauth.scopeGroup.agentMessaging";
}
