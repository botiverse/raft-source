import { and, eq, gte, sql } from "drizzle-orm";
import type { Database, DatabaseExecutor, DatabaseTransaction } from "../db/index";
import { externalAppRegistrations, externalAppInstalls, externalChannelBindings, externalInboundEvents, slackExcludedMessageOrigins, slackVerifiedIngressRollout } from "../db/schema";
import { resolveExternalBindingAuthority } from "./externalAppControlPlaneService";
import { classifyVerifiedSlackInboundAuthor } from "./slackInboundAuthor";
import { readSlackInboundCurrentSelfBotId, type SlackInboundIdentityScope } from "./slackInboundSelfIdentity";
import { readSlackInboundOutboundEvidence } from "./slackInboundOutboundEvidence";

export const SLACK_REACTION_TARGET_WAITING = "reaction_target_waiting";
export class ReactionTargetWaiting extends Error {}
const RETENTION_MS = 30 * 24 * 60 * 60_000;
type SourceRef = string & { readonly __slackExcludedSourceRef: unique symbol };
type BotAuthor = Parameters<typeof classifyVerifiedSlackInboundAuthor>[0]["message"];
type ExcludedOriginal = {
  messageId: SourceRef;
  author: BotAuthor;
  reason: typeof slackExcludedMessageOrigins.$inferSelect.reason;
};

/** Only a signed original creation can exclude a reaction target. Edit and lifecycle
 * wrappers describe an observation of an existing message, not its creation. */
export function excludedSlackOriginal(event: unknown, discardReason: string): ExcludedOriginal | undefined {
  if (!event || typeof event !== "object" || Array.isArray(event)) return;
  const body = event as Record<string, unknown>;
  if (body.type !== "message" || typeof body.ts !== "string" || !/^[0-9]{1,20}\.[0-9]{1,20}$/u.test(body.ts)) return;
  const messageId = body.ts as SourceRef;
  if (typeof body.subtype === "string" && ["channel_join", "channel_leave", "group_join", "group_leave"].includes(body.subtype)
    && discardReason === "unsupported_message_subtype") {
    return { messageId, author: {}, reason: "system_membership_notice" };
  }
  if ((discardReason !== "provider_loop_suppressed" && discardReason !== "provider_bot_sync_disabled")
    || (body.subtype !== undefined && body.subtype !== "bot_message" && body.subtype !== "file_share")) return;
  return { messageId, author: { bot_id: body.bot_id, app_id: body.app_id, bot_profile: body.bot_profile, subtype: body.subtype },
    reason: discardReason === "provider_loop_suppressed" ? "legacy_bot_filter" : "third_party_bot_disabled" };
}

type Pair = SlackInboundIdentityScope & { providerConversationId: string };

/** Called under the conversation lock, in the same transaction as the final skip. */
export async function recordExcludedSlackOriginal(tx: DatabaseTransaction, scope: Pair,
  original: ExcludedOriginal, receivedAt: Date, now: Date) {
  const bindings = await tx.select({ binding: externalChannelBindings }).from(externalChannelBindings)
    .innerJoin(externalAppInstalls, eq(externalChannelBindings.installId, externalAppInstalls.id))
    .where(and(eq(externalChannelBindings.registrationId, scope.registrationId), eq(externalAppInstalls.registrationId, scope.registrationId),
      eq(externalAppInstalls.providerAppId, scope.providerAppId), eq(externalAppInstalls.providerAuthorityId, scope.providerAuthorityId),
      eq(externalAppInstalls.state, "active"), eq(externalChannelBindings.state, "active"),
      eq(externalChannelBindings.providerConversationId, scope.providerConversationId))).limit(2);
  if (bindings.length !== 1) return;
  const { binding } = bindings[0]!;
  const since = (binding.consentedAt ?? binding.createdAt).getTime();
  if (receivedAt.getTime() < since || Number(original.messageId) * 1_000 < since) return;
  const current = await resolveExternalBindingAuthority({ serverId: binding.serverId, bindingId: binding.id,
    expectedBindingEpoch: binding.bindingEpoch, expectedConnectionEpoch: binding.connectionEpoch, now }, tx);
  if (!current.active || current.fact.environment !== scope.environment || current.fact.providerAppId !== scope.providerAppId
    || current.fact.providerAuthorityId !== scope.providerAuthorityId || current.fact.providerConversationId !== scope.providerConversationId) return;
  const evidence = await readSlackInboundOutboundEvidence({ db: tx, registrationId: scope.registrationId, environment: scope.environment,
    providerAppId: scope.providerAppId, installId: binding.installId, workspaceId: scope.providerAuthorityId,
    conversationId: scope.providerConversationId, providerMessageId: original.messageId, receivedAt });
  if (evidence.exactMessageMatch || evidence.unresolvedCandidate) return;
  if (original.reason !== "system_membership_notice") {
    const id = await readSlackInboundCurrentSelfBotId({ db: tx, authority: current.fact, now });
    if (!id || classifyVerifiedSlackInboundAuthor({ message: original.author, self: { providerAppId: scope.providerAppId,
      identityAvailable: true, selfBotIds: [id] }, outbound: evidence }).kind !== "bot") return;
  }
  const [policy] = await tx.select({ generation: slackVerifiedIngressRollout.configGeneration }).from(slackVerifiedIngressRollout)
    .where(eq(slackVerifiedIngressRollout.id, 1)).limit(1);
  if (!policy) return;
  await tx.insert(slackExcludedMessageOrigins).values({ appRegistrationId: scope.registrationId, bindingId: binding.id,
    bindingEpoch: binding.bindingEpoch, connectionEpoch: binding.connectionEpoch, providerConversationId: scope.providerConversationId,
    providerMessageId: original.messageId, reason: original.reason, configGeneration: policy.generation, receivedAt }).onConflictDoNothing();
}

export async function readExcludedSlackOriginal(tx: DatabaseExecutor, event: typeof externalInboundEvents.$inferSelect,
  providerMessageId: string, now: Date) {
  if (event.provider !== "slack" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(event.bindingId)) return null;
  const [origin] = await tx.select({ reason: slackExcludedMessageOrigins.reason, receivedAt: slackExcludedMessageOrigins.receivedAt,
    registrationId: slackExcludedMessageOrigins.appRegistrationId, installId: externalAppInstalls.id, providerAppId: externalAppInstalls.providerAppId })
    .from(slackExcludedMessageOrigins).innerJoin(externalChannelBindings, eq(externalChannelBindings.id, slackExcludedMessageOrigins.bindingId))
    .innerJoin(externalAppInstalls, eq(externalAppInstalls.id, externalChannelBindings.installId))
    .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, slackExcludedMessageOrigins.appRegistrationId))
    .where(and(eq(externalAppRegistrations.environment, event.environment), eq(slackExcludedMessageOrigins.bindingId, event.bindingId), eq(externalAppInstalls.providerAuthorityId, event.providerAuthorityId),
      eq(externalChannelBindings.channelId, event.raftChannelId), sql`${externalAppInstalls.id}::text = ${event.installId}`,
      eq(slackExcludedMessageOrigins.bindingEpoch, event.bindingEpoch), eq(slackExcludedMessageOrigins.connectionEpoch, event.connectionEpoch),
      eq(slackExcludedMessageOrigins.providerConversationId, event.providerConversationId), eq(slackExcludedMessageOrigins.providerMessageId, providerMessageId),
      sql`${slackExcludedMessageOrigins.appRegistrationId}::text = ${event.appRegistrationId}`,
      gte(slackExcludedMessageOrigins.receivedAt, new Date(now.getTime() - RETENTION_MS)))).limit(1);
  if (!origin) return null;
  const outbound = await readSlackInboundOutboundEvidence({ db: tx, registrationId: origin.registrationId, environment: event.environment,
    providerAppId: origin.providerAppId, installId: origin.installId, workspaceId: event.providerAuthorityId,
    conversationId: event.providerConversationId, providerMessageId, receivedAt: origin.receivedAt });
  return outbound.exactMessageMatch || outbound.unresolvedCandidate ? null : origin.reason;
}

export async function expireExcludedSlackOriginals(db: Database, registrationId: string, now: Date) {
  const result = await db.execute(sql`WITH expired AS (
    SELECT ctid FROM ${slackExcludedMessageOrigins} WHERE app_registration_id = ${registrationId}
      AND received_at < ${new Date(now.getTime() - RETENTION_MS)} ORDER BY received_at LIMIT 50 FOR UPDATE SKIP LOCKED
  ) DELETE FROM ${slackExcludedMessageOrigins} AS origin USING expired WHERE origin.ctid = expired.ctid RETURNING 1`);
  return result.rows.length;
}
