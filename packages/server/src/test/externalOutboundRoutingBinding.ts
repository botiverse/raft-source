import { randomUUID } from "node:crypto";
import type { DatabaseExecutor } from "../db/index";
import {
  externalAppInstalls,
  externalAppRegistrations,
  externalAppServerGrants,
  externalChannelBindings,
  oauthClients,
} from "../db/schema";

/**
 * An active binding of `provider` on a Raft channel: the routing fact outbound
 * admission selects a provider by. Tests whose authorization resolver fakes
 * the binding authority still need this row for the send to be routed.
 * The install takes the registration's provider (0851's composite key
 * external_app_installs_registration_provider_fk). Slack installs are team
 * installs; any other provider is written as a tenant install with no team id,
 * which is the Feishu shape 0851 accepts. A provider the database doesn't know
 * (a test-only one) needs external_app_registration_provider_valid and
 * external_app_install_provider_authority_valid dropped by the caller.
 */
export async function seedExternalOutboundRoutingBinding(executor: DatabaseExecutor, input: {
  serverId: string;
  channelId: string;
  ownerId: string;
  provider?: string;
}) {
  const provider = input.provider ?? "slack";
  const suffix = randomUUID().slice(0, 8);
  const [client] = await executor.insert(oauthClients).values({
    serverId: input.serverId, clientId: `routing-${suffix}`, clientSecretHash: "hash", appType: "slock_builtin",
    name: provider, createdByUserId: input.ownerId,
  }).returning();
  const [registration] = await executor.insert(externalAppRegistrations).values({
    // Typed as the one provider the database accepts today.
    oauthClientId: client!.id, provider: provider as "slack", environment: "test", providerAppId: `A_ROUTING_${suffix}`,
    providerOAuthClientId: `routing-${suffix}`, capabilityManifestVersion: 1, capabilityManifestHash: "manifest",
    requiredCapabilities: [],
  }).returning();
  const [grant] = await executor.insert(externalAppServerGrants).values({
    serverId: input.serverId, registrationId: registration!.id, state: "active", grantEpoch: 1, grantedManifestVersion: 1,
    grantedManifestHash: "manifest", grantedCapabilities: [], grantedByType: "human", grantedById: input.ownerId,
  }).returning();
  const [install] = await executor.insert(externalAppInstalls).values({
    serverId: input.serverId, registrationId: registration!.id, serverGrantId: grant!.id, grantEpoch: 1, state: "active",
    connectionEpoch: 1, scopeRevision: 1, credentialRevision: 1, installedScopes: ["chat:write"],
    providerAppId: `A_ROUTING_${suffix}`,
    // Typed as the providers the database accepts; test-only providers go in as-is.
    provider: provider as "slack" | "feishu",
    ...(provider === "slack"
      ? { providerTeamId: `T_ROUTING_${suffix}`, authorityType: "team" as const }
      : { providerTeamId: null, authorityType: "tenant" as const }),
    providerAuthorityId: `T_ROUTING_${suffix}`, botUserId: "U_ROUTING_BOT", providerBotId: "B_ROUTING_BOT",
  }).returning();
  const [binding] = await executor.insert(externalChannelBindings).values({
    serverId: input.serverId, registrationId: registration!.id, installId: install!.id, channelId: input.channelId,
    providerConversationId: `C_ROUTING_${suffix}`, providerConversationKind: "public_channel", privacyClass: "public",
    state: "active", grantEpoch: 1, connectionEpoch: 1, bindingEpoch: 1,
    consentedByType: "human", consentedById: input.ownerId, consentedAt: new Date(),
  }).returning();
  return { registration: registration!, install: install!, binding: binding! };
}
