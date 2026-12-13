import { managedMcpOAuthClientPolicy } from "@botiverse/raft-shared";
import type { ManagedMcpOAuthClientInput, ManagedMcpOAuthClientMode, ManagedMcpOAuthClientPolicy, ManagedMcpOAuthClientSetup } from "@botiverse/raft-shared";
import type { McpAppView } from "./mcpAppApi";

export interface OAuthClientDraft {
  mode: "keep" | "automatic" | "custom";
  /** An untouched automatic client on edit must not invalidate its grant. */
  preserveAutomatic?: boolean;
  clientId: string;
  clientSecret: string;
  method: ManagedMcpOAuthClientInput["tokenEndpointAuthMethod"];
  scope: string;
  offline: boolean;
}
export function emptyOAuthClientDraft(
  configured = false,
  policy: ManagedMcpOAuthClientPolicy | null = null,
  raftClient = false,
  clientMode: ManagedMcpOAuthClientMode = "either",
): OAuthClientDraft {
  if (policy && !configured && !raftClient) {
    // A provider without automatic registration starts on its only option, with Raft's fixed settings.
    return { mode: "custom", clientId: "", clientSecret: "", method: policy.tokenEndpointAuthMethod, scope: "", offline: policy.requestOfflineAccess };
  }
  if (!policy && !configured && clientMode === "registered") {
    // The App takes only a registered client; its settings stay the user's to choose.
    return { mode: "custom", clientId: "", clientSecret: "", method: "none", scope: "", offline: false };
  }
  return { mode: configured ? "keep" : "automatic", clientId: "", clientSecret: "", method: "none", scope: "", offline: false };
}
/**
 * Whether a new account of an App with these client settings signs in with no client to type in
 * (automatic registration, or Raft's own client for a policy provider): `emptyOAuthClientDraft`'s
 * `automatic` start. False while the mode can't be read: the server refuses that sign-in.
 */
export function signsInWithoutClientSetup(settings: Pick<McpAppOAuthClientSettings, "mode" | "policy" | "raftClient">): boolean {
  return settings.mode !== null && emptyOAuthClientDraft(false, settings.policy, settings.raftClient, settings.mode).mode === "automatic";
}
export function editOAuthClientDraft(
  configured: boolean | undefined,
  policy: ManagedMcpOAuthClientPolicy | null = null,
  raftClient = false,
  clientMode: ManagedMcpOAuthClientMode = "either",
): OAuthClientDraft {
  // Without Raft's client a policy provider has nothing automatic to keep; with it, "automatic" is Raft's client.
  if (policy && !raftClient) return emptyOAuthClientDraft(configured !== false, policy);
  // A registered-only App has no automatic client to preserve.
  if (!policy && configured === false && clientMode === "registered") return emptyOAuthClientDraft(false, null, false, clientMode);
  return configured === false
    ? { ...emptyOAuthClientDraft(), preserveAutomatic: true }
    : emptyOAuthClientDraft(true);
}
/**
 * A new hand-registered client starts from the template's setup guidance: its token endpoint auth
 * method and scopes. Only a "custom" draft is filled, and the user can still change both.
 */
export function withOAuthClientSetup(draft: OAuthClientDraft, setup: ManagedMcpOAuthClientSetup | null): OAuthClientDraft {
  if (!setup || draft.mode !== "custom") return draft;
  return {
    ...draft,
    ...(setup.tokenEndpointAuthMethod ? { method: setup.tokenEndpointAuthMethod } : {}),
    ...(setup.scopes?.length ? { scope: setup.scopes.join(" ") } : {}),
  };
}
export function oauthClientPayload(draft: OAuthClientDraft): ManagedMcpOAuthClientInput | null | undefined {
  if (draft.mode === "keep") return undefined;
  if (draft.mode === "automatic") return draft.preserveAutomatic ? undefined : null;
  return {
    clientId: draft.clientId,
    tokenEndpointAuthMethod: draft.method,
    ...(draft.method !== "none" ? { clientSecret: draft.clientSecret } : {}),
    ...(draft.scope.trim() ? { scope: draft.scope.trim() } : {}),
    ...(draft.offline ? { requestOfflineAccess: true } : {}),
  };
}
/** A hand-registered client needs its Client ID, and its secret unless it is a public client. */
export function oauthClientDraftComplete(draft: OAuthClientDraft): boolean {
  return draft.mode !== "custom" || (draft.clientId.trim().length > 0 && (draft.method === "none" || draft.clientSecret.trim().length > 0));
}

/**
 * An App's sign-in client settings, as McpConnectionForm takes them: the template's client mode
 * (`null` while it can't be read; an App added by URL, which has none, is `either`), a provider
 * policy Raft fixes (Google), whether Raft has its own client for that provider, and the template's
 * steps for registering one by hand.
 */
export interface McpAppOAuthClientSettings {
  mode: ManagedMcpOAuthClientMode | null;
  policy: ManagedMcpOAuthClientPolicy | null;
  raftClient: boolean;
  setup: ManagedMcpOAuthClientSetup | null;
}
export function mcpAppOAuthClientSettings(server: McpAppView["server"]): McpAppOAuthClientSettings {
  return {
    mode: server.oauthClientMode === undefined ? "either" : server.oauthClientMode,
    policy: managedMcpOAuthClientPolicy(server.endpointUrl),
    raftClient: server.raftOAuthClient === true,
    setup: server.oauthClientSetup ?? null,
  };
}
