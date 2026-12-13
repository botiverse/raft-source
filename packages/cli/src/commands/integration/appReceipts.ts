import type {
  AgentApiActionPrepareResponse,
  AgentApiIntegrationAppListResponse,
  AgentApiIntegrationAppLogoResponse,
  AgentApiIntegrationAppMonochromeIconResponse,
  AgentApiIntegrationAppManageResponse,
  AgentApiIntegrationAppPrepareResponse,
  AgentApiIntegrationAppRotateSecretResponse,
  AgentApiIntegrationAppStatusResponse,
  AgentApiIntegrationAppTransferOwnerResponse,
  AgentApiIntegrationAppUpdateResponse,
  AgentApiOwnedIntegrationApp,
} from "@botiverse/raft-shared";

export function projectAppPrepareReceipt(
  data: AgentApiIntegrationAppPrepareResponse,
): AgentApiIntegrationAppPrepareResponse {
  const action = data.action.type === "integration:register_app"
    ? {
      type: data.action.type,
      name: data.action.name,
      description: data.action.description,
      category: data.action.category,
      homepageUrl: data.action.homepageUrl,
      returnUrl: data.action.returnUrl,
      agentManifestUrl: data.action.agentManifestUrl,
      ...(data.action.setupUrl !== undefined ? { setupUrl: data.action.setupUrl } : {}),
      ...(data.action.setupDescription !== undefined ? { setupDescription: data.action.setupDescription } : {}),
      clientKey: data.action.clientKey,
      scopes: [...data.action.scopes],
      unsafeDemoUrlOverride: data.action.unsafeDemoUrlOverride,
      draftHint: data.action.draftHint,
    }
    : {
      type: data.action.type,
      name: data.action.name,
      description: data.action.description,
      category: data.action.category,
      homepageUrl: data.action.homepageUrl,
      returnUrl: data.action.returnUrl,
      agentManifestUrl: data.action.agentManifestUrl,
      ...(data.action.setupUrl !== undefined ? { setupUrl: data.action.setupUrl } : {}),
      ...(data.action.setupDescription !== undefined ? { setupDescription: data.action.setupDescription } : {}),
      clientKey: data.action.clientKey,
      scopes: data.action.scopes === undefined ? undefined : [...data.action.scopes],
      unsafeDemoUrlOverride: data.action.unsafeDemoUrlOverride,
      draftHint: data.action.draftHint,
    };
  return {
    status: data.status,
    mode: data.mode,
    target: data.target,
    actionCardMessageId: data.actionCardMessageId,
    action,
  };
}

export function projectOwnedIntegrationApp(
  app: AgentApiOwnedIntegrationApp,
): AgentApiOwnedIntegrationApp {
  return {
    state: app.state,
    card: app.card,
    installationId: app.installationId,
    name: app.name,
    clientKey: app.clientKey,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
    description: app.description,
    homepageUrl: app.homepageUrl,
    ...(app.privacyPolicyUrl !== undefined ? { privacyPolicyUrl: app.privacyPolicyUrl } : {}),
    ...(app.supportUrl !== undefined ? { supportUrl: app.supportUrl } : {}),
    ...(app.examples !== undefined ? { examples: [...app.examples] } : {}),
    callbackUrl: app.callbackUrl,
    agentManifestUrl: app.agentManifestUrl,
    ...(app.setupUrl !== undefined ? { setupUrl: app.setupUrl } : {}),
    ...(app.setupDescription !== undefined ? { setupDescription: app.setupDescription } : {}),
    ...(app.setup !== undefined ? { setup: app.setup ? {
      status: app.setup.status, url: app.setup.url, description: app.setup.description,
      revision: app.setup.revision, completedAt: app.setup.completedAt,
    } : null } : {}),
    scopes: [...app.scopes],
    category: app.category,
    dataAccessSummary: app.dataAccessSummary,
    logoUrl: app.logoUrl,
    appType: app.appType,
    publishStatus: app.publishStatus,
    enabled: app.enabled,
    authority: app.authority,
    recoveryCommand: app.recoveryCommand,
  };
}

export function projectAppListReceipt(
  data: AgentApiIntegrationAppListResponse,
): AgentApiIntegrationAppListResponse {
  return { apps: data.apps.map(projectOwnedIntegrationApp) };
}

export function projectAppStatusReceipt(
  data: AgentApiIntegrationAppStatusResponse,
): AgentApiIntegrationAppStatusResponse {
  return { app: projectOwnedIntegrationApp(data.app) };
}

export function projectAppUpdateReceipt(
  data: AgentApiIntegrationAppUpdateResponse,
): AgentApiIntegrationAppUpdateResponse {
  return {
    clientId: data.clientId,
    clientKey: data.clientKey,
    clientName: data.clientName,
    updatedFields: [...data.updatedFields],
  };
}

export function projectAppTransferOwnerReceipt(
  data: AgentApiIntegrationAppTransferOwnerResponse,
): AgentApiIntegrationAppTransferOwnerResponse {
  return {
    clientId: data.clientId,
    clientKey: data.clientKey,
    clientName: data.clientName,
    ownerAgentId: data.ownerAgentId,
    ownerAgentName: data.ownerAgentName,
    ownershipOutcome: data.ownershipOutcome,
    auditEventId: data.auditEventId,
  };
}

export function projectAppManageReceipt(
  data: AgentApiIntegrationAppManageResponse,
): AgentApiIntegrationAppManageResponse {
  return {
    action: data.action,
    clientId: data.clientId,
    clientKey: data.clientKey,
    clientName: data.clientName,
    publishStatus: data.publishStatus,
    logoUrl: data.logoUrl,
    ...(data.monochromeIconUrl !== undefined ? { monochromeIconUrl: data.monochromeIconUrl } : {}),
    shareUrl: data.shareUrl,
    link: data.link === undefined || data.link === null ? data.link : projectShareLinkReceipt(data.link),
    ...(data.links !== undefined ? { links: data.links.map(projectShareLinkReceipt) } : {}),
  };
}

function projectShareLinkReceipt(
  link: NonNullable<AgentApiIntegrationAppManageResponse["link"]>,
): NonNullable<AgentApiIntegrationAppManageResponse["link"]> {
  return {
    id: link.id,
    ...(link.targetServerSlug !== undefined ? { targetServerSlug: link.targetServerSlug } : {}),
    expiresAt: link.expiresAt,
    revokedAt: link.revokedAt,
    ...(link.consumedAt !== undefined ? { consumedAt: link.consumedAt } : {}),
    lastUsedAt: link.lastUsedAt,
    createdAt: link.createdAt,
    updatedAt: link.updatedAt,
  };
}

export function projectAppLogoReceipt(
  data: AgentApiIntegrationAppLogoResponse,
): AgentApiIntegrationAppLogoResponse {
  return {
    clientId: data.clientId,
    clientKey: data.clientKey,
    clientName: data.clientName,
    logoUrl: data.logoUrl,
  };
}

export function projectAppMonochromeIconReceipt(
  data: AgentApiIntegrationAppMonochromeIconResponse,
): AgentApiIntegrationAppMonochromeIconResponse {
  return {
    clientId: data.clientId,
    clientKey: data.clientKey,
    clientName: data.clientName,
    monochromeIconUrl: data.monochromeIconUrl,
  };
}

export function projectActionPrepareReceipt(
  data: AgentApiActionPrepareResponse,
): AgentApiActionPrepareResponse {
  return {
    messageId: data.messageId,
    metadata: { kind: data.metadata.kind },
  };
}

interface PrivateSecretSinkReceipt {
  path: string;
  mode: "0600";
  created: true;
  containsSecret: true;
  selection: "agent-selected";
  binding: "caller-managed-after-return";
}

export function projectAppRotateSecretToFileReceipt(
  data: AgentApiIntegrationAppRotateSecretResponse,
  secretSink: PrivateSecretSinkReceipt,
) {
  return {
    clientId: data.clientId,
    clientKey: data.clientKey,
    clientName: data.clientName,
    secretSink,
    secretDisclosure: "none" as const,
    next: "keep this path out of Web/static/shared surfaces, pass the file directly to the authorized runtime secret-store command, then securely remove it",
  };
}
